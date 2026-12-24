"""SQLite database setup and helpers for MetaScope."""
import functools
import sqlite3
import unicodedata
import threading
import time
import os
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Iterator, Optional

from . import config

_lock = threading.Lock()
_threadlocal = threading.local()  # per-thread SQLite connection pool

# Bumped whenever the on-disk SQLite file is replaced out from under the
# running process (admin restore-backup). Each thread compares its cached
# connection's epoch against this value and reopens if stale — otherwise a
# thread that already opened a connection before the swap keeps reading the
# old file/old inode forever (SQLite connections hold an open file handle,
# and os.replace() does not invalidate handles opened before the swap).
_db_epoch_lock = threading.Lock()
_db_epoch = 0


def bump_db_epoch() -> int:
    """Invalidate every thread's cached connection after the DB file on disk
    has been replaced (e.g. by an admin restore). Call this immediately after
    the file swap, before any caller can observe stale data. Threads pick up
    the new epoch — and reopen a fresh connection — on their next
    get_connection() call; no coordination with other threads is required."""
    global _db_epoch
    with _db_epoch_lock:
        _db_epoch += 1
        return _db_epoch


def _make_connection() -> sqlite3.Connection:
    """Open and configure a brand-new SQLite connection."""
    conn = sqlite3.connect(config.DATABASE_PATH, timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    # Small page cache: hot analytics live in the Python-level cache.
    # 4 Gunicorn threads × 4 MB = 16 MB max page-cache footprint.
    conn.execute("PRAGMA cache_size = -4000")
    # NORMAL is safe with WAL (syncs before checkpoints, not every write).
    # Cuts fsync overhead for the scraper's bulk INSERT/UPDATE workload.
    conn.execute("PRAGMA synchronous = NORMAL")
    # Checkpoint every ~400 KB (100 pages) instead of the default ~4 MB.
    # Keeps the WAL file small so reads stay fast during long scrapes.
    conn.execute("PRAGMA wal_autocheckpoint = 100")
    register_functions(conn)
    return conn


@functools.lru_cache(maxsize=40000)
def fold_name(text: str) -> str:
    """Lower case, no accents, no apostrophes, hyphens and dots as spaces:
    "N's Zoroark" and "García-López" read "ns zoroark" and "garcia lopez"."""
    out = []
    for ch in unicodedata.normalize("NFKD", str(text)).casefold():
        if unicodedata.combining(ch) or ch in "'\u2019\u2018`\u00b4":
            continue
        out.append(ch if ch.isalnum() else " ")
    return " ".join("".join(out).split())


def words_match(text, wanted) -> int:
    """1 when every word of `wanted` (already folded) is in `text`, any order."""
    if not text:
        return 0
    have = fold_name(text)
    return 1 if all(w in have for w in wanted.split(" ")) else 0


def register_functions(conn: sqlite3.Connection) -> None:
    conn.create_function("words_match", 2, words_match, deterministic=True)


def name_match_sql(column: str, typed: str) -> tuple[str, list]:
    """(condition, arguments) for a typed name against one column."""
    words = fold_name(typed)
    if not words:
        return "1 = 0", []
    from . import postgres_backend
    if postgres_backend.backend_name() == "postgres":
        # No function of ours there: each word on its own, accents as typed.
        parts = str(typed).split()
        return " AND ".join([f"{column} LIKE ?"] * len(parts)), [f"%{w}%" for w in parts]
    return f"words_match({column}, ?) = 1", [words]


def get_connection() -> sqlite3.Connection:
    """Return a thread-local SQLite connection, creating it on first call per thread.

    Reusing one connection per thread eliminates the 5-PRAGMA setup overhead
    on every db_cursor() call and keeps the peak connection count predictable
    (one per live thread).  Connections are released when their thread exits.
    """
    from . import postgres_backend
    if postgres_backend.backend_name() == "postgres":
        return postgres_backend.get_connection()
    conn = getattr(_threadlocal, "conn", None)
    cached_epoch = getattr(_threadlocal, "epoch", None)
    if conn is None or cached_epoch != _db_epoch:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        conn = _make_connection()
        _threadlocal.conn = conn
        _threadlocal.epoch = _db_epoch
    return conn


class ImportWriteCancelled(RuntimeError):
    """The import was cancelled or no longer owns the scrape lease."""


@contextmanager
def import_write_fence(owner: Optional[str], abort_event: threading.Event):
    """Fence this thread's import writes, without affecting unrelated callers."""
    previous = getattr(_threadlocal, "import_fence", None)
    _threadlocal.import_fence = (owner, abort_event)
    try:
        yield
    finally:
        _threadlocal.import_fence = previous


def _check_import_cancelled() -> None:
    fence = getattr(_threadlocal, "import_fence", None)
    if fence and fence[1].is_set():
        raise ImportWriteCancelled("Import cancelled before commit")


def _lock_import_owner(cur) -> None:
    fence = getattr(_threadlocal, "import_fence", None)
    if not fence:
        return
    _check_import_cancelled()
    owner, _event = fence
    if owner is not None:
        # A write, not a SELECT: hold the lease row/write lock until this
        # transaction commits. A replacement cannot acquire ownership between
        # this check and the durable import write (SQLite and PostgreSQL).
        cur.execute(
            "UPDATE process_leases SET owner = owner "
            "WHERE name = ? AND owner = ? AND expires_at > ?",
            ("scrape-runner", owner, time.time()),
        )
        if cur.rowcount != 1:
            raise ImportWriteCancelled("Import no longer owns the scrape lease")
    _check_import_cancelled()


@contextmanager
def db_cursor(commit: bool = False) -> Iterator[sqlite3.Cursor]:
    from . import postgres_backend
    if postgres_backend.backend_name() == "postgres":
        with postgres_backend.db_cursor(commit=commit) as cur:
            if commit:
                _lock_import_owner(cur)
            yield cur
            if commit:
                _check_import_cancelled()
        return
    conn = get_connection()
    cur = conn.cursor()
    try:
        if commit:
            # Reserve the writer before any SELECT in a write transaction.
            # A deferred read-to-write upgrade can fail immediately in WAL
            # mode when another thread commits, bypassing the busy timeout.
            _check_import_cancelled()
            if not conn.in_transaction:
                cur.execute("BEGIN IMMEDIATE")
            _lock_import_owner(cur)
        yield cur
        if commit:
            _check_import_cancelled()
            conn.commit()
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    finally:
        cur.close()  # release cursor; connection stays open (threadlocal)


SCHEMA = """
CREATE TABLE IF NOT EXISTS dashboard_snapshots (
    cache_key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    stale_until REAL
);

CREATE TABLE IF NOT EXISTS archetype_card_hints (
    archetype TEXT NOT NULL,
    division TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    card_name TEXT,
    card_set TEXT,
    card_number TEXT,
    card_category TEXT,
    card_image_url TEXT,
    computed_at TEXT,
    PRIMARY KEY (archetype, division, scope_key)
);

CREATE TABLE IF NOT EXISTS archetype_field_stats (
    archetype TEXT NOT NULL,
    division TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    merge TEXT NOT NULL,
    players INTEGER,
    games INTEGER,
    wins INTEGER,
    losses INTEGER,
    ties INTEGER,
    usage_share REAL,
    win_rate REAL,
    day2_rate REAL,
    cut_slots INTEGER,
    cut_events INTEGER,
    cut_share REAL,
    cut_index REAL,
    cut_band TEXT,
    recent_share REAL,
    recent_events INTEGER,
    trend TEXT,
    events INTEGER,
    total_players INTEGER,
    total_cut_slots INTEGER,
    computed_at TEXT,
    recent_players INTEGER,
    recent_total INTEGER,
    PRIMARY KEY (archetype, division, scope_key, merge)
);

CREATE TABLE IF NOT EXISTS deck_version_choices (
    archetype TEXT NOT NULL,
    division TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    card_key TEXT,
    card_name TEXT,
    set_code TEXT,
    card_number TEXT,
    split_kind TEXT,
    with_players INTEGER,
    with_wr REAL,
    with_d2 REAL,
    with_cut INTEGER,
    without_players INTEGER,
    without_wr REAL,
    without_d2 REAL,
    without_cut INTEGER,
    delta_wr REAL,
    score REAL,
    rank INTEGER NOT NULL,
    adoption REAL,
    total_lists INTEGER,
    computed_at TEXT,
    se REAL,
    tested INTEGER,
    clear INTEGER,
    rules INTEGER,
    PRIMARY KEY (archetype, division, scope_key, rank)
);

CREATE TABLE IF NOT EXISTS deck_card_trend (
    archetype TEXT NOT NULL,
    division TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    card_key TEXT NOT NULL,
    recent_adoption REAL,
    earlier_adoption REAL,
    recent_avg REAL,
    earlier_avg REAL,
    delta_pts REAL,
    delta_copies REAL,
    recent_lists INTEGER,
    earlier_lists INTEGER,
    computed_at TEXT,
    PRIMARY KEY (archetype, division, scope_key, card_key)
);

CREATE TABLE IF NOT EXISTS deck_card_lift (
    archetype TEXT NOT NULL,
    division TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    card_key TEXT NOT NULL,
    opponent TEXT NOT NULL,
    games_with INTEGER,
    rate_with REAL,
    games_without INTEGER,
    rate_without REAL,
    lift REAL,
    opp_share REAL,
    computed_at TEXT,
    se_with REAL,
    se_without REAL,
    general REAL,
    general_se REAL,
    rules INTEGER,
    PRIMARY KEY (archetype, division, scope_key, card_key, opponent)
);

CREATE TABLE IF NOT EXISTS tournaments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL UNIQUE,
    name TEXT,
    date TEXT,
    location TEXT,
    format TEXT,
    division TEXT,
    scrape_status TEXT DEFAULT 'pending',
    is_active INTEGER NOT NULL DEFAULT 1,
    season_group TEXT,
    is_meta_current INTEGER NOT NULL DEFAULT 0,
    last_scraped_at TEXT,
    error_message TEXT
);

CREATE TABLE IF NOT EXISTS players (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    external_player_id TEXT,
    division TEXT,
    deck_archetype TEXT DEFAULT 'Unknown',
    final_standing INTEGER,
    record_wins INTEGER DEFAULT 0,
    record_losses INTEGER DEFAULT 0,
    record_ties INTEGER DEFAULT 0,
    day2_flag INTEGER DEFAULT 0,
    decklist_url TEXT,
    profile_url TEXT,
    country TEXT,
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_players_tournament ON players(tournament_id);
CREATE INDEX IF NOT EXISTS idx_players_division ON players(division);
CREATE INDEX IF NOT EXISTS idx_players_archetype ON players(deck_archetype);
-- Composite indexes for the analytics GROUP BY / filter patterns:
--   archetype_stats filters by (tournament_id, division) and groups by deck_archetype.
--   A covering composite avoids separate lookups on each single-column index.
CREATE INDEX IF NOT EXISTS idx_players_tid_div     ON players(tournament_id, division);
CREATE INDEX IF NOT EXISTS idx_players_div_arch    ON players(division, deck_archetype);
CREATE INDEX IF NOT EXISTS idx_players_day2        ON players(day2_flag);

CREATE TABLE IF NOT EXISTS rounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL,
    round_number INTEGER NOT NULL,
    player1_id INTEGER,
    player2_id INTEGER,
    player1_name TEXT,
    player2_name TEXT,
    result TEXT,
    table_number INTEGER,
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
    FOREIGN KEY (player1_id) REFERENCES players(id) ON DELETE SET NULL,
    FOREIGN KEY (player2_id) REFERENCES players(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_rounds_tournament ON rounds(tournament_id);
CREATE INDEX IF NOT EXISTS idx_rounds_player1 ON rounds(player1_id);
CREATE INDEX IF NOT EXISTS idx_rounds_player2 ON rounds(player2_id);

CREATE TABLE IF NOT EXISTS decklists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id INTEGER NOT NULL,
    card_name TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    card_type TEXT,
    card_subtype TEXT,
    set_code TEXT,
    card_number TEXT,
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_decklists_player ON decklists(player_id);
-- card_type is the first filter in _card_category_for_archetype and
-- _headline_card_for_archetype; compound with player_id avoids a full scan.
CREATE INDEX IF NOT EXISTS idx_decklists_type_pid  ON decklists(card_type, player_id);
-- card_name supports the LIKE prefix searches in _headline_card_for_archetype.
CREATE INDEX IF NOT EXISTS idx_decklists_card_name ON decklists(card_name);

CREATE TABLE IF NOT EXISTS decklist_jobs (
    player_id INTEGER PRIMARY KEY,
    tournament_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    lease_owner TEXT,
    lease_expires_at REAL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    completed_at TEXT,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE,
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_decklist_jobs_tournament_status
    ON decklist_jobs(tournament_id, status, lease_expires_at);

CREATE TABLE IF NOT EXISTS process_leases (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    expires_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS decklist_imports (
    player_id INTEGER PRIMARY KEY,
    tournament_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'leased', 'complete', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_expires_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE,
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_decklist_imports_queue
    ON decklist_imports(tournament_id, status, attempts, lease_expires_at);

CREATE TABLE IF NOT EXISTS tournament_import_progress (
    tournament_id INTEGER PRIMARY KEY,
    phase TEXT NOT NULL
        CHECK (phase IN ('standings', 'pairings', 'decklists', 'complete')),
    updated_at TEXT NOT NULL,
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS pairing_round_progress (
    tournament_id INTEGER NOT NULL,
    division TEXT NOT NULL,
    round_number INTEGER NOT NULL,
    completed_at TEXT NOT NULL,
    PRIMARY KEY (tournament_id, division, round_number),
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS card_image_cache (
    cache_key TEXT PRIMARY KEY,
    image_url TEXT,
    cached_at TEXT NOT NULL,
    source TEXT,
    status TEXT NOT NULL DEFAULT 'unrecoverable',
    last_error TEXT
);

CREATE TABLE IF NOT EXISTS archetype_day_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL,
    division TEXT NOT NULL,
    archetype TEXT NOT NULL,
    players_d1 INTEGER NOT NULL DEFAULT 0,
    day2s INTEGER NOT NULL DEFAULT 0,
    d1_wins INTEGER NOT NULL DEFAULT 0,
    d1_losses INTEGER NOT NULL DEFAULT 0,
    d1_ties INTEGER NOT NULL DEFAULT 0,
    d2_wins INTEGER NOT NULL DEFAULT 0,
    d2_losses INTEGER NOT NULL DEFAULT 0,
    d2_ties INTEGER NOT NULL DEFAULT 0,
    UNIQUE(tournament_id, division, archetype),
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ads_tournament ON archetype_day_stats(tournament_id);
CREATE INDEX IF NOT EXISTS idx_ads_division ON archetype_day_stats(division);
"""


ADDED_COLUMNS = (
    ("archetype_field_stats", "recent_players INTEGER"),
    ("archetype_field_stats", "recent_total INTEGER"),
    ("deck_version_choices", "se REAL"),
    ("deck_version_choices", "tested INTEGER"),
    ("deck_version_choices", "clear INTEGER"),
    ("deck_version_choices", "rules INTEGER"),
    ("deck_card_lift", "se_with REAL"),
    ("deck_card_lift", "se_without REAL"),
    ("deck_card_lift", "general REAL"),
    ("deck_card_lift", "general_se REAL"),
    ("deck_card_lift", "rules INTEGER"),
)


def init_db() -> None:
    """Create tables if they don't exist."""
    from . import postgres_backend
    if postgres_backend.backend_name() == "postgres":
        postgres_backend.init_db()
        return
    with _lock:
        # Use _make_connection() (not get_connection()) so this disposable
        # connection doesn't pollute the threadlocal pool when it's closed
        # in the finally block below.
        conn = _make_connection()
        try:
            conn.executescript(SCHEMA)
            conn.commit()
            cur = conn.cursor()
            # Idempotent migrations for existing databases.
            cur.execute("PRAGMA table_info(dashboard_snapshots)")
            if "stale_until" not in {r["name"] for r in cur.fetchall()}:
                cur.execute("ALTER TABLE dashboard_snapshots ADD COLUMN stale_until REAL")
            # Added columns only, all empty in rows an older version writes, so
            # both versions work on one database and each can tell the rows apart.
            for table, column in ADDED_COLUMNS:
                cur.execute(f"PRAGMA table_info({table})")
                if column.split()[0] in {r["name"] for r in cur.fetchall()}:
                    continue
                try:
                    cur.execute(f"ALTER TABLE {table} ADD COLUMN {column}")
                except sqlite3.OperationalError as exc:
                    # Another server copy, starting at the same moment, was first.
                    if "duplicate column" not in str(exc):
                        raise
            cur.execute("PRAGMA table_info(players)")
            existing_cols = {r["name"] for r in cur.fetchall()}
            if "external_player_id" not in existing_cols:
                cur.execute("ALTER TABLE players ADD COLUMN external_player_id TEXT")
            if "country" not in existing_cols:
                cur.execute("ALTER TABLE players ADD COLUMN country TEXT")
            cur.execute("PRAGMA table_info(tournaments)")
            tournament_cols = {r["name"] for r in cur.fetchall()}
            if "is_active" not in tournament_cols:
                cur.execute(
                    "ALTER TABLE tournaments ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1"
                )
            if "season_group" not in tournament_cols:
                cur.execute("ALTER TABLE tournaments ADD COLUMN season_group TEXT")
            if "is_meta_current" not in tournament_cols:
                cur.execute(
                    "ALTER TABLE tournaments ADD COLUMN "
                    "is_meta_current INTEGER NOT NULL DEFAULT 0"
                )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_players_country "
                "ON players(country)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_tournaments_active_status "
                "ON tournaments(is_active, scrape_status, date)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_tournaments_meta_status "
                "ON tournaments(is_meta_current, scrape_status, date)"
            )
            cur.execute("PRAGMA table_info(card_image_cache)")
            image_cache_cols = {r["name"] for r in cur.fetchall()}
            if "source" not in image_cache_cols:
                cur.execute("ALTER TABLE card_image_cache ADD COLUMN source TEXT")
            if "status" not in image_cache_cols:
                cur.execute(
                    "ALTER TABLE card_image_cache ADD COLUMN "
                    "status TEXT NOT NULL DEFAULT 'unrecoverable'"
                )
            if "last_error" not in image_cache_cols:
                cur.execute("ALTER TABLE card_image_cache ADD COLUMN last_error TEXT")
            # Backfill metadata for cache rows created before the resolver
            # tracked provider and outcome separately.
            cur.execute(
                "UPDATE card_image_cache SET "
                "source = CASE WHEN image_url LIKE '%scrydex.com%' "
                "THEN 'route_b' ELSE 'route_a' END, "
                "status = CASE WHEN image_url LIKE '%scrydex.com%' "
                "THEN 'fallback-resolved' ELSE 'resolved' END "
                "WHERE image_url IS NOT NULL AND (source IS NULL OR status = 'unrecoverable')"
            )
            cur.execute("SELECT id, url, date FROM tournaments")
            for row in cur.fetchall():
                season_group, is_meta_current = tournament_meta_scope(
                    row["date"], row["url"]
                )
                cur.execute(
                    "UPDATE tournaments SET season_group = ?, is_meta_current = ? "
                    "WHERE id = ?",
                    (season_group, is_meta_current, row["id"]),
                )
            # Composite analytics indexes — idempotent, safe to run every boot.
            for idx_sql in (
                "CREATE INDEX IF NOT EXISTS idx_players_tid_div "
                "ON players(tournament_id, division)",
                "CREATE INDEX IF NOT EXISTS idx_players_div_arch "
                "ON players(division, deck_archetype)",
                "CREATE INDEX IF NOT EXISTS idx_players_day2 "
                "ON players(day2_flag)",
                "CREATE INDEX IF NOT EXISTS idx_decklists_type_pid "
                "ON decklists(card_type, player_id)",
                "CREATE INDEX IF NOT EXISTS idx_decklists_card_name "
                "ON decklists(card_name)",
            ):
                cur.execute(idx_sql)
            conn.commit()
            # Migration: add set_code and card_number to decklists.
            cur.execute("PRAGMA table_info(decklists)")
            dl_cols = {r["name"] for r in cur.fetchall()}
            if "set_code" not in dl_cols:
                cur.execute("ALTER TABLE decklists ADD COLUMN set_code TEXT")
            if "card_number" not in dl_cols:
                cur.execute("ALTER TABLE decklists ADD COLUMN card_number TEXT")
            if "card_subtype" not in dl_cols:
                cur.execute("ALTER TABLE decklists ADD COLUMN card_subtype TEXT")
                # Backfill subtypes for existing rows using the scraper lookup table.
                from .scraper import _infer_card_subtype
                cur.execute(
                    "SELECT id, card_name, card_type FROM decklists WHERE card_type = 'Trainer'"
                )
                trainer_rows = cur.fetchall()
                updates: list[tuple[str, int]] = []
                for row in trainer_rows:
                    st = _infer_card_subtype(row["card_name"])
                    if st:
                        updates.append((st, row["id"]))
                if updates:
                    cur.executemany(
                        "UPDATE decklists SET card_subtype = ? WHERE id = ?", updates
                    )
            # This index references migrated identity columns, so create it
            # after the ALTER TABLE operations on a fresh database.
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_decklists_pid_type_name "
                "ON decklists(player_id, card_type, card_name, set_code, card_number)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_rounds_tourn_p1_p2 "
                "ON rounds(tournament_id, player1_id, player2_id)"
            )
            conn.commit()
            # Migration: unique index that prevents duplicate player rows on re-scrape.
            # Uses a partial index (WHERE final_standing IS NOT NULL) so late-standing
            # updates don't collide with NULL placeholders; the scraper now also deletes
            # existing rows before re-inserting so this is a belt-and-suspenders guard.
            cur.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_players_uniq "
                "ON players(tournament_id, division, name, final_standing) "
                "WHERE final_standing IS NOT NULL"
            )
            conn.commit()
            # Migration: drop legacy non-labs URLs that can no longer be scraped.
            cur.execute(
                "SELECT id, url FROM tournaments "
                "WHERE url LIKE 'https://limitlesstcg.com/tournaments/%'"
            )
            legacy_ids = [r["id"] for r in cur.fetchall()]
            for tid in legacy_ids:
                cur.execute(
                    "DELETE FROM decklists WHERE player_id IN "
                    "(SELECT id FROM players WHERE tournament_id = ?)", (tid,))
                cur.execute("DELETE FROM rounds WHERE tournament_id = ?", (tid,))
                cur.execute("DELETE FROM players WHERE tournament_id = ?", (tid,))
                cur.execute("DELETE FROM tournaments WHERE id = ?", (tid,))
            # Ensure the seed tournament exists.
            cur.execute(
                "SELECT id FROM tournaments WHERE url = ?",
                (config.SEED_TOURNAMENT_URL,),
            )
            if not cur.fetchone():
                cur.execute(
                    "INSERT INTO tournaments (url, scrape_status) VALUES (?, 'pending')",
                    (config.SEED_TOURNAMENT_URL,),
                )
            conn.commit()
        finally:
            conn.close()


