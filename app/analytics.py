"""Analytics queries: archetype stats, matchups, insights."""
from __future__ import annotations

import re
import math
import json as _json
import logging as _logging
import sqlite3 as _sqlite3
from collections import Counter, defaultdict
from typing import Optional
import random as _random
import time as _time
import datetime as _datetime
import threading as _threading

from . import card_image as _card_image
from . import config as _config
from . import db
from .field_math import field_rate as _field_rate, is_unnamed as _is_unnamed, rate1, round1


# ---------------------------------------------------------------------------
# In-process analytics cache (10-minute base TTL, per-call-signature key).
# Each entry stores an *expiry_at* timestamp (not born_at) so individual
# entries can carry ±10% jitter — preventing all 24+ warm-up entries from
# expiring simultaneously and triggering a thundering-herd recomputation.
# Invalidated by invalidate_analytics_cache() after each scrape.
# ---------------------------------------------------------------------------
_cache_lock = _threading.Lock()
_cache_store: dict[str, tuple[float, object]] = {}  # key → (expiry_at, value)
_post_scrape_invalidation = False
_cache_generation = 0
_compute_generations = _threading.local()
_CACHE_TTL = 600.0  # seconds (10-minute base TTL)
# Hard cap on the number of in-memory cache entries.  Prevents unbounded
# growth as lazily-computed tournament × division × day combinations
# accumulate between warmup cycles.  Python 3.7+ dicts are insertion-ordered,
# so eviction always removes the oldest entries first.
_CACHE_MAX_SIZE = 150

# Only the unfiltered dashboard results, one set per division, survive a worker
# replacement. Other filters must still pass the normal cold-query RSS gate.
_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024
_STALE_GRACE_S = 30 * 60
_snapshot_lock = _threading.Lock()
_stale_snapshot_deadlines: dict[str, float] = {}


# Bump when a cached response shape changes so a deploy never serves an old
# cached shape from a snapshot or a warm entry.
ANALYTICS_CACHE_VERSION = 9


def _ck(*parts) -> str:
    """Build a cache key from a list of parts, normalising list/tuple args.

    "all" and None both mean every division, so they share one entry."""
    norm = [repr(("v", ANALYTICS_CACHE_VERSION))]
    for p in parts:
        if p == "all":
            p = None
        if isinstance(p, (list, tuple)):
            norm.append(repr(tuple(sorted(p))))
        else:
            norm.append(repr(p))
    return "\x00".join(norm)

# The divisions a visitor can open, in the order the warm-up prepares them.
# The site opens on Masters.
_WARM_DIVISIONS = ("masters", "juniors", "seniors", None)


def _division_dashboard_keys(division: Optional[str]) -> tuple:
    """Cache keys of the four results the dashboard asks for in one division."""
    return (
        _ck("archetype_stats", division, 1, True, None, None),
        _ck("matchup_matrix", division, 5, 12, True, None, None),
        _ck("archetype_conversion_stats", division, None, True),
        _ck("anti_meta_stats", division, None, None),
    )


# The unfiltered dashboard results: the only entries persisted to
# `dashboard_snapshots` and eligible for bounded snapshot loading. No page
# calls insights any more, so it is kept for the endpoint but never warmed.
_WARMED_DASHBOARD_KEYS = tuple(
    k for d in _WARM_DIVISIONS for k in _division_dashboard_keys(d))
_DEFAULT_DASHBOARD_KEYS = _WARMED_DASHBOARD_KEYS + (
    _ck("insights", None, True, None, None),)

# A snapshot restored after a restart is due for a refresh at the next warm-up.
_SNAPSHOT_TTL = 120.0

# Per-thread mode. `warm_start` is set while the warm-up runs, `serve_key`
# while a dashboard request may be answered from an older result.
_thread_mode = _threading.local()
# In a warm-up, an entry that would not outlive the next run counts as a miss.
_WARM_KEEP_S = _CACHE_TTL * 0.9


def _load_dashboard_snapshot(key: str) -> bool:
    """Load a bounded precomputed default result, without running analytics."""
    if key not in _DEFAULT_DASHBOARD_KEYS:
        return False
    try:
        with _snapshot_lock:
            with db.db_cursor() as cur:
                cur.execute(
                    "SELECT payload, stale_until FROM dashboard_snapshots "
                    "WHERE cache_key = ? AND length(CAST(payload AS BLOB)) <= ?",
                    (key, _SNAPSHOT_MAX_BYTES),
                )
                row = cur.fetchone()
            if row is None:
                return False
            if row["stale_until"] is not None and _time.time() >= row["stale_until"]:
                return False
            value = _json.loads(row["payload"])
            with _cache_lock:
                _cache_store[key] = (_time.monotonic() + _SNAPSHOT_TTL, value)
                if row["stale_until"] is not None:
                    _stale_snapshot_deadlines[key] = row["stale_until"]
        return True
    except (_sqlite3.Error, ValueError, TypeError):
        _logging.getLogger(__name__).exception("Could not load dashboard snapshot")
        return False


def _cget(key: str):
    with _cache_lock:
        entry = _cache_store.get(key)
        stale_until = _stale_snapshot_deadlines.get(key)
    if entry is not None:
        if stale_until is not None and _time.time() >= stale_until:
            return None, False
        warm_start = getattr(_thread_mode, "warm_start", None)
        if warm_start is not None:
            # Refresh now what would otherwise expire before the next run.
            # Entries made during this run keep at least _WARM_KEEP_S.
            if stale_until is not None or entry[0] < warm_start + _WARM_KEEP_S:
                return None, False
            return entry[1], True
        if getattr(_thread_mode, "serve_key", None) == key:
            return entry[1], True
        if stale_until is not None and (_proc_rss_mb() or 0) <= COLD_QUERY_RSS_LIMIT_MB:
            # The grace snapshot is only for pressure recovery; refresh as
            # soon as the ordinary cold-query admission threshold permits.
            return None, False
        expiry, val = entry
        # Under sustained pressure a cold recompute is blocked by the cold-query
        # gate. Keep the last successful result available until RSS recovers;
        # a scrape explicitly invalidates the cache, including these entries.
        if _time.monotonic() < expiry or (
            (_proc_rss_mb() or 0) > COLD_QUERY_RSS_LIMIT_MB
        ):
            return val, True
    return None, False


def serve_older_result(key: str) -> bool:
    """Let this request answer from an older default result while it is redone.

    Data only changes when a scrape finishes, and that clears the cache, so an
    expired entry still holds the right numbers. A snapshot from before the
    last scrape is served only while a refresh is running; the response says so.
    Returns False when the request has to compute.
    """
    if key not in _DEFAULT_DASHBOARD_KEYS:
        return False
    with _cache_lock:
        held = key in _cache_store
        deadline = _stale_snapshot_deadlines.get(key)
    if held and deadline is not None and _time.time() >= deadline:
        return False
    if not held and not _load_dashboard_snapshot(key):
        return False
    refreshing = _start_background_refresh()
    if dashboard_snapshot_is_stale(key) and not refreshing:
        return False
    _thread_mode.serve_key = key
    return True


def _start_background_refresh() -> bool:
    """True when a warm-up is running or could be started within the RSS gate."""
    t = _active_warmup_thread
    if t is not None and t.is_alive():
        return True
    rss = _proc_rss_mb()
    if rss is not None and rss > _WARMUP_RSS_LIMIT_MB:
        return False
    return spawn_warmup_if_idle()


def _cput(key: str, value) -> None:
    # ±10% jitter spreads expiry across a 2-minute window so all entries
    # warmed at startup don't expire simultaneously (thundering-herd fix).
    jitter = _random.uniform(-_CACHE_TTL * 0.1, _CACHE_TTL * 0.1)
    expiry = _time.monotonic() + _CACHE_TTL + jitter
    # Serialize the final store with invalidation so an analytics computation
    # started before a scrape cannot republish old data after it completes.
    with _snapshot_lock:
        generation = getattr(_compute_generations, "keys", {}).pop(key, None)
        with _cache_lock:
            if generation is not None and generation != _cache_generation:
                return
            _cache_store.pop(key, None)  # a refreshed entry is the newest one
            _cache_store[key] = (expiry, value)
            _stale_snapshot_deadlines.pop(key, None)
            overflow = len(_cache_store) - _CACHE_MAX_SIZE
            if overflow > 0:
                # The default dashboards stay: every visitor asks for them.
                for k in [k for k in _cache_store
                          if k not in _DEFAULT_DASHBOARD_KEYS and k != key][:overflow]:
                    del _cache_store[k]
        if key not in _DEFAULT_DASHBOARD_KEYS:
            return
        try:
            payload = _json.dumps(value, separators=(",", ":"), allow_nan=False)
            if len(payload.encode("utf-8")) > _SNAPSHOT_MAX_BYTES:
                _logging.getLogger(__name__).warning(
                    "Dashboard snapshot too large for %s; skipping", key
                )
                return
            with db.db_cursor(commit=True) as cur:
                cur.execute(
                    "INSERT OR REPLACE INTO dashboard_snapshots "
                    "(cache_key, payload, stale_until) VALUES (?, ?, NULL)",
                    (key, payload),
                )
        except (_sqlite3.Error, ValueError, TypeError):
            _logging.getLogger(__name__).exception("Could not save dashboard snapshot")


# ---------------------------------------------------------------------------
# Singleflight (request coalescing) — prevents N concurrent cold-cache misses
# for the same key from each re-running the full SQL computation independently.
# The first thread ("leader") computes and populates the cache; followers wait
# for it and then read the cached result. If the leader fails, one follower
# takes its place, never all of them. A follower that has waited
# SHARED_WAIT_S gets StillComputing, which the app answers with a 503 that says
# when to come back: the work goes on, and nobody starts it a second time.
#
# Cold work is also counted: at most COLD_SLOTS computations run side by side
# for visitors (background work is on top), so a crowd on many scopes waits its turn instead of
# filling memory. A thread that waits for somebody else's answer gives its slot
# back first, so two threads can never hold each other up.
# ---------------------------------------------------------------------------
SHARED_WAIT_S = 25.0
_WARM_WAIT_S = 120.0
COLD_SLOTS = 2
COLD_ALONE_RSS_MB = 240
_sf_lock = _threading.Lock()
_sf_events: dict[str, _threading.Event] = {}
_cold_slots = _threading.BoundedSemaphore(COLD_SLOTS)
_cold_running = [0]


class StillComputing(Exception):
    """The answer is being worked out; ask again in a few seconds."""


def begin_request() -> None:
    """Start the clock of one visitor's request on this thread."""
    _thread_mode.serve_key = None
    _thread_mode.slot_key = None
    _slot_give()
    _thread_mode.give_up_at = _time.monotonic() + SHARED_WAIT_S


def end_request() -> None:
    _thread_mode.give_up_at = None
    _thread_mode.slot_key = None
    _slot_give()


def _is_visitor() -> bool:
    return getattr(_thread_mode, "give_up_at", None) is not None


def _wait_limit() -> float:
    """Seconds this thread may still wait. One limit covers the whole request;
    work already done for it buys at least five more."""
    if not _is_visitor():
        return _WARM_WAIT_S
    return max(5.0, _thread_mode.give_up_at - _time.monotonic())


def _slot_take() -> None:
    if not _cold_slots.acquire(timeout=_wait_limit()):
        raise StillComputing()
    _thread_mode.cold_slot = True
    with _sf_lock:
        _cold_running[0] += 1
    # Close to the limit, cold work runs alone: hand pages back and let the
    # other computation end before this one starts to fill memory.
    for _ in range(20):
        if (_proc_rss_mb() or 0) <= COLD_ALONE_RSS_MB or _cold_running[0] < 2:
            break
        from . import pressure_recovery
        pressure_recovery.release_memory()
        _time.sleep(0.15)


def _slot_give() -> None:
    if getattr(_thread_mode, "cold_slot", False):
        _thread_mode.cold_slot = False
        with _sf_lock:
            _cold_running[0] -= 1
        _cold_slots.release()


def _sf_follow(key: str, evt: _threading.Event):
    """Wait for the thread that computes *key*.

    Returns (is_leader, event, value). is_leader is True when the first thread
    failed and this one has to compute in its place."""
    had_slot = getattr(_thread_mode, "cold_slot", False)
    _slot_give()
    deadline = _time.monotonic() + _wait_limit()
    try:
        while evt.wait(timeout=max(0.0, deadline - _time.monotonic())):
            val, hit = _cget(key)
            if hit:
                return False, evt, val
            leader, evt = _sf_claim(key)
            if leader:
                return True, evt, None
        raise StillComputing()
    finally:
        if had_slot and not getattr(_thread_mode, "cold_slot", False):
            _slot_take()


def _sf_claim(key: str) -> tuple[bool, _threading.Event]:
    """Atomically claim the compute slot for *key* or join an existing waiter.

    Returns (is_leader, event).  If is_leader is True the caller MUST call
    _sf_release(key, event) when finished so followers are unblocked.
    If is_leader is False the caller should wait on event, then read from cache.
    """
    with _cache_lock:
        generation = _cache_generation
    if not hasattr(_compute_generations, "keys"):
        _compute_generations.keys = {}
    _compute_generations.keys[key] = generation
    with _sf_lock:
        evt = _sf_events.get(key)
        if evt is not None:
            return False, evt
        evt = _threading.Event()
        _sf_events[key] = evt
    # The outermost computation of a visitor's thread takes the slot; the
    # results it is built from run inside it.
    if _is_visitor() and not getattr(_thread_mode, "cold_slot", False):
        try:
            _slot_take()
        except StillComputing:
            _sf_release(key, evt)
            raise
        _thread_mode.slot_key = key
    return True, evt


def _sf_release(key: str, evt: _threading.Event) -> None:
    """Release the compute slot and wake any follower threads.  Idempotent."""
    with _sf_lock:
        if _sf_events.get(key) is evt:
            del _sf_events[key]
    evt.set()
    if getattr(_thread_mode, "slot_key", None) == key:
        _thread_mode.slot_key = None
        _slot_give()


def _single_flight(key: str, compute):
    """Cached value for *key*, computed by one thread at a time."""
    val, hit = _cget(key)
    if hit:
        return val
    leader, evt = _sf_claim(key)
    if not leader:
        leader, evt, val = _sf_follow(key, evt)
        if not leader:
            return val
    try:
        val = compute()
        _cput(key, val)
        return val
    finally:
        _sf_release(key, evt)


def invalidate_analytics_cache() -> None:
    """Clear all cached analytics results. Call after a scrape completes."""
    global _post_scrape_invalidation, _cache_generation
    with _snapshot_lock:
        with _cache_lock:
            _cache_store.clear()
            _stale_snapshot_deadlines.clear()
            _post_scrape_invalidation = True
            _cache_generation += 1
        try:
            with db.db_cursor(commit=True) as cur:
                # Keep a bounded, explicitly stale fallback for a replacement
                # worker that boots above the cold-query threshold.
                cur.execute(
                    "UPDATE dashboard_snapshots SET stale_until = ? "
                    "WHERE stale_until IS NULL",
                    (_time.time() + _STALE_GRACE_S,),
                )
        except _sqlite3.Error:
            _logging.getLogger(__name__).exception("Could not invalidate dashboard snapshots")
    _invalidate_archetype_label_cache()
    invalidate_field_stats()
    try:
        from . import deck_snapshots as _ds
        _ds.drop()
    except Exception:  # noqa: BLE001
        _logging.getLogger(__name__).exception("Could not drop saved deck answers")
    try:
        from . import deck_choices as _dc
        _dc.invalidate()
    except Exception:  # noqa: BLE001
        _logging.getLogger(__name__).exception("Could not clear deck choice tables")

def dashboard_snapshot_is_stale(key: str) -> bool:
    with _cache_lock:
        deadline = _stale_snapshot_deadlines.get(key)
    return deadline is not None and _time.time() < deadline
def pressure_recovery_pending() -> bool:
    """Whether invalidation left any warmed dashboard result unserved."""
    with _cache_lock:
        return _post_scrape_invalidation and any(
            key not in _cache_store for key in _WARMED_DASHBOARD_KEYS
        )


_DERIVED_VERSION_SETTING = "derived_stats_version"


def clear_outdated_derived_rows() -> bool:
    """Once per cache version, drop stored rows computed by older rules.

    One transaction: a crash half way leaves the old marker, so the next start
    does it again. Only derived rows go; every one of them can be recomputed.
    """
    wanted = str(ANALYTICS_CACHE_VERSION)
    if db.get_setting(_DERIVED_VERSION_SETTING) == wanted:
        return False
    marks = ",".join("?" * len(_DEFAULT_DASHBOARD_KEYS))
    with db.db_cursor(commit=True) as cur:
        cur.execute("DELETE FROM archetype_field_stats")
        cur.execute(f"DELETE FROM dashboard_snapshots WHERE cache_key NOT IN ({marks})",
                    _DEFAULT_DASHBOARD_KEYS)
        cur.execute(
            "INSERT INTO settings(key, value) VALUES(?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (_DERIVED_VERSION_SETTING, wanted))
    # Card lift rows store an opponent share, so they follow the same base.
    from . import deck_choices as _dc
    _dc.invalidate()
    _logging.getLogger(__name__).info(
        "Derived field stats cleared for rules version %s", wanted)
    return True


def hint_scope_key(tournament_ids: Optional[list[int]]) -> str:
    """Key for archetype_card_hints: sorted id list, or 'current' when unscoped."""
    if not tournament_ids:
        return "current"
    return ",".join(str(i) for i in sorted(tournament_ids))


def hint_division_key(division: Optional[str]) -> str:
    return division or "all"


def read_card_hints(archetypes: list[str], division: Optional[str],
                    tournament_ids: Optional[list[int]]) -> dict:
    """One query: {archetype: (hint_or_None, card_category)} for stored rows."""
    if not archetypes:
        return {}
    try:
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT archetype, card_name, card_set, card_number, card_category "
                "FROM archetype_card_hints WHERE division = ? AND scope_key = ?",
                (hint_division_key(division), hint_scope_key(tournament_ids)),
            )
            rows = cur.fetchall()
    except _sqlite3.Error:
        _logging.getLogger(__name__).exception("Could not read archetype card hints")
        return {}
    out = {}
    for r in rows:
        hint = None
        if r["card_name"]:
            hint = {"card_name": r["card_name"], "card_set": r["card_set"],
                    "card_number": r["card_number"]}
        out[r["archetype"]] = (hint, r["card_category"])
    return out


def _card_hint_rows(division: Optional[str],
                    tournament_ids: Optional[list[int]]) -> dict:
    """Per-archetype Pokemon card counts for one scope, computed once.

    The grouped query is the slow part of a cold Decks list (seconds on a
    fresh instance). The result is cached with the other analytics results and
    single-flighted, so one request per scope pays and the rest reuse it until
    a scrape invalidates the cache.
    """
    _key = _ck("card_hint_rows", division, tournament_ids)
    _val, _hit = _cget(_key)
    if _hit:
        return _val  # type: ignore[return-value]
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_leader, _sf_evt, _val = _sf_follow(_key, _sf_evt)
        if not _sf_leader:
            return _val  # type: ignore[return-value]
    try:
        flt_sql, flt_args = _player_filter(division, tournament_ids)
        with db.db_cursor() as cur:
            cur.execute(
                f"""
                SELECT p.deck_archetype AS arch, d.card_name, d.set_code, d.card_number,
                       COUNT(DISTINCT d.player_id) AS list_count,
                       SUM(d.quantity) AS total_copies
                FROM decklists d
                JOIN players p ON d.player_id = p.id
                WHERE d.card_type = 'Pokemon' AND d.set_code IS NOT NULL
                  {flt_sql}
                GROUP BY p.deck_archetype, d.card_name, d.set_code, d.card_number
                """,
                tuple(flt_args),
            )
            rows = cur.fetchall()
        by_arch: dict[str, list] = {}
        for r in rows:
            by_arch.setdefault(r["arch"], []).append(
                (r["card_name"], r["set_code"], r["card_number"],
                 r["list_count"], r["total_copies"] or 0))
        _cput(_key, by_arch)
        return by_arch
    finally:
        _sf_release(_key, _sf_evt)


_ASCII_FOLD = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def _fold(text: Optional[str]) -> str:
    """Upper and lower case as LIKE and NOCASE see them: A to Z only."""
    return (text or "").translate(_ASCII_FOLD)


def _global_headline_cards(leads: list[str]) -> dict:
    """{lead: hint} from every list of every event, one query for all *leads*.

    For decks whose own players sent no list: the card of that name most lists hold."""
    leads = sorted({_fold(n) for n in leads if n})
    found: dict = {}
    for i in range(0, len(leads), 100):   # below SQLite's depth limit for OR
        part = leads[i:i + 100]
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT card_name, set_code, card_number, COUNT(DISTINCT player_id) AS list_count "
                "FROM decklists WHERE card_type = 'Pokemon' AND set_code IS NOT NULL "
                f"AND ({' OR '.join(['card_name LIKE ?'] * len(part))}) "
                "GROUP BY card_name, set_code, card_number",
                tuple(f"%{lead}%" for lead in part))
            rows = [(r["list_count"], r["card_name"], r["set_code"], r["card_number"])
                    for r in cur.fetchall()]
        rows.sort(key=lambda r: (-r[0], r[1], r[2], r[3] or ""))
        for lead in part:
            for _n, name, st, num in rows:
                if lead in _fold(name):
                    found[lead] = {"card_name": name, "card_set": st, "card_number": num}
                    break
    return found


def _namesake(label: str) -> str:
    """The Pokémon a deck is called after: 'Mew Box' is Mew's deck, so Mew stands on its picture."""
    lead = label.split(" / ")[0].strip()
    return re.sub(r"\s+Box$", "", lead) if lead != "Basic Box" else lead


def _shorter_namesakes(lead: str) -> list[str]:
    """'Seaking Festival Lead' -> ['Seaking Festival', 'Seaking']: a version's name is the
    Pokémon's and a partner's, so no card carries it whole. Words that name nobody stay out."""
    words = lead.split()
    cuts = [" ".join(words[:n]) for n in range(len(words) - 1, 0, -1)]
    return [c for c in cuts if c.lower() not in ("mega", "basic", "team") and not c.endswith(("'s", "’s"))]


