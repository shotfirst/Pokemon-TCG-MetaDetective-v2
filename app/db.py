"""SQLite database setup and helpers for MetaScope."""
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Iterator, Optional

from . import config

_lock = threading.Lock()


def get_connection() -> sqlite3.Connection:
    """Return a new SQLite connection configured with row factory and foreign keys."""
    conn = sqlite3.connect(config.DATABASE_PATH, timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    return conn


@contextmanager
def db_cursor(commit: bool = False) -> Iterator[sqlite3.Cursor]:
    conn = get_connection()
    try:
        cur = conn.cursor()
        yield cur
        if commit:
            conn.commit()
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    finally:
        conn.close()


SCHEMA = """
CREATE TABLE IF NOT EXISTS tournaments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL UNIQUE,
    name TEXT,
    date TEXT,
    location TEXT,
    format TEXT,
    division TEXT,
    scrape_status TEXT DEFAULT 'pending',
    last_scraped_at TEXT,
    error_message TEXT
);

CREATE TABLE IF NOT EXISTS players (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL,
    name TEXT NOT NULL,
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
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_decklists_player ON decklists(player_id);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS card_image_cache (
    cache_key TEXT PRIMARY KEY,
    image_url TEXT,
    cached_at TEXT NOT NULL
);
"""


def init_db() -> None:
    """Create tables if they don't exist."""
    with _lock:
        conn = get_connection()
        try:
            conn.executescript(SCHEMA)
            conn.commit()
            cur = conn.cursor()
            # Idempotent migrations for existing databases.
            cur.execute("PRAGMA table_info(players)")
            existing_cols = {r["name"] for r in cur.fetchall()}
            if "country" not in existing_cols:
                cur.execute("ALTER TABLE players ADD COLUMN country TEXT")
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_players_country "
                "ON players(country)"
            )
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


def set_cached_card_image(cache_key: str, image_url: Optional[str]) -> None:
    """Upsert a resolved card image URL with the current UTC timestamp."""
    now = datetime.now(timezone.utc).isoformat()
    with db_cursor(commit=True) as cur:
        cur.execute(
            "INSERT INTO card_image_cache(cache_key, image_url, cached_at) VALUES(?, ?, ?) "
            "ON CONFLICT(cache_key) DO UPDATE SET image_url = excluded.image_url, "
            "cached_at = excluded.cached_at",
            (cache_key, image_url, now),
        )


def clear_card_image_cache() -> None:
    """Delete all cached card image URLs (called after a scraper refresh)."""
    with db_cursor(commit=True) as cur:
        cur.execute("DELETE FROM card_image_cache")


def get_card_image_cache_stats() -> dict:
    """Return stats about the card image cache: entry count and oldest/newest timestamps."""
    with db_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) as count, MIN(cached_at) as oldest, MAX(cached_at) as newest "
            "FROM card_image_cache"
        )
        row = cur.fetchone()
        return {
            "count": row["count"] if row else 0,
            "oldest_cached_at": row["oldest"] if row else None,
            "newest_cached_at": row["newest"] if row else None,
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


def reset_stale_in_progress() -> int:
    """Reset any tournament stuck in 'in_progress' to 'failed'.

    Called once at startup. If the previous process died mid-scrape the
    status is permanently 'in_progress' in the DB (the in-memory lock is
    gone). Resetting to 'failed' makes it visible in Settings so the user
    can re-scrape, and prevents it from being silently excluded from the
    tournaments dropdown.
    """
    with db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE tournaments SET scrape_status = 'failed', "
            "error_message = 'Interrupted by process restart — re-scrape from Settings' "
            "WHERE scrape_status = 'in_progress'"
        )
        count = cur.rowcount
    if count:
        import logging
        logging.getLogger("metascope.db").warning(
            "reset_stale_in_progress: reset %d orphaned in_progress tournament(s) to 'failed'",
            count,
        )
    return count


def list_tournaments() -> list[dict]:
    with db_cursor() as cur:
        cur.execute(
            "SELECT id, url, name, date, location, format, division, "
            "scrape_status, last_scraped_at, error_message "
            "FROM tournaments ORDER BY date DESC NULLS LAST, id DESC"
        )
        return [dict(r) for r in cur.fetchall()]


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


def data_summary() -> dict:
    with db_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM tournaments")
        tournaments = cur.fetchone()["n"]
        cur.execute("SELECT COUNT(*) AS n FROM players")
        players = cur.fetchone()["n"]
        cur.execute("SELECT COUNT(*) AS n FROM rounds")
        matches = cur.fetchone()["n"]
        cur.execute("SELECT COUNT(DISTINCT player_id) AS n FROM decklists")
        decklists = cur.fetchone()["n"]
        return {
            "tournaments": tournaments,
            "players": players,
            "matches": matches,
            "decklists": decklists,
        }
