"""Server-side resolution and caching of Pokémon TCG card image URLs.

Mirrors the client-side _fetchCardImage logic (pinned query → fuzzy fallback)
so the resolved URL can be stored in the DB and served with API responses,
eliminating per-page-load TCG API calls from the browser.

IMPORTANT — non-blocking design
================================
All *API-serving* call-sites pass ``cache_only=True`` so they never block a
Flask request thread on an outbound network call.  When a cache miss occurs in
that mode the hint is submitted to ``_BG_EXECUTOR``, a daemon
``ThreadPoolExecutor`` that runs the actual fetch in the background.  The next
request that hits the same hint will find the result in the DB cache.

Only the post-scrape warm-up path uses ``cache_only=False`` (the default).
"""
from __future__ import annotations

import logging
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Optional

import requests

from . import config, db
from .set_codes import SET_CODE_MAP as _SET_CODE_MAP

logger = logging.getLogger(__name__)

_TCG_API_BASE = "https://api.pokemontcg.io/v2/cards"
_SELECT = "id,name,images,supertype"
_REQUEST_TIMEOUT = 8

# Daemon pool used exclusively for background cache-miss fetches so that API
# request threads are never blocked on outbound network I/O.
_BG_EXECUTOR: ThreadPoolExecutor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="card_img_bg")

# Thread-local sessions — each thread gets its own requests.Session so that
# concurrent callers (BG executor workers, card-image warmup TPE, etc.) never
# share connection-pool state.  Sharing a single Session across threads can
# cause stale-connection races where timeout=N fails to fire on an established
# but stalled TCP connection, resulting in a permanently blocked thread.
_thread_local = threading.local()


def _get_session() -> requests.Session:
    """Return (or lazily create) a per-thread requests.Session."""
    sess = getattr(_thread_local, "session", None)
    if sess is None:
        sess = requests.Session()
        sess.headers["User-Agent"] = config.USER_AGENT
        _thread_local.session = sess
    return sess

CACHE_TTL_DAYS: int = int(getattr(config, "CARD_IMAGE_CACHE_TTL_DAYS", 7))

_EX_PATTERN = re.compile(r"\s(ex|EX|V|VMAX|VSTAR|GX)\b")


def _normalise_set_code(code: str) -> str:
    key = code.strip().upper()
    return _SET_CODE_MAP.get(key, key.lower())


def _cache_key(hint: dict) -> str:
    return "{}|{}|{}".format(
        hint.get("card_name", ""),
        hint.get("card_set", ""),
        hint.get("card_number", ""),
    )


def _name_ok(card_name: str, expected: str) -> bool:
    return expected.lower() in card_name.lower()


def _pick_valid(cards: list[dict], expected: str, fuzzy: bool) -> Optional[str]:
    """Select the best image URL from a list of TCG API card records.

    Preference order when fuzzy=True:
      1. If the *expected name itself* has an EX/V/VMAX suffix, prefer a card
         whose name also has that suffix (e.g. "Charizard ex" → Charizard ex).
      2. Otherwise prefer an *exact* name match to avoid returning an EX variant
         for a base-card query (e.g. "Slowking" must not return "Slowking ex").
      3. Fallback: any card whose name contains the expected string.
    When fuzzy=False (pinned lookup) steps 1 and 2 are skipped — the caller
    already filtered by set+number, so any name-containing match is fine.
    """
    if not cards:
        return None
    # Determine whether the requested card is itself an EX/V/VMAX variant.
    expected_is_ex = bool(_EX_PATTERN.search(expected))
    if fuzzy:
        if expected_is_ex:
            # Prefer the EX/V/VMAX card that matches the expected name.
            for c in cards:
                if _EX_PATTERN.search(c.get("name", "")) and _name_ok(c.get("name", ""), expected):
                    imgs = c.get("images", {})
                    return imgs.get("large") or imgs.get("small")
        else:
            # Base-card query: prefer an exact name match so that a plain
            # "Slowking" search doesn't return "Slowking ex" ahead of "Slowking".
            for c in cards:
                name = c.get("name", "")
                if name.lower() == expected.lower():
                    imgs = c.get("images", {})
                    return imgs.get("large") or imgs.get("small")
    # Final fallback (and the only pass for pinned lookups): any card whose
    # name contains the expected string.
    for c in cards:
        if _name_ok(c.get("name", ""), expected):
            imgs = c.get("images", {})
            return imgs.get("large") or imgs.get("small")
    return None


_SCRYDEX_BASE = "https://images.scrydex.com/pokemon"


def _try_scrydex(card_set: str, card_number: str) -> Optional[str]:
    """Fallback: probe scrydex.com with the normalised set-id and card number.

    Scrydex hosts images for Japanese sets (me1, me2pt5, pfl, etc.) that are
    absent from pokemontcg.io.  A HEAD request confirms the image exists before
    we return the URL — if it gets a non-200 we silently return None.
    """
    set_id = _normalise_set_code(card_set)
    url = "{}/{}-{}/large".format(_SCRYDEX_BASE, set_id, card_number)
    try:
        resp = _get_session().head(url, timeout=6, allow_redirects=True)
        if resp.status_code == 200:
            return url
    except Exception as exc:
        logger.debug("Scrydex HEAD failed for %s-%s: %s", set_id, card_number, exc)
    return None


