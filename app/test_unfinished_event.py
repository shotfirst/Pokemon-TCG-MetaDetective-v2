"""Nobody has won an event that still runs, and a deck has one picture wherever its players stand."""
import datetime
import unittest

from . import analytics
from .test_v4_deck import UNFINISHED, Season


class UnfinishedEventTests(Season):
    def test_top_cut_says_so_far_and_after_how_many_rounds(self):
        running, done = self.get(f"/api/event-top?t={UNFINISHED}"), self.get("/api/event-top?t=1")
        self.assertEqual((running["partial"], done["partial"]), (True, False))
        most = self.sql("SELECT MAX(record_wins + record_losses + record_ties) FROM players "
                        "WHERE tournament_id=? AND division='masters'", UNFINISHED)[0][0]
        self.assertEqual(running["rounds"], most)

    def test_day_2_without_a_final_is_not_finished(self):
        """A recent event with Day 2 players and lists: finished only once its last round is one match."""
        was = self.sql("SELECT date FROM tournaments WHERE id=1")[0][0]
        rounds = [tuple(r) for r in self.sql("SELECT * FROM rounds WHERE tournament_id=1")]
        two = [r[0] for r in self.sql("SELECT id FROM players WHERE tournament_id=1 AND division='masters' LIMIT 4")]
        last = max((r[2] for r in rounds), default=0) + 1
        add = lambda n, a, b: self.conn.execute(
            "INSERT INTO rounds (tournament_id, round_number, player1_id, player2_id, result) VALUES (1,?,?,?,'win')", (n, a, b))
        def partial():
            analytics.invalidate_analytics_cache()
            return 1 in analytics.partial_event_ids([1])
        try:
            self.conn.execute("DELETE FROM rounds WHERE tournament_id=1")
            add(last, two[0], two[1]); add(last, two[2], two[3])
            self.assertFalse(partial(), "an old event stays finished")
            self.conn.execute("UPDATE tournaments SET date=? WHERE id=1", (datetime.date.today().isoformat(),))
            self.assertTrue(partial())
            self.assertEqual([r["top"] for r in self.get("/api/winners?division=masters&tournament_ids=1")], [[]])
            add(last + 1, two[0], two[2])
            self.assertFalse(partial())
        finally:
            self.conn.execute("DELETE FROM rounds WHERE tournament_id=1")
            if rounds:
                self.conn.executemany(f"INSERT INTO rounds VALUES ({','.join('?' * len(rounds[0]))})", rounds)
            self.conn.execute("UPDATE tournaments SET date=? WHERE id=1", (was,))
            self.conn.commit()
            analytics.invalidate_analytics_cache()

    def test_one_picture_per_deck_name(self):
        seen = {}
        for r in self.get("/api/players?division=masters"):
            if r["deck_archetype"] != "Unknown":
                seen.setdefault(r["deck_archetype"], set()).add(str(r["card_hint"]))
        self.assertTrue(seen)
        self.assertEqual({d: len(h) for d, h in seen.items() if len(h) > 1}, {})
        one = self.sql("SELECT id, deck_archetype FROM players WHERE deck_archetype='Dragapult' LIMIT 1")[0]
        self.assertIn(str(self.get(f"/api/players/{one[0]}")["card_hint"]), seen["Dragapult"])


if __name__ == "__main__":
    unittest.main()