def headline_cards(labels: list[str], division: Optional[str] = None,
                   tournament_ids: Optional[list[int]] = None) -> dict:
    """{label: hint or None}: _headline_card_for_archetype for many decks at once.

    The same rules and the same result, from one grouped query instead of one to
    four per deck (test_deck_art.py compares the two). A second query runs only
    when some deck has no list of its own.
    """
    if not labels:
        return {}
    scope = (division, tuple(sorted(tournament_ids)) if tournament_ids else None)
    out: dict = {}
    with _headline_card_lock:
        for label in labels:
            if (label, *scope) in _headline_card_cache:
                out[label] = _headline_card_cache[(label, *scope)]
    with _cache_lock:
        generation = _cache_generation
    todo = [n for n in dict.fromkeys(labels) if n not in out]
    by_arch = _card_hint_rows(division, tournament_ids) if todo else {}

    def pick(pool, by_lists):
        """Most lists (or copies), then the other count, then the name. What is
        still equal comes in the order in which SQLite takes the groups of the
        query per deck: name and set from Z to A, number from the lowest."""
        first, second = (0, 1) if by_lists else (1, 0)
        pool = sorted(pool, key=lambda kv: kv[0][2] or "")
        pool.sort(key=lambda kv: (kv[0][0], kv[0][1]), reverse=True)
        return min(pool, key=lambda kv: (-kv[1][first], -kv[1][second], _fold(kv[0][0])))[0]

    alone, no_list = [], []
    for label in todo:
        lead = _fold(_namesake(label))
        if not label or "%" in lead or "_" in lead:   # signs with a meaning in LIKE
            alone.append(label)
            continue
        merged: dict[tuple, list] = {}
        for raw in _archetypes_for_label(label):
            for name, st, num, lc, tc in by_arch.get(raw, ()):
                m = merged.setdefault((name, st, num), [0, 0])
                m[0] += lc
                m[1] += tc
        cands = list(merged.items())
        named = [c for c in cands if _fold(c[0][0]).startswith(lead)]
        named = named or [c for c in cands if lead in _fold(c[0][0])]
        for short in [] if named else _shorter_namesakes(_namesake(label)):
            named = [c for c in cands if _fold(short) in _fold(c[0][0])]   # 'Mega Lucario ex' too
            if named:
                break
        if not cands:
            no_list.append(label)
            continue
        best = pick(named, True) if named else pick(cands, False)
        out[label] = {"card_name": best[0], "card_set": best[1], "card_number": best[2]}
    if no_list:
        leads = {n: _namesake(n) for n in no_list if n not in ("Unknown", "Other")}
        held = _global_headline_cards(list(leads.values()))
        for label in no_list:
            lead = leads.get(label)
            out[label] = (held.get(_fold(lead)) or _name_only_hint(lead)) if lead else None
    for label in alone:
        out[label] = _headline_card_for_archetype(label, division, tournament_ids)
    with _cache_lock:
        current = generation == _cache_generation
    if current:   # else a scrape came between: these rows may be from before it
        with _headline_card_lock:
            for label in todo:
                _headline_card_cache.setdefault((label, *scope), out[label])
    return out


def compute_card_hints_bulk(labels: list[str], division: Optional[str],
                            tournament_ids: Optional[list[int]]) -> dict:
    """{label: (hint_or_None, card_category)} for many decks, see headline_cards.

    Only a deck without a card (rare) asks for its category on its own."""
    hints = headline_cards(labels, division, tournament_ids)
    return {n: (hints[n], None if hints[n] is not None
                else _card_category_for_archetype(n, tournament_ids, division))
            for n in labels}


def card_hints_for(names: list[str], division: Optional[str],
                   tournament_ids: Optional[list[int]]) -> dict:
    """{name: (hint, category)}: stored rows first, one grouped query for the rest.

    Above the cold-query RSS limit the grouped query is skipped and the names
    without a stored row come back empty."""
    if not names:
        return {}
    out = {n: h for n, h in read_card_hints(names, division, tournament_ids).items()
           if n in set(names)}
    missing = [n for n in names if n not in out]
    if missing and (_proc_rss_mb() or 0) <= COLD_QUERY_RSS_LIMIT_MB:
        out.update(compute_card_hints_bulk(missing, division, tournament_ids))
    return {n: out.get(n) or (None, None) for n in names}


def warm_card_hints(scope_key: str = "current", deadline: Optional[float] = None,
                    logger=None) -> int:
    """Store headline-card hints for every archetype in all four divisions.

    *deadline* is a time.monotonic() value; when it passes, the archetypes left
    are logged and the function returns without blocking startup.
    Returns the number of rows written.
    """
    from . import card_image
    _log = logger or _logging.getLogger(__name__)
    tids = None if scope_key == "current" else [int(x) for x in scope_key.split(",") if x]
    written = 0
    for division in (None, "masters", "seniors", "juniors"):
        stats = archetype_stats(division=division, merge_families=True,
                                tournament_ids=tids)
        names = [r["archetype"] for r in stats]
        if deadline is not None and _time.monotonic() > deadline:
            _log.info("Card hint warmup out of budget (%s): %d archetypes left",
                      hint_division_key(division), len(names))
            return written
        computed = compute_card_hints_bulk(names, division, tids)
        for arch in names:
            hint, category = computed[arch]
            url = card_image.resolve_hint(hint, cache_only=True) if hint else None
            with db.db_cursor(commit=True) as cur:
                cur.execute(
                    "INSERT OR REPLACE INTO archetype_card_hints "
                    "(archetype, division, scope_key, card_name, card_set, card_number, "
                    "card_category, card_image_url, computed_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (arch, hint_division_key(division), scope_key,
                     hint["card_name"] if hint else None,
                     hint["card_set"] if hint else None,
                     hint["card_number"] if hint else None,
                     category, url,
                     _time.strftime("%Y-%m-%dT%H:%M:%SZ", _time.gmtime())),
                )
            written += 1
    return written


# ---------------------------------------------------------------------------
# Release 2: per-deck field statistics (usage, win rate, cut index, trend)
# ---------------------------------------------------------------------------
_CUT_RANK = 32  # top cut stand-in: final_standing BETWEEN 1 AND 32
_FIELD_DIVISIONS = ("all", "masters", "seniors", "juniors")
_FIELD_SCOPES = ("current", "last6w")
LAST_WEEKS_DAYS = 42


def last6w_tournament_ids() -> list[int]:
    """Current-meta tournaments dated within 42 days of the newest one."""
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT id, date FROM tournaments WHERE is_meta_current = 1 "
            "AND scrape_status IN ('ok', 'success') AND date IS NOT NULL"
        )
        rows = [(r["id"], r["date"]) for r in cur.fetchall()]
    if not rows:
        return []
    newest = max(d for _, d in rows)
    try:
        cutoff = (_datetime.date.fromisoformat(newest[:10])
                  - _datetime.timedelta(days=LAST_WEEKS_DAYS)).isoformat()
    except ValueError:
        return [i for i, _ in rows]
    return sorted(i for i, d in rows if d[:10] >= cutoff)


def field_scope_key(tournament_ids: Optional[list[int]],
                    scope: Optional[str] = None) -> str:
    if scope == "last6w":
        return "last6w"
    if not tournament_ids:
        return "current"
    return ",".join(str(i) for i in sorted(tournament_ids))


def cut_band(cut_index: Optional[float], cut_slots: int) -> Optional[str]:
    """S/A/B/C/D band; capped at A under 30 cut slots, None (thin) under 15."""
    if cut_index is None or cut_slots < 15:
        return None
    if cut_index >= 1.50:
        band = "S"
    elif cut_index >= 1.15:
        band = "A"
    elif cut_index >= 0.80:
        band = "B"
    elif cut_index >= 0.40:
        band = "C"
    else:
        band = "D"
    if cut_slots < 30 and band == "S":
        band = "A"
    return band


TREND_EVENTS = 3  # the shared trend window: newest dated events with lists


def _is_unknown(archetype: Optional[str]) -> bool:
    return (archetype or "").strip().lower() in ("", "unknown", "n/a")


def _unknown_sql(alias: str = "p") -> str:
    """SQL twin of _is_unknown."""
    col = f"{alias}.deck_archetype"
    return f"({col} IS NULL OR LOWER(TRIM({col})) IN ('', 'unknown', 'n/a'))"


def _event_base(division: Optional[str], tournament_ids: Optional[list[int]]) -> dict:
    """Which events shares, the cut index and trends are measured on.

    An event counts for a division once at least FIELD_NAMED_MIN_SHARE of its
    players have a named deck. The others are left out of every share and are
    reported as missing. Everything that states a share reads this one answer.
    Returns {"pairs": {(event, division)}, "recent": [event ids], "events",
    "players", "named", "missing": {event id: players}}.
    """
    return _single_flight(_ck("event_base", division, tournament_ids),
                          lambda: _event_base_uncached(division, tournament_ids))


def _event_base_uncached(division, tournament_ids) -> dict:
    flt_sql, flt_args = _player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT p.tournament_id AS tid, p.division AS div, COUNT(*) AS players,
                   SUM(CASE WHEN {_unknown_sql()} THEN 0 ELSE 1 END) AS named
            FROM players p WHERE 1=1 {flt_sql}
            GROUP BY p.tournament_id, p.division
            """, flt_args)
        rows = [(r["tid"], r["div"], r["players"] or 0, r["named"] or 0)
                for r in cur.fetchall()]
        ids = sorted({r[0] for r in rows})
        dates: dict[int, str] = {}
        if ids:
            marks = ",".join("?" * len(ids))
            cur.execute(f"SELECT id, date FROM tournaments WHERE id IN ({marks})", ids)
            dates = {r["id"]: r["date"] for r in cur.fetchall() if r["date"]}
    pairs = {(t, d) for t, d, n, named in rows
             if n and named >= n * _config.FIELD_NAMED_MIN_SHARE}
    sourced = {t for t, _ in pairs}
    missing: dict[int, int] = {}
    for t, d, n, _named in rows:
        if (t, d) not in pairs:
            missing[t] = missing.get(t, 0) + n
    return {
        "pairs": pairs,
        "recent": sorted((t for t in sourced if t in dates),
                         key=lambda t: (dates[t], t), reverse=True)[:TREND_EVENTS],
        "events": len(sourced),
        "players": sum(r[2] for r in rows),
        "named": sum(r[3] for r in rows if (r[0], r[1]) in pairs),
        "missing": missing,
    }


def field_coverage(division: Optional[str],
                   tournament_ids: Optional[list[int]]) -> dict:
    """What the shares leave out, for the line under the field numbers."""
    base = _event_base(division, tournament_ids)
    events = []
    ids = sorted(base["missing"])
    if ids:
        marks = ",".join("?" * len(ids))
        with db.db_cursor() as cur:
            cur.execute(f"SELECT id, name, location, date FROM tournaments "
                        f"WHERE id IN ({marks})", ids)
            info = {r["id"]: dict(r) for r in cur.fetchall()}
            flt_sql, flt_args = _player_filter(division, ids)
            cur.execute(
                f"SELECT p.tournament_id AS tid, SUM(CASE WHEN {_unknown_sql()} "
                f"AND p.decklist_url IS NULL THEN 0 ELSE 1 END) AS published "
                f"FROM players p WHERE 1=1 {flt_sql} GROUP BY p.tournament_id",
                flt_args)
            published = {r["tid"]: r["published"] or 0 for r in cur.fetchall()}
        for tid in sorted(ids, key=lambda t: ((info.get(t) or {}).get("date") or "", t),
                          reverse=True):
            t = info.get(tid) or {}
            events.append({
                "id": tid, "name": t.get("name"),
                "city": (t.get("location") or "").split(",")[0].strip() or None,
                "date": t.get("date"),
                "players": base["missing"][tid],
                "status": "partial" if published.get(tid) else "not_published",
            })
    return {
        "players": base["players"], "named_players": base["named"],
        "missing_players": base["players"] - base["named"],
        "missing_events": events,
    }


NO_EARLIER_EVENTS = "No earlier events to compare with."


def trend_block(f: Optional[dict]) -> dict:
    """The one trend, from a field stats row: the last events against the earlier
    ones of the same scope. The last events never count on both sides.

    `baseline_share` is the share in the earlier events; a deck absent from one
    side counts as 0 there. The direction follows the delta that is printed.
    Without earlier events there is no trend: direction "none" and a note.
    """
    from .deck_signals import trend_direction
    f = f or {}
    recent, recent_total = f.get("recent_players") or 0, f.get("recent_total") or 0
    events = f.get("recent_events") or 0
    if not recent_total:
        return {"direction": "flat", "recent_share": None, "baseline_share": None,
                "delta": None, "recent_events": events, "earlier_events": 0}
    now = round(recent * 100.0 / recent_total, 2)
    earlier = (f.get("players") or 0) - recent
    earlier_total = (f.get("total_players") or 0) - recent_total
    earlier_events = max(0, (f.get("events") or 0) - events)
    if earlier_total <= 0 or not earlier_events:
        return {"direction": "none", "recent_share": now, "baseline_share": None,
                "delta": None, "recent_events": events, "earlier_events": 0,
                "note": NO_EARLIER_EVENTS}
    base = round(earlier * 100.0 / earlier_total, 2)
    return {"direction": trend_direction(recent, recent_total, earlier, earlier_total),
            "recent_share": now, "baseline_share": base, "delta": round(now - base, 1),
            "recent_events": events, "earlier_events": earlier_events}


# --- real day rounds ---
_DAY1_MISSED_SHARE = 0.10


def _day1_last_rounds(tournament_ids: Optional[list[int]]) -> dict:
    """{(event, division): last Day 1 round}.

    Day 2 rounds hold only players who made Day 2, so Day 1 ends with the last
    round where more than 10% of the pairings include somebody who missed it.
    The cut-off allows a few wrong Day 2 marks. With no Day 2 yet, every round
    is a Day 1 round.
    """
    return _single_flight(_ck("day1_last_rounds", tournament_ids),
                          lambda: _day1_last_rounds_uncached(tournament_ids))


def _day1_last_rounds_uncached(tournament_ids) -> dict:
    scope_sql, scope_args = db.tournament_scope_sql(tournament_ids, "r.tournament_id")
    out: dict = {}
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT r.tournament_id AS tid, p1.division AS div, r.round_number AS rnd,
                   COUNT(*) AS n,
                   SUM(CASE WHEN COALESCE(p1.day2_flag, 0) = 1
                             AND COALESCE(p2.day2_flag, 0) = 1
                            THEN 0 ELSE 1 END) AS missed
            FROM rounds r
            JOIN players p1 ON r.player1_id = p1.id
            JOIN players p2 ON r.player2_id = p2.id
            WHERE {scope_sql}
            GROUP BY r.tournament_id, p1.division, r.round_number
            """, tuple(scope_args))
        for r in cur.fetchall():
            key = (r["tid"], r["div"])
            last = out.setdefault(key, 0)
            if (r["missed"] or 0) > (r["n"] or 0) * _DAY1_MISSED_SHARE:
                out[key] = max(last, r["rnd"] or 0)
    return out


def _day_rounds_sql(day: int, tournament_ids: Optional[list[int]],
                    division: Optional[str]) -> tuple[str, list]:
    """Condition on rounds r (seat p1) that keeps the rounds played that day."""
    div = (division or "all").lower()
    op = ">" if day == 2 else "<="
    parts, args = [], []
    for (tid, d), last in sorted(_day1_last_rounds(tournament_ids).items(),
                                 key=lambda kv: (kv[0][0], kv[0][1] or "")):
        if d is None or (div != "all" and d != div):
            continue
        parts.append(f"(r.tournament_id = ? AND p1.division = ? AND r.round_number {op} ?)")
        args += [tid, d, last]
    return ("(" + " OR ".join(parts) + ")" if parts else "(1 = 0)"), args


def _day_records(division: Optional[str], tournament_ids: Optional[list[int]],
                 day: int) -> dict:
    """{(archetype, event, division): [wins, losses, ties]} from that day's rounds.

    Both seats count, so the whole field is always at 50%. Byes have no
    opponent and are left out. An event without saved rounds uses its published
    day stats."""
    day_sql, day_args = _day_rounds_sql(day, tournament_ids, division)
    scope_sql, scope_args = db.tournament_scope_sql(tournament_ids, "r.tournament_id")
    slot = {"win": 0, "loss": 1, "tie": 2}
    out: dict = {}
    with db.db_cursor() as cur:
        for me, flip in (("p1", False), ("p2", True)):
            cur.execute(
                f"""
                SELECT {me}.deck_archetype AS arch, r.tournament_id AS tid,
                       p1.division AS div, r.result AS result, COUNT(*) AS n
                FROM rounds r
                JOIN players p1 ON r.player1_id = p1.id
                JOIN players p2 ON r.player2_id = p2.id
                WHERE r.result IN ('win', 'loss', 'tie') AND {scope_sql} AND {day_sql}
                GROUP BY {me}.deck_archetype, r.tournament_id, p1.division, r.result
                """, tuple(scope_args) + tuple(day_args))
            for r in cur.fetchall():
                i = slot[r["result"]]
                if flip and i < 2:
                    i = 1 - i
                out.setdefault((r["arch"], r["tid"], r["div"]), [0, 0, 0])[i] += r["n"]
        with_rounds = set(_day1_last_rounds(tournament_ids))
        ads_sql, ads_args = db.tournament_scope_sql(tournament_ids, "ads.tournament_id")
        pre = "d2" if day == 2 else "d1"
        div = (division or "all").lower()
        cur.execute(
            f"SELECT ads.archetype AS arch, ads.tournament_id AS tid, ads.division AS div, "
            f"ads.{pre}_wins AS w, ads.{pre}_losses AS l, ads.{pre}_ties AS t "
            f"FROM archetype_day_stats ads WHERE {ads_sql}", tuple(ads_args))
        for r in cur.fetchall():
            if (r["tid"], r["div"]) in with_rounds or (div != "all" and r["div"] != div):
                continue
            rec = out.setdefault((r["arch"], r["tid"], r["div"]), [0, 0, 0])
            rec[0] += r["w"] or 0
            rec[1] += r["l"] or 0
            rec[2] += r["t"] or 0
    return out