def _fetch_from_api(hint: dict) -> Optional[str]:
    """Resolve a card image URL.

    Resolution order:
      1. pokemontcg.io — pinned (set + number exact match)
      2. pokemontcg.io — fuzzy (name-only, most recent set)
      3. scrydex.com   — fallback for Japanese / non-English sets absent from
                         the TCG API (me1, me2pt5, pfl, …)
    """
    card_name = hint.get("card_name", "")
    card_set = hint.get("card_set")
    card_number = hint.get("card_number")

    if card_set and card_number:
        set_id = _normalise_set_code(card_set)
        q = 'name:"{}" number:{} set.id:{}'.format(card_name, card_number, set_id)
        try:
            r = _get_session().get(
                _TCG_API_BASE,
                params={"q": q, "pageSize": "5", "select": _SELECT},
                timeout=_REQUEST_TIMEOUT,
            )
            r.raise_for_status()
            pokemon = [c for c in r.json().get("data", []) if c.get("supertype") == "Pokémon"]
            if pokemon:
                url = _pick_valid(pokemon, card_name, False)
                if url:
                    return url
        except Exception as exc:
            logger.debug("Pinned TCG API call failed for %s: %s", card_name, exc)

    q = 'name:"{}"'.format(card_name)
    try:
        r = _get_session().get(
            _TCG_API_BASE,
            params={"q": q, "orderBy": "-set.releaseDate", "pageSize": "20", "select": _SELECT},
            timeout=_REQUEST_TIMEOUT,
        )
        r.raise_for_status()
        pokemon = [c for c in r.json().get("data", []) if c.get("supertype") == "Pokémon"]
        url = _pick_valid(pokemon, card_name, True)
        if url:
            return url
    except Exception as exc:
        logger.debug("Fuzzy TCG API call failed for %s: %s", card_name, exc)

    # pokemontcg.io had nothing — try scrydex as a last resort.
    if card_set and card_number:
        url = _try_scrydex(card_set, card_number)
        if url:
            logger.debug("Scrydex fallback resolved %s (%s %s)", card_name, card_set, card_number)
            return url

    return None


def resolve_hint(hint: Optional[dict], cache_only: bool = False) -> Optional[str]:
    """Return a card image URL for a card_hint dict, using the DB cache.

    On a cache hit that is still within TTL, returns the stored URL immediately
    (which may be None if no image was ever found).

    When ``cache_only=True`` (used by all API-serving paths):
      - Cache hit  → returns the stored URL as normal.
      - Cache miss → submits the fetch to the background executor and returns
                     ``None`` immediately so the Flask request is never blocked.

    When ``cache_only=False`` (scraper warm-up path):
      - Cache miss → fetches from TCG API, stores, returns the URL (may block).
    """
    if not hint:
        return None

    key = _cache_key(hint)
    ttl = timedelta(days=CACHE_TTL_DAYS)

    row = db.get_cached_card_image(key)
    if row is not None:
        cached_at_str, image_url = row
        try:
            cached_at = datetime.fromisoformat(cached_at_str)
            if datetime.now(timezone.utc) - cached_at < ttl:
                return image_url
        except (ValueError, TypeError):
            pass

    if cache_only:
        # Submit a background fetch so the next request gets a cache hit.
        # Capture hint in a closure to avoid closure-over-loop-variable bugs.
        _hint = dict(hint)
        _BG_EXECUTOR.submit(_bg_fetch, _hint)
        return None

    image_url = _fetch_from_api(hint)
    db.set_cached_card_image(key, image_url)
    return image_url


def _bg_fetch(hint: dict) -> None:
    """Background worker: fetch from API and write to DB cache (best-effort)."""
    try:
        key = _cache_key(hint)
        # Skip if another thread already populated the cache between scheduling
        # and execution.
        row = db.get_cached_card_image(key)
        if row is not None:
            cached_at_str, _ = row
            try:
                cached_at = datetime.fromisoformat(cached_at_str)
                if datetime.now(timezone.utc) - cached_at < timedelta(days=CACHE_TTL_DAYS):
                    return
            except (ValueError, TypeError):
                pass
        image_url = _fetch_from_api(hint)
        db.set_cached_card_image(key, image_url)
    except Exception as exc:  # noqa: BLE001
        logger.debug("Background card-image fetch failed for %s: %s", hint, exc)


def resolve_hints_parallel(
    hints: list[Optional[dict]],
    max_workers: int = 6,
    cache_only: bool = False,
) -> list[Optional[str]]:
    """Resolve a list of hints and return URLs in the same order.

    When ``cache_only=True`` all hints are served from the DB cache.  Any miss
    is queued to ``_BG_EXECUTOR`` and ``None`` is returned for that slot — the
    call always returns immediately without blocking on network I/O.

    When ``cache_only=False`` a temporary ``ThreadPoolExecutor`` is used to
    fetch all misses concurrently (original blocking behaviour, used only by
    the scraper warm-up path).
    """
    if cache_only:
        return [resolve_hint(h, cache_only=True) for h in hints]
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        return list(pool.map(resolve_hint, hints))
