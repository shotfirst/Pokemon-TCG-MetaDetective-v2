"""Server-side resolution and caching of Pokémon TCG card image URLs.

Uses the exact set-and-number identity already present in scraped deck data,
then stores the resolved URL in the DB and serves it through the shared API
contract. This eliminates per-page-load provider lookups from the browser.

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
NEGATIVE_CACHE_TTL_DAYS: int = int(
    getattr(config, "CARD_IMAGE_NEGATIVE_CACHE_TTL_DAYS", 1)
)

def _normalise_set_code(code: str, card_number: Optional[str] = None) -> str:
    key = code.strip().upper()
    # 30th Celebration includes a separately indexed Classic Collection.
    # Limitless keeps both under 30C, while the image provider distinguishes
    # the Classic Collection with the CC-prefixed card numbers.
    if key == "30C" and (card_number or "").strip().upper().startswith("CC"):
        return "me55c"
    return _SET_CODE_MAP.get(key, key.lower())


def _cache_key(hint: dict) -> str:
    return "{}|{}|{}".format(
        hint.get("card_name", ""),
        hint.get("card_set", ""),
        hint.get("card_number", ""),
    )


def _exact_identity(hint: Optional[dict]) -> tuple[Optional[str], Optional[str]]:
    """Return a usable set/number pair, rejecting blank or partial hints."""
    if not hint:
        return None, None
    card_set = str(hint.get("card_set") or "").strip() or None
    card_number = str(hint.get("card_number") or "").strip() or None
    return card_set, card_number


_LIMITLESS_BASE = "https://limitlesstcg.nyc3.cdn.digitaloceanspaces.com"
_SCRYDEX_BASE = "https://images.scrydex.com/pokemon"


def _limitless_number(card_number: str) -> str:
    """Match Limitless's numeric card-number padding convention."""
    number = card_number.strip()
    match = re.fullmatch(r"(\d{1,2})([aAbB]?)", number)
    if not match:
        return number
    return "{}{}".format(match.group(1).zfill(3), match.group(2).lower())


def _limitless_url(card_set: str, card_number: str) -> str:
    """Build the English full-size URL for an exact Limitless card identity."""
    set_code = card_set.strip().upper()
    number = _limitless_number(card_number)
    return (
        f"{_LIMITLESS_BASE}/tpci/{set_code}/"
        f"{set_code}_{number}_R_EN.png"
    )


def _try_limitless(card_set: str, card_number: str) -> Optional[str]:
    """Route A: validate Limitless's deterministic set-and-number URL."""
    url = _limitless_url(card_set, card_number)
    try:
        resp = _get_session().head(url, timeout=_REQUEST_TIMEOUT, allow_redirects=True)
        if resp.status_code == 200:
            return url
    except Exception as exc:
        logger.debug("Limitless HEAD failed for %s-%s: %s", card_set, card_number, exc)
    return None


def _scrydex_url(card_set: str, card_number: str) -> str:
    """Build Route B's URL for a set-pinned card identity."""
    set_id = _normalise_set_code(card_set, card_number)
    return "{}/{}-{}/large".format(_SCRYDEX_BASE, set_id, card_number)


def _try_scrydex(card_set: str, card_number: str) -> Optional[str]:
    """Fallback: probe scrydex.com with the normalised set-id and card number.

    Scrydex hosts images for Japanese sets (me1, me2pt5, pfl, etc.) that are
    absent from pokemontcg.io.  A HEAD request confirms the image exists before
    we return the URL — if it gets a non-200 we silently return None.
    """
    url = _scrydex_url(card_set, card_number)
    try:
        resp = _get_session().head(url, timeout=6, allow_redirects=True)
        if resp.status_code == 200:
            return url
    except Exception as exc:
        logger.debug("Scrydex HEAD failed for %s-%s: %s", card_set, card_number, exc)
    return None


def _source_for_url(image_url: Optional[str]) -> Optional[str]:
    if not image_url:
        return None
    return "route_b" if "scrydex.com" in image_url else "route_a"


def _cache_url_matches_policy(
    hint: dict, image_url: Optional[str], source: Optional[str]
) -> bool:
    """Reject URLs cached by older provider policies for the same identity."""
    card_set, card_number = _exact_identity(hint)
    if not image_url or not card_set or not card_number:
        return False
    expected_a = _limitless_url(card_set, card_number)
    expected_b = _scrydex_url(card_set, card_number)
    if source == "route_b":
        return image_url == expected_b
    return image_url == expected_a


def _cache_is_fresh(cached_at: object, image_url: Optional[str]) -> bool:
    try:
        cached = datetime.fromisoformat(str(cached_at))
        cache_ttl = (
            timedelta(days=NEGATIVE_CACHE_TTL_DAYS)
            if image_url is None else timedelta(days=CACHE_TTL_DAYS)
        )
        return datetime.now(timezone.utc) - cached < cache_ttl
    except (ValueError, TypeError):
        return False


def _fetch_from_api(hint: dict) -> Optional[str]:
    """Resolve an exact card image through Route A, then Route B.

    Card names are retained in the cache key and response contract for
    attribution, but image resolution uses the precise set-and-number
    identity whenever it is available. Name-only hints return no URL rather
    than risking the wrong print.
    """
    card_set, card_number = _exact_identity(hint)

    if not (card_set and card_number):
        return None

    url = _try_limitless(card_set, card_number)
    if url:
        return url

    url = _try_scrydex(card_set, card_number)
    if url:
        logger.debug("Scrydex fallback resolved %s-%s", card_set, card_number)
        return url

    return None


