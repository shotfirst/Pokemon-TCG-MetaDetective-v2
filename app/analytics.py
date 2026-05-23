"""Analytics queries: archetype stats, matchups, insights."""
from __future__ import annotations

import math
from collections import defaultdict
from typing import Optional
import random as _random
import time as _time
import threading as _threading

from . import card_image as _card_image
from . import db


# ---------------------------------------------------------------------------
# In-process analytics cache (10-minute base TTL, per-call-signature key).
# Each entry stores an *expiry_at* timestamp (not born_at) so individual
# entries can carry ±10% jitter — preventing all 24+ warm-up entries from
# expiring simultaneously and triggering a thundering-herd recomputation.
# Invalidated by invalidate_analytics_cache() after each scrape.
# ---------------------------------------------------------------------------
_cache_lock = _threading.Lock()
_cache_store: dict[str, tuple[float, object]] = {}  # key → (expiry_at, value)
_CACHE_TTL = 600.0  # seconds (10-minute base TTL)
# Hard cap on the number of in-memory cache entries.  Prevents unbounded
# growth as lazily-computed tournament × division × day combinations
# accumulate between warmup cycles.  Python 3.7+ dicts are insertion-ordered,
# so eviction always removes the oldest entries first.
_CACHE_MAX_SIZE = 150


def _ck(*parts) -> str:
    """Build a cache key from a list of parts, normalising list/tuple args."""
    norm = []
    for p in parts:
        if isinstance(p, (list, tuple)):
            norm.append(repr(tuple(sorted(p))))
        else:
            norm.append(repr(p))
    return "\x00".join(norm)


def _cget(key: str):
    with _cache_lock:
        entry = _cache_store.get(key)
    if entry is not None:
        expiry, val = entry
        if _time.monotonic() < expiry:
            return val, True
    return None, False


def _cput(key: str, value) -> None:
    # ±10% jitter spreads expiry across a 2-minute window so all entries
    # warmed at startup don't expire simultaneously (thundering-herd fix).
    jitter = _random.uniform(-_CACHE_TTL * 0.1, _CACHE_TTL * 0.1)
    expiry = _time.monotonic() + _CACHE_TTL + jitter
    with _cache_lock:
        _cache_store[key] = (expiry, value)
        # Evict oldest entries when the store exceeds the hard cap.
        overflow = len(_cache_store) - _CACHE_MAX_SIZE
        if overflow > 0:
            evict = list(_cache_store.keys())[:overflow]
            for k in evict:
                del _cache_store[k]


# ---------------------------------------------------------------------------
# Singleflight (request coalescing) — prevents N concurrent cold-cache misses
# for the same key from each re-running the full SQL computation independently.
# The first thread ("leader") computes and populates the cache; followers block
# on an Event (≤ 60 s) and then serve the cached result.  If the leader fails
# before calling _sf_release, followers time out and compute independently —
# the slot is also cleaned up by the follower on timeout so it doesn't persist.
# ---------------------------------------------------------------------------
_sf_lock = _threading.Lock()
_sf_events: dict[str, _threading.Event] = {}


def _sf_claim(key: str) -> tuple[bool, _threading.Event]:
    """Atomically claim the compute slot for *key* or join an existing waiter.

    Returns (is_leader, event).  If is_leader is True the caller MUST call
    _sf_release(key, event) when finished so followers are unblocked.
    If is_leader is False the caller should wait on event, then read from cache.
    """
    with _sf_lock:
        evt = _sf_events.get(key)
        if evt is not None:
            return False, evt
        evt = _threading.Event()
        _sf_events[key] = evt
        return True, evt


def _sf_release(key: str, evt: _threading.Event) -> None:
    """Release the compute slot and wake any follower threads.  Idempotent."""
    with _sf_lock:
        _sf_events.pop(key, None)
    evt.set()


def invalidate_analytics_cache() -> None:
    """Clear all cached analytics results. Call after a scrape completes."""
    with _cache_lock:
        _cache_store.clear()
    _invalidate_archetype_label_cache()


