"""Health, shared answers and the wait limit: what a crowd meets."""
import contextlib
import threading
import time
import unittest
from unittest.mock import patch

from app import analytics, db, pressure_recovery
from app import app as web_app


@contextlib.contextmanager
def _db_ok(commit=False):
    class Cur:
        def execute(self, *a): return None
        def fetchone(self): return {"id": 1}
    yield Cur()


@contextlib.contextmanager
def _db_dead(commit=False):
    raise RuntimeError("no database")
    yield  # pragma: no cover


def _together(n, call):
    out = [None] * n
    def one(i): out[i] = call(i)
    ts = [threading.Thread(target=one, args=(i,)) for i in range(n)]
    [t.start() for t in ts]; [t.join(20) for t in ts]
    return out


class HealthTests(unittest.TestCase):
    def get(self): return web_app.app.test_client().get("/api/healthz")

    def test_full_memory_is_degraded_not_down(self):
        with patch.object(db, "db_cursor", _db_ok), \
             patch.object(web_app, "_rss_mb", return_value=340), \
             patch.object(pressure_recovery, "release_memory") as release:
            r = self.get()
        self.assertEqual((r.status_code, r.get_json()["data"]["status"]), (200, "degraded"))
        release.assert_called()
        self.assertEqual(r.headers["Cache-Control"], "no-store")

    def test_memory_handed_back_reads_ok(self):
        with patch.object(db, "db_cursor", _db_ok), \
             patch.object(web_app, "_rss_mb", side_effect=[340, 210, 210]), \
             patch.object(pressure_recovery, "release_memory"):
            self.assertEqual(self.get().get_json()["data"]["status"], "ok")

    def test_dead_database_is_503(self):
        with patch.object(db, "db_cursor", _db_dead):
            self.assertEqual(self.get().status_code, 503)


class SharedAnswerTests(unittest.TestCase):
    def setUp(self):
        self.calls = 0
        self.lock = threading.Lock()

    def matrix(self, **kw):
        with self.lock:
            self.calls += 1
        time.sleep(0.3)
        return {"day": kw["day"]}

    def hit(self, path="/api/matchup-matrix?division=masters"):
        return web_app.app.test_client().get(path)

    def test_crowd_costs_one_computation(self):
        with patch.object(analytics, "matchup_matrix", self.matrix), \
             patch.object(analytics, "serve_older_result", return_value=False), \
             patch.object(web_app, "_tournament_ids", return_value=None):
            rs = _together(8, lambda i: self.hit())
        self.assertEqual({r.status_code for r in rs}, {200})
        self.assertEqual(len({r.data for r in rs}), 1)
        self.assertEqual(self.calls, 1)
        self.assertEqual(web_app._answers, {})

    def test_other_scope_is_another_answer(self):
        with patch.object(analytics, "matchup_matrix", self.matrix), \
             patch.object(analytics, "serve_older_result", return_value=False), \
             patch.object(web_app, "_tournament_ids", return_value=None):
            rs = _together(2, lambda i: self.hit(f"/api/matchup-matrix?division=masters&day={i + 1}"))
        self.assertEqual(sorted(r.get_json()["data"]["day"] for r in rs), [1, 2])

    def test_waiting_has_a_limit_and_says_when_to_return(self):
        with patch.object(analytics, "SHARED_WAIT_S", 0.05), \
             patch.object(analytics, "matchup_matrix", self.matrix), \
             patch.object(analytics, "serve_older_result", return_value=False), \
             patch.object(web_app, "_tournament_ids", return_value=None):
            rs = _together(4, lambda i: self.hit())
        by = sorted(r.status_code for r in rs)
        self.assertEqual(by, [200, 503, 503, 503])
        self.assertEqual({r.headers.get("Retry-After") for r in rs if r.status_code == 503}, {"3"})
        self.assertEqual(self.calls, 1)

    def test_failed_first_visitor_is_replaced(self):
        def flaky(**kw):
            r = self.matrix(**kw)
            if self.calls == 1:
                raise ValueError("boom")
            return r
        with patch.object(analytics, "matchup_matrix", flaky), \
             patch.object(analytics, "serve_older_result", return_value=False), \
             patch.object(web_app, "_tournament_ids", return_value=None):
            rs = _together(4, lambda i: self.hit())
        self.assertEqual(sorted(r.status_code for r in rs), [200, 200, 200, 500])
        self.assertEqual(self.calls, 2)

    def test_failures_are_never_kept_by_the_browser(self):
        with patch.object(analytics, "matchup_matrix", side_effect=ValueError("boom")):
            r = self.hit("/api/matchup-matrix?division=juniors&day=1")
        self.assertEqual((r.status_code, r.headers["Cache-Control"]), (500, "no-store"))


class ColdSlotTests(unittest.TestCase):
    def setUp(self):
        with analytics._cache_lock:
            analytics._cache_store.clear()

    def test_visitors_take_turns_and_every_slot_comes_back(self):
        now, most, lock = [0], [0], threading.Lock()

        def work(i):
            analytics.begin_request()
            try:
                def inner(): return i
                def outer():
                    with lock:
                        now[0] += 1; most[0] = max(most[0], now[0])
                    time.sleep(0.05)
                    v = analytics._single_flight(f"t-inner-{i % 2}", inner)
                    with lock:
                        now[0] -= 1
                    return v
                return analytics._single_flight(f"t-outer-{i}", outer)
            finally:
                analytics.end_request()
        got = _together(10, work)
        self.assertNotIn(None, got)
        self.assertLessEqual(most[0], analytics.COLD_SLOTS + 1)
        for _ in range(analytics.COLD_SLOTS):
            self.assertTrue(analytics._cold_slots.acquire(timeout=0.1))
        for _ in range(analytics.COLD_SLOTS):
            analytics._cold_slots.release()
        self.assertEqual(analytics._sf_events, {})

    def test_follower_gives_up_without_doing_the_work_again(self):
        leader, evt = analytics._sf_claim("t-slow")
        self.assertTrue(leader)
        ran = []

        def follow(_i):
            analytics.begin_request()
            analytics._thread_mode.give_up_at = time.monotonic() - 1
            try:
                with patch.object(analytics, "_wait_limit", return_value=0.05):
                    analytics._single_flight("t-slow", lambda: ran.append(1))
            except analytics.StillComputing:
                return "told"
            finally:
                analytics.end_request()
        try:
            self.assertEqual(_together(1, follow), ["told"])
            self.assertEqual(ran, [])
        finally:
            analytics._sf_release("t-slow", evt)


if __name__ == "__main__":
    unittest.main()