def _field_rows_for(division: Optional[str], tournament_ids: Optional[list[int]],
                    merge: str, day2_only: bool) -> list[dict]:
    """One pass over players: per (archetype, event) sums, then fold.

    Named decks from events with lists only, so shares add up to 100 and every
    deck is compared with the same field. Unknown has no row here."""
    base = _event_base(division, tournament_ids)
    flt_sql, flt_args = _player_filter(division, tournament_ids,
                                       day=2 if day2_only else None)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT p.deck_archetype AS arch, p.tournament_id AS tid, p.division AS div,
                   COUNT(*) AS players,
                   SUM(p.record_wins) AS wins, SUM(p.record_losses) AS losses,
                   SUM(p.record_ties) AS ties, SUM(p.day2_flag) AS day2,
                   SUM(CASE WHEN p.final_standing BETWEEN 1 AND {_CUT_RANK}
                            THEN 1 ELSE 0 END) AS cut
            FROM players p
            WHERE 1=1 {flt_sql}
            GROUP BY p.deck_archetype, p.tournament_id, p.division
            """,
            flt_args,
        )
        grouped = [r for r in cur.fetchall()
                   if (r["tid"], r["div"]) in base["pairs"] and not _is_unknown(r["arch"])]
    recent = set(base["recent"])
    decks: dict[str, dict] = {}
    for r in grouped:
        label = _family_of(r["arch"]) if merge == "family" else r["arch"]
        n = r["players"] or 0
        d = decks.setdefault(label, {
            "players": 0, "wins": 0, "losses": 0, "ties": 0, "day2": 0,
            "cut": 0, "recent": 0, "cut_ev": set()})
        d["players"] += n
        d["wins"] += r["wins"] or 0
        d["losses"] += r["losses"] or 0
        d["ties"] += r["ties"] or 0
        d["day2"] += r["day2"] or 0
        d["cut"] += r["cut"] or 0
        if r["tid"] in recent:
            d["recent"] += n
        if r["cut"]:
            d["cut_ev"].add(r["tid"])
    total_players = sum(d["players"] for d in decks.values())
    total_cut = sum(d["cut"] for d in decks.values())
    rec_total = sum(d["recent"] for d in decks.values())
    now = _time.strftime("%Y-%m-%dT%H:%M:%SZ", _time.gmtime())
    out = []
    for label, d in decks.items():
        games = d["wins"] + d["losses"] + d["ties"]
        usage = d["players"] * 100.0 / total_players if total_players else 0.0
        cut_share = d["cut"] * 100.0 / total_cut if total_cut else 0.0
        cut_index = (round(cut_share / usage, 2)
                     if usage > 0 and d["cut"] > 0 else None)
        row = {
            "archetype": label,
            "players": d["players"], "games": games,
            "wins": d["wins"], "losses": d["losses"], "ties": d["ties"],
            "usage_share": round(usage, 2),
            "win_rate": rate1(d["wins"], d["losses"], d["ties"]) or 0.0,
            "day2_rate": round1(d["day2"] * 100.0 / d["players"])
            if d["players"] else 0.0,
            "cut_slots": d["cut"], "cut_events": len(d["cut_ev"]),
            "cut_share": round(cut_share, 2), "cut_index": cut_index,
            "cut_band": cut_band(cut_index, d["cut"]),
            "recent_players": d["recent"], "recent_total": rec_total,
            "recent_events": len(recent),
            "events": base["events"], "total_players": total_players,
            "total_cut_slots": total_cut, "computed_at": now,
        }
        trend = trend_block(row)
        row.update(recent_share=trend["recent_share"], trend=trend["direction"])
        out.append(row)
    out.sort(key=lambda r: -r["players"])
    return out


_FIELD_COLS = (
    "archetype", "players", "games", "wins", "losses", "ties", "usage_share",
    "win_rate", "day2_rate", "cut_slots", "cut_events", "cut_share",
    "cut_index", "cut_band", "recent_share", "recent_events", "trend",
    "events", "total_players", "total_cut_slots", "computed_at",
    "recent_players", "recent_total",
)


def compute_field_stats(division: Optional[str], tournament_ids: Optional[list[int]],
                        merge: str = "family", scope_key: Optional[str] = None,
                        scope: Optional[str] = None) -> dict[str, list[dict]]:
    """Compute and store the normal and ':d2' rows for one division/scope/merge.

    Returns {"division": rows, "division:d2": rows}.
    """
    merge = "variant" if merge == "variant" else "family"
    div = (division or "all").lower()
    key = scope_key or field_scope_key(tournament_ids, scope)
    result: dict[str, list[dict]] = {}
    for label, d2 in ((div, False), (f"{div}:d2", True)):
        rows = _field_rows_for(None if div == "all" else div, tournament_ids,
                               merge, d2)
        result[label] = rows
        marks = ",".join("?" * (len(_FIELD_COLS) + 3))
        with db.db_cursor(commit=True) as cur:
            cur.execute(
                "DELETE FROM archetype_field_stats "
                "WHERE division = ? AND scope_key = ? AND merge = ?",
                (label, key, merge))
            cur.executemany(
                "INSERT INTO archetype_field_stats "
                f"(division, scope_key, merge, {', '.join(_FIELD_COLS)}) "
                f"VALUES ({marks})",
                [(label, key, merge) + tuple(r[c] for c in _FIELD_COLS)
                 for r in rows])
    return result


def read_field_stats(division: Optional[str], tournament_ids: Optional[list[int]],
                     merge: str = "family", day2: bool = False,
                     scope: Optional[str] = None) -> list[dict]:
    """Rows from archetype_field_stats; computes and stores once if missing."""
    merge = "variant" if merge == "variant" else "family"
    div = (division or "all").lower()
    label = f"{div}:d2" if day2 else div
    key = field_scope_key(tournament_ids, scope)
    sql = ("SELECT " + ", ".join(_FIELD_COLS) + " FROM archetype_field_stats "
           "WHERE division = ? AND scope_key = ? AND merge = ? "
           "ORDER BY players DESC, archetype")
    with db.db_cursor() as cur:
        cur.execute(sql, (label, key, merge))
        rows = [dict(r) for r in cur.fetchall()]
    # A row without `recent_total` was written by an older version, for example
    # after a rollback. Its trend follows another rule, so the scope is redone.
    if rows and all(r["recent_total"] is not None for r in rows):
        return rows
    # An empty scope legitimately has no rows; computing it is cheap and bounded.
    ids = tournament_ids
    if scope == "last6w" and ids is None:
        ids = last6w_tournament_ids()
    computed = compute_field_stats(division, ids, merge, scope_key=key)
    return computed.get(label, [])


def field_summary(division: Optional[str], tournament_ids: Optional[list[int]],
                  merge: str = "family", scope: Optional[str] = None,
                  day: Optional[int] = None) -> dict:
    """What the numbers are measured on. With `day`, two keys are added: `day`
    and `day_players`, the named players who played that day."""
    rows = read_field_stats(division, tournament_ids, merge, scope=scope)
    first = rows[0] if rows else {}
    events = int(first.get("events") or 0)
    label = "Last 6 weeks" if scope == "last6w" else (
        "Current meta" if not tournament_ids else f"{len(tournament_ids)} selected events")
    extra = {}
    if day in (1, 2):  # everybody plays Day 1
        that_day = rows if day == 1 else read_field_stats(
            division, tournament_ids, merge, day2=True, scope=scope)
        extra = {"day": day, "day_players": int(
            that_day[0].get("total_players") or 0) if that_day else 0}
    return {
        **extra,
        "events": events,
        "total_players": int(first.get("total_players") or 0),
        "total_cut_slots": int(first.get("total_cut_slots") or 0),
        "cut_rule": f"top {_CUT_RANK}",
        "scope_label": label,
        "thin": events < 3,
        "coverage": field_coverage(
            division, last6w_tournament_ids()
            if scope == "last6w" and tournament_ids is None else tournament_ids),
    }


def _field_stats_stored(division: str, scope_key: str, merge: str) -> bool:
    with db.db_cursor() as cur:
        cur.execute("SELECT 1 FROM archetype_field_stats WHERE division = ? "
                    "AND scope_key = ? AND merge = ? AND recent_total IS NOT NULL LIMIT 1",
                    (division, scope_key, merge))
        return cur.fetchone() is not None


def warm_field_stats(deadline: Optional[float] = None, logger=None,
                     scopes: tuple = _FIELD_SCOPES, only_missing: bool = False,
                     stop=None) -> int:
    """Refresh the field stats table for current and last6w, all divisions.

    `only_missing` skips stored combinations: rows change only with a scrape,
    which clears the table. `stop()` ends the run early, for the RSS gate."""
    _log = logger or _logging.getLogger(__name__)
    written = 0
    for scope in scopes:
        ids = None if scope == "current" else last6w_tournament_ids()
        for division in _FIELD_DIVISIONS:
            for merge in ("family", "variant"):
                if deadline is not None and _time.monotonic() > deadline:
                    _log.info("Field stats warmup out of budget at %s/%s/%s",
                              scope, division, merge)
                    return written
                if stop is not None and stop():
                    return written
                if only_missing and _field_stats_stored(division, scope, merge):
                    continue
                res = compute_field_stats(None if division == "all" else division,
                                          ids, merge, scope_key=scope)
                written += sum(len(v) for v in res.values())
    return written


def invalidate_field_stats() -> None:
    """Drop derived rows so stale scopes recompute (explicit picks included)."""
    try:
        with db.db_cursor(commit=True) as cur:
            cur.execute("DELETE FROM archetype_field_stats")
    except _sqlite3.Error as exc:
        if "no such table" not in str(exc):
            _logging.getLogger(__name__).exception("Could not clear field stats")


def field_stats_by_archetype(division: Optional[str],
                             tournament_ids: Optional[list[int]],
                             merge: str = "family",
                             scope: Optional[str] = None,
                             day: Optional[int] = None) -> dict[str, dict]:
    """Stored rows by deck; `day` = 2 reads the Day 2 field. Day 1 is everybody."""
    return {r["archetype"]: r
            for r in read_field_stats(division, tournament_ids, merge,
                                      day2=day == 2, scope=scope)}


def attach_field_keys(stats: list[dict], division: Optional[str],
                      tournament_ids: Optional[list[int]], merge: str,
                      scope: Optional[str] = None, day: Optional[int] = None) -> list[dict]:
    """Add cut_*, trend and field rate keys to archetype_stats rows in place, as
    the card fields are. Unknown keeps the keys and gets no letter or trend.
    On Day 2 the cut index and trend are measured on the Day 2 field, like the
    shares beside them."""
    by_arch = field_stats_by_archetype(division, tournament_ids, merge, scope, day)
    rates = field_rates(division, tournament_ids, merge == "family", day)
    for row in stats:
        f = by_arch.get(row["archetype"]) or {}
        row["cut_slots"] = f.get("cut_slots")
        row["cut_events"] = f.get("cut_events")
        row["cut_share"] = f.get("cut_share")
        row["cut_index"] = f.get("cut_index")
        row["cut_band"] = f.get("cut_band")
        row["trend"] = trend_block(f)
        rate, coverage = rates.get(row["archetype"]) or (None, 0.0)
        row["field_rate"] = rate
        row["field_coverage"] = coverage
    # The small decks the dashboard's Off meta watch would accept: same proof.
    proven = [r for r in stats if not _is_unnamed(r["archetype"])
              and (r.get("player_count") or 0) >= _CARD_MIN_PLAYERS
              and (r.get("games") or 0) >= _CARD_MIN_GAMES]
    small = {r["archetype"] for r in _off_meta_pool(proven, division, tournament_ids, merge, scope, day)}
    for row in stats:
        row["off_meta"] = row["archetype"] in small
    return stats


def field_rates(division: Optional[str], tournament_ids: Optional[list[int]],
                merge_families: bool = True, day: Optional[int] = None) -> dict:
    """{deck: [field rate, coverage]} from the matrix's own family results.

    Above the cold-query RSS limit only a held or saved matrix is read."""
    key = _ck("matchup_matrix", division, 5, 12, merge_families, tournament_ids, day)
    val, hit = _cget(key)
    if not hit and (_proc_rss_mb() or 0) > COLD_QUERY_RSS_LIMIT_MB:
        if not _load_dashboard_snapshot(key):
            return {}
        val, hit = _cget(key)
        if not hit:
            return {}
    if not hit and getattr(_thread_mode, "warm_start", None) is None:
        before = getattr(_thread_mode, "serve_key", None)
        if serve_older_result(key):
            val, hit = _cget(key)
        _thread_mode.serve_key = before
    if not hit:
        val = matchup_matrix(division=division, merge_families=merge_families,
                             tournament_ids=tournament_ids, day=day)
    return val.get("field_rates") or {}


# Fewest players and games before a win rate can put a deck on a card.
_CARD_MIN_PLAYERS = 30
_CARD_MIN_GAMES = 100
_BEST_RATE_MIN_GAMES = 500  # "best" names one winner, so it needs far more
_CARDS_MIN = 3  # repeats fold into one card only while this many cards remain


def fold_repeat_cards(cards: list[dict]) -> list[dict]:
    """A deck that wins a second rule keeps one card.

    The later fact joins the first card's support, so the winner stays the true
    winner, while at least _CARDS_MIN cards remain."""
    out: list[dict] = []
    first: dict[str, dict] = {}
    left = len(cards)
    for c in cards:
        home = first.get(c["archetype"])
        if home is not None and left > _CARDS_MIN:
            home["support"].append({"label": c["label"], "value": c["value_text"]})
            left -= 1
            continue
        first.setdefault(c["archetype"], c)
        out.append(c)
    return out


def _card_rows_for_day(division, tournament_ids, merge, scope, day) -> list[dict]:
    """Field rows whose shares and records are that day's.

    Reads the cached /api/meta?day= rows, so a card and the list under it can
    never disagree."""
    field = field_stats_by_archetype(division, tournament_ids, merge, scope, day)
    rows = []
    for r in archetype_stats(division=division, merge_families=merge == "family",
                             tournament_ids=tournament_ids, day=day):
        if r["is_unknown"]:
            continue
        f = field.get(r["archetype"]) or {}
        rows.append({
            **f, "trend_block": trend_block(f),
            "archetype": r["archetype"], "players": r["player_count"],
            "usage_share": r["usage_share"], "win_rate": r["win_rate"],
            "games": r["games"], "day2_rate": round1(r["day2_conversion"]),
        })
    return rows


_OFF_META_SHARE = 2.0  # percent of the field: above it a deck is no surprise
_OFF_META_PILOTS = 3


def _top_cut_facts(division, tournament_ids, merge, day) -> dict:
    """{deck: {"slots", "expected", "draws", "pilots"}} for the top cut.

    `expected` adds up, event by event, the slots times the deck's share of that
    event and division. One overall share would favour decks played at small
    events, where top 32 is half the field. A pilot is a name and a country, so
    one player with three results counts once."""
    base = _event_base(division, tournament_ids)
    flt_sql, flt_args = _player_filter(division, tournament_ids, day=2 if day == 2 else None)

    def label(arch):
        return _family_of(arch) if merge == "family" else arch
    size: dict = {}
    slots: dict = {}
    played: dict = {}
    out: dict = {}
    with db.db_cursor() as cur:
        cur.execute(
            f"SELECT p.deck_archetype AS arch, p.tournament_id AS tid, p.division AS div, "
            f"COUNT(*) AS n FROM players p WHERE 1=1 {flt_sql} "
            f"GROUP BY p.deck_archetype, p.tournament_id, p.division", flt_args)
        for r in cur.fetchall():
            at = (r["tid"], r["div"])
            if at not in base["pairs"] or _is_unknown(r["arch"]):
                continue
            size[at] = size.get(at, 0) + r["n"]
            here = played.setdefault(label(r["arch"]), {})
            here[at] = here.get(at, 0) + r["n"]
        cur.execute(
            f"SELECT p.deck_archetype AS arch, p.tournament_id AS tid, p.division AS div, "
            f"p.name AS name, p.country AS country FROM players p "
            f"WHERE p.final_standing BETWEEN 1 AND {_CUT_RANK} {flt_sql}", flt_args)
        for r in cur.fetchall():
            at = (r["tid"], r["div"])
            if at not in base["pairs"] or _is_unknown(r["arch"]):
                continue
            slots[at] = slots.get(at, 0) + 1
            d = out.setdefault(label(r["arch"]), {"slots": 0, "people": {}})
            d["slots"] += 1
            d["people"].setdefault(db.fold_name(r["name"] or ""), set()).add(
                (r["country"] or "").strip().lower())
    draws = sum(slots.values())
    for deck, d in out.items():
        d["draws"] = draws
        d["expected"] = sum(slots.get(at, 0) * n / size[at] for at, n in played[deck].items())
        # A row without a country may be anybody of that name: never a new pilot.
        d["pilots"] = sum(max(1, len(c - {""})) for c in d.pop("people").values())
    return out


def _off_meta_pool(rows, division, tournament_ids, merge, scope, day) -> list[dict]:
    """Small decks that take more top cut slots than chance and their share allow.

    Every small deck is a try, so the bar rises with their number: with no small
    deck better than its share, the card shows up on 1 page in 20 at most."""
    from .chance import more_than_its_share
    small = [x for x in rows if 0 < (x.get("usage_share") or 0) < _OFF_META_SHARE]
    pool = [x for x in small if (x.get("cut_index") or 0) >= 1.15
            and (x.get("cut_slots") or 0) >= _OFF_META_PILOTS
            and (x.get("cut_events") or 0) >= 2]
    if not pool:
        return []
    ids = (last6w_tournament_ids() if scope == "last6w" and tournament_ids is None
           else tournament_ids)
    facts = _single_flight(_ck("top_cut_facts", division, ids, merge, day),
                           lambda: _top_cut_facts(division, ids, merge, day))
    out = []
    for x in pool:
        f = facts.get(x["archetype"])
        if f and f["pilots"] >= _OFF_META_PILOTS and more_than_its_share(
                f["slots"], f["draws"], f["expected"] / f["draws"], len(small)):
            out.append(x)
    return out


def signal_cards(division: Optional[str], tournament_ids: Optional[list[int]],
                 merge: str = "family", scope: Optional[str] = None,
                 day: Optional[int] = None) -> dict:
    """Rule cards for the dashboard, built from archetype_field_stats rows.

    Returns {"signal_cards": [...] or None, "disabled": [...]}. A rule with no
    qualifying deck is skipped, so the list holds 0 to 7 cards. With `day`,
    every card is that day's and the answer names the day; the Day 2 rate card
    is left out on Day 2, where every deck would read 100%."""
    if not _config.FEATURE_FLAGS.get("signal_cards", True):
        return {"signal_cards": None, "disabled": ["signal_cards"]}
    day = day if day in (1, 2) else None
    source = (_card_rows_for_day(division, tournament_ids, merge, scope, day) if day
              else read_field_stats(division, tournament_ids, merge, scope=scope))
    rows = [r for r in source if not _is_unnamed(r.get("archetype"))]

    trends = {r["archetype"]: r.get("trend_block") or trend_block(r) for r in rows}

    def delta(r):
        return trends[r["archetype"]]["delta"]

    def fmt_idx(r):
        return "n/a" if r.get("cut_index") is None else f"{r['cut_index']:.2f}x"

    def wr(r):
        return {"label": "Win rate", "value": f"{(r.get('win_rate') or 0):.1f}%"}

    # (rule, label, row, value_text, main_text, unit_text, support)
    picks: list[tuple] = []
    if rows:
        r = max(rows, key=lambda x: x.get("usage_share") or 0)
        share = f"{round1(r['usage_share']):.1f}%"
        picks.append((1, "Most played", r, share, share, "of the field",
                      [{"label": "Players", "value": str(r.get("players") or 0)}, wr(r),
                       {"label": "Cut index", "value": fmt_idx(r)}]))
    q = [x for x in rows if (x.get("cut_slots") or 0) >= 30 and x.get("cut_index") is not None]
    if q:
        r = max(q, key=lambda x: x["cut_index"])
        picks.append((2, "Best cut index, 30+ cuts", r, f"{r['cut_index']:.2f}x the field",
                      f"{r['cut_index']:.2f}x", f"its fair share of top {_CUT_RANK}",
                      [{"label": f"Top {_CUT_RANK} slots", "value": str(r["cut_slots"])},
                       {"label": "Share", "value": f"{round1(r['usage_share']):.1f}%"}, wr(r)]))
    for rule, label, sign, pool in (
            (3, "Rising", 1, [x for x in rows if trends[x["archetype"]]["direction"] == "up"]),
            (4, "Falling", -1, [x for x in rows if trends[x["archetype"]]["direction"] == "down"])):
        if not pool:
            continue
        r = max(pool, key=lambda x: sign * delta(x))
        move = ("\u25b2 +" if sign > 0 else "\u25bc \u2212") + f"{abs(delta(r)):.1f}"
        unit = f"pts in last {r['recent_events']} events"
        t = trends[r["archetype"]]
        picks.append((rule, label, r, f"{move} {unit}", move, unit,
                      [{"label": "Before", "value": f"{round1(t['baseline_share']):.1f}%"},
                       {"label": f"Last {r['recent_events']}",
                        "value": f"{round1(t['recent_share']):.1f}%"}, wr(r)]))
    proven = [x for x in rows if (x.get("players") or 0) >= _CARD_MIN_PLAYERS
              and (x.get("games") or 0) >= _CARD_MIN_GAMES]
    q = [x for x in proven if x["games"] >= _BEST_RATE_MIN_GAMES]
    if q:
        r = max(q, key=lambda x: x.get("win_rate") or 0)
        rate = f"{r['win_rate']:.1f}%"
        picks.append((5, "Best win rate", r, rate, rate, f"over {r['games']:,} games",
                      [{"label": "Games", "value": f"{r['games']:,}"},
                       {"label": "Share", "value": f"{round1(r['usage_share']):.1f}%"},
                       {"label": "Cut index", "value": fmt_idx(r)}]))
    q = _off_meta_pool(proven, division, tournament_ids, merge, scope, day)
    if q:
        r = max(q, key=lambda x: x["cut_index"])
        picks.append((6, "Off meta watch", r,
                      f"{round1(r['usage_share']):.1f}% of field, {r['cut_index']:.1f}x cut",
                      f"{r['cut_index']:.1f}x",
                      f"its fair share of top {_CUT_RANK}, {round1(r['usage_share']):.1f}% of the field",
                      [{"label": f"Top {_CUT_RANK} slots", "value": str(r["cut_slots"])},
                       {"label": "Events", "value": str(r["cut_events"])}, wr(r)]))
    q = [x for x in rows if (x.get("players") or 0) >= 100
         and x.get("day2_rate") is not None] if day != 2 else []
    if q:
        r = max(q, key=lambda x: x["day2_rate"])
        picks.append((7, "Makes Day 2", r, f"{r['day2_rate']:.0f}% make Day 2",
                      f"{r['day2_rate']:.0f}%", "make Day 2",
                      [{"label": "Players", "value": str(r["players"])},
                       {"label": "Share", "value": f"{round1(r['usage_share']):.1f}%"}, wr(r)]))
    hints = card_hints_for([p[2]["archetype"] for p in picks], division, tournament_ids)
    cards = []
    for rule, label, r, value_text, main_text, unit_text, sup in picks:
        hint = hints[r["archetype"]][0]
        cards.append({
            "rule": rule, "label": label, "archetype": r["archetype"],
            "display_name": deck_display_label(r["archetype"]),
            "value_text": value_text, "main_text": main_text, "unit_text": unit_text,
            "support": sup, "card_hint": hint,
            "card_image_url": _card_image.resolve_hint(hint, cache_only=True) if hint else None,
        })
    out = {"signal_cards": fold_repeat_cards(cards), "disabled": []}
    if day:
        out["day"] = day
    return out


_WARMUP_BUDGET_S = 90.0
_SNAPSHOT_BUDGET_S = 60.0  # saved deck answers; a later run does the rest
_HINT_REFRESH_S = 6 * 3600.0
_card_hints_warmed: Optional[tuple[int, float]] = None  # (cache generation, when)


def _warmup_tasks() -> list[tuple]:
    """(cache key, compute) for what the pages ask for, Masters first."""
    tasks = []
    for division in _WARM_DIVISIONS:
        stats, matrix, conversion, anti = _division_dashboard_keys(division)
        tasks += [
            (stats, lambda d=division: archetype_stats(division=d, merge_families=True)),
            (matrix, lambda d=division: matchup_matrix(division=d, merge_families=True)),
            (conversion, lambda d=division: archetype_conversion_stats(
                division=d, merge_families=True)),
            (anti, lambda d=division: anti_meta_stats(division=d)),
        ]
    return tasks


def _next_pages() -> list[tuple]:
    """(deck, division) of the pages people open from the dashboard."""
    pages = []
    for division, n in (("masters", 4), ("juniors", 1)):
        rows = archetype_stats(division=division, merge_families=True)
        pages += [(r["archetype"], division) for r in rows if not r["is_unknown"]][:n]
    return pages


def warm_deck_page(archetype: str, division: Optional[str]) -> None:
    """Fill what the deck route reads, in the order it reads it."""
    consensus_profile(archetype, division, None)
    deck_matchup_signals(archetype, division=division, tournament_ids=None)
    deck_family_signals(archetype, division=division, tournament_ids=None)
    featured_lists(archetype, division=division, tournament_ids=None)
    day2_delta(archetype, division=division, tournament_ids=None)
    deck_matchups(archetype, division, None)
    deck_verdict(archetype, division, None)
    deck_core(archetype, division=division, tournament_ids=None)
    players_for_archetype(archetype, division=None, tournament_ids=None)
    deck_round_projection(archetype, division=division, tournament_ids=None)


def warmup_cache(logger=None) -> None:
    """Warm the default family dashboard, not the combinatorial filter space.

    Runs every 8 minutes and entries live 9 to 11, so every entry that would
    not reach the next run is recomputed now; visitors keep reading the old one
    until the new one is stored. Results nobody holds come first, so a run that
    ends on its time budget never leaves a division empty to refresh another.
    Variants, day filters and individual tournaments are computed on demand.
    Stop between computations if either the time or the RSS budget is spent.

    Called at startup (2 s and 16 s delays) and after every successful scrape.
    Safe to call from any thread; all functions are individually cached.

    Args:
        logger: optional logger (e.g. scraper.log).  Falls back to this
                module's stdlib logger if None.
    """
    global _card_hints_warmed
    import logging as _logging
    _log = logger or _logging.getLogger(__name__)

    _warmup_start = _time.monotonic()
    _deadline = _warmup_start + _WARMUP_BUDGET_S

    def _over_budget() -> bool:
        rss = _proc_rss_mb()
        return (_time.monotonic() > _deadline
                or (rss is not None and rss > _WARMUP_RSS_LIMIT_MB))

    try:
        _thread_mode.warm_start = _warmup_start
        if not _over_budget():   # every page shows its pictures: half a second, first
            try:
                from . import deck_art as _da
                _t = _da.start()
                if _t is not None:
                    _t.join(_WARM_WAIT_S)
            except Exception:  # noqa: BLE001
                _log.exception("Deck pictures failed (non-fatal)")
        _field_on = _config.FEATURE_FLAGS.get("field_stats", True)
        tasks = _warmup_tasks()
        with _cache_lock:
            held = {k for k, _ in tasks if k in _cache_store
                    and k not in _stale_snapshot_deadlines}
        _done = 0
        for key, compute in sorted(tasks, key=lambda t: t[0] in held):
            if _over_budget():
                break
            compute()
            _done += 1
        if _field_on:
            try:
                warm_field_stats(deadline=_deadline, logger=_log, only_missing=True,
                                 stop=_over_budget)
            except Exception:  # noqa: BLE001
                _log.exception("Field stats warmup failed (non-fatal)")
        for name, division in ([] if _over_budget() else _next_pages()):
            if _over_budget():
                break
            try:
                warm_deck_page(name, division)
            except Exception:  # noqa: BLE001
                _log.exception("Deck page warmup failed (non-fatal): %s", name)
        # Stored headline cards change only with new lists.
        with _cache_lock:
            generation = _cache_generation
        due = (_card_hints_warmed is None or _card_hints_warmed[0] != generation
               or _time.monotonic() - _card_hints_warmed[1] > _HINT_REFRESH_S)
        if due and not _over_budget():
            warm_card_hints("current", deadline=_deadline, logger=_log)
            if not _over_budget():
                _card_hints_warmed = (generation, _time.monotonic())
        try:
            from . import deck_snapshots as _ds
            _until = _time.monotonic() + _SNAPSHOT_BUDGET_S
            _ds.warm(stop=lambda: _time.monotonic() > _until
                     or (_proc_rss_mb() or 0) > _WARMUP_RSS_LIMIT_MB, logger=_log)
        except Exception:  # noqa: BLE001
            _log.exception("Saved deck answers failed (non-fatal)")
        try:
            from . import deck_choices as _dc
            _dc.spawn_warm(logger=_log)
        except Exception:  # noqa: BLE001
            _log.exception("Deck choices spawn failed (non-fatal)")
        _log.info(
            "Analytics cache warmed: %d/%d default dashboard results "
            "(%.1f s / %.0f s budget, RSS=%s MB)",
            _done, len(tasks), _time.monotonic() - _warmup_start, _WARMUP_BUDGET_S,
            _proc_rss_mb(),
        )
    except Exception as e:  # noqa: BLE001
        _log.warning("Analytics cache warmup failed (non-fatal): %s", e)
    finally:
        _thread_mode.warm_start = None
        # Run a GC pass to free temporary computation objects after warmup.
        # IMPORTANT: malloc_trim() is intentionally NOT called here.
        # That ctypes call releases the Python GIL; if another thread is
        # in the middle of malloc/free at the same instant (e.g. a Gunicorn
        # worker handling a request) the result is undefined C-level behaviour
        # — SIGSEGV or silent SIGKILL with no Python traceback.
        import gc as _gc
        _gc.collect()


# Multi-word lead Pokémon — when an archetype name STARTS with one of these
# tokens, the family is the first two words rather than just the first.
_TWO_WORD_LEADS = frozenset({
    "Iron",          # Iron Hands, Iron Crown, Iron Valiant, Iron Thorns, Iron Leaves, Iron Boulder
    "Roaring",       # Roaring Moon
    "Walking",       # Walking Wake
    "Brute",         # Brute Bonnet
    "Sandy",         # Sandy Shocks
    "Scream",        # Scream Tail
    "Slither",       # Slither Wing
    "Flutter",       # Flutter Mane
    "Great",         # Great Tusk
    "Raging",        # Raging Bolt
    "Gouging",       # Gouging Fire
    "Tapu",          # Tapu Koko / Lele / Bulu / Fini
    "Type:",         # Type: Null
    "Mega",          # Mega Lucario, Mega Venusaur, Mega Absol, Mega Charizard, Mega Froslass
})


def _family_of(archetype: Optional[str]) -> str:
    """Collapse a deck-archetype label to its 'family' for variant merging.

    Rules:
      - 'Dragapult Blaziken' / 'Dragapult Dusknoir' / 'Dragapult Dudunsparce'
         all collapse to 'Dragapult'.
      - Trainer-prefixed decks ("Cynthia's Garchomp", "Rocket's Mewtwo",
         "N's Zoroark", "Hop's Trevenant", etc.) keep both words because
         the trainer + Pokémon together identify the deck.
      - Mega-prefixed decks keep both words ("Mega Lucario" ≠ "Lucario").
      - Multi-word lead Pokémon ("Iron Hands", "Raging Bolt", "Roaring Moon"…)
         keep both words.
      - 'Unknown' / blank → 'Unknown'.
    """
    if not archetype:
        return "Unknown"
    name = archetype.strip()
    if not name:
        return "Unknown"
    parts = name.split()
    first = parts[0]
    # Trainer's-prefixed decks: keep first two tokens.
    if first.endswith("'s") and len(parts) >= 2:
        return " ".join(parts[:2])
    # Multi-word lead Pokémon (incl. Mega-prefixed): keep first two tokens.
    if first in _TWO_WORD_LEADS and len(parts) >= 2:
        return " ".join(parts[:2])
    return first


def _player_filter(division: Optional[str] = None,
                   tournament_ids: Optional[list[int]] = None,
                   day: Optional[int] = None,
                   alias: str = "p") -> tuple[str, list]:
    """Build a `WHERE`-fragment + args for filtering on the players table.

    `alias` is the SQL alias of the players (or per-row players) table whose
    `division` and `tournament_id` columns we filter on. Both filters are
    optional; an empty `tournament_ids` is treated as "no filter".
    `day` = 1 keeps everyone, because the whole field played Day 1;
    `day` = 2 restricts to players who made Day 2 (day2_flag=1).
    """
    parts: list[str] = []
    args: list = []
    if division and division.lower() != "all":
        parts.append(f" AND {alias}.division = ? ")
        args.append(division.lower())
    scope_sql, scope_args = db.tournament_scope_sql(
        tournament_ids, f"{alias}.tournament_id"
    )
    parts.append(f" AND {scope_sql} ")
    args.extend(scope_args)
    if day == 2:
        parts.append(f" AND {alias}.day2_flag = 1 ")
    return "".join(parts), args


# Back-compat alias — used by older callers that only filter on division.
def _division_filter(division: Optional[str]) -> tuple[str, list]:
    return _player_filter(division=division)


_archetypes_for_label_cache: dict[str, list[str]] = {}
_archetypes_for_label_all_names: list[str] = []

# Process-level caches for per-archetype SQL lookups.
# Keyed on (archetype, division, tournament_ids_tuple) so results are reused
# across the 72+ warmup combinations that share the same archetype set.
# Cleared together with the archetype label cache after each scrape.
_headline_card_cache: dict = {}   # key → hint dict | None
_headline_card_lock = _threading.Lock()  # prevents concurrent threads computing same key
_card_category_cache: dict = {}   # key → str | None
_card_category_lock = _threading.Lock()

# ---------------------------------------------------------------------------
# Centralized warmup coordination
#
# PROBLEM: scheduler.py and scraper.py both trigger warmup_cache() via their
# own threads.  Previously each kept its own thread reference, so they couldn't
# see each other.  After a full scrape the scraper spawned an untracked warmup;
# 8 minutes later the scheduler saw _no_ running warmup and spawned another;
# repeat every 8 min → accumulated threads → all gunicorn gthreads blocked →
# crash.
#
# FIX: one module-level reference here, one public entry-point
# (spawn_warmup_if_idle).  Every caller — scheduler AND scraper — uses this
# function.  At most one warmup thread can exist at any time.
# ---------------------------------------------------------------------------
_warmup_coord_lock = _threading.Lock()
_active_warmup_thread: _threading.Thread | None = None
# Card-image warmup also queries archetypes and queues cache writes. Serialize
# the two warmups across startup, scrape, and scheduler triggers.
_warmup_work_lock = _threading.Lock()
# RSS ceiling above which warmup is skipped instead of risking an OOM tip-over.
# The scheduler retries every 8 min; Gunicorn's --max-requests worker recycling
# will have lowered RSS by then.
_WARMUP_RSS_LIMIT_MB = 250
# Cold analytics queries are refused above this RSS. Kept above the warm-up limit.
COLD_QUERY_RSS_LIMIT_MB = 300


def _proc_rss_mb() -> float | None:
    """Read process RSS in MiB from /proc/self/status (Linux only)."""
    try:
        with open("/proc/self/status") as _f:
            for _line in _f:
                if _line.startswith("VmRSS:"):
                    return round(int(_line.split()[1]) / 1024, 1)
    except Exception:
        pass
    return None


def wait_for_warmup(timeout: float) -> bool:
    """Block until no warm-up thread is running. True if idle, False on timeout."""
    deadline = _time.monotonic() + timeout
    while _time.monotonic() < deadline:
        t = _active_warmup_thread
        if t is None or not t.is_alive():
            return True
        t.join(timeout=min(1.0, max(0.0, deadline - _time.monotonic())))
    t = _active_warmup_thread
    return t is None or not t.is_alive()


def _first_fill_field_stats(_log) -> None:
    """Fill the 'current' field stats once on a fresh table, even above the gate."""
    if not _config.FEATURE_FLAGS.get("field_stats", True):
        return
    try:
        with db.db_cursor() as cur:
            cur.execute("SELECT 1 FROM archetype_field_stats "
                        "WHERE scope_key = 'current' LIMIT 1")
            if cur.fetchone() is not None:
                return
    except _sqlite3.Error:
        return

    def _run():
        try:
            with _warmup_work_lock:
                warm_field_stats(logger=_log, scopes=("current",))
        except Exception:  # noqa: BLE001
            _log.exception("First-start field stats fill failed (non-fatal)")

    _threading.Thread(target=_run, daemon=True, name="field-stats-first-fill").start()


def spawn_warmup_if_idle(logger=None) -> bool:
    """Spawn warmup_cache in a daemon thread only if no warmup is currently running.

    This is the SINGLE entry-point for warmup spawning.  Both the scheduler
    and the scraper must call this instead of spawning their own threads.
    The module-level _active_warmup_thread reference ensures at most one warmup
    runs at a time regardless of what triggered it.

    Returns True if a new thread was started, False if one was already alive.
    """
    global _active_warmup_thread
    import logging as _logging
    _log = logger or _logging.getLogger(__name__)

    # Fast path: is_alive() is cheap and lock-free.
    if _active_warmup_thread is not None and _active_warmup_thread.is_alive():
        _log.info(
            "spawn_warmup_if_idle: skipped — warmup thread '%s' still running",
            _active_warmup_thread.name,
        )
        return False

    # RSS gate: skip warmup if the process is already memory-constrained.
    # Warmup temporarily allocates 30-50 MB; on a constrained VM this can
    # tip the process into an OOM kill.
    rss = _proc_rss_mb()
    if rss is not None and rss > _WARMUP_RSS_LIMIT_MB:
        _log.warning(
            "spawn_warmup_if_idle: skipped — RSS %.0f MB > %.0f MB limit",
            rss, _WARMUP_RSS_LIMIT_MB,
        )
        _first_fill_field_stats(_log)
        return False

    # Slow path: lock to prevent double-spawn under concurrent callers.
    with _warmup_coord_lock:
        if _active_warmup_thread is not None and _active_warmup_thread.is_alive():
            return False  # another caller won the race
        def _run():
            with _warmup_work_lock:
                warmup_cache(logger=logger)

        _active_warmup_thread = _threading.Thread(
            target=_run,
            daemon=True,
            name="cache-rewarm",
        )
        _active_warmup_thread.start()
    _log.info("Analytics warmup thread started (cache-rewarm)")
    return True


def _invalidate_archetype_label_cache() -> None:
    """Clear the _archetypes_for_label cache (call after a scrape completes)."""
    _archetypes_for_label_cache.clear()
    _archetypes_for_label_all_names.clear()
    _headline_card_cache.clear()
    _card_category_cache.clear()


def _archetypes_for_label(label: str) -> list[str]:
    """Return the list of raw deck_archetype names that resolve to `label`.

    If `label` matches a family with multiple variants (e.g. 'Dragapult'
    matches 'Dragapult', 'Dragapult Blaziken', 'Dragapult Dusknoir', etc.),
    return all of them. Otherwise return [label] for backward compatibility
    with exact-variant lookups.

    Results are cached in a process-level dict so repeated calls (e.g. for
    every archetype row during a matchup matrix build) don't each hit the DB.
    Call `_invalidate_archetype_label_cache()` after data changes.
    """
    if not label:
        return []
    if label in _archetypes_for_label_cache:
        return _archetypes_for_label_cache[label]
    # Populate the shared all_names list once per cache lifetime. Assigned in one
    # step: two threads extending it would list every version twice.
    all_names = list(_archetypes_for_label_all_names)
    if not all_names:
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT DISTINCT deck_archetype FROM players WHERE deck_archetype IS NOT NULL"
            )
            all_names = [r["deck_archetype"] for r in cur.fetchall()]
        _archetypes_for_label_all_names[:] = all_names
    matches = [n for n in all_names if _family_of(n) == label or n == label]
    result = matches if matches else [label]
    _archetypes_for_label_cache[label] = result
    return result


def deck_display_label(label: str) -> str:
    """The version's full name when the family has one version, else the label.

    The label itself stays the id used in URLs and stored rows."""
    names = _archetypes_for_label(label)
    return names[0] if len(names) == 1 else label


def archetype_stats(division: Optional[str] = None, min_players: int = 1,
                    merge_families: bool = False,
                    tournament_ids: Optional[list[int]] = None,
                    day: Optional[int] = None) -> list[dict]:
    """Compute usage / win rate / avg placing / day-2 conversion / consistency for archetypes.

    When `merge_families=True`, variant decks (e.g. 'Dragapult Blaziken',
    'Dragapult Dusknoir') are collapsed under their family ('Dragapult') and
    the underlying counts are re-aggregated from raw rows so derived
    percentages stay correct.

    Named decks are measured on the events that have lists (see _event_base),
    so their shares add up to 100. Unknown is always last: its share is its
    part of all players, and it gets no consistency score. With `day`, the
    record is what was played in that day's rounds.
    """
    _key = _ck("archetype_stats", division, min_players, merge_families, tournament_ids, day)
    _val, _hit = _cget(_key)
    if _hit:
        return _val  # type: ignore[return-value]
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_leader, _sf_evt, _val = _sf_follow(_key, _sf_evt)
        if not _sf_leader:
            return _val  # type: ignore[return-value]
    try:
        results = _archetype_stats_uncached(
            division, min_players, merge_families, tournament_ids, day)
        _cput(_key, results)
        return results
    finally:
        if _sf_leader:
            _sf_release(_key, _sf_evt)


def _archetype_stats_uncached(division, min_players, merge_families,
                              tournament_ids, day) -> list[dict]:
    base = _event_base(division, tournament_ids)
    flt_sql, flt_args = _player_filter(division, tournament_ids, day=day)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT p.deck_archetype AS archetype, p.tournament_id AS tid,
                   p.division AS div,
                   COUNT(*) AS player_count,
                   SUM(CASE WHEN p.final_standing IS NOT NULL
                            THEN p.final_standing * 1.0 ELSE 0 END) AS sum_placing,
                   SUM(CASE WHEN p.final_standing IS NOT NULL
                            THEN 1 ELSE 0 END) AS placing_count,
                   SUM(p.record_wins) AS total_wins,
                   SUM(p.record_losses) AS total_losses,
                   SUM(p.record_ties) AS total_ties,
                   SUM(p.day2_flag) AS day2_count
            FROM players p
            WHERE 1=1 {flt_sql}
            GROUP BY p.deck_archetype, p.tournament_id, p.division
            """,
            flt_args,
        )
        raw_rows = [dict(r) for r in cur.fetchall()]
    records = _day_records(division, tournament_ids, day) if day in (1, 2) else None
    all_players = sum(r["player_count"] or 0 for r in raw_rows) or 1

    # Group rows by display key (family or archetype) and re-aggregate counts.
    grouped: dict[str, dict] = {}
    versions: dict[str, dict[str, int]] = {}
    for r in raw_rows:
        unknown = _is_unknown(r["archetype"])
        if not unknown and (r["tid"], r["div"]) not in base["pairs"]:
            continue
        original = "Unknown" if unknown else r["archetype"]
        key = _family_of(original) if merge_families else original
        g = grouped.setdefault(key, {
            "archetype": key,
            "player_count": 0,
            "sum_placing": 0.0,
            "placing_count": 0,
            "total_wins": 0,
            "total_losses": 0,
            "total_ties": 0,
            "day2_count": 0,
            "is_unknown": unknown,
        })
        if records is None:
            record = (r["total_wins"], r["total_losses"], r["total_ties"])
        else:
            record = records.get((r["archetype"], r["tid"], r["div"])) or (0, 0, 0)
        g["player_count"] += r["player_count"] or 0
        g["sum_placing"] += r["sum_placing"] or 0.0
        g["placing_count"] += r["placing_count"] or 0
        g["total_wins"] += record[0] or 0
        g["total_losses"] += record[1] or 0
        g["total_ties"] += record[2] or 0
        g["day2_count"] += r["day2_count"] or 0
        v = versions.setdefault(key, {})
        v[original] = v.get(original, 0) + (r["player_count"] or 0)
    named_players = sum(g["player_count"] for g in grouped.values()
                        if not g["is_unknown"]) or 1

    results = []
    for r in grouped.values():
        if r["player_count"] < min_players:
            continue
        wins = r["total_wins"]
        losses = r["total_losses"]
        ties = r["total_ties"]
        games = wins + losses + ties
        usage_share = r["player_count"] * 100 / (
            all_players if r["is_unknown"] else named_players)
        day2_rate = r["day2_count"] / r["player_count"] * 100 if r["player_count"] else 0.0
        avg_placing = (r["sum_placing"] / r["placing_count"]) if r["placing_count"] else None
        names = versions[r["archetype"]]
        results.append({
            "archetype": r["archetype"],
            "display_name": (deck_display_label(r["archetype"])
                             if merge_families and not r["is_unknown"] else r["archetype"]),
            "versions": sorted(names, key=lambda n: (-names[n], n)),
            "is_unknown": r["is_unknown"],
            "player_count": r["player_count"],
            "usage_share": round(usage_share, 2),
            "win_rate": rate1(wins, losses, ties) or 0.0,
            "avg_placing": round(avg_placing, 2) if avg_placing is not None else None,
            "day2_conversion": round(day2_rate, 2),
            "day2_count": r["day2_count"],
            "wins": wins,
            "losses": losses,
            "ties": ties,
            "games": games,
            "consistency_score": None if r["is_unknown"] else 0.0,  # filled below
            "underperforming": False,
            "variant_count": len(names),
        })

    # Consistency score = 0.4 * win_rate_norm + 0.35 * day2_norm + 0.25 * placing_norm (inverted)
    ranked = [r for r in results if not r["is_unknown"]]
    if ranked:
        win_rates = [r["win_rate"] for r in ranked]
        # One scale: versions are scored between the best and worst family of
        # the same scope, so a deck without versions scores the same in both.
        scale = ranked if merge_families else [
            r for r in archetype_stats(division, min_players, True, tournament_ids, day)
            if not r["is_unknown"]] or ranked
        scale_wr = [r["win_rate"] for r in scale]
        day2s = [r["day2_conversion"] for r in scale]
        placings = [r["avg_placing"] for r in scale if r["avg_placing"] is not None]

        wr_min, wr_max = min(scale_wr), max(scale_wr)
        d2_min, d2_max = min(day2s), max(day2s)
        pl_min, pl_max = (min(placings), max(placings)) if placings else (0, 1)

        def norm(v: float, lo: float, hi: float) -> float:
            return 0.5 if hi == lo else min(1.0, max(0.0, (v - lo) / (hi - lo)))

        avg_usage = sum(r["usage_share"] for r in ranked) / len(ranked)
        avg_winrate = sum(win_rates) / len(win_rates)

        for r in ranked:
            wr_n = norm(r["win_rate"], wr_min, wr_max)
            d2_n = norm(r["day2_conversion"], d2_min, d2_max)
            if r["avg_placing"] is None:
                pl_n = 0.5
            else:
                pl_n = 1 - norm(r["avg_placing"], pl_min, pl_max)  # invert
            score = wr_n * 0.4 + d2_n * 0.35 + pl_n * 0.25
            r["consistency_score"] = round(score * 100, 1)
            r["underperforming"] = (
                r["usage_share"] > avg_usage and r["win_rate"] < avg_winrate
            )

    results.sort(key=lambda r: (r["is_unknown"], -r["player_count"]))
    return results