def warmup_cache(logger=None) -> None:
    """Pre-compute analytics for the most common dashboard combinations so
    every toggle hits a warm cache instantly.

    Three-phase execution, all governed by a single 45-second total budget:

      Phase 1 — all-tournaments × 4 divisions × 2 merge modes × day=None.
                 These 8 (division, merge) pairs are hit by every default
                 dashboard load.  Budget is checked between pairs so one
                 slow query can't prevent the others from completing.

      Phase 2 — day=1 / day=2 filter variants (all-tournaments).
                 insights(day=None) enrichment calls archetype_stats(day=1/2)
                 internally; pre-warming them here means that first call is
                 instant.  Skipped silently if the budget is already tight.

      Phase 3 — individual tournament views (best-effort).
                 Budget is checked both between and within each tournament.
                 Queries skipped here are computed lazily on first user
                 request and cached for 10 minutes — transparent to users.

    Hard total budget: 45 s.  On a slow production VM queries can take
    1–2 s each; the budget ensures the warmup thread never occupies the
    process for more than 45 s per 8-minute scheduler cycle, preventing the
    thread-accumulation → memory-exhaustion → SIGKILL crash cycle.

    Called at startup (2 s and 16 s delays) and after every successful scrape.
    Safe to call from any thread; all functions are individually cached.

    Args:
        logger: optional logger (e.g. scraper.log).  Falls back to this
                module's stdlib logger if None.
    """
    import logging as _logging
    _log = logger or _logging.getLogger(__name__)

    _TOTAL_BUDGET_S = 45.0
    _warmup_start = _time.monotonic()
    _divisions = (None, "masters", "seniors", "juniors")
    _merges = (False, True)

    def _over_budget() -> bool:
        return _time.monotonic() - _warmup_start > _TOTAL_BUDGET_S

    try:
        # ── Phase 1: all-tournaments × all-divisions × day=None ──────────────
        _phase1_done = 0
        for division in _divisions:
            for merge in _merges:
                if _over_budget():
                    break
                archetype_conversion_stats(
                    division=division, merge_families=merge, tournament_ids=None
                )
                if _over_budget():
                    break
                archetype_stats(
                    division=division, merge_families=merge,
                    tournament_ids=None, day=None,
                )
                if _over_budget():
                    break
                matchup_matrix(
                    division=division, merge_families=merge,
                    tournament_ids=None, day=None,
                )
                if _over_budget():
                    break
                insights(
                    division=division, merge_families=merge,
                    tournament_ids=None, day=None,
                )
                _phase1_done += 1

        # ── Phase 2: day=1 / day=2 filters (all-tournaments) ─────────────────
        # day=1/2 warmed before day=None so insights(day=None)'s internal
        # enrichment pass always finds them in cache without extra SQL calls.
        for day in (1, 2):
            for division in _divisions:
                for merge in _merges:
                    if _over_budget():
                        break
                    archetype_stats(
                        division=division, merge_families=merge,
                        tournament_ids=None, day=day,
                    )
                    if _over_budget():
                        break
                    matchup_matrix(
                        division=division, merge_families=merge,
                        tournament_ids=None, day=day,
                    )
                    if _over_budget():
                        break
                    insights(
                        division=division, merge_families=merge,
                        tournament_ids=None, day=day,
                    )

        # ── Phase 3: per-tournament views (best-effort) ───────────────────────
        with db.db_cursor() as _cur:
            _cur.execute("SELECT id FROM tournaments ORDER BY id DESC")
            _tids = [r["id"] for r in _cur.fetchall()]
        _warmed_tids: list[int] = []
        _skipped_tids: list[int] = []

        for _tid in _tids:
            if _over_budget():
                _skipped_tids.append(_tid)
                continue
            _tid_done = True
            for division in _divisions:
                for merge in _merges:
                    if _over_budget():
                        _tid_done = False
                        break
                    archetype_conversion_stats(
                        division=division, merge_families=merge,
                        tournament_ids=[_tid],
                    )
                    for day in (None, 1, 2):
                        if _over_budget():
                            _tid_done = False
                            break
                        archetype_stats(
                            division=division, merge_families=merge,
                            tournament_ids=[_tid], day=day,
                        )
                        if _over_budget():
                            _tid_done = False
                            break
                        matchup_matrix(
                            division=division, merge_families=merge,
                            tournament_ids=[_tid], day=day,
                        )
                        if _over_budget():
                            _tid_done = False
                            break
                        insights(
                            division=division, merge_families=merge,
                            tournament_ids=[_tid], day=day,
                        )
                if not _tid_done:
                    break
            if _tid_done:
                _warmed_tids.append(_tid)
            else:
                _skipped_tids.append(_tid)

        elapsed_s = _time.monotonic() - _warmup_start
        _log.info(
            "Analytics cache warmed: phase1=%d/8 all-tournament pairs"
            " + %d individual tournament(s) (%.1f s / %.0f s budget).%s",
            _phase1_done,
            len(_warmed_tids),
            elapsed_s,
            _TOTAL_BUDGET_S,
            f"  Budget hit — {len(_skipped_tids)} tournament(s) lazy: {_skipped_tids}"
            if _skipped_tids else "",
        )
    except Exception as e:  # noqa: BLE001
        _log.warning("Analytics cache warmup failed (non-fatal): %s", e)
    finally:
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
    `day` = 1 restricts to players who did NOT make day 2 (day2_flag=0);
    `day` = 2 restricts to players who DID make day 2 (day2_flag=1).
    """
    parts: list[str] = []
    args: list = []
    if division and division.lower() != "all":
        parts.append(f" AND {alias}.division = ? ")
        args.append(division.lower())
    if tournament_ids:
        ph = ",".join("?" * len(tournament_ids))
        parts.append(f" AND {alias}.tournament_id IN ({ph}) ")
        args.extend(tournament_ids)
    if day in (1, 2):
        parts.append(f" AND {alias}.day2_flag = ? ")
        args.append(1 if day == 2 else 0)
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
# RSS ceiling above which warmup is skipped instead of risking an OOM tip-over.
# The scheduler retries every 8 min; Gunicorn's --max-requests worker recycling
# will have lowered RSS by then.
_WARMUP_RSS_LIMIT_MB = 200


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
        return False

    # Slow path: lock to prevent double-spawn under concurrent callers.
    with _warmup_coord_lock:
        if _active_warmup_thread is not None and _active_warmup_thread.is_alive():
            return False  # another caller won the race
        _active_warmup_thread = _threading.Thread(
            target=warmup_cache,
            kwargs={"logger": logger},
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
    # Populate the shared all_names list once per cache lifetime.
    if not _archetypes_for_label_all_names:
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT DISTINCT deck_archetype FROM players WHERE deck_archetype IS NOT NULL"
            )
            _archetypes_for_label_all_names.extend(
                r["deck_archetype"] for r in cur.fetchall()
            )
    all_names = _archetypes_for_label_all_names
    matches = [n for n in all_names if _family_of(n) == label or n == label]
    result = matches if matches else [label]
    _archetypes_for_label_cache[label] = result
    return result


def archetype_stats(division: Optional[str] = None, min_players: int = 1,
                    merge_families: bool = False,
                    tournament_ids: Optional[list[int]] = None,
                    day: Optional[int] = None) -> list[dict]:
    """Compute usage / win rate / avg placing / day-2 conversion / consistency for archetypes.

    When `merge_families=True`, variant decks (e.g. 'Dragapult Blaziken',
    'Dragapult Dusknoir') are collapsed under their family ('Dragapult') and
    the underlying counts are re-aggregated from raw rows so derived
    percentages stay correct.
    """
    _key = _ck("archetype_stats", division, min_players, merge_families, tournament_ids, day)
    _val, _hit = _cget(_key)
    if _hit:
        return _val  # type: ignore[return-value]
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_evt.wait(timeout=60.0)
        _val, _hit = _cget(_key)
        if _hit:
            return _val  # type: ignore[return-value]
        # Leader failed or timed out; clean up stale slot and compute independently.
        with _sf_lock:
            _sf_events.pop(_key, None)
    flt_sql, flt_args = _player_filter(division, tournament_ids, day=day)

    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT p.deck_archetype AS archetype,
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
            GROUP BY p.deck_archetype
            """,
            flt_args,
        )
        raw_rows = [dict(r) for r in cur.fetchall()]

        # Total field size for usage share
        cur.execute(
            f"SELECT COUNT(*) AS total FROM players p WHERE 1=1 {flt_sql}", flt_args
        )
        total_players = cur.fetchone()["total"] or 1

    # Group rows by display key (family or archetype) and re-aggregate counts.
    grouped: dict[str, dict] = {}
    for r in raw_rows:
        original = r["archetype"] or "Unknown"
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
            "variant_count": 0,
        })
        g["player_count"] += r["player_count"] or 0
        g["sum_placing"] += r["sum_placing"] or 0.0
        g["placing_count"] += r["placing_count"] or 0
        g["total_wins"] += r["total_wins"] or 0
        g["total_losses"] += r["total_losses"] or 0
        g["total_ties"] += r["total_ties"] or 0
        g["day2_count"] += r["day2_count"] or 0
        g["variant_count"] += 1

    results = []
    for r in grouped.values():
        if r["player_count"] < min_players:
            continue
        wins = r["total_wins"]
        losses = r["total_losses"]
        ties = r["total_ties"]
        games = wins + losses + ties
        win_rate = (wins + 0.5 * ties) / games * 100 if games > 0 else 0.0
        usage_share = r["player_count"] / total_players * 100
        day2_rate = r["day2_count"] / r["player_count"] * 100 if r["player_count"] else 0.0
        avg_placing = (r["sum_placing"] / r["placing_count"]) if r["placing_count"] else None
        results.append({
            "archetype": r["archetype"],
            "player_count": r["player_count"],
            "usage_share": round(usage_share, 2),
            "win_rate": round(win_rate, 2),
            "avg_placing": round(avg_placing, 2) if avg_placing is not None else None,
            "day2_conversion": round(day2_rate, 2),
            "wins": wins,
            "losses": losses,
            "ties": ties,
            "games": games,
            "consistency_score": 0.0,  # filled below
            "underperforming": False,
            "variant_count": r["variant_count"],
        })

    # Consistency score = 0.4 * win_rate_norm + 0.35 * day2_norm + 0.25 * placing_norm (inverted)
    if results:
        win_rates = [r["win_rate"] for r in results]
        day2s = [r["day2_conversion"] for r in results]
        placings = [r["avg_placing"] for r in results if r["avg_placing"] is not None]

        wr_min, wr_max = min(win_rates), max(win_rates)
        d2_min, d2_max = min(day2s), max(day2s)
        pl_min, pl_max = (min(placings), max(placings)) if placings else (0, 1)

        def norm(v: float, lo: float, hi: float) -> float:
            return 0.5 if hi == lo else (v - lo) / (hi - lo)

        avg_usage = sum(r["usage_share"] for r in results) / len(results)
        avg_winrate = sum(win_rates) / len(win_rates)

        for r in results:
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

    results.sort(key=lambda r: r["player_count"], reverse=True)
    _cput(_key, results)
    if _sf_leader:
        _sf_release(_key, _sf_evt)
    return results


