"""The picture of every deck: the answer of /api/archetype-images, kept ready.

Nearly all card art of the site waits for this one answer, so no visitor works
it out. It is built in the background at the start, after a scrape and whenever
the data has moved, and kept in memory and as one row of dashboard_snapshots.
While a newer one is made the older one is served: it shows the right decks,
and it is never more than one warm-up behind.

Without a saved row, without a warm-up and without memory to spare the app still
works: the first request starts the same background work and waits for it.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
from datetime import datetime
from typing import Optional

from markupsafe import Markup

from . import analytics, card_image, config, db, deck_snapshots, page_answers

log = logging.getLogger(__name__)

KEY = "deck-art|current"
FORMAT = 2            # the shape of a saved row; another shape is not read
WAIT_S = 20.0         # how long the very first visitor waits before "come back"
_MISSING_AGE_S = 60.0   # some pictures were still being looked for: read their addresses again
_FULL_AGE_S = 900.0

_lock = threading.Lock()
_held: Optional[dict] = None
_thread: Optional[threading.Thread] = None
_looked = False       # the saved row was read once in this process
_failed_at = 0.0


_PLAIN = re.compile(re.escape(card_image._LIMITLESS_BASE) + r"/tpci/([^/]+/[^/]+)_R_EN\.png$")
PAGES = ("home", "decks_index", "players_index", "matches_index", "event_top_page")
DIVISIONS = ("masters", "juniors", "seniors", "all")


def _short(url: str) -> str:
    """The card site's address without what all of them share; others stay whole."""
    found = _PLAIN.match(url or "")
    return found.group(1) if found else url