def compare_divisions(top_n: int = 25, min_players: int = 2,
                      tournament_ids: Optional[list[int]] = None,
                      merge_families: bool = False) -> dict:
    """Build an archetype × division comparison.

    Returns one row per archetype with usage% / win-rate / Day-2% in each
    division, plus an "all" overall column and a `lift` field that flags
    where a division is over- or under-represented vs the overall meta.

    The `top_n` archetypes are picked by overall player count.

    When `tournament_ids` is set, every aggregation (overall, per-division
    field size, per-division stats) is restricted to that tournament UNION
    so the comparison stays consistent with the dashboard's active filter.

    With `merge_families=True` a row is a family: its players and W-L-T are the
    sums over its versions, and every rate is taken from those sums.
    """
    overall_stats = archetype_stats(division=None, min_players=min_players,
                                    merge_families=merge_families,
                                    tournament_ids=tournament_ids)
    overall_by_arch = {s["archetype"]: s for s in overall_stats}
    top_arch = [s["archetype"] for s in overall_stats[:top_n]]

    division_stats: dict[str, dict[str, dict]] = {}
    division_field_size: dict[str, int] = {}
    with db.db_cursor() as cur:
        # Apply the same tournament filter to the per-division denominators
        # so usage_share lifts are computed from a comparable population.
        for div in ("masters", "seniors", "juniors"):
            sql = "SELECT COUNT(*) AS n FROM players WHERE division = ?"
            args: list = [div]
            scope_sql, scope_args = db.tournament_scope_sql(
                tournament_ids, "tournament_id"
            )
            sql += " AND " + scope_sql
            args.extend(scope_args)
            row = cur.execute(sql, args).fetchone()
            division_field_size[div] = row["n"] or 0

    for div in ("masters", "seniors", "juniors"):
        if division_field_size[div] == 0:
            division_stats[div] = {}
            continue
        stats = archetype_stats(division=div, min_players=1,
                                merge_families=merge_families,
                                tournament_ids=tournament_ids)
        division_stats[div] = {s["archetype"]: s for s in stats}

    rows = []
    overall_total_players = sum(division_field_size.values()) or 1
    for arch in top_arch:
        overall = overall_by_arch.get(arch, {})
        per_div: dict[str, dict] = {}
        usage_values: list[float] = []  # always 3 values, missing → 0.0
        for div in ("masters", "seniors", "juniors"):
            s = division_stats[div].get(arch)
            if not s:
                per_div[div] = {
                    "player_count": 0, "players": 0, "games": 0, "usage_share": 0.0,
                    "win_rate": None, "day2_conversion": None,
                    "lift": None,
                }
                usage_values.append(0.0)
                continue
            usage = s["usage_share"]
            overall_share = overall.get("usage_share") or 0
            lift = (usage - overall_share) if overall_share else 0.0
            per_div[div] = {
                "player_count": s["player_count"],
                "players": s["player_count"],
                "games": s["games"],
                "usage_share": usage,
                "win_rate": s["win_rate"],
                "day2_conversion": s["day2_conversion"],
                "lift": round(lift, 2),
            }
            usage_values.append(usage)
        rows.append({
            "archetype": arch,
            "display_name": overall.get("display_name") or deck_display_name(arch),
            "overall": {
                "player_count": overall.get("player_count", 0),
                "players": overall.get("player_count", 0),
                "games": overall.get("games", 0),
                "usage_share": overall.get("usage_share", 0.0),
                "win_rate": overall.get("win_rate"),
                "day2_conversion": overall.get("day2_conversion"),
            },
            "divisions": per_div,
            # Spread = max - min across all 3 divisions, treating absences as 0%.
            "spread": round(max(usage_values) - min(usage_values), 2),
            # Masters share minus Juniors share, in points (new in Release 2).
            "spread_pts": round(usage_values[0] - usage_values[2], 1),
        })

    # Resolve card image URLs for each row in parallel (same pattern as insights()).
    # Pass tournament_ids so card selection is consistent with the stats filter.
    stored = read_card_hints(top_arch, None, tournament_ids)
    missing = [name for name in top_arch if name not in stored]
    if missing:  # one grouped query for all of them, as on the Decks page
        stored = {**stored, **compute_card_hints_bulk(missing, None, tournament_ids)}
    hints = [stored.get(r["archetype"], (None, None))[0] for r in rows]
    seen: dict[str | None, None] = {}
    unique_hints: list[Optional[dict]] = []
    for h in hints:
        key = _card_image._cache_key(h) if h else None
        if key not in seen:
            seen[key] = None
            unique_hints.append(h)
    resolved_unique = _card_image.resolve_hints_parallel(unique_hints, cache_only=True)
    key_to_url: dict[str | None, Optional[str]] = {
        (_card_image._cache_key(h) if h else None): url
        for h, url in zip(unique_hints, resolved_unique)
    }
    for r, h in zip(rows, hints):
        r["card_hint"] = h
        r["card_image_url"] = key_to_url.get(_card_image._cache_key(h) if h else None)

    return {
        "rows": rows,
        "field_size": {
            **division_field_size,
            "all": overall_total_players,
        },
    }


def _fill_card_fields(entries: list[dict], name_key: str, division, tournament_ids,
                      category: bool = False) -> None:
    """Put headline card fields on entries that lack them, in one lookup."""
    missing = [e for e in entries if e.get(name_key)
               and (e.get("card_hint") is None or e.get("card_image_url") is None)]
    hints = card_hints_for([e[name_key] for e in missing], division, tournament_ids)
    for e in missing:
        hint, cat = hints[e[name_key]]
        if e.get("card_hint") is None:
            e["card_hint"] = hint
        if e.get("card_image_url") is None and e["card_hint"]:
            e["card_image_url"] = _card_image.resolve_hint(e["card_hint"], cache_only=True)
        if category and e.get("card_category") is None:
            e["card_category"] = cat


