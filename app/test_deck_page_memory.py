"""Regression: opening one popular deck page must not hold its decklists in memory.

A temporary database holds a large single deck (thousands of 60-card lists).
A child process measures its own peak RSS while it computes every
decklist-based part of the deck page, so the test runner's heap does not
distort the numbers.
"""
import os
import random
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

from app import db
from app.deck_consensus import ConsensusBuilder, build_consensus

PLAYERS = 9000
BUDGET_MB = 25
ROOT = str(Path(__file__).resolve().parent.parent)
CARDS = [("Dragapult ex", "Pokemon", "TWM", "130"), ("Dreepy", "Pokemon", "TWM", "128"),
         ("Drakloak", "Pokemon", "TWM", "129")] + [
    (f"Trainer {i}", "Trainer", "SVI", str(i)) for i in range(18)] + [
    ("Fire Energy", "Energy", "SVE", "2"), ("Psychic Energy", "Energy", "SVE", "5")]


def _build_db(path, players=PLAYERS):
    rnd = random.Random(7)
    conn = sqlite3.connect(path)
    conn.executescript(db.SCHEMA)
    conn.execute("INSERT INTO tournaments (id, name, url, date, scrape_status, is_meta_current) "
                 "VALUES (1, 'Big Event', 'u', '2026-09-01', 'ok', 1)")
    conn.executemany(
        "INSERT INTO players (id, tournament_id, name, division, deck_archetype, "
        "final_standing, day2_flag) VALUES (?, 1, ?, 'masters', 'Dragapult', ?, ?)",
        ((i, f"P{i}", i, i % 2) for i in range(1, players + 1)))

    def rows():
        for pid in range(1, players + 1):
            qty = [1] * len(CARDS)
            left = 60 - len(CARDS)
            while left:
                k = rnd.randrange(len(CARDS))
                if qty[k] < 4 or CARDS[k][1] == "Energy":
                    qty[k] += 1
                    left -= 1
            for (name, kind, setc, num), q in zip(CARDS, qty):
                yield (pid, name, kind, q, setc, num)

    conn.executemany(
        "INSERT INTO decklists (player_id, card_name, card_type, quantity, set_code, "
        "card_number) VALUES (?, ?, ?, ?, ?, ?)", rows())
    conn.commit()
    conn.close()


_CHILD = textwrap.dedent('''
    import os, sys, logging
    os.environ["DATABASE_PATH"] = {path!r}
    sys.path.insert(0, {root!r})
    logging.disable(logging.CRITICAL)
    from app import analytics as A, db

    def hwm():
        for line in open("/proc/self/status"):
            if line.startswith("VmHWM:"):
                return int(line.split()[1]) / 1024

    A._card_image.resolve_hints_parallel = lambda hints, **k: [None] * len(hints)
    A._headline_card_for_archetype = lambda *a, **k: None
    A._archetypes_for_label("Dragapult")   # warm imports and the connection only
    A._cache_store.clear()
    before = hwm()
    if {legacy!r}:
        with db.db_cursor() as cur:
            cur.execute("SELECT d.card_name, d.card_type, d.quantity, d.player_id, "
                        "d.set_code, d.card_number, p.day2_flag FROM decklists d "
                        "JOIN players p ON d.player_id = p.id")
            held = [dict(r) for r in cur.fetchall()]
    else:
        for fn in (A.consensus_profile, A.featured_lists, A.day2_delta, A.deck_core):
            out = fn("Dragapult", "masters", None)
    print(hwm() - before)
''')


class TestDeckPageMemory(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fd, cls.path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        _build_db(cls.path)

    @classmethod
    def tearDownClass(cls):
        os.unlink(cls.path)

    def _growth(self, legacy: bool) -> float:
        code = _CHILD.format(path=self.path, root=ROOT, legacy=legacy)
        out = subprocess.run([sys.executable, "-c", code], capture_output=True,
                             text=True, timeout=240)
        self.assertEqual(out.returncode, 0, out.stderr[-800:])
        return float(out.stdout.strip().splitlines()[-1])

    def test_deck_page_decklist_work_stays_under_budget(self):
        growth = self._growth(False)
        self.assertLess(growth, BUDGET_MB, f"deck page grew peak RSS by {growth:.0f} MB")

    def test_loading_every_row_would_exceed_budget(self):
        # Control: proves the budget above can detect the original defect.
        growth = self._growth(True)
        self.assertGreater(growth, BUDGET_MB, f"control grew only {growth:.0f} MB")


class TestStreamingConsensusMatchesBatch(unittest.TestCase):
    def test_one_player_at_a_time_equals_whole_row_build(self):
        rnd = random.Random(3)
        rows = []
        for pid in range(1, 400):
            if pid % 17 == 0:
                rows.append({"player_id": pid, "card_name": "Short", "card_type": "Trainer",
                             "quantity": 3, "set_code": "X", "card_number": "1"})
                continue
            qty = [1] * len(CARDS)
            left = 60 - len(CARDS)
            while left:
                k = rnd.randrange(len(CARDS))
                qty[k] += 1
                left -= 1
            for (name, kind, setc, num), q in zip(CARDS, qty):
                rows.append({"player_id": pid, "card_name": name, "card_type": kind,
                             "quantity": q, "set_code": setc, "card_number": num})
        by_player = {}
        for r in rows:
            by_player.setdefault(r["player_id"], []).append(r)
        builder = ConsensusBuilder()
        for cards in by_player.values():
            builder.add(cards)
        self.assertEqual(builder.result(), build_consensus(rows))
        self.assertGreater(builder.result()["summary"]["excluded_incomplete_lists"], 0)


if __name__ == "__main__":
    unittest.main()