def compare_divisions(top_n: int = 25, min_players: int = 2,
                      tournament_ids: Optional[list[int]] = None) -> dict:
    """Build an archetype × division comparison.

    Returns one row per archetype with usage% / win-rate / Day-2% in each
    division, plus an "all" overall column and a `lift` field that flags
    where a division is over- or under-represented vs the overall meta.

    The `top_n` archetypes are picked by overall player count.

    When `tournament_ids` is set, every aggregation (overall, per-division
    field size, per-division stats) is restricted to that tournament UNION
    so the comparison stays consistent with the dashboard's active filter.
    """
    overall_stats = archetype_stats(division="all", min_players=min_players,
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
            if tournament_ids:
                ph = ",".join("?" * len(tournament_ids))
                sql += f" AND tournament_id IN ({ph})"
                args.extend(tournament_ids)
            row = cur.execute(sql, args).fetchone()
            division_field_size[div] = row["n"] or 0

    for div in ("masters", "seniors", "juniors"):
        if division_field_size[div] == 0:
            division_stats[div] = {}
            continue
        stats = archetype_stats(division=div, min_players=1,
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
                    "player_count": 0, "usage_share": 0.0,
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
                "usage_share": usage,
                "win_rate": s["win_rate"],
                "day2_conversion": s["day2_conversion"],
                "lift": round(lift, 2),
            }
            usage_values.append(usage)
        rows.append({
            "archetype": arch,
            "overall": {
                "player_count": overall.get("player_count", 0),
                "usage_share": overall.get("usage_share", 0.0),
                "win_rate": overall.get("win_rate"),
                "day2_conversion": overall.get("day2_conversion"),
            },
            "divisions": per_div,
            # Spread = max - min across all 3 divisions, treating absences as 0%.
            "spread": round(max(usage_values) - min(usage_values), 2),
        })

    # Resolve card image URLs for each row in parallel (same pattern as insights()).
    # Pass tournament_ids so card selection is consistent with the stats filter.
    hints = [_headline_card_for_archetype(r["archetype"], tournament_ids=tournament_ids) for r in rows]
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
        r["card_image_url"] = key_to_url.get(_card_image._cache_key(h) if h else None)

    return {
        "rows": rows,
        "field_size": {
            **division_field_size,
            "all": overall_total_players,
        },
    }


def matchup_matrix(division: Optional[str] = None, min_matches: int = 5,
                   top_n: int = 12, merge_families: bool = False,
                   tournament_ids: Optional[list[int]] = None,
                   day: Optional[int] = None) -> dict:
    """Build a head-to-head matchup matrix across top archetypes.

    When `merge_families=True`, decks are collapsed to families both for
    determining the top-N axis and for bucketing each match.
    `day` = 1 / 2 filters which players' rounds are included (via day2_flag).
    """
    _key = _ck("matchup_matrix", division, min_matches, top_n, merge_families, tournament_ids, day)
    _val, _hit = _cget(_key)
    if _hit:
        # Lazy-fill card images/categories stored as None on cold compute to
        # avoid blocking _headline_card_lock while warmup holds it.
        for _e in _val.get("archetypes", []):
            if _e.get("card_image_url") is None and _e.get("name"):
                _h = _headline_card_for_archetype(
                    _e["name"], division=division, tournament_ids=tournament_ids
                )
                _e["card_image_url"] = _card_image.resolve_hint(_h, cache_only=True)
                if _e.get("card_category") is None:
                    _e["card_category"] = _card_category_for_archetype(
                        _e["name"], tournament_ids=tournament_ids, division=division
                    )
        return _val  # type: ignore[return-value]
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_evt.wait(timeout=60.0)
        _val, _hit = _cget(_key)
        if _hit:
            return _val  # type: ignore[return-value]
        with _sf_lock:
            _sf_events.pop(_key, None)
    # Determine top archetypes by player count (in the same merge mode + day).
    stats = archetype_stats(division, merge_families=merge_families,
                            tournament_ids=tournament_ids, day=day)
    top = [s["archetype"] for s in stats[:top_n] if s["archetype"]]
    top_set = set(top)

    def _label(arch: Optional[str]) -> str:
        a = arch or "Unknown"
        return _family_of(a) if merge_families else a

    tour_sql = ""
    tour_args: list = []
    if tournament_ids:
        ph = ",".join("?" * len(tournament_ids))
        tour_sql = f" AND r.tournament_id IN ({ph}) "
        tour_args = list(tournament_ids)

    day_sql = ""
    if day in (1, 2):
        flag = 1 if day == 2 else 0
        day_sql = f" AND p1.day2_flag = {flag} AND p2.day2_flag = {flag} "

    matchups: dict[tuple[str, str], dict] = {}
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT r.result, r.player1_id, r.player2_id,
                   p1.deck_archetype AS arch1, p1.division AS div1,
                   p2.deck_archetype AS arch2
            FROM rounds r
            JOIN players p1 ON r.player1_id = p1.id
            JOIN players p2 ON r.player2_id = p2.id
            WHERE r.result IS NOT NULL {tour_sql} {day_sql}
            """,
            tour_args,
        )
        rows = cur.fetchall()

    for r in rows:
        if division and division.lower() != "all" and r["div1"] != division.lower():
            continue
        a1, a2 = _label(r["arch1"]), _label(r["arch2"])
        if a1 not in top_set or a2 not in top_set:
            continue
        for pair, outcome in [((a1, a2), r["result"])]:
            key = pair
            if key not in matchups:
                matchups[key] = {"wins": 0, "losses": 0, "ties": 0}
            if outcome == "win":
                matchups[key]["wins"] += 1
                rev = (a2, a1)
                matchups.setdefault(rev, {"wins": 0, "losses": 0, "ties": 0})["losses"] += 1
            elif outcome == "loss":
                matchups[key]["losses"] += 1
                rev = (a2, a1)
                matchups.setdefault(rev, {"wins": 0, "losses": 0, "ties": 0})["wins"] += 1
            elif outcome == "tie":
                matchups[key]["ties"] += 1
                rev = (a2, a1)
                matchups.setdefault(rev, {"wins": 0, "losses": 0, "ties": 0})["ties"] += 1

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
                row.append({"win_rate": round(wr, 1), "wins": m["wins"],
                            "losses": m["losses"], "ties": m["ties"], "games": games})
        matrix.append(row)

    # Card images/categories intentionally None on cold compute — blocked by
    # _headline_card_lock held by warmup thread; filled lazily on cache-hit.
    archetype_entries = [
        {"name": a, "card_image_url": None, "card_category": None}
        for a in top
    ]
    result = {"archetypes": archetype_entries, "matrix": matrix}
    _cput(_key, result)
    if _sf_leader:
        _sf_release(_key, _sf_evt)
    return result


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
        "conv_pct": round(conv, 1),
        "d1_wins": agg["d1_wins"],
        "d1_losses": agg["d1_losses"],
        "d1_ties": agg["d1_ties"],
        "d1_wr": round(d1_wr, 1) if d1_wr is not None else None,
        "d2_wins": agg["d2_wins"],
        "d2_losses": agg["d2_losses"],
        "d2_ties": agg["d2_ties"],
        "d2_wr": round(d2_wr, 1) if d2_wr is not None else None,
        "delta_wr": delta,
    }


def archetype_conversion_stats(
    division: Optional[str] = None,
    tournament_ids: Optional[list[int]] = None,
    merge_families: bool = False,
) -> list[dict]:
    """Return per-archetype Day-1 / Day-2 conversion stats aggregated from
    the `archetype_day_stats` table.

    Each row contains:
        archetype, players_d1, day2s, conv_pct,
        d1_wins, d1_losses, d1_ties, d1_wr,
        d2_wins, d2_losses, d2_ties, d2_wr, delta_wr,
        usage_share, card_hint
    """
    _key = _ck("archetype_conversion_stats", division, tournament_ids, merge_families)
    _val, _hit = _cget(_key)
    if _hit:
        # Lazy-fill card hints stored as None on cold compute.
        for _r in _val:
            if _r.get("card_hint") is None and _r.get("archetype"):
                _r["card_hint"] = _headline_card_for_archetype(
                    _r["archetype"], division=division, tournament_ids=tournament_ids
                )
        return _val  # type: ignore[return-value]
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_evt.wait(timeout=60.0)
        _val, _hit = _cget(_key)
        if _hit:
            return _val  # type: ignore[return-value]
        with _sf_lock:
            _sf_events.pop(_key, None)

    div_sql = ""
    div_args: list = []
    if division and division.lower() != "all":
        div_sql += " AND ads.division = ? "
        div_args.append(division.lower())
    tid_sql = ""
    tid_args: list = []
    if tournament_ids:
        ph = ",".join("?" * len(tournament_ids))
        tid_sql = f" AND ads.tournament_id IN ({ph}) "
        tid_args = list(tournament_ids)

    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT ads.archetype,
                   SUM(ads.players_d1)  AS players_d1,
                   SUM(ads.day2s)       AS day2s,
                   SUM(ads.d1_wins)     AS d1_wins,
                   SUM(ads.d1_losses)   AS d1_losses,
                   SUM(ads.d1_ties)     AS d1_ties,
                   SUM(ads.d2_wins)     AS d2_wins,
                   SUM(ads.d2_losses)   AS d2_losses,
                   SUM(ads.d2_ties)     AS d2_ties
            FROM archetype_day_stats ads
            WHERE 1=1 {div_sql} {tid_sql}
            GROUP BY ads.archetype
            ORDER BY players_d1 DESC
            """,
            div_args + tid_args,
        )
        raw_rows = [dict(r) for r in cur.fetchall()]

    if merge_families:
        # Collapse variant rows into family buckets by re-aggregating counts.
        grouped: dict[str, dict] = {}
        variant_counts: dict[str, int] = {}
        for r in raw_rows:
            fam = _family_of(r["archetype"])
            g = grouped.setdefault(fam, {
                "archetype": fam,
                "players_d1": 0, "day2s": 0,
                "d1_wins": 0, "d1_losses": 0, "d1_ties": 0,
                "d2_wins": 0, "d2_losses": 0, "d2_ties": 0,
            })
            variant_counts[fam] = variant_counts.get(fam, 0) + 1
            g["players_d1"] += r["players_d1"] or 0
            g["day2s"]       += r["day2s"] or 0
            g["d1_wins"]     += r["d1_wins"] or 0
            g["d1_losses"]   += r["d1_losses"] or 0
            g["d1_ties"]     += r["d1_ties"] or 0
            g["d2_wins"]     += r["d2_wins"] or 0
            g["d2_losses"]   += r["d2_losses"] or 0
            g["d2_ties"]     += r["d2_ties"] or 0
        out = [_conv_row_from_agg(g) for g in grouped.values()]
        for r in out:
            r["variant_count"] = variant_counts.get(r["archetype"], 1)
    else:
        out = [
            _conv_row_from_agg({
                "archetype": r["archetype"],
                "players_d1": r["players_d1"] or 0,
                "day2s":      r["day2s"] or 0,
                "d1_wins":    r["d1_wins"] or 0,
                "d1_losses":  r["d1_losses"] or 0,
                "d1_ties":    r["d1_ties"] or 0,
                "d2_wins":    r["d2_wins"] or 0,
                "d2_losses":  r["d2_losses"] or 0,
                "d2_ties":    r["d2_ties"] or 0,
            })
            for r in raw_rows
        ]

    # Field share: each archetype's share of the total Day-1 field.
    total_d1 = sum(r["players_d1"] for r in out) or 1
    for r in out:
        r["usage_share"] = round(r["players_d1"] / total_d1 * 100, 1)

    # Statistical significance filter: only show archetypes with enough field
    # presence to be analytically meaningful.  Juniors/Seniors tournaments are
    # smaller, so the threshold is higher (more players needed for the same
    # relative share to be robust).
    #   Masters / All: ≥ 2.0% of field
    #   Seniors / Juniors: ≥ 6.0% of field
    _div_lc = (division or "").lower()
    _min_share = 6.0 if _div_lc in ("seniors", "juniors") else 2.0
    out = [r for r in out if r["usage_share"] >= _min_share]

    # Card hints stored as None on cold compute — filled lazily on cache-hit
    # to avoid blocking _headline_card_lock held by the warmup thread.
    for r in out:
        r["card_hint"] = None

    _cput(_key, out)
    if _sf_leader:
        _sf_release(_key, _sf_evt)
    return out