def _deck_field_rates(pair_rows, shares: dict, merge_families: bool) -> dict:
    """{deck: [field rate, coverage]} from (arch1, arch2, result, games) rows.

    Opponents are families, their W-L-T added before a rate is taken. Same rules
    as the deck page: named decks only, the mirror at 50, the shared games floor,
    and no rate under three decks that count."""
    from .deck_signals import matchup_floor
    named = {n: v for n, v in shares.items() if v and not _is_unnamed(n)}
    total = sum(named.values())
    if not total:
        return {}
    named = {n: v * 100.0 / total for n, v in named.items()}
    slot = {"win": 0, "loss": 1, "tie": 2}
    tally: dict[str, dict[str, list]] = {}
    for a1, a2, result, n in pair_rows:
        i = slot.get(result)
        if i is None:
            continue
        f1, f2 = _family_of(a1), _family_of(a2)
        d1, d2 = (f1, f2) if merge_families else (a1 or "Unknown", a2 or "Unknown")
        tally.setdefault(d1, {}).setdefault(f2, [0, 0, 0])[i] += n
        tally.setdefault(d2, {}).setdefault(f1, [0, 0, 0])[1 - i if i < 2 else 2] += n
    out = {}
    for deck, opps in tally.items():
        if _is_unnamed(deck):
            continue
        rates = {o: {"rate": (w + 0.5 * t) * 100.0 / (w + l + t), "games": w + l + t}
                 for o, (w, l, t) in opps.items()}
        floor = min(100, matchup_floor(sum(r["games"] for r in rates.values())))
        family = _family_of(deck)
        # A version's own family is its mirror only when it has no sibling.
        siblings = set(_archetypes_for_label(family)) - {deck, family}
        mirror = {family} if merge_families or not siblings else set()
        rate, coverage = _field_rate(named, rates, mirror, floor)
        counted = sum(1 for n in named
                      if n in mirror or (n in rates and rates[n]["games"] >= floor))
        out[deck] = [round1(rate) if rate is not None and counted >= 3 else None,
                     round(coverage, 1)]
    return out


def matchup_matrix(division: Optional[str] = None, min_matches: int = 5,
                   top_n: int = 12, merge_families: bool = False,
                   tournament_ids: Optional[list[int]] = None,
                   day: Optional[int] = None) -> dict:
    """Build a head-to-head matchup matrix across top archetypes.

    When `merge_families=True`, decks are collapsed to families both for
    determining the top-N axis and for bucketing each match.
    `day` = 1 / 2 counts only the rounds played that day.
    Unknown is dropped before the top N, so N named decks come back.
    `field_rates` holds every deck's win rate against the whole field.
    """
    _key = _ck("matchup_matrix", division, min_matches, top_n, merge_families, tournament_ids, day)
    _val, _hit = _cget(_key)
    if _hit:
        # Card images resolve in the background after a cold compute.
        _fill_card_fields(_val.get("archetypes", []), "name", division,
                          tournament_ids, category=True)
        return _val  # type: ignore[return-value]
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_leader, _sf_evt, _val = _sf_follow(_key, _sf_evt)
        if not _sf_leader:
            return _val  # type: ignore[return-value]
    try:
        result = _matchup_matrix_uncached(
            division, min_matches, top_n, merge_families, tournament_ids, day)
        _cput(_key, result)
        return result
    finally:
        if _sf_leader:
            _sf_release(_key, _sf_evt)


def _matchup_matrix_uncached(division, min_matches, top_n, merge_families,
                             tournament_ids, day) -> dict:
    # Determine top archetypes by player count (in the same merge mode + day).
    stats = [s for s in archetype_stats(division, merge_families=merge_families,
                                        tournament_ids=tournament_ids, day=day)
             if s["archetype"] and not s["is_unknown"]]
    top = [s["archetype"] for s in stats[:top_n]]
    top_set = set(top)

    def _label(arch: Optional[str]) -> str:
        a = arch or "Unknown"
        return _family_of(a) if merge_families else a

    scope_sql, scope_args = db.tournament_scope_sql(tournament_ids, "r.tournament_id")
    div_sql, div_args = "", []
    if division and division.lower() != "all":
        div_sql, div_args = " AND p1.division = ? ", [division.lower()]
    # The grid counts the day's rounds; the field rate always reads all of them.
    day_col, day_args = "COUNT(*)", []
    if day in (1, 2):
        day_sql, day_args = _day_rounds_sql(day, tournament_ids, division)
        day_col = f"SUM(CASE WHEN {day_sql} THEN 1 ELSE 0 END)"
    with db.db_cursor() as cur:
        # Grouped in the database: large tournaments must not materialize every
        # round in every concurrent dashboard request.
        cur.execute(
            f"""
            SELECT p1.deck_archetype AS arch1, p2.deck_archetype AS arch2,
                   r.result AS result, COUNT(*) AS n, {day_col} AS day_n
            FROM rounds r
            JOIN players p1 ON r.player1_id = p1.id
            JOIN players p2 ON r.player2_id = p2.id
            WHERE r.result IS NOT NULL AND {scope_sql} {div_sql}
            GROUP BY p1.deck_archetype, p2.deck_archetype, r.result
            """,
            tuple(day_args) + tuple(scope_args) + tuple(div_args),
        )
        pair_rows = [(r["arch1"], r["arch2"], r["result"], r["n"], r["day_n"] or 0)
                     for r in cur.fetchall()]

    matchups: dict[tuple[str, str], dict] = {}
    slots = {"win": ("wins", "losses"), "loss": ("losses", "wins"), "tie": ("ties", "ties")}
    for arch1, arch2, outcome, _n, n in pair_rows:
        a1, a2 = _label(arch1), _label(arch2)
        if not n or outcome not in slots or a1 not in top_set or a2 not in top_set:
            continue
        mine, theirs = slots[outcome]
        for pair, field in (((a1, a2), mine), ((a2, a1), theirs)):
            m = matchups.setdefault(pair, {"wins": 0, "losses": 0, "ties": 0})
            m[field] += n

    # The matchups that cost and give each deck most, among all decks of the
    # field and not only the ones on the grid (deck_signals.matchup_calls).
    from .deck_signals import exact_rate, matchup_calls
    shares = {s["archetype"]: s.get("usage_share") or 0 for s in stats}
    shown = {s["archetype"]: s.get("display_name") for s in stats}
    tallies: dict = {a: {} for a in shares}
    for arch1, arch2, outcome, _n, n in pair_rows:
        a1, a2 = _label(arch1), _label(arch2)
        if not n or outcome not in slots or a1 == a2:
            continue
        mine, theirs = slots[outcome]
        for a, b, field in ((a1, a2, mine), (a2, a1, theirs)):
            if a in shares and b in shares:
                m = tallies[a].setdefault(b, {"wins": 0, "losses": 0, "ties": 0})
                m[field] += n

    def _calls(deck):
        rows = [{"name": b, "display_name": shown.get(b) or b, "share": shares[b],
                 "rate": exact_rate(m["wins"], m["losses"], m["ties"]),
                 "games": m["wins"] + m["losses"] + m["ties"], **m}
                for b, m in tallies[deck].items()]
        return {side: [{**r, "rate": round1(r["rate"])} for r in got]
                for side, got in matchup_calls(rows).items()}

    # The one matchup that costs each deck most, for every deck and not only the
    # grid's: the finder says it (/api/matchup-costs). None: no clear one.
    calls = {a: _calls(a) for a in shares}
    costs = {a: ({k: c["losses"][0][k] for k in ("name", "display_name", "rate", "games")}
                 if c["losses"] else None) for a, c in calls.items()}

    matrix = []
    for a1 in top:
        row = []
        for a2 in top:
            if a1 == a2:
                row.append({"win_rate": None, "wins": 0, "losses": 0, "ties": 0, "games": 0})
                continue
            m = matchups.get((a1, a2), {"wins": 0, "losses": 0, "ties": 0})
            games = m["wins"] + m["losses"] + m["ties"]
            if games < min_matches:
                row.append({"win_rate": None, "wins": m["wins"], "losses": m["losses"],
                            "ties": m["ties"], "games": games})
            else:
                wr = (m["wins"] + 0.5 * m["ties"]) / games * 100
                row.append({"win_rate": round1(wr), "wins": m["wins"],
                            "losses": m["losses"], "ties": m["ties"], "games": games})
        matrix.append(row)

    # A picture still being fetched is filled on a later read.
    _list_on = _config.FEATURE_FLAGS.get("matrix_mobile_list", True)
    _by_name = {x["archetype"]: x for x in stats}
    hints = card_hints_for(top, division, tournament_ids)
    archetype_entries = [
        {
            "name": a,
            "display_name": _by_name[a]["display_name"],
            "card_hint": hints[a][0],
            "card_image_url": (_card_image.resolve_hint(hints[a][0], cache_only=True)
                               if hints[a][0] else None),
            "card_category": hints[a][1],
            "opp_share": _by_name[a].get("usage_share") if _list_on else None,
            "win_rate": _by_name[a].get("win_rate") if _list_on else None,
            "calls": calls[a],
        }
        for a in top
    ]
    families = stats if merge_families else archetype_stats(
        division, merge_families=True, tournament_ids=tournament_ids, day=day)
    return {
        "archetypes": archetype_entries,
        "matrix": matrix,
        "costs": costs,
        "rounds": {str(d): n for d, n in division_rounds(division, tournament_ids).items()},
        "field_rates": _deck_field_rates(
            (row[:4] for row in pair_rows),
            {x["archetype"]: x["usage_share"] for x in families if not x["is_unknown"]},
            merge_families),
    }


def _conv_row_from_agg(agg: dict) -> dict:
    """Compute derived fields (conv_pct, win rates, delta) from raw aggregates."""
    d1 = agg["players_d1"]
    d2 = agg["day2s"]
    conv = (d2 / d1 * 100) if d1 > 0 else 0.0
    d1g = agg["d1_wins"] + agg["d1_losses"] + agg["d1_ties"]
    d2g = agg["d2_wins"] + agg["d2_losses"] + agg["d2_ties"]
    d1_wr = (agg["d1_wins"] + 0.5 * agg["d1_ties"]) / d1g * 100 if d1g > 0 else None
    d2_wr = (agg["d2_wins"] + 0.5 * agg["d2_ties"]) / d2g * 100 if d2g > 0 else None
    delta = round(d2_wr - d1_wr, 1) if (d1_wr is not None and d2_wr is not None) else None
    return {
        "archetype": agg["archetype"],
        "players_d1": d1,
        "day2s": d2,
        "conv_pct": round1(conv),
        "d1_wins": agg["d1_wins"],
        "d1_losses": agg["d1_losses"],
        "d1_ties": agg["d1_ties"],
        "d1_wr": round1(d1_wr) if d1_wr is not None else None,
        "d2_wins": agg["d2_wins"],
        "d2_losses": agg["d2_losses"],
        "d2_ties": agg["d2_ties"],
        "d2_wr": round1(d2_wr) if d2_wr is not None else None,
        "delta_wr": delta,
    }


def archetype_conversion_stats(
    division: Optional[str] = None,
    tournament_ids: Optional[list[int]] = None,
    merge_families: bool = False,
    everyone: bool = False,
) -> list[dict]:
    """Return per-archetype Day-1 / Day-2 conversion stats.

    `everyone` drops the share floor: also every deck with 30 or more
    Day 1 players. Its rows say `thin` under 100.

    Each row contains:
        archetype, players_d1, day2s, conv_pct,
        d1_wins, d1_losses, d1_ties, d1_wr,
        d2_wins, d2_losses, d2_ties, d2_wr, delta_wr,
        usage_share, card_hint, display_name, base_events, base_players
    The base is the one archetype_stats uses (see _event_base): named decks on
    events that have lists. Players, share and Day 2 rate are therefore the
    same numbers the Decks page shows for the same scope.
    """
    _key = _ck("archetype_conversion_stats", division, tournament_ids, merge_families,
               *(("everyone",) if everyone else ()))
    _val, _hit = _cget(_key)
    if _hit:
        # Lazy-fill card hints stored as None on cold compute.
        _missing = [_r for _r in _val if _r.get("card_hint") is None and _r.get("archetype")]
        _hints = card_hints_for([_r["archetype"] for _r in _missing], division, tournament_ids)
        for _r in _missing:
            _r["card_hint"] = _hints[_r["archetype"]][0]
        return _val  # type: ignore[return-value]
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_leader, _sf_evt, _val = _sf_follow(_key, _sf_evt)
        if not _sf_leader:
            return _val  # type: ignore[return-value]
    try:
        out = _conversion_uncached(division, tournament_ids, merge_families, everyone)
        _cput(_key, out)
        return out
    finally:
        if _sf_leader:
            _sf_release(_key, _sf_evt)


CONVERSION_MIN_PLAYERS, CONVERSION_THIN_PLAYERS = 30, 100


def _conversion_uncached(division, tournament_ids, merge_families, everyone=False) -> list[dict]:
    stats = [s for s in archetype_stats(division=division, merge_families=merge_families,
                                        tournament_ids=tournament_ids)
             if not s["is_unknown"]]
    base = _event_base(division, tournament_ids)

    # Each day's record, from the same players: {day: {deck: [w, l, t]}}.
    records: dict[int, dict] = {}
    for day in (1, 2):
        sums = records[day] = {}
        for (arch, tid, div), rec in _day_records(division, tournament_ids, day).items():
            if _is_unknown(arch) or (tid, div) not in base["pairs"]:
                continue
            total = sums.setdefault(_family_of(arch) if merge_families else arch, [0, 0, 0])
            for i in range(3):
                total[i] += rec[i] or 0

    # Only show decks with enough field presence to be analytically meaningful.
    # Juniors and Seniors events are smaller, so their threshold is higher.
    #   Masters / All: 2.0% of field or more
    #   Seniors / Juniors: 6.0% of field or more
    min_share = 6.0 if (division or "").lower() in ("seniors", "juniors") else 2.0

    out = []
    for s in stats:  # already ordered by players
        # The long list always holds the short one, whatever the field's size.
        if s["usage_share"] < min_share and not (
                everyone and s["player_count"] >= CONVERSION_MIN_PLAYERS):
            continue
        d1 = records[1].get(s["archetype"], (0, 0, 0))
        d2 = records[2].get(s["archetype"], (0, 0, 0))
        row = _conv_row_from_agg({
            "archetype": s["archetype"],
            "players_d1": s["player_count"],
            "day2s": s["day2_count"],
            "d1_wins": d1[0], "d1_losses": d1[1], "d1_ties": d1[2],
            "d2_wins": d2[0], "d2_losses": d2[1], "d2_ties": d2[2],
        })
        # The deck row's own rates, so both pages round the same number.
        row["conv_pct"] = s["day2_conversion"]
        row["usage_share"] = s["usage_share"]
        if merge_families:
            row["variant_count"] = s["variant_count"]
        row["display_name"] = s["display_name"] if merge_families else s["archetype"]
        row["base_events"] = base["events"]
        row["base_players"] = base["named"]
        if everyone:
            row["thin"] = s["player_count"] < CONVERSION_THIN_PLAYERS
        out.append(row)

    hints = card_hints_for([r["archetype"] for r in out], division, tournament_ids)
    for r in out:
        r["card_hint"] = hints[r["archetype"]][0]
    return out


def _cached_deck_call(name, compute, archetype, division, tournament_ids):
    _key = _ck(name, archetype, division, tournament_ids)
    _val, _hit = _cget(_key)
    if _hit:
        return _val
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_leader, _sf_evt, _val = _sf_follow(_key, _sf_evt)
        if not _sf_leader:
            return _val
    try:
        out = compute(archetype, division, tournament_ids)
        _cput(_key, out)
        return out
    finally:
        _sf_release(_key, _sf_evt)


def deck_matchups(archetype: str, division: Optional[str] = None,
                  tournament_ids: Optional[list[int]] = None) -> list[dict]:
    """All matchups for a given archetype against every opponent (cached)."""
    return _cached_deck_call("deck_matchups", _deck_matchups_uncached,
                             archetype, division, tournament_ids)


def consensus_profile(archetype: str,
                      division: Optional[str] = None,
                      tournament_ids: Optional[list[int]] = None) -> dict:
    """Summarize complete matching lists (cached)."""
    return _cached_deck_call("consensus_profile", _consensus_profile_uncached,
                             archetype, division, tournament_ids)


def players_for_archetype(archetype: str,
                          division: Optional[str] = None,
                          tournament_ids: Optional[list[int]] = None) -> list[dict]:
    return _cached_deck_call("players_for_archetype", _players_for_archetype_uncached,
                             archetype, division, tournament_ids)


def _deck_matchups_uncached(archetype: str, division: Optional[str] = None,
                  tournament_ids: Optional[list[int]] = None) -> list[dict]:
    """All matchups for a given archetype against every opponent.

    Each round is stored once (player1 vs player2), so a deck's games come
    from both seats: as player1 the result is read as is, as player2 it is
    flipped.
    """
    names = _archetypes_for_label(archetype)
    placeholders = ",".join("?" * len(names))
    scope_sql, scope_args = db.tournament_scope_sql(
        tournament_ids, "r.tournament_id"
    )
    div_sql = ""
    div_args: list = []
    if division and division.lower() != "all":
        div_sql = " AND {side}.division = ? "
        div_args = [division.lower()]
    rows = []
    with db.db_cursor() as cur:
        for me, opp, flip in (("p1", "p2", False), ("p2", "p1", True)):
            cur.execute(
                f"""
                SELECT r.result AS result, {opp}.deck_archetype AS opp
                FROM rounds r
                JOIN players p1 ON r.player1_id = p1.id
                JOIN players p2 ON r.player2_id = p2.id
                WHERE r.result IS NOT NULL
                  AND {me}.deck_archetype IN ({placeholders})
                  AND {scope_sql} {div_sql.format(side=me)}
                """,
                tuple(names) + tuple(scope_args) + tuple(div_args),
            )
            for r in cur.fetchall():
                result = r["result"]
                if flip and result in ("win", "loss"):
                    result = "loss" if result == "win" else "win"
                rows.append((result, r["opp"]))

    by_opp: dict[str, dict] = defaultdict(lambda: {"wins": 0, "losses": 0, "ties": 0})
    for result, opp_name in rows:
        opp = opp_name or "Unknown"
        if result == "win":
            by_opp[opp]["wins"] += 1
        elif result == "loss":
            by_opp[opp]["losses"] += 1
        elif result == "tie":
            by_opp[opp]["ties"] += 1

    out = []
    for opp, m in by_opp.items():
        games = m["wins"] + m["losses"] + m["ties"]
        wr = (m["wins"] + 0.5 * m["ties"]) / games * 100 if games else 0
        out.append({
            "opponent": opp,
            "win_rate": round1(wr),
            "wins": m["wins"],
            "losses": m["losses"],
            "ties": m["ties"],
            "games": games,
        })
    out.sort(key=lambda r: (-r["games"], r["opponent"]))
    return out


def top_counters(archetype: str, division: Optional[str] = None,
                 n: int = 3, min_games: int = 3,
                 tournament_ids: Optional[list[int]] = None,
                 day: Optional[int] = None) -> list[dict]:
    """Top N decks that beat the given archetype, ranked by win rate against it.

    Returns counter decks where the COUNTER's win rate vs `archetype` is highest.
    Filters to decks with at least `min_games` recorded matches against the target
    and a positive win rate (> 50%); falls back to "best available" if fewer than
    `n` decks clear that bar.

    When `day=2`, restricts to rounds where both players have day2_flag=1.
    When `day=1`, restricts to rounds where both players have day2_flag=0.
    """
    names = _archetypes_for_label(archetype)
    placeholders = ",".join("?" * len(names))
    name_set = set(names)
    tour_sql = ""
    tour_args: list = []
    scope_sql, tour_args = db.tournament_scope_sql(
        tournament_ids, "r.tournament_id"
    )
    tour_sql = " AND " + scope_sql + " "
    day_sql = ""
    if day == 2:
        day_sql = " AND p1.day2_flag = 1 AND p2.day2_flag = 1 "
    elif day == 1:
        day_sql = " AND p1.day2_flag = 0 AND p2.day2_flag = 0 "
    rows = []
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT r.result, p1.deck_archetype AS counter,
                   p2.deck_archetype AS target,
                   p1.division AS div
            FROM rounds r
            JOIN players p1 ON r.player1_id = p1.id
            JOIN players p2 ON r.player2_id = p2.id
            WHERE r.result IS NOT NULL AND p2.deck_archetype IN ({placeholders})
            {tour_sql} {day_sql}
            """,
            tuple(names) + tuple(tour_args),
        )
        rows = cur.fetchall()

    by_counter: dict[str, dict] = defaultdict(lambda: {"wins": 0, "losses": 0, "ties": 0})
    for r in rows:
        if division and division.lower() != "all" and r["div"] != division.lower():
            continue
        counter = r["counter"] or "Unknown"
        if counter in name_set:
            continue  # mirror / sibling-variant is not a counter
        if r["result"] == "win":
            by_counter[counter]["wins"] += 1
        elif r["result"] == "loss":
            by_counter[counter]["losses"] += 1
        elif r["result"] == "tie":
            by_counter[counter]["ties"] += 1

    candidates = []
    for counter, m in by_counter.items():
        games = m["wins"] + m["losses"] + m["ties"]
        if games < min_games:
            continue
        wr = (m["wins"] + 0.5 * m["ties"]) / games * 100 if games else 0
        candidates.append({
            "archetype": counter,
            "win_rate": round1(wr),
            "wins": m["wins"],
            "losses": m["losses"],
            "ties": m["ties"],
            "games": games,
        })

    # Rank by win_rate × √games so that both statistical significance
    # (sample size) and effectiveness (win rate) are required for a top rank.
    # A deck with 70% over 20 games outranks 90% over 3 games.
    def _score(c):
        return c["win_rate"] * math.sqrt(c["games"])

    favorable = [c for c in candidates if c["win_rate"] > 50.0]
    favorable.sort(key=_score, reverse=True)
    if len(favorable) >= n:
        return favorable[:n]
    # Fall back to the best available even if not >50%
    candidates.sort(key=_score, reverse=True)
    return candidates[:n]


def consensus_decklist(archetype: str,
                       division: Optional[str] = None,
                       tournament_ids: Optional[list[int]] = None) -> list[dict]:
    """Return only the 75%-agreement baseline, not a fabricated full deck."""
    return consensus_profile(archetype, division, tournament_ids)["baseline"]


def _consensus_profile_uncached(archetype: str,
                      division: Optional[str] = None,
                      tournament_ids: Optional[list[int]] = None) -> dict:
    """Summarize complete matching lists across both Day One and Day Two."""
    return _deck_list_pass(archetype, division, tournament_ids)["everyone"]


def _deck_summary(archetype, division, tournament_ids):
    fam = archetype_stats(division=division, merge_families=True,
                          tournament_ids=tournament_ids)
    summary = next((r for r in fam if r["archetype"] == archetype), None)
    if summary is None:
        var = archetype_stats(division=division, merge_families=False,
                              tournament_ids=tournament_ids)
        summary = next((r for r in var if r["archetype"] == archetype), None)
    return summary


def _opponent_shares(division, tournament_ids) -> dict:
    """Field share per opponent version. Matchup rows are versions, so a family
    share here would be counted once for the family and again for each version."""
    return {r["archetype"]: r["usage_share"]
            for r in archetype_stats(division=division, merge_families=False,
                                     tournament_ids=tournament_ids)}


def event_contents() -> dict:
    """{event id: players, players_by_division, named, lists_in, lists}, cached.

    `named` players have a known deck. `lists_in` players have their cards
    stored, counted as Settings counts them (scraper.decklist_coverage)."""
    def compute():
        with db.db_cursor() as cur:
            cur.execute(
                f"""
                SELECT p.tournament_id AS tid, p.division AS division, COUNT(*) AS players,
                       SUM(CASE WHEN {_unknown_sql("p")} THEN 0 ELSE 1 END) AS named,
                       SUM(CASE WHEN p.decklist_url IS NOT NULL AND s.player_id IS NOT NULL
                                 AND (p.final_standing IS NULL OR p.final_standing <=
                                      CASE WHEN p.division = 'masters' THEN ? ELSE ? END)
                                THEN 1 ELSE 0 END) AS lists_in
                FROM players p
                LEFT JOIN (SELECT DISTINCT player_id FROM decklists) s ON s.player_id = p.id
                GROUP BY p.tournament_id, p.division
                """, (_config.MAX_DECKLISTS_MASTERS, _config.MAX_DECKLISTS_PER_DIVISION))
            rows = [dict(r) for r in cur.fetchall()]
        out: dict = {}
        for r in rows:
            e = out.setdefault(str(r["tid"]), {"players": 0, "players_by_division": {},
                                               "named": 0, "lists_in": 0})
            e["players"] += r["players"]
            e["players_by_division"][r["division"]] = r["players"]
            e["named"] += r["named"] or 0
            e["lists_in"] += r["lists_in"] or 0
        for e in out.values():
            e["lists"] = ("none" if not e["named"]
                          else "some" if e["lists_in"] * 2 < e["players"] else "in")
        return out
    return _single_flight(_ck("event_contents"), compute)


_SIBLING_KEYS = ("archetype", "display_name", "player_count", "games", "usage_share",
                 "win_rate", "field_rate", "field_coverage")


def deck_siblings(archetype: str, division: Optional[str] = None,
                  tournament_ids: Optional[list[int]] = None,
                  scope: Optional[str] = None) -> dict:
    """{family, siblings}: the whole family, then each of its versions by players.

    A family with one version has nobody to compare with: an empty list."""
    fam = _family_of(archetype)
    names = _archetypes_for_label(fam)
    if len(names) < 2 or _is_unknown(archetype):
        return {"family": None, "siblings": []}

    def pick(merge):
        rows = archetype_stats(division=division, merge_families=merge, tournament_ids=tournament_ids)
        rows = [dict(r) for r in rows if (r["archetype"] == fam if merge else r["archetype"] in names)]
        attach_field_keys(rows, division, tournament_ids, "family" if merge else "variant", scope)
        return [{**{k: r.get(k) for k in _SIBLING_KEYS}, "is_current": r["archetype"] == archetype}
                for r in rows]
    family = pick(True)
    siblings = sorted(pick(False), key=lambda r: (-(r["player_count"] or 0), r["archetype"]))
    # The plain name of a family is also the name of one version: the page of
    # that name is the family's page.
    for r in siblings:
        r["is_current"] = r["is_current"] and archetype != fam
    return {"family": family[0] if family else None, "siblings": siblings}


def deck_display_name(label: str) -> str:
    """The version's full name when the family has one version, else the label."""
    names = _archetypes_for_label(label)
    return names[0] if len(names) == 1 else label