def _status(
    state: str,
    hint: Optional[dict],
    url: Optional[str] = None,
    source: Optional[str] = None,
    error: Optional[str] = None,
) -> dict:
    """Return the stable card-image contract used by API and browser callers."""
    card_set, card_number = _exact_identity(hint)
    return {
        "state": state,
        "url": url,
        "source": source,
        "cache_key": _cache_key(hint) if hint else None,
        "route_b_url": (
            _scrydex_url(card_set, card_number)
            if card_set and card_number
            else None
        ),
        "route_a_url": (
            _limitless_url(card_set, card_number)
            if card_set and card_number
            else None
        ),
        "error": error,
    }


_ASK = object()


def resolve_hint_status(hint: Optional[dict], cache_only: bool = False, record=_ASK) -> dict:
    """Resolve a card hint without collapsing pending and failed states.

    *record* is its row of the picture cache (or None) when the caller read it already."""
    if not hint:
        return _status("unrecoverable", hint, error="missing_hint")
    if not all(_exact_identity(hint)):
        # A name-only or partial hint is an identity gap, not a provider
        # failure. Keep it visible to callers while guaranteeing that no
        # provider route is probed or guessed during rendering.
        return _status("unrecoverable", hint, error="missing_set_identity")

    key = _cache_key(hint)
    if record is _ASK:
        record = db.get_cached_card_image_record(key)
    record_source = (record or {}).get("source") or _source_for_url(
        (record or {}).get("image_url")
    )
    record_is_current = _cache_url_matches_policy(
        hint, (record or {}).get("image_url"), record_source
    )
    if (
        record
        and record_is_current
        and _cache_is_fresh(record.get("cached_at"), record.get("image_url"))
    ):
        url = record.get("image_url")
        source = record_source
        if url:
            state = "fallback-resolved" if source == "route_b" else "resolved"
            return _status(state, hint, url, source)
        return _status(
            "unrecoverable",
            hint,
            source=source,
            error=record.get("last_error") or "no_provider_match",
        )

    from .postgres_backend import cutover_read_only
    if cutover_read_only():
        # During production verification even a cache-only miss must not
        # enqueue a background probe or write a result into PostgreSQL.
        return _status("pending", hint, error="cutover_read_only")

    if cache_only:
        _BG_EXECUTOR.submit(_bg_fetch, dict(hint))
        return _status("pending", hint, error="cache_miss_queued")

    image_url = _fetch_from_api(hint)
    source = _source_for_url(image_url)
    status = "fallback-resolved" if source == "route_b" else (
        "resolved" if image_url else "unrecoverable"
    )
    db.set_cached_card_image(
        key,
        image_url,
        source=source,
        status=status,
        last_error=None if image_url else "no_provider_match",
    )
    return _status(status, hint, image_url, source, None if image_url else "no_provider_match")


def resolve_fallback(hint: Optional[dict]) -> dict:
    """Validate Route B and cache a successful browser recovery."""
    card_set, card_number = _exact_identity(hint)
    if not card_set or not card_number:
        return _status("unrecoverable", hint, error="missing_set_identity")
    from .postgres_backend import cutover_read_only
    if cutover_read_only():
        record = db.get_cached_card_image_record(_cache_key(hint))
        if (
            record
            and (record.get("source") or _source_for_url(record.get("image_url"))) == "route_b"
            and _cache_url_matches_policy(hint, record.get("image_url"), "route_b")
            and _cache_is_fresh(record.get("cached_at"), record.get("image_url"))
        ):
            return _status("fallback-resolved", hint, record["image_url"], "route_b")
        return _status("pending", hint, error="cutover_read_only")
    url = _try_scrydex(card_set, card_number)
    if not url:
        return _status("unrecoverable", hint, error="route_b_failed")
    db.set_cached_card_image(
        _cache_key(hint), url, source="route_b",
        status="fallback-resolved",
    )
    return _status("fallback-resolved", hint, url, "route_b")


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
    return resolve_hint_status(hint, cache_only=cache_only).get("url")


def _bg_fetch(hint: dict) -> None:
    """Background worker: fetch from API and write to DB cache (best-effort)."""
    from .postgres_backend import cutover_read_only
    if cutover_read_only():
        return
    try:
        key = _cache_key(hint)
        # Skip if another thread already populated the cache between scheduling
        # and execution.
        row = db.get_cached_card_image_record(key)
        row_source = (row or {}).get("source") or _source_for_url(
            (row or {}).get("image_url")
        )
        if (
            row is not None
            and _cache_url_matches_policy(hint, row.get("image_url"), row_source)
            and _cache_is_fresh(row.get("cached_at"), row.get("image_url"))
        ):
            return
        image_url = _fetch_from_api(hint)
        source = _source_for_url(image_url)
        db.set_cached_card_image(
            key,
            image_url,
            source=source,
            status=("fallback-resolved" if source == "route_b" else
                    "resolved" if image_url else "unrecoverable"),
            last_error=None if image_url else "no_provider_match",
        )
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
        keys = [_cache_key(h) if h and all(_exact_identity(h)) else None for h in hints]
        held = db.get_cached_card_image_records([k for k in keys if k])
        # One answer per card: a miss is queued once, however many decks show it.
        done: dict = {}
        out = []
        for hint, key in zip(hints, keys):
            if key is None:
                out.append(None)
                continue
            if key not in done:
                done[key] = resolve_hint_status(hint, cache_only=True, record=held.get(key)).get("url")
            out.append(done[key])
        return out
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        return list(pool.map(resolve_hint, hints))