def deck_matchups(archetype: str, division: Optional[str] = None,
                  tournament_ids: Optional[list[int]] = None) -> list[dict]:
    """All matchups for a given archetype against every opponent."""
    names = _archetypes_for_label(archetype)
    placeholders = ",".join("?" * len(names))
    tour_sql = ""
    tour_args: list = []
    if tournament_ids:
        ph = ",".join("?" * len(tournament_ids))
        tour_sql = f" AND r.tournament_id IN ({ph}) "
        tour_args = list(tournament_ids)
    rows = []
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT r.result, p1.deck_archetype AS me, p2.deck_archetype AS opp,
                   p1.division AS div
            FROM rounds r
            JOIN players p1 ON r.player1_id = p1.id
            JOIN players p2 ON r.player2_id = p2.id
            WHERE r.result IS NOT NULL AND p1.deck_archetype IN ({placeholders}) {tour_sql}
            """,
            tuple(names) + tuple(tour_args),
        )
        rows = cur.fetchall()

    by_opp: dict[str, dict] = defaultdict(lambda: {"wins": 0, "losses": 0, "ties": 0})
    for r in rows:
        if division and division.lower() != "all" and r["div"] != division.lower():
            continue
        opp = r["opp"] or "Unknown"
        if r["result"] == "win":
            by_opp[opp]["wins"] += 1
        elif r["result"] == "loss":
            by_opp[opp]["losses"] += 1
        elif r["result"] == "tie":
            by_opp[opp]["ties"] += 1

    out = []
    for opp, m in by_opp.items():
        games = m["wins"] + m["losses"] + m["ties"]
        wr = (m["wins"] + 0.5 * m["ties"]) / games * 100 if games else 0
        out.append({
            "opponent": opp,
            "win_rate": round(wr, 1),
            "wins": m["wins"],
            "losses": m["losses"],
            "ties": m["ties"],
            "games": games,
        })
    out.sort(key=lambda r: r["win_rate"], reverse=True)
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
    if tournament_ids:
        ph = ",".join("?" * len(tournament_ids))
        tour_sql = f" AND r.tournament_id IN ({ph}) "
        tour_args = list(tournament_ids)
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
            "win_rate": round(wr, 1),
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
    """Aggregate decklists for an archetype across all players.

    If `archetype` is a family label (e.g. 'Dragapult'), aggregates across
    every variant (`Dragapult Blaziken`, `Dragapult Dusknoir`, …).
    """
    names = _archetypes_for_label(archetype)
    placeholders = ",".join("?" * len(names))
    flt_sql, flt_args = _player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT d.card_name, d.card_type, d.quantity, d.player_id,
                   d.set_code, d.card_number
            FROM decklists d
            JOIN players p ON d.player_id = p.id
            WHERE p.deck_archetype IN ({placeholders}) {flt_sql}
            """,
            tuple(names) + tuple(flt_args),
        )
        rows = cur.fetchall()

    by_card: dict[tuple, dict] = {}
    list_count_by_player: set = set()
    for r in rows:
        list_count_by_player.add(r["player_id"])
        key = (r["card_name"], r["card_type"] or "Other")
        if key not in by_card:
            by_card[key] = {
                "card_name": r["card_name"],
                "card_type": r["card_type"] or "Other",
                "total_copies": 0,
                "lists": set(),
                "set_votes": {},   # {(set_code, card_number): vote_count}
            }
        by_card[key]["total_copies"] += r["quantity"]
        by_card[key]["lists"].add(r["player_id"])
        sc, cn = r["set_code"], r["card_number"]
        if sc:
            sk = (sc, cn or "")
            by_card[key]["set_votes"][sk] = by_card[key]["set_votes"].get(sk, 0) + 1

    total_lists = max(len(list_count_by_player), 1)
    out = []
    for c in by_card.values():
        list_count = len(c["lists"])
        # Pick the most commonly used printing (set_code + card_number).
        set_votes = c.get("set_votes", {})
        if set_votes:
            best = max(set_votes, key=set_votes.get)
            set_code, card_number = best[0], best[1] or None
        else:
            set_code, card_number = None, None
        out.append({
            "card_name": c["card_name"],
            "card_type": c["card_type"],
            "avg_copies": round(c["total_copies"] / list_count, 2) if list_count else 0,
            "frequency": round(list_count / total_lists * 100, 1),
            "list_count": list_count,
            "set_code": set_code,
            "card_number": card_number,
        })

    type_order = {"Pokemon": 0, "Trainer": 1, "Energy": 2, "Other": 3}
    out.sort(key=lambda r: (type_order.get(r["card_type"], 9), -r["frequency"]))

    # QA: log cards missing set info so gaps are visible in the scrape log.
    missing = [c["card_name"] for c in out if not c.get("set_code")]
    if missing:
        import logging
        logging.getLogger("metascope.scraper").warning(
            "consensus_decklist(%s): %d card(s) missing set_code: %s",
            archetype, len(missing), missing[:10]
        )

    return out