def deck_has_versions(archetype: str) -> bool:
    """True when the deck page will print a line of versions, so it can keep its place."""
    return not _is_unknown(archetype) and len(_archetypes_for_label(_family_of(archetype))) > 1


def _family_matchups(archetype, division, tournament_ids):
    """(family -> summed rate and games, mirror families, games floor)."""
    from .deck_signals import family_rates, matchup_floor
    rows = deck_matchups(archetype, division, tournament_ids)
    family = _family_of(archetype)
    # A version's own family is only a mirror when it has no sibling versions;
    # otherwise its real record against the siblings counts.
    names = set(_archetypes_for_label(archetype)) | {archetype}
    mirror = {family} if set(_archetypes_for_label(family)) <= names | {family} else set()
    return (family_rates(rows, _family_of), mirror,
            matchup_floor(sum(r["games"] for r in rows)))


def deck_field_rate(archetype, division=None, tournament_ids=None):
    """(rate or None, coverage percent) against the Day 1 field, by family.

    The one source for the deck page tile, the tier and the round projection.
    """
    from .deck_signals import deck_field_rate as compute
    rates, mirror, floor = _family_matchups(archetype, division, tournament_ids)
    shares = {r["archetype"]: r["usage_share"]
              for r in read_field_stats(division, tournament_ids, "family")}
    return compute(shares, rates, mirror, floor)


def _division_rounds_uncached(_name, division, tournament_ids):
    from .deck_signals import rounds_from_records
    flt_sql, flt_args = _player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"SELECT tid, day2, played, COUNT(*) AS n FROM ("
            f"SELECT p.tournament_id AS tid, COALESCE(p.day2_flag, 0) AS day2, "
            f"COALESCE(p.record_wins, 0) + COALESCE(p.record_losses, 0) "
            f"+ COALESCE(p.record_ties, 0) AS played "
            f"FROM players p WHERE 1=1 {flt_sql}) recs GROUP BY tid, day2, played",
            tuple(flt_args))
        return rounds_from_records(
            [(r["tid"], r["day2"], r["played"], r["n"]) for r in cur.fetchall()])


def division_rounds(division: Optional[str] = None,
                    tournament_ids: Optional[list[int]] = None) -> dict[int, int]:
    """{1: Day 1 rounds, 2: Day 2 rounds} for a division, measured from records.

    Masters and All keep 9 and 6. An unfinished pick falls back to the current
    meta, then to 9 and 6.
    """
    from .deck_signals import DEFAULT_ROUNDS, FIXED_ROUNDS_DIVISIONS
    div = (division or "all").lower()
    if div in FIXED_ROUNDS_DIVISIONS:
        return dict(DEFAULT_ROUNDS)
    for ids in ([tournament_ids, None] if tournament_ids is not None else [None]):
        found = _cached_deck_call("division_rounds", _division_rounds_uncached,
                                  None, div, ids)
        if found:
            return dict(found)
    return dict(DEFAULT_ROUNDS)


def _deck_matchup_signals_uncached(archetype, division=None, tournament_ids=None):
    from .deck_signals import build_signals
    names = _archetypes_for_label(archetype)
    return build_signals(
        deck_matchups(archetype, division, tournament_ids),
        set(names) | {archetype},
        _opponent_shares(division, tournament_ids),
        division_rounds(division, tournament_ids)[1],
    )


def _deck_family_signals_uncached(archetype, division=None, tournament_ids=None):
    from .deck_signals import family_signals
    rates, mirror, _floor = _family_matchups(archetype, division, tournament_ids)
    shares = {r["archetype"]: r["usage_share"]
              for r in read_field_stats(division, tournament_ids, "family")}
    return family_signals(rates, mirror, shares,
                          division_rounds(division, tournament_ids)[1],
                          {f: deck_display_name(f) for f in rates})


def deck_family_signals(archetype: str, division: Optional[str] = None,
                        tournament_ids: Optional[list[int]] = None) -> dict:
    """deck_matchup_signals with one row per deck family (cached)."""
    return _cached_deck_call("deck_family_signals", _deck_family_signals_uncached,
                             archetype, division, tournament_ids)


def deck_known(label: str) -> bool:
    """True when `label` names a deck, a family or Unknown in the stored lists.

    With no players stored at all (first start) nothing can be called wrong.
    """
    if not label or label.strip().lower() == "unknown":
        return True
    _archetypes_for_label(label)  # fills the shared list of names
    names = _archetypes_for_label_all_names
    return not names or any(n == label or _family_of(n) == label for n in names)


def decks_named(typed: str) -> list[str]:
    """Stored deck names that hold every typed word (see db.fold_name)."""
    words = db.fold_name(typed)
    if not words:
        return []
    _archetypes_for_label("Unknown")  # fills the shared list of names
    return [n for n in _archetypes_for_label_all_names if n and db.words_match(n, words)]


def real_deck_name(label: str) -> Optional[str]:
    """The stored spelling of a name typed in another case, else None."""
    want = " ".join((label or "").split()).casefold()
    if not want:
        return None
    if want == "unknown":
        return "Unknown"
    _archetypes_for_label(label)
    names = _archetypes_for_label_all_names
    for name in [_family_of(n) for n in names] + list(names):
        if name and name.casefold() == want:
            return name
    return None


def is_family_label(label: str) -> bool:
    """True when `label` is a deck family, not one version of it."""
    return any(_family_of(n) == label for n in _archetypes_for_label(label))


SIMILAR_NAME = 0.6


def _name_likeness(want: str, name: str) -> float:
    """0 to 1: how alike two names are, as a whole or by one long word."""
    import difflib
    def ratio(a, b):
        return difflib.SequenceMatcher(None, a, b).ratio()
    # Short words ("box", "ex", "n's") say nothing about which deck was meant.
    words = max((ratio(a, b) for a in want.split() if len(a) > 3
                 for b in name.split() if len(b) > 3), default=0)
    # One shared word must be nearly right to count on its own.
    return max(ratio(want, name), words * 0.95 if words >= 0.75 else 0)


def most_played_decks(n: int = 3) -> list[dict]:
    """[{archetype, display_name, label}]: the biggest named Masters decks."""
    rows = sorted((r for r in archetype_stats(division="masters", merge_families=True)
                   if not r.get("is_unknown")), key=lambda r: -(r.get("usage_share") or 0))
    return [{"archetype": r["archetype"], "display_name": deck_display_name(r["archetype"]),
             "label": deck_display_name(r["archetype"])} for r in rows[:n]]


def closest_decks(label: str, n: int = 3) -> list[dict]:
    """[{archetype, display_name, label}]: the decks a mistyped name most likely meant.

    Only names at least SIMILAR_NAME alike; an empty list when nothing is close.

    A family and its only version are one deck, so they are offered once. Where
    a family has several versions the label says which of the two a page is.
    """
    _archetypes_for_label(label)
    shown = {}  # what to compare -> page to open
    for raw in _archetypes_for_label_all_names:
        fam = _family_of(raw)
        if raw.strip().lower() in _PLACEHOLDER_ARCHETYPES:
            continue
        shown.setdefault(fam.lower(), fam)
        shown.setdefault(raw.lower(), raw)
    want = " ".join((label or "").replace("-", " ").replace("_", " ").lower().split())
    score = {}
    for key, page in shown.items():
        score[page] = max(score.get(page, 0), _name_likeness(want, key))
    top = sorted((p for p in score if score[p] >= SIMILAR_NAME), key=lambda p: (-score[p], len(p), p))
    out, seen = [], set()
    for p in top:
        fam = _family_of(p)
        several = len(_archetypes_for_label(fam)) > 1
        page = p if several else fam
        if page in seen:
            continue
        seen.add(page)
        name = deck_display_name(page)
        label = name if not several else f"{name} (all versions)" if page == fam else f"{name} (version)"
        out.append({"archetype": page, "display_name": name, "label": label})
        if len(out) == n:
            break
    return out


def deck_matchup_signals(archetype: str, division: Optional[str] = None,
                         tournament_ids: Optional[list[int]] = None) -> dict:
    """Favorable / unfavorable matchup signals from exact counts (cached)."""
    return _cached_deck_call("deck_matchup_signals", _deck_matchup_signals_uncached,
                             archetype, division, tournament_ids)


def version_player_ids(archetype, card_name, min_qty, division=None, tournament_ids=None):
    """Day 2 players with a complete list that runs `card_name` at least `min_qty` times."""
    from .deck_consensus import is_complete_list
    out = []
    for pid, day2, cards in _stream_player_lists(archetype, division, tournament_ids):
        if not day2 or not is_complete_list(cards):
            continue
        qty = sum(c["quantity"] for c in cards if c["card_name"] == card_name)
        if qty >= min_qty:
            out.append(pid)
    return out


def deck_round_projection(archetype: str, division: Optional[str] = None,
                          tournament_ids: Optional[list[int]] = None,
                          field: int = 1, event: str = "avg",
                          scope: Optional[str] = None) -> dict:
    """Expected wins over one day's rounds against the field."""
    from .deck_signals import round_projection
    day2 = field == 2
    div = (division or "all").lower()
    ev_ids = tournament_ids
    scope_arg = scope
    if event != "avg" and str(event).isdigit():
        ev_ids, scope_arg = [int(event)], None
    else:
        event = "avg"
    rounds = division_rounds(div, ev_ids)[2 if day2 else 1]
    stats = read_field_stats(div, ev_ids, "family", day2=day2, scope=scope_arg)
    shares_rows = [{"opponent": r["archetype"], "share": r["usage_share"]} for r in stats]
    rates, mirror, floor = _family_matchups(archetype, division, tournament_ids)
    tile_rate = deck_verdict(archetype, division, tournament_ids)["field_weighted_win_rate"]
    out = round_projection(shares_rows, rates, mirror, tile_rate, floor, rounds)
    # Tournaments in scope with the division's player count.
    scope_sql, scope_args = db.tournament_scope_sql(tournament_ids, "t.id")
    div_sql, div_args = "", []
    if div != "all":
        div_sql, div_args = " AND p.division = ? ", [div]
    with db.db_cursor() as cur:
        cur.execute(
            f"SELECT t.id AS id, t.name AS name, COUNT(p.id) AS players "
            f"FROM tournaments t JOIN players p ON p.tournament_id = t.id "
            f"WHERE {scope_sql} {div_sql} GROUP BY t.id, t.name, t.date "
            f"ORDER BY t.date DESC, t.id DESC",
            tuple(scope_args) + tuple(div_args))
        events = [dict(r) for r in cur.fetchall()]
    day1 = read_field_stats(div, ev_ids, "family", scope=scope_arg)
    first = day1[0] if day1 else {}
    total_players = int(first.get("total_players") or 0)
    n_events = int(first.get("events") or 0) or 1
    if event == "avg":
        label = f"an average {div.title()} event"
        players = round(total_players / n_events)
        eid = "avg"
    else:
        match = next((e for e in events if e["id"] == int(event)), None)
        label = match["name"] if match else f"event {event}"
        players = int(match["players"]) if match else total_players
        eid = int(event)
    for r in out["rows"]:
        r["display_name"] = deck_display_name(r["opponent"])
    out.update({"field": 2 if day2 else 1,
                "event": {"id": eid, "label": label, "players": players},
                "events": events})
    return out


def _deck_verdict_uncached(archetype, division=None, tournament_ids=None):
    from .deck_signals import field_weighted, tier_for
    summary = _deck_summary(archetype, division, tournament_ids) or {}
    usage = float(summary.get("usage_share") or 0)
    players = int(summary.get("player_count") or 0)
    wins = int(summary.get("wins") or 0)
    losses = int(summary.get("losses") or 0)
    ties = int(summary.get("ties") or 0)
    games = wins + losses + ties
    raw = (wins + 0.5 * ties) * 100 / games if games else 0.0
    weighted, coverage = deck_field_rate(archetype, division, tournament_ids)
    rate = weighted if weighted is not None else raw
    fstats = field_stats_by_archetype(division, tournament_ids, "family")
    f = fstats.get(archetype) or fstats.get(_family_of(archetype)) or {}
    cut_index = f.get("cut_index")
    cut_slots = int(f.get("cut_slots") or 0)
    tier, label = tier_for(usage, weighted, players, cut_index, cut_slots)

    # The dashboard's own rows, so both pages give one trend. A version page
    # reads the version's row, not its family's.
    t = fstats.get(archetype) or field_stats_by_archetype(
        division, tournament_ids, "variant").get(archetype) or {}
    trend = trend_block(t)
    return {
        "field_weighted_win_rate": round1(rate),
        "weighted": weighted is not None,
        "field_coverage": round1(coverage),
        "raw_win_rate": round1(raw),
        "deck_games": games, "deck_wins": wins, "deck_losses": losses,
        "deck_ties": ties,
        "tier": tier, "tier_label": label,
        "trend": {
            **trend,
            "recent_share": round1(usage if trend["recent_share"] is None
                                   else trend["recent_share"]),
            "baseline_share": (None if trend["baseline_share"] is None
                               else round1(trend["baseline_share"])),
            "overall_share": round1(usage),
        },
        "usage_share": round1(usage),
        "cut_index": cut_index,
        "cut_band": f.get("cut_band"),
        "cut_slots": cut_slots,
    }


def deck_verdict(archetype: str, division: Optional[str] = None,
                 tournament_ids: Optional[list[int]] = None) -> dict:
    return _cached_deck_call("deck_verdict", _deck_verdict_uncached,
                             archetype, division, tournament_ids)


_DECK_LIST_CHUNK = 300


def _stream_player_lists(archetype, division=None, tournament_ids=None,
                         only_ids=None):
    """Yield (player_id, day2_flag, rows) one player at a time.

    Decklist rows are read in small chunks of players, so memory stays flat
    however many lists the deck has. Players with no decklist rows are skipped.
    `only_ids` restricts the walk to those player ids.
    """
    names = _archetypes_for_label(archetype)
    ph = ",".join("?" * len(names))
    flt_sql, flt_args = _player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"SELECT p.id, p.day2_flag FROM players p "
            f"WHERE p.deck_archetype IN ({ph}) {flt_sql} ORDER BY p.id",
            tuple(names) + tuple(flt_args),
        )
        players = [(int(r["id"]), int(r["day2_flag"] or 0)) for r in cur.fetchall()]
    if only_ids is not None:
        wanted = set(only_ids)
        players = [pl for pl in players if pl[0] in wanted]
    for start in range(0, len(players), _DECK_LIST_CHUNK):
        chunk = players[start:start + _DECK_LIST_CHUNK]
        marks = ",".join("?" * len(chunk))
        by_player: dict[int, list] = {pid: [] for pid, _ in chunk}
        with db.db_cursor() as cur:
            cur.execute(
                f"SELECT player_id, card_name, card_type, quantity, set_code, "
                f"card_number FROM decklists WHERE player_id IN ({marks})",
                tuple(pid for pid, _ in chunk),
            )
            for r in cur.fetchall():
                by_player[int(r["player_id"])].append(dict(r))
        for pid, day2 in chunk:
            cards = by_player.pop(pid)
            if cards:
                yield pid, day2, cards


def _deck_player_count_uncached(archetype, division=None, tournament_ids=None):
    names = _archetypes_for_label(archetype)
    ph = ",".join("?" * len(names))
    flt_sql, flt_args = _player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"SELECT COUNT(*) AS n FROM players p "
            f"WHERE p.deck_archetype IN ({ph}) {flt_sql}",
            tuple(names) + tuple(flt_args))
        return int(cur.fetchone()["n"])


def deck_core(archetype: str, division: Optional[str] = None,
              tournament_ids: Optional[list[int]] = None) -> dict:
    """80% shared core plus ranked flex choices."""
    from .deck_consensus import AGREEMENT_THRESHOLD
    profile = consensus_profile(archetype, division, tournament_ids)
    total_players = _cached_deck_call(
        "deck_player_count", _deck_player_count_uncached,
        archetype, division, tournament_ids)
    summary = profile["summary"]
    flex = []
    for v in profile["variations"]:
        row = dict(v)
        row["slot_cost"] = v["max_quantity"] - v["baseline_quantity"]
        flex.append(row)
    flex.sort(key=lambda r: (-r["variation_frequency"], r["card_name"]))
    complete = summary["total_lists"]
    return {
        "threshold": AGREEMENT_THRESHOLD,
        "locked_cards": summary["baseline_card_count"],
        "flex_slots": summary["flex_slots"],
        "complete_lists": complete,
        "total_players": total_players,
        "coverage_pct": round(complete * 100 / total_players, 1) if total_players else 0.0,
        "baseline": profile["baseline"],
        "flex": flex,
    }


class _LazyCandidate(dict):
    """Featured-list candidate whose card counts load only when compared."""

    def __init__(self, base, load_counts):
        super().__init__(base)
        self._load_counts = load_counts

    def __missing__(self, key):
        if key != "counts":
            raise KeyError(key)
        value = self._load_counts(self["player"]["id"])
        self[key] = value
        return value


def _featured_lists_uncached(archetype, division=None, tournament_ids=None):
    from .deck_signals import (
        FEATURED_QUOTAS, baseline_diff, list_counts, select_featured)
    # Cross-division view: the page's division only decides whose lists lead.
    players = players_for_archetype(archetype, None, tournament_ids)
    if not players:
        return []
    profile = consensus_profile(archetype, division, tournament_ids)
    base_qty = {(c["card_name"], c["card_type"]): c["quantity"]
                for c in profile["baseline"]}
    printings = {(c["card_name"], c["card_type"]): (c["set_code"], c["card_number"])
                 for c in profile["baseline"]}
    tids = sorted({p["tournament_id"] for p in players})
    ph = ",".join("?" * len(tids))
    with db.db_cursor() as cur:
        cur.execute(
            f"SELECT tournament_id, division, COUNT(*) AS n FROM players "
            f"WHERE tournament_id IN ({ph}) GROUP BY tournament_id, division",
            tuple(tids))
        sizes = {(r["tournament_id"], r["division"]): r["n"] for r in cur.fetchall()}

    def load_cards(player_id):
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT card_name, card_type, quantity, set_code, card_number "
                "FROM decklists WHERE player_id = ?", (player_id,))
            return [dict(r) for r in cur.fetchall()]

    # players_for_archetype only returns Day 2 players whose list is a complete
    # 60 cards, so every candidate has a usable list. Counts are read one
    # player at a time, only for the finishers the selection actually compares.
    candidates = []
    for p in players:
        standing = p.get("final_standing")
        size = sizes.get((p["tournament_id"], p.get("division"))) or 0
        if not standing or not size:
            continue
        candidates.append(_LazyCandidate({
            "name": p["name"], "tournament_id": p["tournament_id"],
            "division": p.get("division"),
            "tournament_date": p.get("tournament_date"),
            "event_size": size, "place_pct": standing / size,
            "player": p,
        }, lambda pid: list_counts(load_cards(pid))))
    out = []
    for c in select_featured(candidates, quotas=FEATURED_QUOTAS,
                             lead=(division or "masters").lower()):
        p = c["player"]
        cards = load_cards(p["id"])
        out.append({
            "player_id": p["id"], "name": p["name"], "division": p.get("division"),
            "final_standing": p["final_standing"],
            "tournament_id": p["tournament_id"],
            "tournament_name": p["tournament_name"],
            "event_size": c["event_size"],
            "place_pct": round(c["place_pct"], 4),
            "diff": baseline_diff(cards, base_qty, printings),
            "decklist": [
                {"card_name": x["card_name"], "card_type": x["card_type"],
                 "quantity": x["quantity"], "set_code": x["set_code"],
                 "card_number": x["card_number"]}
                for x in sorted(cards, key=lambda x: (x["card_type"] or "", x["card_name"]))
            ],
        })
    return out


def featured_lists(archetype: str, division: Optional[str] = None,
                   tournament_ids: Optional[list[int]] = None) -> list[dict]:
    """Up to eight Day 2 lists (all divisions) that differ pairwise by 5+ cards."""
    return _cached_deck_call("featured_lists", _featured_lists_uncached,
                             archetype, division, tournament_ids)


