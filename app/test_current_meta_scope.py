"""Regression tests for current-meta defaults and historical selection."""
from __future__ import annotations

import sqlite3
import unittest
from contextlib import contextmanager
from unittest.mock import patch

from . import analytics, db


def _make_scope_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(
        """
        CREATE TABLE tournaments (
            id INTEGER PRIMARY KEY,
            name TEXT,
            date TEXT,
            scrape_status TEXT,
            is_active INTEGER,
            season_group TEXT,
            is_meta_current INTEGER
        );
        CREATE TABLE players (
            id INTEGER PRIMARY KEY,
            tournament_id INTEGER,
            name TEXT,
            division TEXT,
            deck_archetype TEXT,
            final_standing INTEGER,
            record_wins INTEGER,
            record_losses INTEGER,
            record_ties INTEGER,
            day2_flag INTEGER,
            country TEXT
        );
        CREATE TABLE rounds (
            id INTEGER PRIMARY KEY,
            tournament_id INTEGER
        );
        CREATE TABLE decklists (
            id INTEGER PRIMARY KEY,
            player_id INTEGER,
            card_name TEXT,
            card_type TEXT,
            quantity INTEGER,
            set_code TEXT,
            card_number TEXT
        );
        """
    )
    conn.executemany(
        """
        INSERT INTO tournaments
            (id, name, date, scrape_status, is_active, season_group, is_meta_current)
        VALUES (?, ?, ?, 'ok', 1, ?, ?)
        """,
        [
            (9, "Indianapolis", "2026-05-29", "2026 season", 0),
            (11, "Worlds", "2026-08-28", "2027 season", 1),
        ],
    )
    conn.executemany(
        """
        INSERT INTO players
            (id, tournament_id, name, division, deck_archetype,
             final_standing, record_wins, record_losses, record_ties,
             day2_flag, country)
        VALUES (?, ?, ?, 'masters', ?, ?, 5, 1, 0, 1, 'CA')
        """,
        [
            (90, 9, "Historical Player", "Old Deck", 1),
            (110, 11, "Current Player A", "Worlds Deck", 1),
            (111, 11, "Current Player B", "Worlds Deck", 2),
        ],
    )
    conn.executemany(
        "INSERT INTO rounds (id, tournament_id) VALUES (?, ?)",
        [(900, 9), (1100, 11), (1101, 11)],
    )
    conn.executemany(
        "INSERT INTO decklists (id, player_id, card_name, card_type, quantity) "
        "VALUES (?, ?, 'Test Card', 'Pokemon', 1)",
        [(9000, 90), (11000, 110), (11001, 111)],
    )
    conn.commit()
    return conn


@contextmanager
def _patched_db_cursor(conn: sqlite3.Connection):
    @contextmanager
    def fake_cursor(*, commit: bool = False):
        cur = conn.cursor()
        try:
            yield cur
            if commit:
                conn.commit()
        finally:
            cur.close()

    with patch.object(db, "db_cursor", fake_cursor):
        yield


class TestCurrentMetaScope(unittest.TestCase):
    def test_season_boundary_includes_first_week_of_april(self):
        self.assertEqual(
            db.tournament_meta_scope(
                "2027-04-07", "https://labs.limitlesstcg.com/9999"
            ),
            ("2027 season", 1),
        )
        self.assertEqual(
            db.tournament_meta_scope(
                "2027-04-08", "https://labs.limitlesstcg.com/9999"
            ),
            ("2028 season", 0),
        )

    def test_default_scope_sql_uses_current_meta(self):
        sql, args = db.tournament_scope_sql(None, "p.tournament_id")
        self.assertIn("is_meta_current = 1", sql)
        self.assertIn("scrape_status IN ('ok', 'success')", sql)
        self.assertEqual(args, [])

    def test_explicit_scope_sql_allows_scraped_history(self):
        sql, args = db.tournament_scope_sql([9], "p.tournament_id")
        self.assertIn("p.tournament_id IN (?)", sql)
        self.assertIn("scrape_status IN ('ok', 'success')", sql)
        self.assertEqual(args, [9])

    def test_summary_defaults_to_current_meta(self):
        conn = _make_scope_db()
        try:
            with _patched_db_cursor(conn):
                summary = db.data_summary(meta_only=True)
            self.assertEqual(
                summary,
                {
                    "tournaments": 1,
                    "players": 2,
                    "matches": 2,
                    "decklists": 2,
                },
            )
        finally:
            conn.close()

    def test_player_filter_supports_default_and_history_scopes(self):
        default_sql, default_args = analytics._player_filter(
            division="masters", tournament_ids=None
        )
        historical_sql, historical_args = analytics._player_filter(
            division="masters", tournament_ids=[9]
        )

        self.assertIn("is_meta_current = 1", default_sql)
        self.assertEqual(default_args, ["masters"])
        self.assertIn("p.tournament_id IN (?)", historical_sql)
        self.assertEqual(historical_args, ["masters", 9])

    def test_player_endpoint_switches_between_default_and_history(self):
        from . import app as web_app

        conn = _make_scope_db()
        try:
            with _patched_db_cursor(conn), patch.object(
                web_app.db, "scraped_tournament_ids", return_value=[9, 11]
            ):
                client = web_app.app.test_client()
                default_response = client.get("/api/players")
                history_response = client.get("/api/players?tournament_ids=9")

            self.assertEqual(default_response.status_code, 200)
            self.assertEqual(history_response.status_code, 200)
            default_rows = default_response.get_json()["data"]
            history_rows = history_response.get_json()["data"]
            self.assertEqual({row["tournament_id"] for row in default_rows}, {11})
            self.assertEqual({row["tournament_id"] for row in history_rows}, {9})
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()