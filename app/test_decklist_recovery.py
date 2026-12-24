"""Durable claim and lease regression tests for interrupted decklist imports."""
from __future__ import annotations

import sqlite3
import os
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from . import db


_WORKER_TOURNAMENT_ID = 12


def _worker_fixture_patches(*, block_second_decklist: bool, gate_path: str):
    """Patch direct core API results and decklist pages for subprocess recovery."""
    from . import scraper

    players = [
        {
            "name": "Player One",
            "division": "masters",
            "final_standing": 1,
            "decklist_url": "https://example.test/player-one/decklist",
        },
        {
            "name": "Player Two",
            "division": "seniors",
            "final_standing": 2,
            "decklist_url": "https://example.test/player-two/decklist",
        },
    ]

    def fake_fetch(url: str, force: bool = False):
        return url

    def fake_core_event(base: str, force: bool = False):
        return (
            {
                "url": base,
                "name": "Restart Recovery Cup",
                "date": "2026-05-01",
                "location": "Test City",
                "format": "Regional",
                "division": None,
                "players_count": len(players),
            },
            [dict(player) for player in players],
            {
                "masters": {"round": 1},
                "seniors": {"round": 1},
                "juniors": {"round": 0},
            },
        )

    def fake_decklist(html: str) -> list[dict]:
        if "player-two" in html and block_second_decklist:
            Path(gate_path).touch()
            while True:
                time.sleep(0.05)
        player_name = "Player Two" if "player-two" in html else "Player One"
        return [
            {
                "card_name": f"{player_name} Signature Card",
                "quantity": 4,
                "card_type": "Pokemon",
            }
        ]

    return patch.multiple(
        scraper,
        _fetch_core_event=fake_core_event,
        _fetch_parse_pairings_round=lambda *args, **kwargs: [],
        fetch=fake_fetch,
        parse_decklist=fake_decklist,
        _start_warmup_thread=lambda: None,
    )


def _run_worker(mode: str, database_path: str, gate_path: str) -> None:
    """Entry point for the two real subprocesses used by the restart test."""
    from . import db, scraper, scrape_state

    db.init_db()
    if mode == "import":
        with db.db_cursor(commit=True) as cur:
            cur.execute(
                """
                INSERT INTO tournaments (id, url, scrape_status, is_active)
                VALUES (?, ?, 'pending', 1)
                """,
                (_WORKER_TOURNAMENT_ID, "https://labs.limitlesstcg.com/restart-test"),
            )
        with _worker_fixture_patches(
            block_second_decklist=True, gate_path=gate_path
        ):
            if not scrape_state.spawn_guarded(
                "integration", scraper.scrape_tournament,
                _WORKER_TOURNAMENT_ID,
                tid=_WORKER_TOURNAMENT_ID,
            ):
                raise SystemExit("could not acquire the import lease")
            while scrape_state.is_running():
                time.sleep(0.05)
        return

    if mode == "recover":
        # This is the same startup backfill path used by create_app(), but
        # isolated in a fresh process so the old thread-local DB connection,
        # in-memory scrape guard, and process lease owner cannot be reused.
        from . import app as app_module

        with _worker_fixture_patches(
            block_second_decklist=False, gate_path=gate_path
        ):
            app_module._backfill_missing_decklists_if_needed()
        return

    raise SystemExit(f"unknown worker mode: {mode}")


def _worker_cli() -> None:
    if len(sys.argv) != 5 or sys.argv[1] != "--worker":
        return
    _, _, mode, database_path, gate_path = sys.argv
    os.environ["DATABASE_PATH"] = database_path
    os.environ["SCRAPE_PROCESS_LEASE_SECONDS"] = "1"
    os.environ["DECKLIST_JOB_LEASE_SECONDS"] = "1"
    os.environ["DECKLIST_FETCH_WORKERS"] = "1"
    _run_worker(mode, database_path, gate_path)
    raise SystemExit(0)