def player_decklist(player_id: int) -> list[dict]:
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT card_name, card_type, quantity, set_code, card_number "
            "FROM decklists "
            "WHERE player_id = ? ORDER BY card_type, card_name",
            (player_id,),
        )
        return [dict(r) for r in cur.fetchall()]


def players_for_archetype(archetype: str,
                          division: Optional[str] = None,
                          tournament_ids: Optional[list[int]] = None) -> list[dict]:
    names = _archetypes_for_label(archetype)
    placeholders = ",".join("?" * len(names))
    flt_sql, flt_args = _player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT p.id, p.name, p.division, p.final_standing, p.deck_archetype,
                   p.record_wins, p.record_losses, p.record_ties,
                   t.name AS tournament_name, t.id AS tournament_id
            FROM players p
            JOIN tournaments t ON p.tournament_id = t.id
            WHERE p.deck_archetype IN ({placeholders}) {flt_sql}
            ORDER BY p.final_standing ASC NULLS LAST
            """,
            tuple(names) + tuple(flt_args),
        )
        return [dict(r) for r in cur.fetchall()]


def anti_meta_stats(
    division: Optional[str] = None,
    tournament_ids: Optional[list[int]] = None,
    day: Optional[int] = None,
) -> dict:
    """Compute Lillie's Clefairy EX anti-meta relevance stats.

    Targets: any archetype whose family is Dragapult, Raging Bolt, or any
    Lucario variant (all are Dragon or Fighting types weak to Psychic).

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
    _key = _ck("anti_meta_stats", division, tournament_ids, day)
    _val, _hit = _cget(_key)
    if _hit:
        # Card images may have been unresolved at warmup time — fill lazily now.
        # Mutates the cached dict so subsequent calls skip this work.
        for _t in _val.get("targets", []):  # type: ignore[union-attr]
            if not _t.get("card_image_url"):
                _h = _headline_card_for_archetype(
                    _t["family"], division=division, tournament_ids=tournament_ids
                )
                _t["card_image_url"] = _card_image.resolve_hint(_h, cache_only=True)
        return _val  # type: ignore[return-value]
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_evt.wait(timeout=60.0)
        _val, _hit = _cget(_key)
        if _hit:
            for _t in _val.get("targets", []):
                if not _t.get("card_image_url"):
                    _h = _headline_card_for_archetype(
                        _t["family"], division=division, tournament_ids=tournament_ids
                    )
                    _t["card_image_url"] = _card_image.resolve_hint(_h, cache_only=True)
            return _val  # type: ignore[return-value]
        with _sf_lock:
            _sf_events.pop(_key, None)

    flt_sql, flt_args = _player_filter(division, tournament_ids, day=day)

    # Pull all players matching the filters — we need family names.
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT p.deck_archetype, p.day2_flag, p.final_standing
            FROM players p
            WHERE 1=1 {flt_sql}
            """,
            flt_args,
        )
        rows = [dict(r) for r in cur.fetchall()]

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

    total = len(rows)
    day2_total = sum(1 for r in rows if r["day2_flag"])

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
    topcut_total = sum(
        1 for r in rows
        if r["day2_flag"] and r["final_standing"] and r["final_standing"] <= _topcut_threshold
    ) if _topcut_threshold else 0

    # Aggregate per target family
    family_counts: dict[str, dict] = {}
    for r in rows:
        fam = _is_target(r["deck_archetype"])
        if fam is None:
            continue
        g = family_counts.setdefault(fam, {
            "family": fam, "player_count": 0, "day2_count": 0, "topcut_count": 0,
        })
        g["player_count"] += 1
        if r["day2_flag"]:
            g["day2_count"] += 1
            if _topcut_threshold and r["final_standing"] and r["final_standing"] <= _topcut_threshold:
                g["topcut_count"] += 1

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

    # Card images are intentionally left None on the first (cold) computation.
    # Calling _headline_card_for_archetype here would block on _headline_card_lock
    # while the warmup thread holds it for ~300 archetype lookups, causing request
    # threads to hang for up to 30 seconds.  The lazy-fill block in the cache-hit
    # path above populates them on the very next call once the warmup is done.
    for t in targets:
        t["card_image_url"] = None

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
        rec_reason = f"{combined_pct:.0f}% of the field runs a Psychic-weak or Dragon target — strong case for 2 copies."
    elif combined_pct >= 22:
        rec = "1-copy"
        rec_reason = f"{combined_pct:.0f}% of the field runs a target deck — 1 copy provides meaningful coverage."
    else:
        rec = "skip"
        rec_reason = f"Only {combined_pct:.0f}% of the field runs a target deck — the coverage gain is too small to justify a slot."

    result = {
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
    }
    _cput(_key, result)
    if _sf_leader:
        _sf_release(_key, _sf_evt)
    return result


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
        player_ids = [r["id"] for r in player_rows]
        ph_pids = ",".join("?" * len(player_ids))
        cur.execute(
            f"""SELECT d.player_id, d.card_name, d.card_type, d.quantity
                FROM decklists d
                WHERE d.player_id IN ({ph_pids})""",
            tuple(player_ids),
        )
        deck_rows = [dict(r) for r in cur.fetchall()]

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

    # Card-type breakdown (Pokemon / Trainer / Energy)
    card_type_totals: dict[str, int] = defaultdict(int)
    for d in deck_rows:
        ct = (d["card_type"] or "Other").strip().title()
        if ct not in ("Pokemon", "Trainer", "Energy"):
            ct = "Other"
        card_type_totals[ct] += int(d["quantity"] or 0)
    type_order = ["Pokemon", "Trainer", "Energy", "Other"]
    card_type_breakdown = [
        {"type": t, "quantity": card_type_totals[t]}
        for t in type_order if card_type_totals[t] > 0
    ]

    # Flex-slot variance: per-card stddev of copies across lists.
    by_card: dict[str, dict] = {}
    list_ids: set = set()
    for d in deck_rows:
        list_ids.add(d["player_id"])
        c = by_card.setdefault(d["card_name"], {
            "card_name": d["card_name"],
            "card_type": d["card_type"] or "Other",
            "by_player": {},
        })
        c["by_player"][d["player_id"]] = (c["by_player"].get(d["player_id"], 0)
                                           + int(d["quantity"] or 0))
    n_lists = max(len(list_ids), 1)
    flex: list[dict] = []
    for c in by_card.values():
        qts = [c["by_player"].get(pid, 0) for pid in list_ids]
        present = sum(1 for q in qts if q > 0)
        if present < 2:
            continue
        mean = sum(qts) / len(qts)
        var = sum((q - mean) ** 2 for q in qts) / len(qts)
        std = var ** 0.5
        if std < 0.4:  # Boring: same copy count across the board.
            continue
        flex.append({
            "card_name": c["card_name"],
            "card_type": c["card_type"],
            "mean": round(mean, 2),
            "std": round(std, 2),
            "min": min(qts),
            "max": max(qts),
            "lists_present": present,
            "total_lists": n_lists,
        })
    flex.sort(key=lambda r: (r["std"], r["lists_present"]), reverse=True)
    return {
        "standings_distribution": standings_dist,
        "card_type_breakdown": card_type_breakdown,
        "flex_slot_variance": flex[:8],
        "total_lists": n_lists,
        "total_players": len(player_rows),
    }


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
         (frequency, not raw quantity, so a 1-of namesake beats a 4-of support Pokemon).
      4. If nothing matches by name, fall back to the Pokemon appearing in the most lists.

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
    lead = archetype.split(" / ")[0].strip()
    # Match the archetype lead anywhere in the card name so that e.g.
    # "Mega Lucario ex" and "Lucario V" are both found for the "Lucario"
    # archetype, not just cards whose name starts with "Lucario".
    lead_exact    = lead
    lead_prefix   = lead + "%"
    lead_contains = "%" + lead + "%"

    base_sql = f"""
        SELECT d.card_name, d.set_code, d.card_number,
               COUNT(DISTINCT d.player_id) AS list_count
        FROM decklists d
        JOIN players p ON d.player_id = p.id
        WHERE p.deck_archetype IN ({placeholders})
          AND d.card_type = 'Pokemon'
          AND d.set_code IS NOT NULL
          {{extra}}
          {flt_sql}
        GROUP BY d.card_name, d.set_code, d.card_number
        ORDER BY list_count DESC
        LIMIT 1
    """

    with db.db_cursor() as cur:
        # 1. Try exact or starts-with match first (highest confidence).
        cur.execute(
            base_sql.format(extra="AND (d.card_name = ? OR d.card_name LIKE ?)"),
            tuple(names) + (lead_exact, lead_prefix) + tuple(flt_args),
        )
        row = cur.fetchone()
        if not row:
            # 2. Widen to contains-match so "Mega Lucario ex" is found for
            #    the "Lucario" archetype even though it doesn't start with "Lucario".
            cur.execute(
                base_sql.format(extra="AND d.card_name LIKE ?"),
                tuple(names) + (lead_contains,) + tuple(flt_args),
            )
            row = cur.fetchone()
        if not row:
            # 3. Fall back to the most-used Pokémon in the deck (last resort).
            cur.execute(
                base_sql.format(extra=""),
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

    # Final fallback: name-only hint so the fuzzy TCG API search can still
    # find a representative card image.  Skip generic sentinel values.
    if lead and archetype not in ("Unknown", "Other"):
        # If the lead name carries no form suffix (ex / V / VMAX / VSTAR / GX),
        # prefer the "X ex" variant — nearly all competitive archetypes are ex-based
        # and the ex card is more visually impactful.  The JS fuzzy search will
        # validate whether "X ex" actually exists; it gracefully falls back to the
        # bare name or the category badge if not.
        _FORM_SUFFIXES = (" ex", " V", " VMAX", " VSTAR", " GX", " EX",
                          " v", " vmax", " vstar", " gx")
        has_suffix = any(lead.endswith(s) or (" " + s.strip().lower()) in lead.lower()
                         for s in _FORM_SUFFIXES)
        hint_name = lead if has_suffix else lead + " ex"
        _result = {"card_name": hint_name, "card_set": None, "card_number": None}
        _headline_card_cache[_ck_local] = _result
        return _result

    _headline_card_cache[_ck_local] = None
    return None


def insights(division: Optional[str] = None, merge_families: bool = False,
             tournament_ids: Optional[list[int]] = None,
             day: Optional[int] = None) -> list[dict]:
    _key = _ck("insights", division, merge_families, tournament_ids, day)
    _val, _hit = _cget(_key)
    if _hit:
        # Lazy-fill card hints/images/categories stored as None on cold compute.
        for _card in _val:
            if _card.get("card_hint") is None and _card.get("archetype"):
                _h = _headline_card_for_archetype(_card["archetype"], division, tournament_ids)
                _card["card_hint"] = _h
                _card["card_image_url"] = _card_image.resolve_hint(_h, cache_only=True)
                _card["card_category"] = _card_category_for_archetype(
                    _card["archetype"], tournament_ids=tournament_ids, division=division
                )
        return _val  # type: ignore[return-value]
    # Singleflight: only one thread computes for this key; others wait.
    _sf_leader, _sf_evt = _sf_claim(_key)
    if not _sf_leader:
        _sf_evt.wait(timeout=60.0)
        _val, _hit = _cget(_key)
        if _hit:
            return _val  # type: ignore[return-value]
        with _sf_lock:
            _sf_events.pop(_key, None)
    stats = archetype_stats(division, merge_families=merge_families,
                            tournament_ids=tournament_ids, day=day)
    if not stats:
        _cput(_key, [])
        if _sf_leader:
            _sf_release(_key, _sf_evt)
        return []
    # Exclude placeholder archetype labels from all insight picks.
    stats = [s for s in stats if (s["archetype"] or "").lower().strip() not in _PLACEHOLDER_ARCHETYPES]
    if not stats:
        _cput(_key, [])
        if _sf_leader:
            _sf_release(_key, _sf_evt)
        return []
    cards: list[dict] = []
    seen_archetypes: set[str] = set()
    div_label = (division or "all").capitalize()
    if division and division.lower() != "all":
        div_prefix = f"In {div_label}, "
    else:
        div_prefix = ""

    def _with_hint(d: dict) -> dict:
        """Set card_hint = None on cold compute; filled lazily on the cache-hit
        path to avoid blocking _headline_card_lock held by the warmup thread."""
        if d.get("archetype"):
            d["card_hint"] = None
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
        "label": f"{div_prefix}{most['archetype']} is the #1 played deck ({most['player_count']} players, {most['usage_share']:.1f}% of field).",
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
            "label": f"{u['archetype']} wins less than expected for its popularity ({u['usage_share']:.1f}% of field, {u['win_rate']:.1f}% win rate). Consider teching against it.",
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
            "label": f"{sleeper['archetype']} is underplayed ({sleeper['usage_share']:.1f}%) but winning above average ({sleeper['win_rate']:.1f}%) — potential sleeper pick.",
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
            "label": f"{op['archetype']} punches above its weight — {op['win_rate']:.1f}% win rate with {op['player_count']} players ({op['usage_share']:.1f}% of field). A solid pick.",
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
            card["usage_share"]    = round(_s["usage_share"], 1)
            card["win_rate"]       = round(_s["win_rate"], 1)
            card["games"]          = _s["games"]
            _d2c = _s.get("day2_conversion")
            card["day2_conversion"] = round(_d2c, 1) if _d2c else None

        d1wr = _d1_wr_map.get(arch)
        d2wr = _d2_wr_map.get(arch)
        card["d1_win_rate"] = round(d1wr, 1) if d1wr is not None else None
        card["d2_win_rate"] = round(d2wr, 1) if d2wr is not None else None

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
                        "win_rate": round(_wr, 1),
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

    _cput(_key, cards)
    if _sf_leader:
        _sf_release(_key, _sf_evt)
    return cards