def tournament_import_progress(tournament_id: int) -> str | None:
    """Return the durable phase reached by the latest tournament import."""
    with db_cursor() as cur:
        cur.execute(
            "SELECT phase FROM tournament_import_progress WHERE tournament_id = ?",
            (tournament_id,),
        )
        row = cur.fetchone()
        return str(row["phase"]) if row else None


def set_tournament_import_phase(tournament_id: int, phase: str) -> None:
    """Persist a phase boundary after all work in that phase is committed."""
    if phase not in {"standings", "pairings", "decklists", "complete"}:
        raise ValueError(f"Unsupported tournament import phase: {phase}")
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db_cursor(commit=True) as cur:
        cur.execute(
            """
            INSERT INTO tournament_import_progress (tournament_id, phase, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT (tournament_id) DO UPDATE SET
                phase = excluded.phase,
                updated_at = excluded.updated_at
            """,
            (tournament_id, phase, now),
        )


def reset_tournament_import_progress(tournament_id: int) -> None:
    """Forget all phase and round checkpoints before a fresh import."""
    with db_cursor(commit=True) as cur:
        cur.execute(
            "DELETE FROM pairing_round_progress WHERE tournament_id = ?",
            (tournament_id,),
        )
        cur.execute(
            "DELETE FROM tournament_import_progress WHERE tournament_id = ?",
            (tournament_id,),
        )