def _start_worker(
    mode: str, database_path: str, gate_path: str
) -> subprocess.Popen[str]:
    env = os.environ.copy()
    env.update(
        {
            "DATABASE_PATH": database_path,
            "SCRAPE_PROCESS_LEASE_SECONDS": "1",
            "DECKLIST_JOB_LEASE_SECONDS": "1",
            "DECKLIST_FETCH_WORKERS": "1",
        }
    )
    return subprocess.Popen(
        [
            sys.executable,
            "-m",
            "app.test_decklist_recovery",
            "--worker",
            mode,
            database_path,
            gate_path,
        ],
        cwd=Path(__file__).resolve().parent.parent,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def _close_worker_streams(worker: subprocess.Popen[str]) -> None:
    for stream in (worker.stdout, worker.stderr):
        if stream is not None:
            stream.close()


def _wait_for_database_state(
    database_path: str, predicate, timeout: float = 15
) -> sqlite3.Row:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        conn = sqlite3.connect(database_path)
        conn.row_factory = sqlite3.Row
        try:
            try:
                row = conn.execute(
                    """
                    SELECT
                        (SELECT COUNT(*) FROM players WHERE tournament_id = ?) AS players,
                        (SELECT COUNT(*) FROM decklist_jobs WHERE tournament_id = ?) AS jobs,
                        (SELECT COUNT(*) FROM decklists
                           WHERE player_id IN
                             (SELECT id FROM players WHERE tournament_id = ?)) AS decklists,
                        (SELECT scrape_status FROM tournaments WHERE id = ?) AS scrape_status,
                        (SELECT owner FROM process_leases
                           WHERE name = 'scrape-runner'
                             AND expires_at > strftime('%s', 'now')) AS lease_owner
                    """,
                    (
                        _WORKER_TOURNAMENT_ID,
                        _WORKER_TOURNAMENT_ID,
                        _WORKER_TOURNAMENT_ID,
                        _WORKER_TOURNAMENT_ID,
                    ),
                ).fetchone()
            except sqlite3.OperationalError as exc:
                if "no such table" not in str(exc):
                    raise
                row = None
            if row is not None and predicate(row):
                return row
        finally:
            conn.close()
        time.sleep(0.05)
    raise AssertionError("timed out waiting for worker database state")


def _make_recovery_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(
        """
        CREATE TABLE tournaments (
            id INTEGER PRIMARY KEY,
            scrape_status TEXT
        );
        CREATE TABLE players (
            id INTEGER PRIMARY KEY,
            tournament_id INTEGER,
            name TEXT,
            division TEXT,
            final_standing INTEGER,
            decklist_url TEXT,
            profile_url TEXT
        );
        CREATE TABLE decklists (
            id INTEGER PRIMARY KEY,
            player_id INTEGER,
            card_name TEXT
        );
        CREATE TABLE decklist_jobs (
            player_id INTEGER PRIMARY KEY,
            tournament_id INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            lease_owner TEXT,
            lease_expires_at REAL,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            completed_at TEXT,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE process_leases (
            name TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            expires_at REAL NOT NULL
        );
        INSERT INTO tournaments (id, scrape_status) VALUES (12, 'failed');
        INSERT INTO players
            (id, tournament_id, name, division, final_standing, decklist_url)
        VALUES
            (1201, 12, 'Player One', 'masters', 1, 'https://example.test/one/decklist'),
            (1202, 12, 'Player Two', 'masters', 2, 'https://example.test/two/decklist');
        """
    )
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


class TestDecklistRecoveryClaims(unittest.TestCase):
    def test_expired_claim_is_reclaimed_and_completed_job_is_not_repeated(self):
        conn = _make_recovery_db()
        with _patched_db_cursor(conn):
            db.initialize_decklist_jobs(12, [1201, 1202])

            first_claim = db.claim_decklist_jobs(
                12, "worker-a", limit=2, lease_seconds=300
            )
            self.assertEqual(
                [row["player_id"] for row in first_claim],
                [1201, 1202],
            )

            self.assertEqual(
                db.claim_decklist_jobs(
                    12, "worker-b", limit=2, lease_seconds=300
                ),
                [],
            )

            conn.execute(
                "UPDATE decklist_jobs SET lease_expires_at = 0 WHERE player_id = 1201"
            )
            conn.commit()
            reclaimed = db.claim_decklist_jobs(
                12, "worker-b", limit=1, lease_seconds=300
            )
            self.assertEqual([row["player_id"] for row in reclaimed], [1201])
            self.assertTrue(db.complete_decklist_job(1201, "worker-b"))

            remaining = db.claim_decklist_jobs(
                12, "worker-b", limit=5, lease_seconds=300
            )
            self.assertEqual(remaining, [])

        conn.close()

    def test_process_lease_blocks_duplicate_recovery_until_expiry(self):
        conn = _make_recovery_db()
        with _patched_db_cursor(conn):
            self.assertTrue(db.acquire_process_lease("recovery", "worker-a", 300))
            self.assertFalse(db.acquire_process_lease("recovery", "worker-b", 300))

            conn.execute(
                "UPDATE process_leases SET expires_at = 0 WHERE name = 'recovery'"
            )
            conn.commit()
            self.assertTrue(db.acquire_process_lease("recovery", "worker-b", 300))

        conn.close()


class TestInterruptedImportRestart(unittest.TestCase):
    def test_fresh_worker_recovers_missing_decklists_without_replacing_completed_work(self):
        with tempfile.TemporaryDirectory() as tmp:
            database_path = str(Path(tmp) / "recovery.db")
            gate_path = str(Path(tmp) / "second-decklist-started")
            importer = _start_worker("import", database_path, gate_path)
            recovered = None
            try:
                first_state = _wait_for_database_state(
                    database_path,
                    lambda row: (
                        row["players"] == 2
                        and row["jobs"] == 2
                        and row["decklists"] == 1
                        and row["scrape_status"] == "ok"
                        and row["lease_owner"] is not None
                    ),
                )
                self.assertEqual(first_state["decklists"], 1)
                self.assertTrue(importer.poll() is None)

                # The second decklist fetch is deliberately blocked. Killing
                # this process leaves core results ready and its process lease
                # behind, which is the real worker-restart case.
                self.assertTrue(
                    _wait_for_path(gate_path),
                    "import worker never reached the blocked decklist",
                )
                importer.kill()
                importer.wait(timeout=10)
                _close_worker_streams(importer)

                # The fresh worker must wait for the old cross-process lease
                # to expire before startup can reset the interrupted import.
                time.sleep(1.2)
                recoverer = _start_worker("recover", database_path, gate_path)
                recovered = recoverer.communicate(timeout=20)
                _close_worker_streams(recoverer)
                self.assertEqual(
                    recoverer.returncode,
                    0,
                    recovered[1],
                )

                final_state = _wait_for_database_state(
                    database_path,
                    lambda row: (
                        row["players"] == 2
                        and row["jobs"] == 2
                        and row["decklists"] == 2
                        and row["scrape_status"] == "ok"
                        and row["lease_owner"] is None
                    ),
                )
                self.assertEqual(final_state["players"], 2)
                self.assertEqual(final_state["jobs"], 2)
                self.assertEqual(final_state["decklists"], 2)
                conn = sqlite3.connect(database_path)
                try:
                    cards = conn.execute(
                        """
                        SELECT p.name, d.card_name, d.quantity
                        FROM players p
                        JOIN decklists d ON d.player_id = p.id
                        WHERE p.tournament_id = ?
                        ORDER BY p.final_standing
                        """,
                        (_WORKER_TOURNAMENT_ID,),
                    ).fetchall()
                finally:
                    conn.close()
                self.assertEqual(
                    cards,
                    [
                        ("Player One", "Player One Signature Card", 4),
                        ("Player Two", "Player Two Signature Card", 4),
                    ],
                )
            finally:
                if importer.poll() is None:
                    importer.kill()
                    importer.wait(timeout=10)
                _close_worker_streams(importer)


class TestBackfillStuckLockWatchdog(unittest.TestCase):
    """A backfill that holds the in-process lock past the stuck threshold
    with no committed progress must be force-released and reported as
    'stuck', not left to silently skip every future retry forever. A stale
    worker that resumes after such a force-release must never clobber a
    successor run's lock or state (fenced by generation token)."""

    def _reset(self, scraper, original_state, original_threshold, config):
        config.BACKFILL_STUCK_SECONDS = original_threshold
        with scraper._backfill_state_lock:
            scraper._backfill_state.clear()
            scraper._backfill_state.update(original_state)
        if scraper._backfill_decklists_lock.locked():
            scraper._backfill_decklists_lock.release()

    def _simulate_stuck_lock(self, scraper, tournament_id, owner):
        scraper._backfill_decklists_lock.acquire()
        generation = scraper._backfill_begin(tournament_id, owner)
        stale_ts = (
            datetime.now(timezone.utc) - timedelta(seconds=5)
        ).isoformat(timespec="seconds")
        with scraper._backfill_state_lock:
            scraper._backfill_state["started_at"] = stale_ts
            scraper._backfill_state["last_progress_at"] = stale_ts
        return generation

    def test_stuck_lock_is_reported_distinctly_and_force_released(self):
        from . import config, scraper

        original_state = dict(scraper._backfill_state)
        original_threshold = config.BACKFILL_STUCK_SECONDS
        self.assertFalse(
            scraper._backfill_decklists_lock.locked(),
            "backfill lock must be free before the test",
        )
        try:
            config.BACKFILL_STUCK_SECONDS = 1
            self.assertEqual(scraper.backfill_status(), {"state": "idle"})

            self._simulate_stuck_lock(scraper, 99, "stuck-owner")
            status = scraper.backfill_status()
            self.assertEqual(status["state"], "stuck")
            self.assertEqual(status["tournament_id"], 99)
            self.assertGreaterEqual(status["stall_seconds"], 1)

            with patch.object(db, "release_process_lease") as fake_release:
                released = scraper._force_release_stuck_backfill()
            self.assertTrue(released)
            fake_release.assert_called_once_with("scrape-runner", "stuck-owner")
            self.assertFalse(scraper._backfill_decklists_lock.locked())
            self.assertEqual(scraper.backfill_status(), {"state": "idle"})
        finally:
            self._reset(scraper, original_state, original_threshold, config)

    def test_actively_running_backfill_is_not_treated_as_stuck(self):
        from . import config, scraper

        original_state = dict(scraper._backfill_state)
        original_threshold = config.BACKFILL_STUCK_SECONDS
        try:
            config.BACKFILL_STUCK_SECONDS = 1200
            scraper._backfill_decklists_lock.acquire()
            scraper._backfill_begin(7, "active-owner")
            status = scraper.backfill_status()
            self.assertEqual(status["state"], "running")
            self.assertFalse(scraper._force_release_stuck_backfill())
            self.assertTrue(scraper._backfill_decklists_lock.locked())
        finally:
            self._reset(scraper, original_state, original_threshold, config)

    def test_next_call_recovers_a_stuck_lock_instead_of_skipping_forever(self):
        from . import config, scraper

        original_state = dict(scraper._backfill_state)
        original_threshold = config.BACKFILL_STUCK_SECONDS
        try:
            config.BACKFILL_STUCK_SECONDS = 1
            self._simulate_stuck_lock(scraper, None, "stuck-owner")

            # A fresh caller must not receive a plain "skipped" with no
            # explanation once the held lock is past the stuck threshold.
            with patch.object(
                db, "acquire_process_lease", return_value=False
            ), patch.object(db, "release_process_lease"):
                result = scraper.backfill_missing_decklists()

            # The stuck lock is force-released so the call actually attempts
            # a fresh run; here the fresh cross-process lease is denied, so
            # it bails out cleanly rather than starving forever.
            self.assertEqual(result, {"skipped": True, "reason": "lease_held"})
            self.assertFalse(scraper._backfill_decklists_lock.locked())
            self.assertEqual(scraper.backfill_status(), {"state": "idle"})
        finally:
            self._reset(scraper, original_state, original_threshold, config)

    def test_stale_worker_resuming_after_force_release_cannot_clobber_successor(self):
        """Regression: a force-released worker's HTTP fetch can still be
        in flight. When it finally reaches its own cleanup, it must not wipe
        out a successor run's state or release the successor's held lock —
        its generation token no longer matches, so its cleanup is a no-op."""
        from . import config, scraper

        original_state = dict(scraper._backfill_state)
        original_threshold = config.BACKFILL_STUCK_SECONDS
        try:
            config.BACKFILL_STUCK_SECONDS = 1
            stale_generation = self._simulate_stuck_lock(scraper, 99, "stale-owner")

            with patch.object(db, "release_process_lease"):
                self.assertTrue(scraper._force_release_stuck_backfill())
            self.assertFalse(scraper._backfill_decklists_lock.locked())

            # A successor acquires the now-free lock and starts a new run.
            scraper._backfill_decklists_lock.acquire()
            successor_generation = scraper._backfill_begin(101, "successor-owner")
            self.assertNotEqual(stale_generation, successor_generation)
            successor_status = scraper.backfill_status()
            self.assertEqual(successor_status["state"], "running")
            self.assertEqual(successor_status["tournament_id"], 101)

            # The stale worker's fetch finally returns and it runs its own
            # (late) cleanup using the generation it was handed at the start.
            scraper._backfill_touch_progress(stale_generation)
            cleared = scraper._backfill_end(stale_generation)
            self.assertFalse(cleared, "stale generation must not own the state")

            # The successor's lock and state must be completely untouched.
            self.assertTrue(scraper._backfill_decklists_lock.locked())
            status_after = scraper.backfill_status()
            self.assertEqual(status_after["state"], "running")
            self.assertEqual(status_after["tournament_id"], 101)
            self.assertEqual(status_after["owner"], "successor-owner")

            # The successor finishes normally and its own cleanup succeeds.
            self.assertTrue(scraper._backfill_end(successor_generation))
            scraper._backfill_decklists_lock.release()
            self.assertEqual(scraper.backfill_status(), {"state": "idle"})
        finally:
            self._reset(scraper, original_state, original_threshold, config)


def _wait_for_path(path: str, timeout: float = 15) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if Path(path).exists():
            return True
        time.sleep(0.05)
    return False


if __name__ == "__main__":
    _worker_cli()
    unittest.main()
