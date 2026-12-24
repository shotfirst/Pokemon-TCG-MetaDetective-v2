"""The light deck answer of the most played decks, kept in dashboard_snapshots.

After a restart nothing is in memory and a deck page waits while its numbers
are worked out again. A row here holds the finished answer.

Two rules keep old numbers out:
- A row is used only while the data and the code it was made from are the ones
  in front of us: both are stamped into it and compared on every read.
- A scrape drops every row.
Only the warm-up writes rows, and it recomputes everything a row is made from,
so a result still held from before a change never gets the new stamp.
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import json
import logging
import time
from pathlib import Path

from . import analytics, config, db, deck_choices, scrape_state

log = logging.getLogger(__name__)

PREFIX = "deck-light|"
PER_DIVISION = 12
DIVISIONS = ("masters", "juniors", "seniors", "all")
_PAUSE_S = 0.1  # between decks, so a visitor gets the processor too

# (deck, division) -> the finished answer, or None. The app sets it.
_builder = None


def set_builder(builder) -> None:
    global _builder
    _builder = builder


def _rules_stamp() -> str:
    """Changes with any change to the code or settings behind an answer, so a
    release never serves what the one before it worked out."""
    digest = hashlib.sha1()
    for path in sorted(Path(__file__).parent.glob("*.py")):
        if not path.name.startswith("test_"):
            digest.update(path.name.encode() + b"\0" + path.read_bytes() + b"\0")
    settings = [analytics.ANALYTICS_CACHE_VERSION, deck_choices.RULES,
                sorted(config.FEATURE_FLAGS.items()),
                config.ROTATION_CUTOFF_DATE, config.ACTIVE_TOURNAMENT_CUTOFF_DATE,
                config.META_SEASON_START_DATE, config.META_ROTATION_DATE]
    digest.update(repr(settings).encode())
    return digest.hexdigest()[:16]


RULES_STAMP = _rules_stamp()

_EVENT_COLUMNS = ("id", "url", "name", "date", "location", "is_active", "season_group",
                  "is_meta_current", "scrape_status", "last_scraped_at")


def data_state() -> str:
    """A short mark of the tournament data as it stands: about 15 ms."""
    with db.db_cursor() as cur:
        cur.execute(f"SELECT {', '.join(_EVENT_COLUMNS)} FROM tournaments ORDER BY id")
        seen = [[row[c] for c in _EVENT_COLUMNS] for row in cur.fetchall()]
        for sql in (
            "SELECT COUNT(*), MAX(id), SUM(day2_flag), SUM(final_standing), "
            "SUM(record_wins), SUM(record_losses), SUM(record_ties), "
            "SUM(LENGTH(deck_archetype)), COUNT(country), SUM(LENGTH(name)) FROM players",
            "SELECT MAX(id) FROM rounds",
            "SELECT MAX(id) FROM decklists",
            "SELECT COUNT(*), SUM(players_d1), SUM(day2s) FROM archetype_day_stats",
        ):
            cur.execute(sql)
            row = cur.fetchone()
            seen.append([row[i] for i in range(len(row))])
    return hashlib.sha1(repr(seen).encode()).hexdigest()[:16]


def _key(archetype: str, division: str | None) -> str:
    return f"{PREFIX}{division or 'all'}|{archetype}"


def read(archetype: str, division: str | None) -> dict | None:
    """The saved answer, or None when there is none for the data and code of now."""
    try:
        with db.db_cursor() as cur:
            cur.execute("SELECT payload FROM dashboard_snapshots "
                        "WHERE cache_key = ? AND stale_until IS NULL",
                        (_key(archetype, division),))
            row = cur.fetchone()
        if row is None:
            return None
        held = json.loads(row["payload"])
        if held["rules"] != RULES_STAMP or held["state"] != data_state():
            return None
        return json.loads(gzip.decompress(base64.b64decode(held["body"])))
    except Exception:  # noqa: BLE001  a bad row only means: work it out
        log.exception("Could not read the saved deck answer")
        return None


def _write(archetype: str, division: str | None, state: str, data: dict) -> None:
    body = base64.b64encode(gzip.compress(
        json.dumps(data, separators=(",", ":"), allow_nan=False).encode())).decode()
    payload = json.dumps({"rules": RULES_STAMP, "state": state, "body": body})
    key = _key(archetype, division)
    with db.db_cursor(commit=True) as cur:
        cur.execute("DELETE FROM dashboard_snapshots WHERE cache_key = ?", (key,))
        cur.execute("INSERT INTO dashboard_snapshots (cache_key, payload, stale_until) "
                    "VALUES (?, ?, NULL)", (key, payload))


def drop() -> None:
    """A scrape changed the data: no saved deck answer survives it."""
    with db.db_cursor(commit=True) as cur:
        cur.execute("DELETE FROM dashboard_snapshots WHERE cache_key LIKE ?", (PREFIX + "%",))


def _saved() -> dict:
    """{key: still good for this code} -> the data stamp it was made from."""
    with db.db_cursor() as cur:
        cur.execute("SELECT cache_key, payload FROM dashboard_snapshots "
                    "WHERE cache_key LIKE ? AND stale_until IS NULL", (PREFIX + "%",))
        rows = cur.fetchall()
    out = {}
    for row in rows:
        try:
            held = json.loads(row["payload"])
            if held["rules"] == RULES_STAMP:
                out[row["cache_key"]] = held["state"]
        except (ValueError, KeyError, TypeError):
            pass
    return out


def _importing() -> bool:
    if scrape_state.is_running():
        return True
    with db.db_cursor() as cur:
        cur.execute("SELECT 1 FROM tournaments WHERE scrape_status = 'in_progress' LIMIT 1")
        return cur.fetchone() is not None


def _wanted() -> list[tuple[str, str]]:
    """(deck, division), the most played first in every division."""
    top = {}
    for division in DIVISIONS:
        rows = analytics.archetype_stats(
            division=None if division == "all" else division, merge_families=True)
        rows = sorted((r for r in rows if not r.get("is_unknown")),
                      key=lambda r: -(r.get("player_count") or 0))
        top[division] = [r["archetype"] for r in rows[:PER_DIVISION]]
    return [(top[d][i], d) for i in range(PER_DIVISION) for d in DIVISIONS if i < len(top[d])]


def _choices_ready(archetype: str, division: str) -> None:
    """Version choices, trends and card effects are part of a finished answer."""
    sup = deck_choices.supported(None if division == "all" else division, None, None)
    if sup:
        deck_choices.compute_for_deck(analytics._family_of(archetype), *sup)


def warm(stop=None, logger=None) -> int:
    """Save the answers that are missing or out of date. Returns how many."""
    _log = logger or log
    if _builder is None or (stop is not None and stop()) or _importing():
        return 0
    state = data_state()
    wanted = _wanted()
    saved = _saved()
    keys = {_key(name, division) for name, division in wanted}
    gone = [k for k in saved if k not in keys]
    if gone:
        with db.db_cursor(commit=True) as cur:
            for key in gone:
                cur.execute("DELETE FROM dashboard_snapshots WHERE cache_key = ?", (key,))
    missing = [(n, d) for n, d in wanted if saved.get(_key(n, d)) != state]
    if not missing:
        return 0
    done = 0
    mode = analytics._thread_mode
    before_start = getattr(mode, "warm_start", None)
    # From here on a held result older than this pass counts as not held.
    mode.warm_start = time.monotonic()
    analytics._invalidate_archetype_label_cache()
    try:
        for name, division in missing:
            if stop is not None and stop():
                break
            try:
                _choices_ready(name, division)
                with analytics._cache_lock:
                    had = set(analytics._cache_store)
                data = _builder(name, division)
                # Lists of one deck are big: keep only what was held before.
                with analytics._cache_lock:
                    for key in set(analytics._cache_store) - had:
                        if repr(name) in key:
                            del analytics._cache_store[key]
                if state != data_state() or _importing():
                    break  # the data moved while we worked: nothing from this pass
                if data is not None:
                    _write(name, division, state, data)
                    done += 1
            except Exception:  # noqa: BLE001
                _log.exception("Saved deck answer failed (non-fatal): %s, %s", name, division)
            time.sleep(_PAUSE_S)
    finally:
        mode.warm_start = before_start
    if done:
        _log.info("Saved deck answers: %d written, %d were missing", done, len(missing))
    return done