def completed_pairing_rounds(tournament_id: int) -> set[tuple[str, int]]:
    """Load durable per-division pairing round checkpoints."""
    with db_cursor() as cur:
        cur.execute(
            """
            SELECT division, round_number FROM pairing_round_progress
            WHERE tournament_id = ?
            """,
            (tournament_id,),
        )
        return {(str(row["division"]), int(row["round_number"])) for row in cur.fetchall()}


def save_pairing_round(
    tournament_id: int,
    division: str,
    round_number: int,
    matches: list[tuple[object, ...]],
) -> int:
    """Atomically save one round's matches and its completion checkpoint.

    An empty match list is still a completed fetch. The checkpoint is inserted
    first inside the transaction so a repeated call cannot add duplicate rows.
    """
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db_cursor(commit=True) as cur:
        cur.execute(
            """
            INSERT INTO pairing_round_progress
                (tournament_id, division, round_number, completed_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (tournament_id, division, round_number) DO NOTHING
            """,
            (tournament_id, division, round_number, now),
        )
        if cur.rowcount != 1:
            return 0
        if matches:
            cur.executemany(
                """
                INSERT INTO rounds
                    (tournament_id, round_number, player1_id, player2_id,
                     player1_name, player2_name, result, table_number)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                matches,
            )
        return len(matches)


def prepare_decklist_imports(tournament_id: int, player_ids: list[int]) -> None:
    """Create durable recovery rows without resetting prior attempts."""
    now = datetime.now(timezone.utc).isoformat()
    with db_cursor(commit=True) as cur:
        if not player_ids:
            cur.execute(
                "DELETE FROM decklist_imports WHERE tournament_id = ?",
                (tournament_id,),
            )
            return
        placeholders = ",".join("?" for _ in player_ids)
        cur.execute(
            f"DELETE FROM decklist_imports "
            f"WHERE tournament_id = ? AND player_id NOT IN ({placeholders})",
            (tournament_id, *player_ids),
        )
        cur.executemany(
            "INSERT OR IGNORE INTO decklist_imports "
            "(player_id, tournament_id, status, attempts, created_at, updated_at) "
            "VALUES (?, ?, 'pending', 0, ?, ?)",
            [(pid, tournament_id, now, now) for pid in player_ids],
        )
        cur.execute(
            "UPDATE decklist_imports SET status = 'complete', "
            "lease_token = NULL, lease_expires_at = NULL, last_error = NULL, "
            "completed_at = COALESCE(completed_at, ?), updated_at = ? "
            "WHERE tournament_id = ? AND status != 'complete' "
            "AND EXISTS (SELECT 1 FROM decklists d "
            "WHERE d.player_id = decklist_imports.player_id)",
            (now, now, tournament_id),
        )
        cur.execute(
            "UPDATE decklist_imports SET status = 'pending', "
            "lease_token = NULL, lease_expires_at = NULL, "
            "completed_at = NULL, updated_at = ? "
            "WHERE tournament_id = ? AND status = 'complete' "
            "AND NOT EXISTS (SELECT 1 FROM decklists d "
            "WHERE d.player_id = decklist_imports.player_id)",
            (now, tournament_id),
        )


def requeue_expired_decklist_imports(
    tournament_id: int | None = None,
    *,
    max_retries: int,
    now: str | None = None,
) -> int:
    """Return expired leases to pending, or leave exhausted ones failed."""
    now = now or datetime.now(timezone.utc).isoformat()
    scope = ""
    params: list[object] = [max_retries, now, now]
    if tournament_id is not None:
        scope = " AND tournament_id = ?"
        params.append(tournament_id)
    with db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE decklist_imports SET "
            "status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END, "
            "lease_token = NULL, lease_expires_at = NULL, updated_at = ? "
            "WHERE status = 'leased' AND "
            "(lease_expires_at IS NULL OR lease_expires_at <= ?)" + scope,
            tuple(params),
        )
        return cur.rowcount


def requeue_failed_decklist_imports(
    *, max_retries: int, failed_before: str, event_date_from: str, limit: int,
) -> int:
    """Give players whose published list used up its attempts one more try.

    Only lists last tried before `failed_before`, in active events dated on or
    after `event_date_from`, oldest try first, at most `limit` players. The
    attempt count leaves room for exactly one claim."""
    now = datetime.now(timezone.utc).isoformat()
    with db_cursor(commit=True) as cur:
        cur.execute(
            """
            SELECT i.player_id AS player_id
            FROM decklist_imports i
            JOIN players p ON p.id = i.player_id
            JOIN tournaments t ON t.id = i.tournament_id
            WHERE i.status = 'failed' AND i.attempts >= ? AND i.updated_at <= ?
              AND p.decklist_url IS NOT NULL
              AND t.is_active = 1 AND t.date IS NOT NULL AND t.date >= ?
              AND NOT EXISTS (SELECT 1 FROM decklists d WHERE d.player_id = p.id)
            ORDER BY i.updated_at, i.player_id
            LIMIT ?
            """,
            (max_retries, failed_before, event_date_from, max(0, int(limit))),
        )
        ids = [r["player_id"] for r in cur.fetchall()]
        if not ids:
            return 0
        marks = ",".join("?" for _ in ids)
        cur.execute(
            "UPDATE decklist_imports SET status = 'pending', attempts = ?, "
            f"updated_at = ? WHERE status = 'failed' AND player_id IN ({marks})",
            (max(0, max_retries - 1), now, *ids),
        )
        return cur.rowcount


def claim_decklist_import(
    tournament_id: int | None,
    *,
    max_retries: int,
    lease_token: str,
    lease_expires_at: str,
) -> Optional[dict]:
    """Atomically claim one pending or retryable recovery player."""
    now = datetime.now(timezone.utc).isoformat()
    scope = ""
    select_params: list[object] = [max_retries]
    if tournament_id is not None:
        scope = " AND tournament_id = ?"
        select_params.append(tournament_id)
    with db_cursor(commit=True) as cur:
        cur.execute(
            "SELECT player_id FROM decklist_imports WHERE "
            "(status = 'pending' OR (status = 'failed' AND attempts < ?))"
            + scope
            + " ORDER BY attempts ASC, player_id ASC LIMIT 1",
            tuple(select_params),
        )
        candidate = cur.fetchone()
        if not candidate:
            return None
        cur.execute(
            "UPDATE decklist_imports SET status = 'leased', "
            "attempts = attempts + 1, lease_token = ?, "
            "lease_expires_at = ?, updated_at = ? "
            "WHERE player_id = ? AND status IN ('pending', 'failed') "
            "AND (status = 'pending' OR attempts < ?)",
            (
                lease_token, lease_expires_at, now, candidate["player_id"],
                max_retries,
            ),
        )
        if cur.rowcount != 1:
            return None
        cur.execute(
            "SELECT player_id, attempts, lease_token, lease_expires_at "
            "FROM decklist_imports WHERE player_id = ?",
            (candidate["player_id"],),
        )
        return dict(cur.fetchone())


def lock_decklist_import(cur, player_id: int, lease_token: str) -> None:
    """Hold the player's live lease through the caller's card/job commit."""
    cur.execute(
        "UPDATE decklist_imports SET lease_token = lease_token "
        "WHERE player_id = ? AND status = 'leased' AND lease_token = ? "
        "AND lease_expires_at > ?",
        (player_id, lease_token, datetime.now(timezone.utc).isoformat()),
    )
    if cur.rowcount != 1:
        raise ImportWriteCancelled("Decklist recovery no longer owns the player lease")


def complete_decklist_import(player_id: int, lease_token: str, cur=None) -> bool:
    if cur is None:
        with db_cursor(commit=True) as own:
            return complete_decklist_import(player_id, lease_token, cur=own)
    now = datetime.now(timezone.utc).isoformat()
    cur.execute(
        "UPDATE decklist_imports SET status = 'complete', "
        "lease_token = NULL, lease_expires_at = NULL, last_error = NULL, "
        "completed_at = ?, updated_at = ? "
        "WHERE player_id = ? AND status = 'leased' AND lease_token = ?",
        (now, now, player_id, lease_token),
    )
    return cur.rowcount == 1


def fail_decklist_import(player_id: int, lease_token: str, error: str, cur=None) -> bool:
    if cur is None:
        with db_cursor(commit=True) as own:
            return fail_decklist_import(player_id, lease_token, error, cur=own)
    now = datetime.now(timezone.utc).isoformat()
    cur.execute(
        "UPDATE decklist_imports SET status = 'failed', "
        "lease_token = NULL, lease_expires_at = NULL, last_error = ?, "
        "updated_at = ?, completed_at = NULL "
        "WHERE player_id = ? AND status = 'leased' AND lease_token = ?",
        (error[:2000], now, player_id, lease_token),
    )
    return cur.rowcount == 1


def get_cached_card_image(cache_key: str) -> Optional[tuple[str, Optional[str]]]:
    """Return (cached_at, image_url) for the given cache key, or None if not found."""
    with db_cursor() as cur:
        cur.execute(
            "SELECT cached_at, image_url FROM card_image_cache WHERE cache_key = ?",
            (cache_key,),
        )
        row = cur.fetchone()
        if row:
            return (row["cached_at"], row["image_url"])
        return None


def get_cached_card_image_record(cache_key: str) -> Optional[dict]:
    """Return the complete cached card-image record, or None if absent."""
    with db_cursor() as cur:
        cur.execute(
            "SELECT cached_at, image_url, source, status, last_error "
            "FROM card_image_cache WHERE cache_key = ?",
            (cache_key,),
        )
        row = cur.fetchone()
        return dict(row) if row else None


def get_cached_card_image_records(cache_keys: list[str]) -> dict:
    """{cache_key: record} for the stored ones among *cache_keys*, 400 per query."""
    keys, found = list(dict.fromkeys(cache_keys)), {}
    with db_cursor() as cur:
        for i in range(0, len(keys), 400):
            part = keys[i:i + 400]
            cur.execute(
                "SELECT cache_key, cached_at, image_url, source, status, last_error "
                f"FROM card_image_cache WHERE cache_key IN ({','.join('?' * len(part))})",
                tuple(part))
            for row in cur.fetchall():
                record = dict(row)
                found[record.pop("cache_key")] = record
    return found


def set_cached_card_image(
    cache_key: str,
    image_url: Optional[str],
    source: Optional[str] = None,
    status: Optional[str] = None,
    last_error: Optional[str] = None,
) -> None:
    """Upsert a card-image resolution with source and observable status."""
    now = datetime.now(timezone.utc).isoformat()
    if status is None:
        status = "resolved" if image_url else "unrecoverable"
    with db_cursor(commit=True) as cur:
        cur.execute(
            "INSERT INTO card_image_cache"
            "(cache_key, image_url, cached_at, source, status, last_error) "
            "VALUES(?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(cache_key) DO UPDATE SET image_url = excluded.image_url, "
            "cached_at = excluded.cached_at, source = excluded.source, "
            "status = excluded.status, last_error = excluded.last_error",
            (cache_key, image_url, now, source, status, last_error),
        )


def clear_card_image_cache() -> None:
    """Delete all cached card image URLs (called after a scraper refresh)."""
    with db_cursor(commit=True) as cur:
        cur.execute("DELETE FROM card_image_cache")


def clear_negative_card_image_cache() -> int:
    """Delete failed image lookups so a bounded repair can retry them."""
    with db_cursor(commit=True) as cur:
        cur.execute("DELETE FROM card_image_cache WHERE image_url IS NULL")
        return cur.rowcount


def get_card_image_cache_stats() -> dict:
    """Return counts and timestamps for the card-image cache."""
    with db_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) as count, MIN(cached_at) as oldest, MAX(cached_at) as newest, "
            "SUM(CASE WHEN image_url IS NOT NULL THEN 1 ELSE 0 END) AS resolved, "
            "SUM(CASE WHEN image_url IS NULL THEN 1 ELSE 0 END) AS unresolved, "
            "SUM(CASE WHEN source = 'route_b' THEN 1 ELSE 0 END) AS fallback_resolved "
            "FROM card_image_cache"
        )
        row = cur.fetchone()
        return {
            "count": row["count"] if row else 0,
            "resolved": row["resolved"] if row else 0,
            "unresolved": row["unresolved"] if row else 0,
            "fallback_resolved": row["fallback_resolved"] if row else 0,
            "oldest_cached_at": row["oldest"] if row else None,
            "newest_cached_at": row["newest"] if row else None,
        }


def get_card_identity_gap_stats(
    active_only: bool = True,
    card_type: str = "Pokemon",
) -> dict:
    """Count incomplete and exact card identities in the scraped corpus.

    Identity gaps are tracked independently of image-cache outcomes: a card
    without both fields has not had a provider lookup attempt and must not be
    counted as an image failure.
    """
    if active_only:
        scope = (
            "JOIN players p ON d.player_id = p.id "
            "JOIN tournaments t ON p.tournament_id = t.id "
            "WHERE t.is_active = 1 "
            "AND t.scrape_status IN ('ok', 'success') "
            "AND d.card_type = ?"
        )
    else:
        scope = "WHERE d.card_type = ?"
    with db_cursor() as cur:
        cur.execute(
            f"""
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN d.set_code IS NULL OR TRIM(d.set_code) = ''
                         THEN 1 ELSE 0 END) AS missing_set,
                SUM(CASE WHEN d.card_number IS NULL OR TRIM(d.card_number) = ''
                         THEN 1 ELSE 0 END) AS missing_number,
                SUM(CASE WHEN d.set_code IS NULL OR TRIM(d.set_code) = ''
                              OR d.card_number IS NULL OR TRIM(d.card_number) = ''
                         THEN 1 ELSE 0 END) AS missing_identity,
                SUM(CASE WHEN d.set_code IS NOT NULL AND TRIM(d.set_code) != ''
                              AND d.card_number IS NOT NULL
                              AND TRIM(d.card_number) != ''
                         THEN 1 ELSE 0 END) AS exact_identity
            FROM decklists d
            {scope}
            """,
            (card_type,),
        )
        row = cur.fetchone()
    return {
        key: int(row[key] or 0) if row else 0
        for key in (
            "total",
            "missing_set",
            "missing_number",
            "missing_identity",
            "exact_identity",
        )
    }


def get_setting(key: str, default: Optional[str] = None) -> Optional[str]:
    with db_cursor() as cur:
        cur.execute("SELECT value FROM settings WHERE key = ?", (key,))
        row = cur.fetchone()
        return row["value"] if row else default


def set_setting(key: str, value: str) -> None:
    with db_cursor(commit=True) as cur:
        cur.execute(
            "INSERT INTO settings(key, value) VALUES(?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )


def acquire_process_lease(name: str, owner: str, lease_seconds: int) -> bool:
    """Acquire a cross-process SQLite lease, reclaiming only expired work."""
    now = time.time()
    expires_at = now + max(1, int(lease_seconds))
    with db_cursor(commit=True) as cur:
        cur.execute(
            """
            INSERT INTO process_leases(name, owner, expires_at)
            VALUES (?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET
                owner = excluded.owner,
                expires_at = excluded.expires_at
            WHERE process_leases.expires_at <= ?
               OR process_leases.owner = ?
            """,
            (name, owner, expires_at, now, owner),
        )
        return cur.rowcount == 1


def renew_process_lease(name: str, owner: str, lease_seconds: int) -> bool:
    """Extend a lease only when this process still owns it."""
    expires_at = time.time() + max(1, int(lease_seconds))
    with db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE process_leases SET expires_at = ? "
            "WHERE name = ? AND owner = ?",
            (expires_at, name, owner),
        )
        return cur.rowcount == 1


def release_process_lease(name: str, owner: str) -> None:
    with db_cursor(commit=True) as cur:
        cur.execute(
            "DELETE FROM process_leases WHERE name = ? AND owner = ?",
            (name, owner),
        )


def merge_missing_tournaments_from_snapshot(
    snapshot_path: str, tournament_urls: tuple[str, ...], *, allow_present: bool = False,
) -> dict:
    """Append whole missing tournaments from a verified SQLite snapshot.

    Existing tournament rows are never updated or replaced. With allow_present,
    any subset may already exist, including a newer import; those rows and all
    their dependent data remain untouched. The caller must verify the snapshot
    and hold the startup recovery process lease.
    """
    from . import postgres_backend

    if postgres_backend.backend_name() != "sqlite":
        raise RuntimeError("Tournament snapshot merges are disabled for PostgreSQL.")
    urls = tuple(dict.fromkeys(tournament_urls))
    if not urls or len(urls) != len(tournament_urls):
        raise ValueError("Recovery tournament URLs must be non-empty and unique.")

    snapshot_uri = f"file:{os.path.abspath(snapshot_path)}?mode=ro&immutable=1"
    source = sqlite3.connect(snapshot_uri, uri=True, timeout=60)
    source.row_factory = sqlite3.Row
    try:
        integrity = source.execute("PRAGMA integrity_check").fetchone()
        if not integrity or integrity[0] != "ok":
            raise RuntimeError("Recovery snapshot failed SQLite integrity_check.")
        source_tables = {
            row[0] for row in source.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        required = {
            "tournaments", "players", "rounds", "decklists",
            "decklist_imports", "decklist_jobs", "archetype_day_stats",
            "tournament_import_progress", "pairing_round_progress",
        }
        if missing := required - source_tables:
            raise RuntimeError(
                "Recovery snapshot is missing tables: " + ", ".join(sorted(missing))
            )

        def columns(conn: sqlite3.Connection, table: str) -> list[str]:
            return [row["name"] for row in conn.execute(f'PRAGMA table_info("{table}")')]

        with db_cursor(commit=True) as cur:
            live_conn = cur.connection
            live_urls = {
                row["url"] for row in cur.execute("SELECT url FROM tournaments")
            }
            missing_urls = tuple(url for url in urls if url not in live_urls)
            if not missing_urls:
                return {"merged": False, "reason": "already_present", "tournaments": {}}
            if len(missing_urls) != len(urls) and not allow_present:
                raise RuntimeError(
                    "Recovery found a partial set of target tournaments; "
                    "refusing to merge any rows."
                )

            destination_columns = {
                table: set(columns(live_conn, table))
                for table in required
            }
            for table in required:
                extra = set(columns(source, table)) - destination_columns[table]
                if extra:
                    raise RuntimeError(
                        f"Recovery would discard source columns in {table}: "
                        + ", ".join(sorted(extra))
                    )

            def insert_one(table: str, values: dict, *, omit_id: bool = True) -> int:
                cols = [
                    name for name in values
                    if name in destination_columns[table]
                    and not (omit_id and name == "id")
                ]
                if not cols:
                    raise RuntimeError(f"No compatible destination columns for {table}.")
                sql_cols = ", ".join(f'"{name}"' for name in cols)
                placeholders = ", ".join("?" for _ in cols)
                result = cur.execute(
                    f'INSERT INTO "{table}" ({sql_cols}) VALUES ({placeholders})',
                    [values[name] for name in cols],
                )
                return result.lastrowid

            def insert_many(table: str, values: list[dict], *, omit_id: bool = True) -> int:
                if not values:
                    return 0
                cols = [
                    name for name in values[0]
                    if name in destination_columns[table]
                    and not (omit_id and name == "id")
                ]
                sql_cols = ", ".join(f'"{name}"' for name in cols)
                placeholders = ", ".join("?" for _ in cols)
                sql = f'INSERT INTO "{table}" ({sql_cols}) VALUES ({placeholders})'
                cur.executemany(
                    sql, [[row[name] for name in cols] for row in values]
                )
                return len(values)

            merged = {}
            source_tournament_columns = columns(source, "tournaments")
            for url in missing_urls:
                tournament_row = source.execute(
                    "SELECT * FROM tournaments WHERE url = ?", (url,)
                ).fetchone()
                if tournament_row is None:
                    raise RuntimeError(f"Recovery snapshot is missing {url}.")
                tournament_values = dict(zip(source_tournament_columns, tournament_row))
                source_tournament_id = tournament_values["id"]
                destination_tournament_id = insert_one("tournaments", tournament_values)

                player_columns = columns(source, "players")
                player_map = {}
                for player_row in source.execute(
                    "SELECT * FROM players WHERE tournament_id = ? ORDER BY id",
                    (source_tournament_id,),
                ):
                    player_values = dict(zip(player_columns, player_row))
                    source_player_id = player_values["id"]
                    player_values["tournament_id"] = destination_tournament_id
                    player_map[source_player_id] = insert_one("players", player_values)

                round_columns = columns(source, "rounds")
                round_batch = []
                round_count = 0
                for round_row in source.execute(
                    "SELECT * FROM rounds WHERE tournament_id = ? ORDER BY id",
                    (source_tournament_id,),
                ):
                    round_values = dict(zip(round_columns, round_row))
                    round_values.pop("id", None)
                    round_values["tournament_id"] = destination_tournament_id
                    for key in ("player1_id", "player2_id"):
                        source_player_id = round_values.get(key)
                        if source_player_id is not None:
                            if source_player_id not in player_map:
                                raise RuntimeError(
                                    f"{url}: round references missing player {source_player_id}."
                                )
                            round_values[key] = player_map[source_player_id]
                    round_batch.append(round_values)
                    if len(round_batch) >= 5000:
                        round_count += insert_many("rounds", round_batch)
                        round_batch.clear()
                round_count += insert_many("rounds", round_batch)

                decklist_columns = columns(source, "decklists")
                decklist_cursor = source.execute(
                    "SELECT d.* FROM decklists d "
                    "JOIN players p ON p.id = d.player_id "
                    "WHERE p.tournament_id = ? ORDER BY d.id",
                    (source_tournament_id,),
                )
                decklist_batch = []
                decklist_count = 0
                while rows := decklist_cursor.fetchmany(5000):
                    for decklist_row in rows:
                        decklist_values = dict(zip(decklist_columns, decklist_row))
                        decklist_values.pop("id", None)
                        source_player_id = decklist_values["player_id"]
                        if source_player_id not in player_map:
                            raise RuntimeError(
                                f"{url}: decklist references missing player {source_player_id}."
                            )
                        decklist_values["player_id"] = player_map[source_player_id]
                        decklist_batch.append(decklist_values)
                    decklist_count += insert_many("decklists", decklist_batch)
                    decklist_batch.clear()

                related_counts = {}
                for table in ("decklist_imports", "decklist_jobs"):
                    table_columns = columns(source, table)
                    batch = []
                    count = 0
                    for related_row in source.execute(
                        f'SELECT * FROM "{table}" WHERE tournament_id = ? ORDER BY player_id',
                        (source_tournament_id,),
                    ):
                        values = dict(zip(table_columns, related_row))
                        source_player_id = values["player_id"]
                        if source_player_id not in player_map:
                            raise RuntimeError(
                                f"{url}: {table} references missing player {source_player_id}."
                            )
                        values["player_id"] = player_map[source_player_id]
                        values["tournament_id"] = destination_tournament_id
                        batch.append(values)
                    count += insert_many(table, batch, omit_id=False)
                    related_counts[table] = count

                # Resume exactly the recorded phase and completed rounds.
                # Never invent progress or reset checkpoints from the source.
                for table in ("tournament_import_progress", "pairing_round_progress"):
                    batch = []
                    for progress_row in source.execute(
                        f'SELECT * FROM "{table}" WHERE tournament_id = ?',
                        (source_tournament_id,),
                    ):
                        values = dict(progress_row)
                        values["tournament_id"] = destination_tournament_id
                        batch.append(values)
                    related_counts[table] = insert_many(table, batch, omit_id=False)

                stats_columns = columns(source, "archetype_day_stats")
                stats = []
                for stats_row in source.execute(
                    "SELECT * FROM archetype_day_stats WHERE tournament_id = ? ORDER BY id",
                    (source_tournament_id,),
                ):
                    values = dict(zip(stats_columns, stats_row))
                    values["tournament_id"] = destination_tournament_id
                    stats.append(values)
                stats_count = insert_many("archetype_day_stats", stats)

                cur.execute(
                    "SELECT COUNT(*) FROM players WHERE tournament_id = ?",
                    (destination_tournament_id,),
                )
                player_count = cur.fetchone()[0]
                cur.execute(
                    "SELECT COUNT(*) FROM rounds WHERE tournament_id = ?",
                    (destination_tournament_id,),
                )
                stored_round_count = cur.fetchone()[0]
                cur.execute(
                    "SELECT COUNT(*) FROM decklists d "
                    "JOIN players p ON p.id = d.player_id "
                    "WHERE p.tournament_id = ?",
                    (destination_tournament_id,),
                )
                stored_decklist_count = cur.fetchone()[0]
                cur.execute(
                    "SELECT COUNT(DISTINCT d.player_id) FROM decklists d "
                    "JOIN players p ON p.id = d.player_id "
                    "WHERE p.tournament_id = ?",
                    (destination_tournament_id,),
                )
                decklist_player_count = cur.fetchone()[0]
                expected = {
                    "players": source.execute(
                        "SELECT COUNT(*) FROM players WHERE tournament_id = ?",
                        (source_tournament_id,),
                    ).fetchone()[0],
                    "rounds": source.execute(
                        "SELECT COUNT(*) FROM rounds WHERE tournament_id = ?",
                        (source_tournament_id,),
                    ).fetchone()[0],
                    "decklists": source.execute(
                        "SELECT COUNT(*) FROM decklists d JOIN players p "
                        "ON p.id = d.player_id WHERE p.tournament_id = ?",
                        (source_tournament_id,),
                    ).fetchone()[0],
                    "decklist_players": source.execute(
                        "SELECT COUNT(DISTINCT d.player_id) FROM decklists d "
                        "JOIN players p ON p.id = d.player_id "
                        "WHERE p.tournament_id = ?",
                        (source_tournament_id,),
                    ).fetchone()[0],
                }
                actual = {
                    "players": player_count,
                    "rounds": stored_round_count,
                    "decklists": stored_decklist_count,
                    "decklist_players": decklist_player_count,
                }
                if actual != expected or round_count != expected["rounds"] \
                        or decklist_count != expected["decklists"]:
                    raise RuntimeError(
                        f"{url}: merged row counts differ from the verified snapshot."
                    )
                merged[url] = {
                    "tournament_id": destination_tournament_id,
                    **actual,
                    **related_counts,
                    "archetype_day_stats": stats_count,
                }

            # These rows are derived analytics caches, not tournament records.
            # Clear them so the first dashboard request recomputes with all events.
            cur.execute("DELETE FROM dashboard_snapshots")
        return {"merged": True, "tournaments": merged}
    finally:
        source.close()


def process_lease_active(name: str) -> bool:
    with db_cursor() as cur:
        cur.execute(
            "SELECT 1 FROM process_leases WHERE name = ? AND expires_at > ?",
            (name, time.time()),
        )
        return cur.fetchone() is not None


def initialize_decklist_jobs(tournament_id: int, player_ids: list[int]) -> None:
    """Create durable work rows for URL-bearing players in one tournament."""
    if not player_ids:
        return
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db_cursor(commit=True) as cur:
        cur.executemany(
            """
            INSERT OR IGNORE INTO decklist_jobs
                (player_id, tournament_id, status, updated_at)
            VALUES (?, ?, 'pending', ?)
            """,
            [(pid, tournament_id, now) for pid in player_ids],
        )
        cur.execute(
            """
            UPDATE decklist_jobs
            SET status = 'done',
                lease_owner = NULL,
                lease_expires_at = NULL,
                completed_at = COALESCE(completed_at, ?),
                updated_at = ?
            WHERE tournament_id = ?
              AND EXISTS (
                  SELECT 1 FROM decklists d
                  WHERE d.player_id = decklist_jobs.player_id
              )
            """,
            (now, now, tournament_id),
        )


def requeue_retryable_decklist_jobs(tournament_id: int | None = None) -> int:
    """Make failed player fetches eligible for the next recovery pass."""
    params: list[object] = []
    tournament_filter = ""
    if tournament_id is not None:
        tournament_filter = " AND tournament_id = ?"
        params.append(tournament_id)
    with db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE decklist_jobs SET status = 'pending', last_error = NULL, "
            "updated_at = ? WHERE status = 'retryable'" + tournament_filter,
            (datetime.now(timezone.utc).isoformat(timespec="seconds"), *params),
        )
        return cur.rowcount


def reset_claimed_decklist_jobs() -> int:
    """Return all claimed jobs to pending after an orphaned recovery worker dies."""
    with db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE decklist_jobs SET status = 'pending', lease_owner = NULL, "
            "lease_expires_at = NULL, updated_at = ? WHERE status = 'claimed'",
            (datetime.now(timezone.utc).isoformat(timespec="seconds"),),
        )
        return cur.rowcount


def claim_decklist_jobs(
    tournament_id: int | None,
    owner: str,
    limit: int,
    lease_seconds: int,
    division: str | None = None,
) -> list[dict]:
    """Atomically claim pending or expired decklist work for one owner."""
    if limit <= 0:
        return []
    now = time.time()
    expires_at = now + max(1, int(lease_seconds))
    conditions = [
        "j.status = 'pending' OR "
        "(j.status = 'claimed' AND j.lease_expires_at <= ?)"
    ]
    params: list[object] = [now]
    if tournament_id is not None:
        conditions.append("j.tournament_id = ?")
        params.append(tournament_id)
    if division is not None:
        conditions.append("p.division = ?")
        params.append(division)
    where = " AND ".join(f"({condition})" for condition in conditions)
    with db_cursor(commit=True) as cur:
        cur.execute(
            f"""
            SELECT j.player_id, j.tournament_id, p.division,
                   COALESCE(p.decklist_url, p.profile_url || '/decklist') AS effective_url,
                   p.final_standing
            FROM decklist_jobs j
            JOIN players p ON p.id = j.player_id
            WHERE {where}
              AND (p.decklist_url IS NOT NULL OR p.profile_url IS NOT NULL)
              AND NOT EXISTS (
                  SELECT 1 FROM decklists d WHERE d.player_id = p.id
              )
            ORDER BY j.tournament_id, p.division, p.final_standing
            LIMIT ?
            """,
            (*params, limit),
        )
        candidates = cur.fetchall()
        claimed: list[dict] = []
        for row in candidates:
            cur.execute(
                """
                UPDATE decklist_jobs
                SET status = 'claimed',
                    lease_owner = ?,
                    lease_expires_at = ?,
                    attempts = attempts + 1,
                    updated_at = ?
                WHERE player_id = ?
                  AND (
                      status = 'pending'
                      OR (status = 'claimed' AND lease_expires_at <= ?)
                  )
                """,
                (
                    owner,
                    expires_at,
                    datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    row["player_id"],
                    now,
                ),
            )
            if cur.rowcount == 1:
                claimed.append(dict(row))
        return claimed


def lock_decklist_job(cur, player_id: int, owner: str) -> None:
    """Fence legacy queue writes with the same transaction as their card rows."""
    cur.execute(
        "UPDATE decklist_jobs SET lease_owner = lease_owner "
        "WHERE player_id = ? AND status = 'claimed' "
        "AND lease_owner = ? AND lease_expires_at > ?",
        (player_id, owner, time.time()),
    )
    if cur.rowcount != 1:
        raise ImportWriteCancelled("Decklist recovery no longer owns the player job")


def complete_decklist_job(player_id: int, owner: str, cur=None) -> bool:
    if cur is None:
        with db_cursor(commit=True) as own:
            return complete_decklist_job(player_id, owner, cur=own)
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    cur.execute(
        """
        UPDATE decklist_jobs
        SET status = 'done',
            lease_owner = NULL,
            lease_expires_at = NULL,
            completed_at = ?,
            updated_at = ?,
            last_error = NULL
        WHERE player_id = ? AND lease_owner = ?
        """,
        (now, now, player_id, owner),
    )
    return cur.rowcount == 1


def decklist_job_owned(player_id: int, owner: str) -> bool:
    with db_cursor() as cur:
        cur.execute(
            "SELECT 1 FROM decklist_jobs "
            "WHERE player_id = ? AND lease_owner = ? AND lease_expires_at > ?",
            (player_id, owner, time.time()),
        )
        return cur.fetchone() is not None


def release_decklist_job(player_id: int, owner: str, error: str | None = None) -> bool:
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db_cursor(commit=True) as cur:
        cur.execute(
            """
            UPDATE decklist_jobs
            SET status = 'retryable',
                lease_owner = NULL,
                lease_expires_at = NULL,
                last_error = ?,
                updated_at = ?
            WHERE player_id = ? AND lease_owner = ?
            """,
            (error, now, player_id, owner),
        )
        return cur.rowcount == 1


def interrupted_decklist_tournament_ids() -> list[int]:
    """Return restart/watchdog failures that still have player work to resume."""
    with db_cursor() as cur:
        cur.execute(
            """
            SELECT DISTINCT t.id
            FROM tournaments t
            JOIN players p ON p.tournament_id = t.id
            WHERE t.scrape_status IN ('failed', 'ok')
              AND (
                  t.error_message LIKE 'Interrupted by process restart%'
                  OR t.error_message LIKE 'Aborted by watchdog%'
                   OR t.error_message LIKE 'Interrupted partial import%'
              )
              AND (p.decklist_url IS NOT NULL OR p.profile_url IS NOT NULL)
            ORDER BY t.id
            """
        )
        return [int(row["id"]) for row in cur.fetchall()]


def reset_stale_in_progress(
    stop_reason: str = "process_restart", tournament_id: int | None = None,
) -> int:
    """Reset any tournament stuck in 'in_progress' to 'failed'.

    Called at startup or by the watchdog with its specific stop reason.
    Durable import phases, completed rounds and imported data are untouched.
    A watchdog also identifies its active event: enrichment may be running
    after the event's usable core results have already been marked 'ok'.
    If the previous process died mid-scrape the
    status is permanently 'in_progress' in the DB (the in-memory lock is
    gone). Resetting to 'failed' makes it visible in Settings so the user
    can re-scrape, and prevents it from being silently excluded from the
    tournaments dropdown.
    """
    from .import_stops import STOP_MESSAGES

    message = STOP_MESSAGES[stop_reason]
    if process_lease_active("scrape-runner"):
        return 0
    with db_cursor(commit=True) as cur:
        cur.execute(
            "SELECT id FROM tournaments WHERE scrape_status = 'in_progress' "
            "OR (scrape_status = 'ok' AND EXISTS ("
            "SELECT 1 FROM tournament_import_progress ip "
            "WHERE ip.tournament_id = tournaments.id AND ip.phase = 'decklists') "
            "AND (id = ? OR (? = 'process_restart' AND EXISTS ("
            "SELECT 1 FROM decklist_jobs j WHERE j.tournament_id = tournaments.id "
            "AND j.status = 'claimed'))))",
            (tournament_id, stop_reason),
        )
        interrupted_ids = [row["id"] for row in cur.fetchall()]
        count = len(interrupted_ids)
        if interrupted_ids:
            placeholders = ",".join("?" for _ in interrupted_ids)
            cur.execute(
                "UPDATE tournaments SET scrape_status = CASE "
                "WHEN scrape_status = 'in_progress' THEN 'failed' ELSE scrape_status END, "
                f"error_message = ? WHERE id IN ({placeholders})",
                (message, *interrupted_ids),
            )
            cur.execute(
                f"""
                UPDATE decklist_jobs
                SET status = 'pending',
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    updated_at = ?
                WHERE tournament_id IN ({placeholders})
                  AND status = 'claimed'
                """,
                (
                    datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    *interrupted_ids,
                ),
            )
    if count:
        import logging
        logging.getLogger("metascope.db").warning(
            "reset_stale_in_progress: recorded %s stop for %d interrupted tournament(s)",
            stop_reason, count,
        )
    return count


def clear_import_stop(tournament_id: int) -> None:
    """Clear a prior whole-import stop on a real retry or completed recovery."""
    from .import_stops import STOP_MESSAGES

    messages = [*STOP_MESSAGES.values(),
                "Interrupted by process restart — re-scrape from Settings"]
    placeholders = ",".join("?" for _ in messages)
    with db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE tournaments SET error_message = NULL "
            f"WHERE id = ? AND error_message IN ({placeholders})",
            (tournament_id, *messages),
        )


def upsert_archetype_day_stats(
    tournament_id: int, division: str, rows: list[dict]
) -> None:
    """Atomically replace all day-stat rows for (tournament_id, division).

    `rows` is a list of dicts with keys:
      archetype, players_d1, day2s,
      d1_wins, d1_losses, d1_ties,
      d2_wins, d2_losses, d2_ties
    """
    if not rows:
        return
    with db_cursor(commit=True) as cur:
        cur.execute(
            "DELETE FROM archetype_day_stats WHERE tournament_id = ? AND division = ?",
            (tournament_id, division),
        )
        cur.executemany(
            """
            INSERT INTO archetype_day_stats
                (tournament_id, division, archetype,
                 players_d1, day2s,
                 d1_wins, d1_losses, d1_ties,
                 d2_wins, d2_losses, d2_ties)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(tournament_id, division, archetype) DO UPDATE SET
                players_d1 = excluded.players_d1,
                day2s      = excluded.day2s,
                d1_wins    = excluded.d1_wins,
                d1_losses  = excluded.d1_losses,
                d1_ties    = excluded.d1_ties,
                d2_wins    = excluded.d2_wins,
                d2_losses  = excluded.d2_losses,
                d2_ties    = excluded.d2_ties
            """,
            [
                (
                    tournament_id, division, r["archetype"],
                    r.get("players_d1", 0), r.get("day2s", 0),
                    r.get("d1_wins", 0), r.get("d1_losses", 0), r.get("d1_ties", 0),
                    r.get("d2_wins", 0), r.get("d2_losses", 0), r.get("d2_ties", 0),
                )
                for r in rows
            ],
        )


def list_tournaments() -> list[dict]:
    with db_cursor() as cur:
        cur.execute(
            "SELECT id, url, name, date, location, format, division, "
            "scrape_status, is_active, season_group, is_meta_current, "
            "last_scraped_at, error_message "
            "FROM tournaments ORDER BY date DESC NULLS LAST, id DESC"
        )
        return [dict(r) for r in cur.fetchall()]


def tournament_meta_scope(date: str | None, url: str | None = None) -> tuple[str, int]:
    """Return the display season and default-meta flag for a tournament."""
    normalized_url = (url or "").rstrip("/")
    worlds_url = config.WORLDS_2026_TOURNAMENT_URL.rstrip("/")
    if normalized_url == worlds_url or normalized_url.endswith("/0071"):
        return config.META_CURRENT_SEASON_LABEL, 1
    if date and date < config.META_SEASON_START_DATE:
        return config.META_PREVIOUS_SEASON_LABEL, 0
    if date and date < config.META_ROTATION_DATE:
        return config.META_CURRENT_SEASON_LABEL, 1
    if date and date >= config.META_ROTATION_DATE:
        return config.META_NEXT_SEASON_LABEL, 0
    return config.META_PREVIOUS_SEASON_LABEL, 0


def scraped_tournament_ids() -> list[int]:
    """Return every successfully scraped tournament for explicit inspection."""
    with db_cursor() as cur:
        cur.execute(
            "SELECT id FROM tournaments "
            "WHERE scrape_status IN ('ok', 'success') "
            "ORDER BY date DESC NULLS LAST, id DESC"
        )
        return [r["id"] for r in cur.fetchall()]


def active_tournament_ids() -> list[int]:
    """Return successfully scraped tournaments in the active corpus."""
    with db_cursor() as cur:
        cur.execute(
            "SELECT id FROM tournaments "
            "WHERE is_active = 1 AND scrape_status IN ('ok', 'success') "
            "ORDER BY date DESC NULLS LAST, id DESC"
        )
        return [r["id"] for r in cur.fetchall()]


def meta_tournament_ids() -> list[int]:
    """Return successfully scraped tournaments in the default current meta."""
    with db_cursor() as cur:
        cur.execute(
            "SELECT id FROM tournaments "
            "WHERE is_meta_current = 1 AND scrape_status IN ('ok', 'success') "
            "ORDER BY date DESC NULLS LAST, id DESC"
        )
        return [r["id"] for r in cur.fetchall()]


def tournament_scope_sql(
    tournament_ids: list[int] | None, id_expression: str
) -> tuple[str, list[int]]:
    """Build the shared default-meta or explicit-history tournament filter."""
    if tournament_ids is None:
        return (
            f"{id_expression} IN (SELECT id FROM tournaments "
            "WHERE is_meta_current = 1 AND scrape_status IN ('ok', 'success'))",
            [],
        )
    if not tournament_ids:
        return "0", []
    placeholders = ",".join("?" * len(tournament_ids))
    return (
        f"{id_expression} IN ({placeholders}) AND {id_expression} IN "
        "(SELECT id FROM tournaments WHERE scrape_status IN ('ok', 'success'))",
        list(tournament_ids),
    )


def archive_tournaments_before(cutoff_date: str) -> dict:
    """Disable old tournaments without deleting their related rows."""
    with db_cursor(commit=True) as cur:
        cur.execute(
            "SELECT id, name, date FROM tournaments "
            "WHERE is_active = 1 AND date IS NOT NULL AND date < ? "
            "ORDER BY date ASC, id ASC",
            (cutoff_date,),
        )
        rows = [dict(r) for r in cur.fetchall()]
        cur.execute(
            "UPDATE tournaments SET is_active = 0 "
            "WHERE is_active = 1 AND date IS NOT NULL AND date < ?",
            (cutoff_date,),
        )
    return {"cutoff_date": cutoff_date, "archived": rows}


def add_tournament(url: str) -> int:
    with db_cursor(commit=True) as cur:
        cur.execute(
            "INSERT OR IGNORE INTO tournaments (url, scrape_status) VALUES (?, 'pending')",
            (url,),
        )
        cur.execute("SELECT id FROM tournaments WHERE url = ?", (url,))
        return cur.fetchone()["id"]


def remove_tournament(tournament_id: int) -> None:
    with db_cursor(commit=True) as cur:
        cur.execute("DELETE FROM tournaments WHERE id = ?", (tournament_id,))


def data_summary(active_only: bool = True, meta_only: bool = False) -> dict:
    with db_cursor() as cur:
        if meta_only:
            tournament_predicate = (
                "t.is_meta_current = 1 AND t.scrape_status IN ('ok', 'success')"
            )
            scope = " WHERE is_meta_current = 1 AND scrape_status IN ('ok', 'success')"
        elif active_only:
            tournament_predicate = (
                "t.is_active = 1 AND t.scrape_status IN ('ok', 'success')"
            )
            scope = " WHERE is_active = 1 AND scrape_status IN ('ok', 'success')"
        else:
            tournament_predicate = ""
            scope = ""
        cur.execute("SELECT COUNT(*) AS n FROM tournaments" + scope)
        tournaments = cur.fetchone()["n"]
        player_scope = (
            " FROM players p JOIN tournaments t ON p.tournament_id = t.id "
            f"WHERE {tournament_predicate}"
            if tournament_predicate else " FROM players"
        )
        cur.execute("SELECT COUNT(*) AS n" + player_scope)
        players = cur.fetchone()["n"]
        round_scope = (
            " FROM rounds r JOIN tournaments t ON r.tournament_id = t.id "
            f"WHERE {tournament_predicate}"
            if tournament_predicate else " FROM rounds"
        )
        cur.execute("SELECT COUNT(*) AS n" + round_scope)
        matches = cur.fetchone()["n"]
        deck_scope = (
            " FROM decklists d JOIN players p ON d.player_id = p.id "
            "JOIN tournaments t ON p.tournament_id = t.id "
            f"WHERE {tournament_predicate}"
            if tournament_predicate else " FROM decklists"
        )
        deck_count_expr = (
            "COUNT(DISTINCT d.player_id)"
            if tournament_predicate else "COUNT(DISTINCT player_id)"
        )
        cur.execute("SELECT " + deck_count_expr + " AS n" + deck_scope)
        decklists = cur.fetchone()["n"]
        return {
            "tournaments": tournaments,
            "players": players,
            "matches": matches,
            "decklists": decklists,
        }