def _script(value) -> str:
    """JSON that can stand inside a <script>."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).replace("<", "\\u003c")


def _pack(hints: dict, urls: dict, state: Optional[str], generation: int, fronts: dict) -> dict:
    data = {name: {"card_hint": hint, "card_image_url": urls.get(name)}
            for name, hint in hints.items() if hint or urls.get(name)}
    text = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
    stamp = datetime.utcnow().isoformat(timespec="seconds") + "Z"
    return {
        "hints": hints, "urls": urls, "state": state, "generation": generation, "fronts": fronts,
        # What the first bytes of a page hold: written once here, not once a page.
        "map_text": _script({n: [_short(u), (hints[n] or {}).get("card_name")]
                             for n, u in urls.items() if u and n in hints}),
        "front_texts": {page: _script({d: [[_short(u), kind] for u, kind in rows] for d, rows in by.items()})
                        for page, by in fronts.items()},
        "made_at": time.monotonic(),
        "missing": any(h and h.get("card_set") and not urls.get(n) for n, h in hints.items()),
        "etag": hashlib.sha1(text.encode()).hexdigest()[:20],
        "body": ('{"data":' + text + ',"error":null,"timestamp":"' + stamp + '"}\n').encode(),
    }


def _hints() -> dict:
    # Nothing that was held from before the data moved may go into this.
    analytics._thread_mode.warm_start = time.monotonic()
    analytics._invalidate_archetype_label_cache()
    # merge_families=False: the keys are the deck names stored with the players
    # ('Dragapult Dudunsparce', not the family 'Dragapult').
    try:
        stats = analytics.archetype_stats(division=None, merge_families=False, tournament_ids=None)
        return analytics.headline_cards([r["archetype"] for r in stats if r.get("archetype")])
    finally:
        analytics._thread_mode.warm_start = None


def _save(held: dict) -> None:
    from .postgres_backend import cutover_read_only
    if cutover_read_only():
        return
    payload = json.dumps({"format": FORMAT, "rules": deck_snapshots.RULES_STAMP,
                          "state": held["state"], "hints": held["hints"], "urls": held["urls"],
                          "fronts": held["fronts"]},
                         separators=(",", ":"))
    with db.db_cursor(commit=True) as cur:
        cur.execute("DELETE FROM dashboard_snapshots WHERE cache_key = ?", (KEY,))
        cur.execute("INSERT INTO dashboard_snapshots (cache_key, payload, stale_until) "
                    "VALUES (?, ?, NULL)", (KEY, payload))


def _load() -> Optional[dict]:
    """The saved row. One made from other data or by other rules is only good
    until the work behind it is done: it comes without a state."""
    try:
        with db.db_cursor() as cur:
            cur.execute("SELECT payload FROM dashboard_snapshots WHERE cache_key = ?", (KEY,))
            row = cur.fetchone()
        saved = json.loads(row["payload"]) if row else None
        if not saved or saved.get("format") != FORMAT or not saved["hints"]:
            return None
        with analytics._cache_lock:
            generation = analytics._cache_generation
        state = saved["state"] if saved["rules"] == deck_snapshots.RULES_STAMP else None
        if state is not None and state != deck_snapshots.data_state():
            state = None
        return _pack(saved["hints"], saved["urls"], state, generation, saved.get("fronts") or {})
    except Exception:  # noqa: BLE001  a bad row only means: work it out
        log.exception("Could not read the saved deck pictures")
        return None


def _fronts(urls: dict) -> dict:
    """{page: {division: [[address, place]]}}: the pictures a page shows first, in
    the order they stand there. The place says how big (page_art in _page_art.html).

    A hint for the browser only: a wrong guess costs one small picture, and a part
    that fails is left out. Read from results the warm-up holds."""
    fronts: dict = {page: {} for page in PAGES}
    for key in DIVISIONS:
        division = None if key == "all" else key
        rows = [r["archetype"] for r in analytics.archetype_stats(division=division, merge_families=True)
                if not r.get("is_unknown")][:8]
        hints = analytics.headline_cards(rows, division)
        top = [u for u in card_image.resolve_hints_parallel([hints[n] for n in rows], cache_only=True) if u]
        fronts["decks_index"][key] = [[u, "row"] for u in top]
        cards = analytics.signal_cards(division, None, "family", None, None)["signal_cards"]
        lead = next((c.get("card_image_url") for c in cards[:1]), None)
        fronts["home"][key] = ([[lead, "scene"]] if lead else []) + [[u, "row"] for u in top[:2]]
        events = [e["top"] for e in page_answers.winners(division, None) if e["top"]]
        won = [_url_of(urls, t[0]["deck"]) for t in events[:2]]
        fronts["players_index"][key] = [[u, "tile"] for u in won if u]
        final = [_url_of(urls, r["deck"]) for r in (events[0][:2] if events else [])]
        fronts["matches_index"][key] = [[u, "scene"] for u in final if u]
        three = [analytics._family_of(r["deck"]) for r in (events[0][:3] if events else [])
                 if not analytics._is_unknown(r["deck"])]
        hints = analytics.headline_cards(three, division)
        fronts["event_top_page"][key] = [[u, "row"] for u in card_image.resolve_hints_parallel(
            [hints[n] for n in three], cache_only=True) if u]
    return fronts


def refresh() -> bool:
    """Bring the answer up to date. The cards are worked out only when the data
    moved; else only the picture addresses are read again (one small query)."""
    global _held, _looked
    if not _looked and _held is None:
        found = _load()
        with _lock:
            _held, _looked = _held or found, True
    old = _held
    with analytics._cache_lock:
        generation = analytics._cache_generation
    state = deck_snapshots.data_state()
    same = old is not None and old["state"] == state
    hints = old["hints"] if same else _hints()
    names = list(hints)
    urls = dict(zip(names, card_image.resolve_hints_parallel(
        [hints[n] for n in names], cache_only=True)))
    if old is not None:
        # An address that is only being checked again stays until its check is done.
        for n in names:
            if not urls[n] and old["hints"].get(n) == hints[n]:
                urls[n] = old["urls"].get(n)
    fronts = (old["fronts"] if old is not None else None) or {}
    if not same or not fronts:
        try:
            fronts = _fronts(urls)
        except Exception:  # noqa: BLE001  the page then asks for its pictures itself
            log.exception("First pictures failed (non-fatal)")
    if not same and deck_snapshots.data_state() != state:
        state = None   # the data moved while we worked: good to show, not to keep
    new = _pack(hints, urls, state, generation, fronts)
    with _lock:
        _held = new
    if state is not None and (not same or old["urls"] != urls or old["fronts"] != fronts):
        _save(new)
    return True


def _run() -> None:
    global _failed_at
    try:
        refresh()
        _failed_at = 0.0
    except Exception:  # noqa: BLE001  the older answer stays
        _failed_at = time.monotonic()
        log.exception("Deck pictures failed (non-fatal)")


def start() -> Optional[threading.Thread]:
    """One thread at a time does the work. None when memory is short."""
    global _thread
    with _lock:
        if _thread is not None and _thread.is_alive():
            return _thread
        if (analytics._proc_rss_mb() or 0) > analytics.COLD_QUERY_RSS_LIMIT_MB:
            return None
        _thread = threading.Thread(target=_run, name="deck-art", daemon=True)
        _thread.start()
        return _thread


def _is_due(held: dict) -> bool:
    if _failed_at and time.monotonic() - _failed_at < 30:
        return False
    age = time.monotonic() - held["made_at"]
    return (held["state"] is None or held["generation"] != analytics._cache_generation
            or age > (_MISSING_AGE_S if held["missing"] else _FULL_AGE_S))


def answer(wait: float = WAIT_S) -> Optional[dict]:
    """What to serve now, or None when there is nothing yet.

    Never computes on the caller's thread. With something in hand it returns at once."""
    global _held, _looked
    held = _held
    if held is None and not _looked:
        found = _load()
        with _lock:
            _held, _looked = _held or found, True
        held = _held
    if held is None:
        thread = start() if wait > 0 else None
        if thread is not None:
            thread.join(wait)
        return _held
    if _is_due(held):
        start()
    return held


def is_current(held: dict) -> bool:
    return held["state"] is not None and held["generation"] == analytics._cache_generation


def _url_of(urls: dict, name: Optional[str]) -> Optional[str]:
    """The picture of a deck. A family without an entry of its own takes the one of
    its shortest-named version, as the page's own script does."""
    if not name or analytics._is_unknown(name):
        return None
    if urls.get(name):
        return urls[name]
    word = f" {name.lower()} "
    kin = [k for k in urls if urls[k] and word in f" {k.lower()} "]
    return urls[min(kin, key=len)] if kin else None


def for_page(endpoint: Optional[str]) -> Optional[dict]:
    """What a page writes into its first bytes: the picture of every deck and the
    ones it shows first. Reads memory (once in a process the saved row), never waits."""
    if not config.FEATURE_DECK_IMAGES_IN_PLAYER_LIST:
        return None
    try:
        held = answer(wait=0)
    except Exception:  # noqa: BLE001  the page asks for the pictures itself
        log.exception("Deck pictures of a page failed")
        return None
    if held is None:
        return None
    return {"all": Markup(held["map_text"]), "first": Markup(held["front_texts"].get(endpoint) or "null")}


def forget() -> None:
    """For tests: as in a new process."""
    global _held, _looked, _thread, _failed_at
    with _lock:
        _held, _looked, _thread, _failed_at = None, False, None, 0.0