class _ListViz:
    """Card type totals and copy-count spread, one player list at a time."""

    def __init__(self):
        self.lists = 0
        self.types = defaultdict(int)
        self.cards: dict[str, dict] = {}

    def add(self, cards) -> None:
        self.lists += 1
        copies: dict[str, int] = {}
        for c in cards:
            qty = int(c["quantity"] or 0)
            ct = (c["card_type"] or "Other").strip().title()
            self.types[ct if ct in ("Pokemon", "Trainer", "Energy") else "Other"] += qty
            self.cards.setdefault(c["card_name"], {
                "card_type": c["card_type"] or "Other", "copies": defaultdict(int)})
            copies[c["card_name"]] = copies.get(c["card_name"], 0) + qty
        for name, qty in copies.items():
            self.cards[name]["copies"][qty] += 1

    def result(self) -> dict:
        n = max(self.lists, 1)
        flex = []
        for name, card in self.cards.items():
            copies = dict(card["copies"])
            absent = self.lists - sum(copies.values())
            if absent:
                copies[0] = copies.get(0, 0) + absent
            present = sum(c for qty, c in copies.items() if qty > 0)
            if present < 2:
                continue
            total = sum(qty * c for qty, c in copies.items())
            squares = sum(qty * qty * c for qty, c in copies.items())
            std = ((n * squares - total * total) ** 0.5) / n
            if std < 0.4:  # Boring: same copy count across the board.
                continue
            flex.append({
                "card_name": name, "card_type": card["card_type"],
                "mean": round(total / n, 2), "std": round(std, 2),
                "min": min(copies), "max": max(copies),
                "lists_present": present, "total_lists": n,
            })
        flex.sort(key=lambda r: (r["std"], r["lists_present"]), reverse=True)
        return {
            "card_type_breakdown": [
                {"type": t, "quantity": self.types[t]}
                for t in ("Pokemon", "Trainer", "Energy", "Other") if self.types[t] > 0],
            "flex_slot_variance": flex[:8],
            "total_lists": n,
        }


def _deck_list_pass_uncached(archetype, division=None, tournament_ids=None):
    from .deck_consensus import ConsensusBuilder
    everyone, day2, viz = ConsensusBuilder(), ConsensusBuilder(), _ListViz()
    for _pid, day2_flag, cards in _stream_player_lists(archetype, division, tournament_ids):
        tally = ConsensusBuilder.tally(cards)
        everyone.add_tally(tally)
        if day2_flag == 1:
            day2.add_tally(tally)
        viz.add(cards)
    return {"everyone": everyone.result(), "day2": day2.result(), "viz": viz.result()}


def _deck_list_pass(archetype, division=None, tournament_ids=None) -> dict:
    """Consensus, Day 2 consensus and chart counts from one read of the lists."""
    return _cached_deck_call("deck_list_pass", _deck_list_pass_uncached,
                             archetype, division, tournament_ids)


def _day2_delta_uncached(archetype, division=None, tournament_ids=None):
    from .deck_signals import day2_delta as compute

    def freq(profile):
        out = {}
        for r in profile["baseline"] + profile["variations"]:
            out.setdefault((r["card_name"], r["card_type"]), r)
        return out

    lists = _deck_list_pass(archetype, division, tournament_ids)
    everyone, day2 = lists["everyone"], lists["day2"]
    return compute(freq(everyone), freq(day2),
                   day2["summary"]["total_lists"], everyone["summary"]["total_lists"])


def day2_delta(archetype: str, division: Optional[str] = None,
               tournament_ids: Optional[list[int]] = None) -> dict:
    return _cached_deck_call("day2_delta", _day2_delta_uncached,
                             archetype, division, tournament_ids)


def player_decklist(player_id: int) -> list[dict]:
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT card_name, card_type, quantity, set_code, card_number "
            "FROM decklists "
            "WHERE player_id = ? ORDER BY card_type, card_name",
            (player_id,),
        )
        return [dict(r) for r in cur.fetchall()]


def _headline_card_from_decklist(cards: list[dict]) -> dict | None:
    """Choose a precise cover-card hint from one player's submitted decklist."""
    totals: dict[tuple[str, str, str], int] = {}
    for card in cards:
        if (card.get("card_type") or "").lower() != "pokemon":
            continue
        name = (card.get("card_name") or "").strip()
        card_set = (card.get("set_code") or "").strip()
        card_number = (card.get("card_number") or "").strip()
        if not name or not card_set or not card_number:
            continue
        try:
            quantity = int(card.get("quantity") or 0)
        except (TypeError, ValueError):
            quantity = 0
        key = (name, card_set, card_number)
        totals[key] = totals.get(key, 0) + quantity

    if not totals:
        return None
    name, card_set, card_number = min(
        totals,
        key=lambda item: (-totals[item], item[0].casefold(), item[1], item[2]),
    )
    return {
        "card_name": name,
        "card_set": card_set,
        "card_number": card_number,
    }


def player_headline_card(
    player_id: int, decklist: list[dict] | None = None
) -> dict | None:
    """Return the precise cover-card hint for one player's own decklist."""
    return _headline_card_from_decklist(
        player_decklist(player_id) if decklist is None else decklist
    )


def player_headline_cards(player_ids: list[int]) -> dict[int, dict | None]:
    """Return precise cover-card hints for many players with one decklist query."""
    if not player_ids:
        return {}
    unique_ids = list(dict.fromkeys(player_ids))
    placeholders = ",".join("?" * len(unique_ids))
    grouped: dict[int, list[dict]] = {player_id: [] for player_id in unique_ids}
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT player_id, card_name, card_type, quantity, set_code, card_number
            FROM decklists
            WHERE player_id IN ({placeholders}) AND card_type = 'Pokemon'
            """,
            tuple(unique_ids),
        )
        for row in cur.fetchall():
            grouped[int(row["player_id"])].append(dict(row))
    return {
        player_id: _headline_card_from_decklist(cards)
        for player_id, cards in grouped.items()
    }


def player_own_cards(player_ids: list[int]) -> dict[int, dict | None]:
    """The Pokemon that sets each list apart: the one the fewest of these lists run.

    None when a list runs nothing that at least half of the others leave out."""
    unique_ids = list(dict.fromkeys(player_ids))
    if len(unique_ids) < 2:
        return {}
    lists: dict[int, dict[str, dict]] = {}
    with db.db_cursor() as cur:
        for start in range(0, len(unique_ids), 500):  # a database limits how many names one question may hold
            some = unique_ids[start:start + 500]
            cur.execute(
                "SELECT player_id, card_name, set_code, card_number FROM decklists "
                f"WHERE player_id IN ({','.join('?' * len(some))}) AND card_type = 'Pokemon'",
                tuple(some),
            )
            for row in cur.fetchall():
                name = (row["card_name"] or "").strip()
                if name and row["set_code"] and row["card_number"]:
                    lists.setdefault(int(row["player_id"]), {}).setdefault(name, {
                        "card_name": name,
                        "card_set": str(row["set_code"]).strip(),
                        "card_number": str(row["card_number"]).strip(),
                    })
    runs = Counter(name for cards in lists.values() for name in cards)
    out: dict[int, dict | None] = {}
    for player_id, cards in lists.items():
        name = min(cards, key=lambda n: (runs[n], n.casefold()))
        out[player_id] = cards[name] if runs[name] * 2 < len(lists) else None
    return out


def _players_for_archetype_uncached(archetype: str,
                          division: Optional[str] = None,
                          tournament_ids: Optional[list[int]] = None) -> list[dict]:
    names = _archetypes_for_label(archetype)
    placeholders = ",".join("?" * len(names))
    flt_sql, flt_args = _player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT p.id, p.name, p.division, p.final_standing, p.deck_archetype,
                   p.day2_flag,
                   p.record_wins, p.record_losses, p.record_ties,
                   t.name AS tournament_name, t.id AS tournament_id,
                   t.date AS tournament_date
            FROM players p
            JOIN tournaments t ON p.tournament_id = t.id
            WHERE p.deck_archetype IN ({placeholders}) {flt_sql}
              AND p.day2_flag = 1
              AND p.id IN (
                  SELECT player_id FROM decklists GROUP BY player_id
                  HAVING SUM(quantity) = 60 AND MIN(quantity) > 0
              )
            ORDER BY p.final_standing ASC NULLS LAST,
                     t.date DESC NULLS LAST, t.name ASC, p.name ASC, p.id ASC
            """,
            tuple(names) + tuple(flt_args),
        )
        players = [dict(r) for r in cur.fetchall()]

    # Keep deck-detail player art scoped to each player's own submitted list.
    # Do not use the archetype headline card here: it may belong to another
    # player's list and would make the roster art misleading.
    hints = player_headline_cards([player["id"] for player in players])
    urls = _card_image.resolve_hints_parallel(
        [hints.get(player["id"]) for player in players],
        cache_only=True,
    )
    for player, hint, url in zip(
        players,
        [hints.get(player["id"]) for player in players],
        urls,
    ):
        player["card_hint"] = hint
        player["card_image_url"] = url
    # The picture of a row in "Every list": what this list runs and most others do not.
    own = player_own_cards([player["id"] for player in players])
    own_urls = _card_image.resolve_hints_parallel(
        [own.get(player["id"]) for player in players], cache_only=True)
    for player, url in zip(players, own_urls):
        player["own_card"] = own.get(player["id"])
        player["own_card_image_url"] = url
    return players


def anti_meta_stats(
    division: Optional[str] = None,
    tournament_ids: Optional[list[int]] = None,
    day: Optional[int] = None,
) -> dict:
    """Compute Lillie's Clefairy EX anti-meta relevance stats.

    Targets: any archetype whose family is Dragapult, Raging Bolt, or any
    Lucario variant (all are Dragon or Fighting types weak to Psychic).

    The answer already holds Day 1, Day 2 and top cut side by side, so `day`
    changes nothing: every day filter shares the one cached result.

    Returns:
        {
          "total_players": int,
          "targets": [
            { "family": str, "player_count": int, "pct": float,
              "day2_count": int, "day2_pct": float,
              "topcut_count": int, "topcut_pct": float }
          ],
          "combined_pct": float,          # % of field running ≥1 target deck
          "combined_topcut_pct": float,   # same but among day-2 players only
          "has_topcut_data": bool,
          "recommendation": str,          # "skip" | "1-copy" | "2-copy"
          "recommendation_reason": str,
        }
    """
    def _fill_target_card_fields(value: dict) -> dict:
        _fill_card_fields(value.get("targets", []), "family", division, tournament_ids)
        return value

    _key = _ck("anti_meta_stats", division, tournament_ids, None)
    _val, _hit = _cget(_key)
    if _hit:
        return _fill_target_card_fields(_val)
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_leader, _sf_evt, _val = _sf_follow(_key, _sf_evt)
        if not _sf_leader:
            return _fill_target_card_fields(_val)

    try:
        result = _anti_meta_uncached(division, tournament_ids)
        _cput(_key, result)
        return result
    finally:
        if _sf_leader:
            _sf_release(_key, _sf_evt)


def _anti_meta_uncached(division, tournament_ids) -> dict:
    base = _event_base(division, tournament_ids)
    flt_sql, flt_args = _player_filter(division, tournament_ids)
    # Named decks from events with lists, like every other share.
    brackets = (64, 32, 16, 8)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT p.deck_archetype AS arch, p.tournament_id AS tid, p.division AS div,
                   COUNT(*) AS players, SUM(p.day2_flag) AS day2,
                   {", ".join(f"SUM(CASE WHEN p.day2_flag = 1 AND p.final_standing BETWEEN 1 AND {b} THEN 1 ELSE 0 END) AS top{b}" for b in brackets)}
            FROM players p
            WHERE 1=1 {flt_sql}
            GROUP BY p.deck_archetype, p.tournament_id, p.division
            """,
            flt_args,
        )
        rows = [dict(r) for r in cur.fetchall()
                if (r["tid"], r["div"]) in base["pairs"] and not _is_unknown(r["arch"])]

    # Families we target (case-insensitive prefix match via _family_of).
    _TARGET_FAMILIES = frozenset({"Dragapult", "Raging Bolt", "Lucario", "Mega Lucario"})

    def _is_target(archetype: Optional[str]) -> str | None:
        """Return the canonical family name if this archetype is a target, else None."""
        if not archetype:
            return None
        fam = _family_of(archetype)
        # Lucario variants: "Lucario" or "Mega Lucario" both collapse to "Lucario"
        if fam in ("Mega Lucario", "Lucario"):
            return "Lucario"
        if fam in _TARGET_FAMILIES:
            return fam
        return None

    total = sum(r["players"] for r in rows)
    day2_total = sum(r["day2"] or 0 for r in rows)

    # Derive a top-cut bracket threshold from the Day-2 population:
    # standard Pokemon TCG Regionals playoff sizes.
    if day2_total >= 128:
        _topcut_threshold = 64
    elif day2_total >= 64:
        _topcut_threshold = 32
    elif day2_total >= 32:
        _topcut_threshold = 16
    elif day2_total >= 16:
        _topcut_threshold = 8
    else:
        _topcut_threshold = 0  # not enough day-2 data for a meaningful cut
    _top = f"top{_topcut_threshold}"
    topcut_total = sum(r.get(_top) or 0 for r in rows)

    # Aggregate per target family
    family_counts: dict[str, dict] = {}
    counted: dict[str, dict[str, int]] = {}  # target -> {deck family: players}
    for r in rows:
        fam = _is_target(r["arch"])
        if fam is None:
            continue
        parts = counted.setdefault(fam, {})
        deck = _family_of(r["arch"])
        parts[deck] = parts.get(deck, 0) + r["players"]
        g = family_counts.setdefault(fam, {
            "family": fam, "player_count": 0, "day2_count": 0, "topcut_count": 0,
        })
        g["player_count"] += r["players"]
        g["day2_count"] += r["day2"] or 0
        g["topcut_count"] += r.get(_top) or 0

    # Build per-family output sorted by player count desc
    target_order = ["Dragapult", "Raging Bolt", "Lucario"]
    targets = []
    for fam in target_order:
        g = family_counts.get(fam)
        if g is None:
            targets.append({
                "family": fam, "player_count": 0, "pct": 0.0,
                "day2_count": 0, "day2_pct": 0.0,
                "topcut_count": 0, "topcut_pct": 0.0,
            })
            continue
        pct = g["player_count"] / total * 100 if total else 0.0
        day2_pct = g["day2_count"] / day2_total * 100 if day2_total else 0.0
        topcut_pct = g["topcut_count"] / topcut_total * 100 if topcut_total else 0.0
        targets.append({
            "family": fam,
            "player_count": g["player_count"],
            "pct": round(pct, 1),
            "day2_count": g["day2_count"],
            "day2_pct": round(day2_pct, 1),
            "topcut_count": g["topcut_count"],
            "topcut_pct": round(topcut_pct, 1),
        })

    hints = card_hints_for([t["family"] for t in targets], division, tournament_ids)
    for t in targets:
        t["card_hint"] = hints[t["family"]][0]
        # Full names of the decks counted: the Lucario target holds two.
        parts = counted.get(t["family"]) or {t["family"]: 0}
        t["display_name"] = " + ".join(
            deck_display_label(d) for d in sorted(parts, key=lambda d: (-parts[d], d)))
        t["card_image_url"] = _card_image.resolve_hint(
            t["card_hint"], cache_only=True
        ) if t["card_hint"] else None

    # Combined: any player on a target deck
    combined_count = sum(g["player_count"] for g in family_counts.values())
    combined_day2 = sum(g["day2_count"] for g in family_counts.values())
    combined_topcut = sum(g["topcut_count"] for g in family_counts.values())
    combined_pct = combined_count / total * 100 if total else 0.0
    combined_day2_pct = combined_day2 / day2_total * 100 if day2_total else 0.0
    combined_topcut_pct = combined_topcut / topcut_total * 100 if topcut_total else 0.0

    # Copy recommendation based on combined % of full field
    if combined_pct >= 40:
        rec = "2-copy"
        rec_reason = f"{combined_pct:.0f}% of the field runs a deck weak to it. Worth 1 or 2 slots if you expect to meet them."
    elif combined_pct >= 22:
        rec = "1-copy"
        rec_reason = f"{combined_pct:.0f}% of the field runs a deck weak to it. Worth a slot if you expect to meet them."
    else:
        rec = "skip"
        rec_reason = f"Only {combined_pct:.0f}% of the field runs a deck weak to it. Worth a slot only if you expect to meet them."

    return {
        "total_players": total,
        "day2_total": day2_total,
        "topcut_total": topcut_total,
        "topcut_threshold": _topcut_threshold,
        "targets": targets,
        "combined_pct": round(combined_pct, 1),
        "combined_day2_pct": round(combined_day2_pct, 1),
        "combined_topcut_pct": round(combined_topcut_pct, 1),
        "has_topcut_data": day2_total > 0,
        "has_bracket_data": topcut_total > 0,
        "recommendation": rec,
        "recommendation_reason": rec_reason,
        "card_results": _card_results_against(_TECH_CARD, _is_target, division, tournament_ids),
    }


_TECH_CARD = "Lillie's Clefairy ex"


def _card_results_against(card, is_target, division, tournament_ids) -> dict:
    """{with, without}: how lists with and without `card` did against the target
    decks. Published lists only, no mirrors. A comparison of different decks:
    the page says so, because the gap is not the effect of the card."""
    out = {}
    slots = {"win": ("wins", "losses"), "loss": ("losses", "wins"), "tie": ("ties", "ties")}
    got = {True: {"wins": 0, "losses": 0, "ties": 0}, False: {"wins": 0, "losses": 0, "ties": 0}}
    scope_sql, scope_args = db.tournament_scope_sql(tournament_ids, "r.tournament_id")
    div_sql, div_args = "", []
    if division and division.lower() != "all":
        div_sql, div_args = " AND p1.division = ? ", [division.lower()]
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT a1, a2, result, c1, c2, COUNT(*) AS n FROM (
                SELECT p1.deck_archetype AS a1, p2.deck_archetype AS a2, r.result AS result,
                       CASE WHEN p1.id IN (SELECT player_id FROM decklists WHERE card_name = ?) THEN 1 ELSE 0 END AS c1,
                       CASE WHEN p2.id IN (SELECT player_id FROM decklists WHERE card_name = ?) THEN 1 ELSE 0 END AS c2
                FROM rounds r
                JOIN players p1 ON r.player1_id = p1.id
                JOIN players p2 ON r.player2_id = p2.id
                WHERE r.result IS NOT NULL AND {scope_sql} {div_sql}
            ) seats
            GROUP BY a1, a2, result, c1, c2
            """, tuple([card, card] + list(scope_args) + div_args))
        for r in cur.fetchall():
            if r["result"] not in slots:
                continue
            for flip, me, foe, runs in ((0, "a1", "a2", "c1"), (1, "a2", "a1", "c2")):
                them = is_target(r[foe])
                # A deck is named only when its list is published.
                if them is None or _is_unknown(r[me]) or is_target(r[me]) == them:
                    continue
                got[bool(r[runs])][slots[r["result"]][flip]] += r["n"]
    for key, s in (("with", got[True]), ("without", got[False])):
        games = sum(s.values())
        out[key] = {"games": games, "win_rate": rate1(s["wins"], s["losses"], s["ties"])}
    return out


def deck_viz(archetype: str,
             division: Optional[str] = None,
             tournament_ids: Optional[list[int]] = None) -> dict:
    """Standings distribution + card-type donut + flex-slot variance for one archetype."""
    names = _archetypes_for_label(archetype)
    placeholders = ",".join("?" * len(names))
    flt_sql, flt_args = _player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"""SELECT p.id, p.final_standing FROM players p
                WHERE p.deck_archetype IN ({placeholders}) {flt_sql}""",
            tuple(names) + tuple(flt_args),
        )
        player_rows = [dict(r) for r in cur.fetchall()]
        if not player_rows:
            return {
                "standings_distribution": [],
                "card_type_breakdown": [],
                "flex_slot_variance": [],
                "total_lists": 0,
                "total_players": 0,
            }

    # Standings distribution buckets
    buckets = [
        ("1–8", 1, 8), ("9–16", 9, 16), ("17–32", 17, 32),
        ("33–64", 33, 64), ("65+", 65, None), ("Unranked", None, None),
    ]
    counts = {b[0]: 0 for b in buckets}
    for p in player_rows:
        s = p["final_standing"]
        if s is None:
            counts["Unranked"] += 1
            continue
        for label, lo, hi in buckets[:-1]:
            if lo is not None and (hi is None and s >= lo or hi is not None and lo <= s <= hi):
                counts[label] += 1
                break
    standings_dist = [{"label": b[0], "count": counts[b[0]]} for b in buckets]

    return {
        "standings_distribution": standings_dist,
        **_deck_list_pass(archetype, division, tournament_ids)["viz"],
        "total_players": len(player_rows),
    }


def _partial_event_ids_uncached(_name, _division, ids):
    marks = ",".join("?" * len(ids))
    out = set()
    with db.db_cursor() as cur:
        cur.execute(
            f"SELECT tournament_id AS tid FROM players WHERE tournament_id IN ({marks}) "
            f"GROUP BY tournament_id HAVING MAX(COALESCE(day2_flag, 0)) = 0", tuple(ids))
        # Only the few events without a Day 2 pay for the decklist probe.
        for tid in [r["tid"] for r in cur.fetchall()]:
            cur.execute(
                "SELECT 1 AS one FROM players p JOIN decklists d ON d.player_id = p.id "
                "WHERE p.tournament_id = ? LIMIT 1", (tid,))
            if cur.fetchone() is None:
                out.add(tid)
        # Day 2 on file but no final yet: the last round of a finished division is one match.
        # Asked of an event of the last days only; an old one whose final was never scraped stays as it is.
        since = (_datetime.date.today() - _datetime.timedelta(days=_FINAL_DUE_DAYS)).isoformat()
        cur.execute(f"SELECT id FROM tournaments WHERE id IN ({marks}) AND date >= ?", (*ids, since))
        for tid in [r["id"] for r in cur.fetchall() if r["id"] not in out]:
            cur.execute(
                "SELECT p.division AS div, r.round_number AS rnd, COUNT(*) AS n FROM rounds r "
                "JOIN players p ON p.id = r.player1_id WHERE r.tournament_id = ? "
                "GROUP BY p.division, r.round_number", (tid,))
            last: dict = {}
            for r in cur.fetchall():
                last[r["div"]] = max(last.get(r["div"], (0, 0)), (r["rnd"], r["n"]))
            if any(n > 1 for _, n in last.values()):
                out.add(tid)
    return out


_FINAL_DUE_DAYS = 7


def partial_event_ids(tournament_ids) -> set[int]:
    """Events whose standings stop mid event: no Day 2 player and no decklist, or no final yet."""
    ids = sorted(set(tournament_ids))
    return _cached_deck_call("partial_event_ids", _partial_event_ids_uncached,
                             None, None, ids) if ids else set()


_PLACEHOLDER_ARCHETYPES = frozenset({"unknown", "", "other", "n/a"})


