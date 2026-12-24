"""Regression tests for automatic tournament discovery.

Covers the gap that let "Regional Championship Baltimore" go missing in
production: nothing in scrape_all()/scrape_pending() ever asks Limitless Labs
"what tournaments exist" — they only re-scrape rows already in our table.
scraper.discover_new_tournaments() closes that gap by checking the upstream
tournament index and auto-registering qualifying new events.
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest.mock import patch

from . import config, db, scraper


def _index_entry(tid: int, type_: str = "regional", city: str = "Testville",
                  started: int = 1, date: str = "January 1, 2027") -> dict:
    return {
        "id": tid,
        "season": 2027,
        "type": type_,
        "city": city,
        "country": "US",
        "date": date,
        "utc_start": "2027-01-01 12:00:00",
        "started": started,
        "completed": 0,
    }


class TestTournamentDiscovery(unittest.TestCase):
    def setUp(self):
        fd, self.db_path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        old_conn = getattr(db._threadlocal, "conn", None)
        if old_conn is not None:
            old_conn.close()
            del db._threadlocal.conn
        self.old_database_path = config.DATABASE_PATH
        config.DATABASE_PATH = self.db_path
        db.init_db()

    def tearDown(self):
        old_conn = getattr(db._threadlocal, "conn", None)
        if old_conn is not None:
            old_conn.close()
            del db._threadlocal.conn
        config.DATABASE_PATH = self.old_database_path
        os.unlink(self.db_path)

    def _add_known(self, tid: int) -> None:
        db.add_tournament(f"https://labs.limitlesstcg.com/{tid:04d}")

    def test_discovers_and_registers_tournament_past_highest_known_id(self):
        self._add_known(71)
        with patch.object(
            scraper, "fetch_tournament_index",
            return_value=[_index_entry(71), _index_entry(72, city="Baltimore")],
        ):
            result = scraper.discover_new_tournaments()

        self.assertTrue(result["ok"])
        self.assertEqual(len(result["added"]), 1)
        self.assertEqual(result["added"][0]["id"], 72)
        self.assertIn("Baltimore", result["added"][0]["label"])

        with db.db_cursor() as cur:
            cur.execute("SELECT url, scrape_status FROM tournaments WHERE url LIKE '%0072%'")
            row = cur.fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row["scrape_status"], "pending")

    def test_does_not_rediscover_or_backfill_below_highest_known_id(self):
        self._add_known(62)
        with patch.object(
            scraper, "fetch_tournament_index",
            return_value=[_index_entry(i) for i in range(1, 63)],
        ):
            result = scraper.discover_new_tournaments()

        self.assertTrue(result["ok"])
        self.assertEqual(result["added"], [])
        with db.db_cursor() as cur:
            cur.execute("SELECT COUNT(*) AS n FROM tournaments")
            self.assertEqual(cur.fetchone()["n"], 1)

    def test_excludes_types_outside_the_curated_discovery_policy(self):
        self._add_known(71)
        with db.db_cursor() as cur:
            cur.execute("SELECT COUNT(*) AS n FROM tournaments")
            before = cur.fetchone()["n"]
        with patch.object(
            scraper, "fetch_tournament_index",
            return_value=[_index_entry(72, type_="special")],
        ):
            result = scraper.discover_new_tournaments()

        self.assertEqual(result["added"], [])
        with db.db_cursor() as cur:
            cur.execute("SELECT COUNT(*) AS n FROM tournaments")
            # Init seeds one tournament by default; the only thing that
            # matters here is that discovery did not add a second row.
            self.assertEqual(cur.fetchone()["n"], before)

    def test_skips_tournaments_that_have_not_started_yet(self):
        self._add_known(71)
        with db.db_cursor() as cur:
            cur.execute("SELECT COUNT(*) AS n FROM tournaments")
            before = cur.fetchone()["n"]
        with patch.object(
            scraper, "fetch_tournament_index",
            return_value=[_index_entry(72, started=0)],
        ):
            result = scraper.discover_new_tournaments()

        self.assertEqual(result["added"], [])
        with db.db_cursor() as cur:
            cur.execute("SELECT COUNT(*) AS n FROM tournaments")
            self.assertEqual(cur.fetchone()["n"], before)

    def test_fetch_failure_is_recorded_without_raising(self):
        with patch.object(scraper, "fetch_tournament_index", return_value=None):
            result = scraper.discover_new_tournaments()

        self.assertFalse(result["ok"])
        self.assertIn("error", result)
        stored = scraper.last_discovery_result()
        self.assertFalse(stored["ok"])

    def test_last_discovery_result_persists_across_calls(self):
        self.assertIsNone(scraper.last_discovery_result())
        self._add_known(71)
        with patch.object(
            scraper, "fetch_tournament_index",
            return_value=[_index_entry(72, city="Brisbane")],
        ):
            scraper.discover_new_tournaments()

        stored = scraper.last_discovery_result()
        self.assertIsNotNone(stored)
        self.assertEqual(len(stored["added"]), 1)
        self.assertIn("Brisbane", stored["added"][0]["label"])

    def test_index_parsing_accepts_the_flat_api_payload(self):
        # The tournament-index endpoint itself returns the flat shape
        # directly: {"ok": true, "message": [...]} — no SvelteKit wrapper.
        class _FakeResponse:
            status_code = 200

            def json(self):
                return {"ok": True, "message": [_index_entry(1)]}

        with patch.object(scraper.requests, "get", return_value=_FakeResponse()), \
                patch.object(scraper.time, "sleep"):
            entries = scraper.fetch_tournament_index()

        self.assertEqual(entries, [_index_entry(1)])

    def test_index_parsing_unwraps_the_nested_body_payload(self):
        outer_payload = {
            "status": 200,
            "statusText": "OK",
            "headers": {},
            "body": json.dumps({"ok": True, "message": [_index_entry(1)]}),
        }

        class _FakeResponse:
            status_code = 200

            def json(self):
                return outer_payload

        with patch.object(scraper.requests, "get", return_value=_FakeResponse()), \
                patch.object(scraper.time, "sleep"):
            entries = scraper.fetch_tournament_index()

        self.assertEqual(entries, [_index_entry(1)])


if __name__ == "__main__":
    unittest.main()
