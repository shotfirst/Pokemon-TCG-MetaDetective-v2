"""Cold/warm dashboard and memory-pressure regression checks."""
import re
import sqlite3
import unittest
from contextlib import contextmanager
from unittest.mock import patch

from . import analytics, db, pressure_recovery, scheduler, scrape_state
from . import app as web_app


@contextmanager
def _fixture_cursor(conn):
    @contextmanager
    def cursor(commit=False):
        cur = conn.cursor()
        try:
            yield cur
            if commit:
                conn.commit()
        finally:
            cur.close()

    with patch.object(db, "db_cursor", cursor):
        yield


class DashboardMemoryTests(unittest.TestCase):
    def setUp(self):
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript("""
            CREATE TABLE dashboard_snapshots (
                cache_key TEXT PRIMARY KEY, payload TEXT NOT NULL, stale_until REAL
            );
            CREATE TABLE tournaments (
                id INTEGER PRIMARY KEY, name TEXT, scrape_status TEXT, is_meta_current INTEGER
            );
            CREATE TABLE players (
                id INTEGER PRIMARY KEY, tournament_id INTEGER, division TEXT,
                deck_archetype TEXT, final_standing INTEGER, record_wins INTEGER,
                record_losses INTEGER, record_ties INTEGER, day2_flag INTEGER
            );
            CREATE TABLE decklists (id INTEGER PRIMARY KEY, player_id INTEGER, card_name TEXT, quantity INTEGER);
            CREATE TABLE rounds (
                tournament_id INTEGER, player1_id INTEGER, player2_id INTEGER, result TEXT
            );
            CREATE TABLE archetype_day_stats (
                tournament_id INTEGER, division TEXT, archetype TEXT, players_d1 INTEGER,
                day2s INTEGER, d1_wins INTEGER, d1_losses INTEGER, d1_ties INTEGER,
                d2_wins INTEGER, d2_losses INTEGER, d2_ties INTEGER
            );
        """)
        self.conn.execute("ALTER TABLE tournaments ADD COLUMN date TEXT")
        self.conn.execute("ALTER TABLE rounds ADD COLUMN round_number INTEGER DEFAULT 1")
        self.conn.executescript(re.search(
            r"CREATE TABLE IF NOT EXISTS archetype_field_stats \(.*?\);", db.SCHEMA, re.S).group(0))
        self.conn.execute(
            "INSERT INTO tournaments (id, name, scrape_status, is_meta_current, date) VALUES (12, 'Baltimore-sized fixture', 'ok', 1, '2026-10-01')"
        )
        self.conn.executemany(
            "INSERT INTO players VALUES (?, 12, ?, ?, ?, 5, 2, 0, ?)",
            ((i, ("masters", "seniors", "juniors")[i % 3],
              ("Dragapult", "Raging Bolt", "Lucario")[i % 3], i, i % 2)
             for i in range(1, 2401)),
        )
        self.conn.executemany(
            "INSERT INTO rounds (tournament_id, player1_id, player2_id, result) VALUES (12, ?, ?, ?)",
            ((i % 2400 + 1, (i + 3) % 2400 + 1, "win")
             for i in range(12000)),
        )
        self.conn.executemany(
            "INSERT INTO archetype_day_stats VALUES (12, ?, ?, 800, 400, 2000, 800, 0, 1000, 400, 0)",
            ((div, arch) for div, arch in (
                ("masters", "Dragapult"), ("seniors", "Raging Bolt"),
                ("juniors", "Lucario"))),
        )
        self.conn.commit()
        with analytics._cache_lock:
            analytics._cache_store.clear()
            analytics._stale_snapshot_deadlines.clear()
            analytics._post_scrape_invalidation = True

    def tearDown(self):
        with analytics._cache_lock:
            analytics._cache_store.clear()
            analytics._stale_snapshot_deadlines.clear()
            analytics._post_scrape_invalidation = False
        self.conn.close()

    def test_cold_and_warm_baltimore_sized_dashboard_and_pressure_gate(self):
        paths = ("/api/meta", "/api/matchup-matrix", "/api/insights",
                 "/api/conversion", "/api/anti-meta")
        with _fixture_cursor(self.conn), \
             patch.object(db, "scraped_tournament_ids", return_value=[12]), \
             patch.object(analytics, "_headline_card_for_archetype", return_value=None), \
             patch.object(analytics, "compute_card_hints_bulk", side_effect=lambda labels, *a, **k: {l: (None, None) for l in labels}), \
             patch.object(analytics, "_card_category_for_archetype", return_value=None), \
             patch.object(web_app.card_image, "resolve_hints_parallel",
                          side_effect=lambda hints, **kw: [None] * len(hints)), \
             patch.object(web_app.card_image, "resolve_hint", return_value=None), \
             patch.object(web_app, "_rss_mb", return_value=120) as rss:
            client = web_app.app.test_client()
            cold = [client.get(p + "?tournament_ids=12") for p in paths]
            for response in cold:
                self.assertEqual(response.status_code, 200, response.get_json())
                self.assertIsNotNone(response.get_json()["data"])
            rss.return_value = 301
            warm = [client.get(p + "?tournament_ids=12") for p in paths]
            for first, second in zip(cold, warm):
                self.assertEqual(second.status_code, 200, second.get_json())
                self.assertEqual(first.get_json()["data"], second.get_json()["data"])
            denied = client.get("/api/meta?tournament_ids=12&merge=variant")
            self.assertEqual(denied.status_code, 503)
            self.assertIn("memory pressure", denied.get_json()["error"])
            # Cached results remain readable after TTL expiry if RSS stays
            # high; no cold computation is admitted past the safety gate.
            with patch.object(analytics, "_proc_rss_mb", return_value=301), \
                 patch.object(analytics._time, "monotonic", return_value=float("inf")):
                stale = client.get("/api/meta?tournament_ids=12")
                self.assertEqual(stale.status_code, 200)
                self.assertEqual(stale.get_json()["data"], cold[0].get_json()["data"])

    def test_warmup_stops_at_rss_budget(self):
        with patch.object(analytics, "_proc_rss_mb", return_value=251), \
             patch.object(analytics, "archetype_stats") as stats:
            analytics.warmup_cache()
            stats.assert_not_called()

    def test_pressured_new_worker_uses_only_bounded_default_snapshots(self):
        paths = ("/api/meta", "/api/matchup-matrix", "/api/insights",
                 "/api/conversion", "/api/anti-meta")
        with _fixture_cursor(self.conn), \
             patch.object(db, "scraped_tournament_ids", return_value=[12]), \
             patch.object(analytics, "_headline_card_for_archetype", return_value=None), \
             patch.object(analytics, "compute_card_hints_bulk", side_effect=lambda labels, *a, **k: {l: (None, None) for l in labels}), \
             patch.object(analytics, "_card_category_for_archetype", return_value=None), \
             patch.object(web_app.card_image, "resolve_hints_parallel",
                          side_effect=lambda hints, **kw: [None] * len(hints)), \
             patch.object(web_app, "_rss_mb", return_value=120) as rss, \
             patch.object(analytics, "_proc_rss_mb", return_value=120) as analytics_rss:
            client = web_app.app.test_client()
            originals = [client.get(path) for path in paths]
            self.assertTrue(all(r.status_code == 200 for r in originals))
            self.assertEqual(
                self.conn.execute("SELECT count(*) FROM dashboard_snapshots").fetchone()[0], 5
            )
            # Simulate a new process with an empty in-memory cache and a
            # baseline RSS that already exceeds the cold-query admission gate.
            with analytics._cache_lock:
                analytics._cache_store.clear()
            rss.return_value = 301
            analytics_rss.return_value = 301
            with patch.object(analytics, "_cput", side_effect=AssertionError("cold query")):
                for path, original in zip(paths, originals):
                    restored = client.get(path)
                    self.assertEqual(restored.status_code, 200, path)
                    self.assertEqual(restored.get_json()["data"], original.get_json()["data"])
            self.assertEqual(client.get("/api/meta?merge=variant").status_code, 503)
            analytics.invalidate_analytics_cache()
            stale = client.get("/api/meta")
            self.assertEqual(stale.status_code, 200)
            self.assertEqual(stale.headers["X-Dashboard-Data-Stale"], "true")
            with patch.object(analytics._time, "time",
                              return_value=analytics._time.time() + 1900):
                self.assertEqual(client.get("/api/meta").status_code, 503)
            self.assertEqual(
                self.conn.execute("SELECT count(*) FROM dashboard_snapshots").fetchone()[0], 5
            )

    def test_oversized_snapshot_cannot_bypass_pressure_gate(self):
        key = analytics._ck("anti_meta_stats", None, None, None)
        self.conn.execute(
            "INSERT INTO dashboard_snapshots (cache_key, payload) VALUES (?, ?)",
            (key, " " * (analytics._SNAPSHOT_MAX_BYTES + 1)),
        )
        with _fixture_cursor(self.conn), \
             patch.object(db, "scraped_tournament_ids", return_value=[12]), \
             patch.object(web_app, "_rss_mb", return_value=301):
            self.assertEqual(
                web_app.app.test_client().get("/api/anti-meta").status_code, 503
            )

    def test_in_flight_compute_cannot_republish_before_scrape_result(self):
        key = analytics._ck("anti_meta_stats", None, None, None)
        with _fixture_cursor(self.conn):
            leader, event = analytics._sf_claim(key)
            self.assertTrue(leader)
            try:
                analytics.invalidate_analytics_cache()
                analytics._cput(key, [{"archetype": "old"}])
                self.assertFalse(analytics._cget(key)[1])
                self.assertEqual(
                    self.conn.execute(
                        "SELECT count(*) FROM dashboard_snapshots"
                    ).fetchone()[0], 0
                )
            finally:
                analytics._sf_release(key, event)

    def test_invalidation_under_sustained_pressure_recycles_without_relaxing_gate(self):
        paths = ("/api/meta", "/api/matchup-matrix", "/api/insights",
                 "/api/conversion", "/api/anti-meta")
        with _fixture_cursor(self.conn), \
             patch.object(db, "scraped_tournament_ids", return_value=[12]), \
             patch.object(analytics, "_headline_card_for_archetype", return_value=None), \
             patch.object(analytics, "compute_card_hints_bulk", side_effect=lambda labels, *a, **k: {l: (None, None) for l in labels}), \
             patch.object(analytics, "_card_category_for_archetype", return_value=None), \
             patch.object(web_app.card_image, "resolve_hints_parallel",
                          side_effect=lambda hints, **kw: [None] * len(hints)), \
             patch.object(web_app.card_image, "resolve_hint", return_value=None), \
             patch.dict(web_app.app.config, {"GUNICORN_WORKER": True}), \
             patch.object(web_app, "_rss_mb", return_value=301) as rss, \
             patch.object(pressure_recovery.threading, "Thread") as thread, \
             patch.object(pressure_recovery.os, "kill") as kill:
            client = web_app.app.test_client()
            # The first miss triggers one replacement, not five cold queries
            # admitted through a relaxed memory gate.
            for path in paths:
                response = client.get(path)
                self.assertEqual(response.status_code, 503, path)
            self.assertEqual(thread.call_count, 1)
            kill.assert_not_called()  # signal is delayed until the response ends
            self.assertFalse(scrape_state.try_begin("while-recycling"))
            thread.call_args.kwargs["target"]()
            kill.assert_called_once()
            scrape_state.cancel_idle_recycle()  # simulate the new worker
            rss.return_value = 120
            for path in paths:
                response = client.get(path)
                self.assertEqual(response.status_code, 200, (path, response.get_json()))
                self.assertIsNotNone(response.get_json()["data"])
            rss.return_value = 301
            for path in paths:
                self.assertEqual(client.get(path).status_code, 200, path)

    def test_active_scrape_defers_recycle_until_it_ends(self):
        with patch.object(pressure_recovery.threading, "Thread") as thread:
            # Simulate an active guarded scrape without starting a real one.
            with scrape_state._lock:
                scrape_state._state["running"] = True
            try:
                self.assertFalse(pressure_recovery.request_recycle(301, gunicorn=True))
                thread.assert_not_called()
                with patch.object(scheduler.analytics, "spawn_warmup_if_idle"), \
                     patch.object(scheduler.analytics, "_proc_rss_mb", return_value=301), \
                     patch.object(scheduler, "_check_stale_scrape"), \
                     patch.object(scheduler, "_running_under_gunicorn", return_value=True):
                    # Periodic checks must not interrupt an active scrape either.
                    scheduler._do_watchdog_and_rewarm()
                thread.assert_not_called()
            finally:
                with scrape_state._lock:
                    scrape_state._state["running"] = False
            self.assertTrue(pressure_recovery.request_recycle(301, gunicorn=True))
            thread.assert_called_once()
            scrape_state.cancel_idle_recycle()


if __name__ == "__main__":
    unittest.main()