def _card_category_for_archetype(
    archetype: str,
    tournament_ids: Optional[list[int]] = None,
    division: Optional[str] = None,
) -> Optional[str]:
    """Return the dominant card category for an archetype that has no Pokémon.

    Queries the decklist composition for the archetype, respecting both the
    active `division` and `tournament_ids` filters so the badge is consistent
    with the rest of the page's stats.  If the deck contains Pokémon cards it
    returns None (normal deck).  Otherwise it returns the dominant non-Pokémon
    type string ("Trainer", "Energy", or "Item") so the UI can render an
    informative badge on the Pokéball placeholder.

    Results are process-cached (same rationale as _headline_card_for_archetype).
    """
    _ck_local = (archetype, division,
                 tuple(sorted(tournament_ids)) if tournament_ids else None)
    with _card_category_lock:
        if _ck_local in _card_category_cache:
            return _card_category_cache[_ck_local]

    names = _archetypes_for_label(archetype)
    if not names:
        with _card_category_lock:
            _card_category_cache[_ck_local] = None
        return None
    placeholders = ",".join("?" * len(names))
    flt_sql, flt_args = _player_filter(division=division, tournament_ids=tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT d.card_type, SUM(d.quantity) AS total
            FROM decklists d
            JOIN players p ON d.player_id = p.id
            WHERE p.deck_archetype IN ({placeholders}) {flt_sql}
            GROUP BY d.card_type
            """,
            tuple(names) + tuple(flt_args),
        )
        rows = cur.fetchall()
    if not rows:
        _card_category_cache[_ck_local] = None
        return None
    type_totals: dict[str, int] = {}
    for r in rows:
        ct = (r["card_type"] or "Other").strip()
        type_totals[ct] = type_totals.get(ct, 0) + (r["total"] or 0)
    if type_totals.get("Pokemon", 0) > 0:
        _card_category_cache[_ck_local] = None
        return None
    trainer = type_totals.get("Trainer", 0)
    energy = type_totals.get("Energy", 0)
    if trainer == 0 and energy == 0:
        _card_category_cache[_ck_local] = None
        return None
    if energy > trainer:
        _card_category_cache[_ck_local] = "Energy"
        return "Energy"
    # Trainer-dominant — check whether Items out-weigh Supporters/Stadiums.
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT d.card_subtype, SUM(d.quantity) AS total
            FROM decklists d
            JOIN players p ON d.player_id = p.id
            WHERE p.deck_archetype IN ({placeholders})
              AND d.card_type = 'Trainer'
              AND d.card_subtype IS NOT NULL
              {flt_sql}
            GROUP BY d.card_subtype
            """,
            tuple(names) + tuple(flt_args),
        )
        sub_rows = cur.fetchall()
    if sub_rows:
        sub_totals: dict[str, int] = {
            r["card_subtype"]: (r["total"] or 0) for r in sub_rows
        }
        item_qty = sub_totals.get("Item", 0)
        non_item_qty = sum(v for k, v in sub_totals.items() if k != "Item")
        if item_qty > non_item_qty:
            _card_category_cache[_ck_local] = "Item"
            return "Item"
    _card_category_cache[_ck_local] = "Trainer"
    return "Trainer"


def _headline_card_for_archetype(
    archetype: str,
    division: Optional[str] = None,
    tournament_ids: Optional[list[int]] = None,
) -> dict | None:
    """Return the headline Pokemon card (name, set_code, card_number) for an archetype.

    Strategy:
      1. Extract the primary deck name (before any " / " split, e.g. "Hop's Trevenant").
      2. Prefer a card whose name *starts with* that lead — this makes the image match
         the deck's namesake (e.g. "Crustle" not "Fezandipiti ex").
      3. Among name-matching candidates pick the one appearing in the most player lists
         (frequency, not raw quantity, so a namesake remains the strongest signal).
      4. If nothing matches by name, fall back to the Pokémon with the highest total
         copy count, then list frequency. This represents generic deck labels such as
         Basic Box by its repeated core Pokémon rather than a ubiquitous 1-of.

    Results are process-cached keyed on (archetype, division, tournament_ids) so that the
    72+ warmup combinations that share the same archetype roster don't each fire fresh SQL.
    Cache is cleared by _invalidate_archetype_label_cache() after each scrape.
    """
    _ck_local = (archetype, division,
                 tuple(sorted(tournament_ids)) if tournament_ids else None)
    # Lock prevents two threads from both seeing a cache miss and both firing
    # the same expensive SQL simultaneously (duplicate computation under load).
    with _headline_card_lock:
        if _ck_local in _headline_card_cache:
            return _headline_card_cache[_ck_local]

    names = _archetypes_for_label(archetype)
    if not names:
        with _headline_card_lock:
            _headline_card_cache[_ck_local] = None
        return None
    placeholders = ",".join("?" * len(names))
    flt_sql, flt_args = _player_filter(division, tournament_ids)

    # Primary name = everything before the first " / " so "Charizard ex / Pidgeot ex"
    # becomes "Charizard ex".
    lead = _namesake(archetype)
    # Match the archetype lead anywhere in the card name so that e.g.
    # "Mega Lucario ex" and "Lucario V" are both found for the "Lucario"
    # archetype, not just cards whose name starts with "Lucario".
    lead_exact    = lead
    lead_prefix   = lead + "%"
    lead_contains = "%" + lead + "%"

    base_sql = f"""
        SELECT d.card_name, d.set_code, d.card_number,
               COUNT(DISTINCT d.player_id) AS list_count,
               SUM(d.quantity) AS total_copies
        FROM decklists d
        JOIN players p ON d.player_id = p.id
        WHERE p.deck_archetype IN ({placeholders})
          AND d.card_type = 'Pokemon'
          AND d.set_code IS NOT NULL
          {{extra}}
          {flt_sql}
        GROUP BY d.card_name, d.set_code, d.card_number
        ORDER BY {{order_by}}
        LIMIT 1
    """

    with db.db_cursor() as cur:
        # 1. Try exact or starts-with match first (highest confidence).
        cur.execute(
            base_sql.format(
                extra="AND (d.card_name = ? OR d.card_name LIKE ?)",
                order_by="list_count DESC, total_copies DESC, card_name COLLATE NOCASE ASC",
            ),
            tuple(names) + (lead_exact, lead_prefix) + tuple(flt_args),
        )
        row = cur.fetchone()
        if not row:
            # 2. Widen to contains-match so "Mega Lucario ex" is found for
            #    the "Lucario" archetype even though it doesn't start with "Lucario".
            cur.execute(
                base_sql.format(
                    extra="AND d.card_name LIKE ?",
                    order_by="list_count DESC, total_copies DESC, card_name COLLATE NOCASE ASC",
                ),
                tuple(names) + (lead_contains,) + tuple(flt_args),
            )
            row = cur.fetchone()
        for short in [] if row else _shorter_namesakes(lead):
            cur.execute(
                base_sql.format(
                    extra="AND d.card_name LIKE ?",
                    order_by="list_count DESC, total_copies DESC, card_name COLLATE NOCASE ASC",
                ),
                tuple(names) + ("%" + short + "%",) + tuple(flt_args),
            )
            row = cur.fetchone()
            if row:
                break
        if not row:
            # 3. Fall back to the most-used Pokémon in the deck (last resort).
            cur.execute(
                base_sql.format(
                    extra="",
                    order_by="total_copies DESC, list_count DESC, card_name COLLATE NOCASE ASC",
                ),
                tuple(names) + tuple(flt_args),
            )
            row = cur.fetchone()

    if row:
        _result: dict | None = {
            "card_name": row["card_name"],
            "card_set": row["set_code"],
            "card_number": row["card_number"],
        }
        with _headline_card_lock:
            _headline_card_cache[_ck_local] = _result
        return _result

    # 4. No decklist data for the filtered archetypes — search ALL decklists
    #    globally (any player, any tournament) for a card whose name matches
    #    the lead.  This catches archetypes whose specific players didn't submit
    #    lists but whose namesake card appears in other players' lists
    #    (e.g. "Mega Froslass ex" owned by Starmie Froslass players).
    if lead and archetype not in ("Unknown", "Other"):
        with db.db_cursor() as cur:
            cur.execute(
                """SELECT card_name, set_code, card_number,
                          COUNT(DISTINCT player_id) AS list_count
                   FROM decklists
                   WHERE card_type = 'Pokemon' AND set_code IS NOT NULL
                     AND (card_name = ? OR card_name LIKE ? OR card_name LIKE ?)
                   GROUP BY card_name, set_code, card_number
                   ORDER BY list_count DESC
                   LIMIT 1""",
                (lead_exact, lead_prefix, lead_contains),
            )
            global_row = cur.fetchone()
        if global_row:
            _result = {
                "card_name": global_row["card_name"],
                "card_set": global_row["set_code"],
                "card_number": global_row["card_number"],
            }
            _headline_card_cache[_ck_local] = _result
            return _result

    # Final fallback: a name-only hint. Skip generic sentinel values.
    _result = _name_only_hint(lead) if lead and archetype not in ("Unknown", "Other") else None
    _headline_card_cache[_ck_local] = _result
    return _result


def _name_only_hint(lead: str) -> dict:
    """A hint without a set, so the fuzzy TCG API search can still find a picture.

    If the lead name carries no form suffix (ex / V / VMAX / VSTAR / GX), prefer
    the "X ex" variant: nearly all competitive archetypes are ex-based and the ex
    card is more visually impactful. The search validates whether "X ex" exists
    and falls back to the bare name or the category badge if not."""
    suffixes = (" ex", " V", " VMAX", " VSTAR", " GX", " EX", " v", " vmax", " vstar", " gx")
    has_suffix = any(lead.endswith(s) or (" " + s.strip().lower()) in lead.lower() for s in suffixes)
    return {"card_name": lead if has_suffix else lead + " ex", "card_set": None, "card_number": None}


def insights(division: Optional[str] = None, merge_families: bool = False,
             tournament_ids: Optional[list[int]] = None,
             day: Optional[int] = None) -> list[dict]:
    _key = _ck("insights", division, merge_families, tournament_ids, day)
    _val, _hit = _cget(_key)
    if _hit:
        # Fill card hints/images/categories for older cached entries.
        for _card in _val:
            if _card.get("archetype"):
                _h = _card.get("card_hint") or _headline_card_for_archetype(
                    _card["archetype"], division, tournament_ids
                )
                _card["card_hint"] = _h
                if _card.get("card_image_url") is None:
                    _card["card_image_url"] = _card_image.resolve_hint(
                        _h, cache_only=True
                    )
                if _card.get("card_category") is None:
                    _card["card_category"] = _card_category_for_archetype(
                        _card["archetype"], tournament_ids=tournament_ids, division=division
                    )
        return _val  # type: ignore[return-value]
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_leader, _sf_evt, _val = _sf_follow(_key, _sf_evt)
        if not _sf_leader:
            return _val  # type: ignore[return-value]
    try:
        cards = _insights_uncached(division, merge_families, tournament_ids, day)
        _cput(_key, cards)
        return cards
    finally:
        _sf_release(_key, _sf_evt)


def _insights_uncached(division, merge_families, tournament_ids, day) -> list[dict]:
    stats = archetype_stats(division, merge_families=merge_families,
                            tournament_ids=tournament_ids, day=day)
    if not stats:
        return []
    # Exclude placeholder archetype labels from all insight picks.
    stats = [s for s in stats if (s["archetype"] or "").lower().strip() not in _PLACEHOLDER_ARCHETYPES]
    if not stats:
        return []
    cards: list[dict] = []
    seen_archetypes: set[str] = set()
    div_label = (division or "all").capitalize()
    if division and division.lower() != "all":
        div_prefix = f"In {div_label}, "
    else:
        div_prefix = ""

    def _with_hint(d: dict) -> dict:
        """Attach the precise headline identity used by the shared image loader."""
        if d.get("archetype"):
            hint = _headline_card_for_archetype(
                d["archetype"], division=division, tournament_ids=tournament_ids
            )
            d["card_hint"] = hint
            d["card_image_url"] = _card_image.resolve_hint(hint, cache_only=True)
        return d

    def _add(card: dict) -> None:
        """Append card only if its archetype hasn't already been used in another insight."""
        arch = card.get("archetype")
        if arch:
            if arch in seen_archetypes:
                return
            seen_archetypes.add(arch)
        cards.append(card)

    # 1. Most played
    most = max(stats, key=lambda r: r["player_count"])
    seen_archetypes.add(most["archetype"])
    cards.append(_with_hint({
        "type": "most_played",
        "icon": "🃏",
        "stat": f"{most['usage_share']:.0f}%",
        "label": f"{div_prefix}{most['archetype']} is the #1 played deck ({most['player_count']} players, {round1(most['usage_share']):.1f}% of field).",
        "archetype": most["archetype"],
    }))

    # Global minimum player-count — every insight must reflect a real presence
    # in the field so the recommendation is actionable and the data reliable.
    # Masters / All:  ≥ 1 % of known-archetype field.
    # Seniors / Juniors: ≥ 5 % (smaller pools require a higher relative bar).
    _total_players = sum(s["player_count"] for s in stats)
    _div_lower = (division or "").lower()
    _pct = 0.05 if _div_lower in ("seniors", "juniors") else 0.01
    _min_pc   = max(5, round(_total_players * _pct))
    _game_min = max(10, _min_pc * 5)

    # 2. Overrepresented but underperforming (deduped)
    under = [s for s in stats if s["underperforming"] and s["player_count"] >= _min_pc
             and s["archetype"] not in seen_archetypes]
    if under:
        u = max(under, key=lambda r: r["usage_share"])
        _add(_with_hint({
            "type": "overrepresented",
            "icon": "⚠️",
            "stat": f"{u['win_rate']:.0f}%",
            "label": f"{u['archetype']} wins less than expected for its popularity ({round1(u['usage_share']):.1f}% of field, {u['win_rate']:.1f}% win rate). Consider teching against it.",
            "archetype": u["archetype"],
        }))

    # 3. Highest win rate (with sufficient sample, deduped)
    eligible_wr = [s for s in stats if s["player_count"] >= _min_pc and s["games"] >= _game_min
                   and s["archetype"] not in seen_archetypes]
    if eligible_wr:
        best = max(eligible_wr, key=lambda r: r["win_rate"])
        _add(_with_hint({
            "type": "highest_winrate",
            "icon": "🏆",
            "stat": f"{best['win_rate']:.0f}%",
            "label": f"{best['archetype']} has the best win rate ({best['win_rate']:.1f}% across {best['games']} games).",
            "archetype": best["archetype"],
        }))

    # 4. Sleeper pick — underplayed deck with above-average win rate.
    #    Requires ≥ _min_pc players so the win-rate signal is reliable and
    #    players can actually research the pick.
    avg_wr = sum(s["win_rate"] for s in stats) / len(stats)
    sorted_by_usage = sorted(stats, key=lambda r: r["usage_share"])
    median_usage = sorted_by_usage[len(sorted_by_usage) // 2]["usage_share"]
    sleepers = [
        s for s in stats
        if s["usage_share"] < median_usage
        and s["win_rate"] > avg_wr
        and s["player_count"] >= _min_pc
        and s["games"] >= _game_min
        and s["archetype"] not in seen_archetypes
    ]
    if sleepers:
        sleeper = max(sleepers, key=lambda r: r["win_rate"])
        _add(_with_hint({
            "type": "sleeper",
            "icon": "⚡",
            "stat": f"{sleeper['win_rate']:.0f}%",
            "label": f"{sleeper['archetype']} is underplayed ({round1(sleeper['usage_share']):.1f}%) but winning above average ({sleeper['win_rate']:.1f}%) — potential sleeper pick.",
            "archetype": sleeper["archetype"],
        }))

    # 4b. Overperformer — a mainstream deck (above median usage, not the #1)
    #     posting a win rate well above the field average.
    most_arch = most["archetype"]
    overperf_cands = [
        s for s in stats
        if s["usage_share"] > median_usage
        and s["win_rate"] > avg_wr + 2.0
        and s["player_count"] >= _min_pc
        and s["games"] >= _game_min
        and s["archetype"] not in seen_archetypes
        and s["archetype"] != most_arch
    ]
    if overperf_cands:
        op = max(overperf_cands, key=lambda r: r["win_rate"])
        _add(_with_hint({
            "type": "overperformer",
            "icon": "💪",
            "stat": f"{op['win_rate']:.0f}%",
            "label": f"{op['archetype']} punches above its weight — {op['win_rate']:.1f}% win rate with {op['player_count']} players ({round1(op['usage_share']):.1f}% of field). A solid pick.",
            "archetype": op["archetype"],
        }))

    # 5. Day 2 Climber — deck whose win rate improves most from Day 1 to Day 2.
    #    Only relevant when viewing all-days data; skip when filtered by day.
    if day is None:
        stats_d1 = archetype_stats(division, merge_families=merge_families,
                                   tournament_ids=tournament_ids, day=1) or []
        stats_d2 = archetype_stats(division, merge_families=merge_families,
                                   tournament_ids=tournament_ids, day=2) or []
        d1_wr_map: dict[str, float] = {s["archetype"]: s["win_rate"] for s in stats_d1}
        d2_map: dict[str, dict] = {s["archetype"]: s for s in stats_d2}
        climber_cands = []
        for arch, s2 in d2_map.items():
            if arch in seen_archetypes:
                continue
            if (arch or "").lower().strip() in _PLACEHOLDER_ARCHETYPES:
                continue
            if s2["player_count"] < _min_pc:
                continue
            d1_wr = d1_wr_map.get(arch)
            if d1_wr is None:
                continue
            delta = s2["win_rate"] - d1_wr
            if delta > 0:
                climber_cands.append({
                    "archetype": arch,
                    "d1_wr": d1_wr,
                    "d2_wr": s2["win_rate"],
                    "delta": delta,
                })
        if climber_cands:
            c = max(climber_cands, key=lambda r: r["delta"])
            _add(_with_hint({
                "type": "d2_climber",
                "icon": "📈",
                "stat": f"+{c['delta']:.0f}%",
                "label": (
                    f"{c['archetype']} players step up in Day 2 "
                    f"(D1 WR {c['d1_wr']:.1f}% → D2 WR {c['d2_wr']:.1f}%, "
                    f"+{c['delta']:.1f}pp) — rewards experience and deck mastery."
                ),
                "archetype": c["archetype"],
            }))

    # 5b. Most consistent — highest consistency_score among well-represented
    #     archetypes not already highlighted.
    consistent_cands = [
        s for s in stats
        if s["player_count"] >= _min_pc
        and s.get("consistency_score", 0) > 0
        and s["archetype"] not in seen_archetypes
    ]
    if consistent_cands:
        cons = max(consistent_cands, key=lambda r: r.get("consistency_score", 0))
        _add(_with_hint({
            "type": "consistent",
            "icon": "🛡️",
            "stat": f"{cons.get('consistency_score', 0):.0f}",
            "label": f"{cons['archetype']} is one of the most consistent decks in the field ({cons['win_rate']:.1f}% win rate, {cons['player_count']} players) — reliable round-to-round.",
            "archetype": cons["archetype"],
        }))

    # 6. Best Day 2 converter (deduped)
    eligible_d2 = [
        s for s in stats
        if s["player_count"] >= _min_pc and s["day2_conversion"] > 0
        and s["archetype"] not in seen_archetypes
    ]
    if eligible_d2:
        d2best = max(eligible_d2, key=lambda r: r["day2_conversion"])
        _add(_with_hint({
            "type": "day2",
            "icon": "📊",
            "stat": f"{d2best['day2_conversion']:.0f}%",
            "label": f"{d2best['archetype']} converts to Day 2 more than any other archetype ({d2best['day2_conversion']:.0f}% conversion).",
            "archetype": d2best["archetype"],
        }))

    # 7. Diversity — no archetype/card hint needed.
    diversity = len(stats)
    cards.append({
        "type": "diversity",
        "icon": "🎯",
        "stat": str(diversity),
        "label": f"{div_prefix}the field shows {diversity} distinct archetypes — "
                 f"{'a diverse meta' if diversity >= 10 else 'a concentrated meta'}.",
        "archetype": None,
        "card_hint": None,
    })

    # ── Enrich each card with per-archetype stats for the card-back display ───
    # IMPORTANT: All lookups below are CACHE-ONLY (via _cget directly).
    # We never call the analytics functions here because insights() itself runs
    # on HTTP worker threads. Triggering sub-computations would let 8 concurrent
    # insight requests exhaust the gthread pool and hang the matrix chart.
    # warmup_cache() now warms day=1/2 before day=None, so by the time
    # insights(day=None) is served the splits are always present in cache.
    _stats_map: dict[str, dict] = {s["archetype"]: s for s in stats}

    # Day-split win rates — cache-only, only useful on the all-days view.
    _d1_wr_map: dict[str, float] = {}
    _d2_wr_map: dict[str, float] = {}
    if day is None:
        # Cache key mirrors archetype_stats() internal key (default min_players=1).
        _d1_cached, _d1_hit = _cget(
            _ck("archetype_stats", division, 1, merge_families, tournament_ids, 1))
        _d2_cached, _d2_hit = _cget(
            _ck("archetype_stats", division, 1, merge_families, tournament_ids, 2))
        for _s in (_d1_cached if _d1_hit and _d1_cached else []):
            _d1_wr_map[_s["archetype"]] = _s["win_rate"]
        for _s in (_d2_cached if _d2_hit and _d2_cached else []):
            _d2_wr_map[_s["archetype"]] = _s["win_rate"]

    # Matchup matrix — cache-only (default min_matches=5, top_n=12).
    _mx_names: list[str] = []
    _mx_rows:  list[list[dict]] = []
    _mx_cached, _mx_hit = _cget(
        _ck("matchup_matrix", division, 5, 12, merge_families, tournament_ids, day))
    if _mx_hit and _mx_cached:
        _mx_names = [a["name"] for a in _mx_cached.get("archetypes", [])]
        _mx_rows  = _mx_cached.get("matrix", [])

    for card in cards:
        arch = card.get("archetype")
        if not arch:
            continue
        _s = _stats_map.get(arch)
        if _s:
            card["player_count"]   = _s["player_count"]
            card["usage_share"]    = round1(_s["usage_share"])
            card["win_rate"]       = _s["win_rate"]
            card["games"]          = _s["games"]
            _d2c = _s.get("day2_conversion")
            card["day2_conversion"] = round1(_d2c) if _d2c else None

        d1wr = _d1_wr_map.get(arch)
        d2wr = _d2_wr_map.get(arch)
        card["d1_win_rate"] = round1(d1wr) if d1wr is not None else None
        card["d2_win_rate"] = round1(d2wr) if d2wr is not None else None

        # Top counters: archetypes with the highest win rate *against* this
        # archetype in the matrix, requiring ≥ 10 games and > 50 % win rate.
        card["top_counters"] = []
        if arch in _mx_names:
            arch_idx = _mx_names.index(arch)
            _cands: list[dict] = []
            for i, _row in enumerate(_mx_rows):
                if i == arch_idx:
                    continue
                _cell = _row[arch_idx] if arch_idx < len(_row) else {}
                _games = _cell.get("games", 0)
                _wr    = _cell.get("win_rate")
                if _games >= 10 and _wr is not None and _wr > 50:
                    _cands.append({
                        "name":     _mx_names[i],
                        "win_rate": _wr,
                        "games":    _games,
                    })
            _cands.sort(key=lambda c: c["win_rate"], reverse=True)
            card["top_counters"] = _cands[:3]

    # Resolve card image URLs in parallel (DB cache hit is fast; misses fetch from TCG API).
    # De-duplicate hints by cache key to avoid redundant cold-cache API calls for the same card.
    hints = [c.get("card_hint") for c in cards]
    seen: dict[str | None, Optional[str]] = {}
    unique_hints: list[Optional[dict]] = []
    for h in hints:
        key = _card_image._cache_key(h) if h else None
        if key not in seen:
            seen[key] = None
            unique_hints.append(h)
    resolved_unique = _card_image.resolve_hints_parallel(unique_hints, cache_only=True)
    key_to_url: dict[str | None, Optional[str]] = {
        (_card_image._cache_key(h) if h else None): url
        for h, url in zip(unique_hints, resolved_unique)
    }
    for c in cards:
        h = c.get("card_hint")
        c["card_image_url"] = key_to_url.get(_card_image._cache_key(h) if h else None)
        if h is None and c.get("archetype"):
            c["card_category"] = _card_category_for_archetype(
                c["archetype"], tournament_ids=tournament_ids, division=division
            )
        else:
            c["card_category"] = None

    return cards
