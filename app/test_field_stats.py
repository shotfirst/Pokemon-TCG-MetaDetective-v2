"""Release 2 package A: field stats table, cut index, bands, tier rule."""
import sqlite3
import unittest
from contextlib import contextmanager
from unittest.mock import patch

from . import analytics, db
from .deck_signals import tier_for


def _cursor_factory(conn):
    @contextmanager
    def cursor(commit=False):
        cur = conn.cursor()
        try:
            yield cur
            if commit:
                conn.commit()
        finally:
            cur.close()
    return cursor


class FieldStatsFixture(unittest.TestCase):
    def setUp(self):
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(db.SCHEMA)
        self.conn.executemany(
            "INSERT INTO tournaments (id, url, name, date, scrape_status, is_meta_current) "
            "VALUES (?, ?, ?, ?, 'ok', 1)",
            [(1, "u1", "A", "2026-09-01"), (2, "u2", "B", "2026-09-20"),
             (3, "u3", "C", "2026-10-10"), (4, "u4", "D", "2026-10-20")])
        rows = []
        pid = 0
        # Per tournament and division: 40 players, standings 1..40.
        for tid in (1, 2, 3, 4):
            for div in ("masters", "seniors", "juniors"):
                for place in range(1, 41):
                    pid += 1
                    # Alpha dominates the cut; Beta fills the rest; Gamma is a variant.
                    if place <= 20:
                        arch = "Alpha Blue" if place % 2 else "Alpha Red"
                    elif place <= 32:
                        arch = "Beta"
                    else:
                        arch = "Gamma"
                    day2 = 1 if place <= 20 else 0
                    rows.append((pid, tid, f"p{pid}", div, arch, place,
                                 6 if place <= 20 else 3, 3, 0, day2))
        self.conn.executemany(
            "INSERT INTO players (id, tournament_id, name, division, deck_archetype, "
            "final_standing, record_wins, record_losses, record_ties, day2_flag) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
        self.conn.commit()
        self._p = patch.object(db, "db_cursor", _cursor_factory(self.conn))
        self._p.start()
        analytics.invalidate_analytics_cache()

    def tearDown(self):
        self._p.stop()
        self.conn.close()

    def rows(self, division, merge="family", day2=False, ids=None):
        return {r["archetype"]: r for r in analytics.read_field_stats(
            division, ids, merge, day2=day2)}


class CutIndexTests(FieldStatsFixture):
    def test_cut_index_matches_hand_sql(self):
        got = self.rows("masters")["Alpha"]
        cur = self.conn.cursor()
        cut = cur.execute(
            "SELECT COUNT(*) FROM players WHERE division='masters' "
            "AND deck_archetype LIKE 'Alpha%' AND final_standing BETWEEN 1 AND 32"
        ).fetchone()[0]
        total_cut = cur.execute(
            "SELECT COUNT(*) FROM players WHERE division='masters' "
            "AND final_standing BETWEEN 1 AND 32").fetchone()[0]
        players = cur.execute(
            "SELECT COUNT(*) FROM players WHERE division='masters' "
            "AND deck_archetype LIKE 'Alpha%'").fetchone()[0]
        total = cur.execute(
            "SELECT COUNT(*) FROM players WHERE division='masters'").fetchone()[0]
        expected = (cut / total_cut) / (players / total)
        self.assertEqual(got["cut_slots"], cut)
        self.assertEqual(got["cut_events"], 4)
        self.assertAlmostEqual(got["cut_index"], expected, delta=0.01)
        self.assertEqual(got["total_cut_slots"], total_cut)

    def test_family_merge_and_variant_rows(self):
        fam = self.rows("masters")
        var = self.rows("masters", merge="variant")
        self.assertIn("Alpha", fam)
        self.assertNotIn("Alpha Blue", fam)
        self.assertEqual(var["Alpha Blue"]["players"] + var["Alpha Red"]["players"],
                         fam["Alpha"]["players"])

    def test_all_is_sum_of_divisions(self):
        allrows = self.rows("all")
        for arch in ("Alpha", "Beta", "Gamma"):
            parts = sum(self.rows(d)[arch]["players"]
                        for d in ("masters", "seniors", "juniors"))
            self.assertEqual(allrows[arch]["players"], parts)
        cut_parts = sum(self.rows(d)["Alpha"]["cut_slots"]
                        for d in ("masters", "seniors", "juniors"))
        self.assertEqual(allrows["Alpha"]["cut_slots"], cut_parts)

    def test_day2_rows_only_day2_players(self):
        d2 = self.rows("masters", day2=True)
        hand = self.conn.execute(
            "SELECT COUNT(*) FROM players WHERE division='masters' AND day2_flag=1 "
            "AND deck_archetype LIKE 'Alpha%'").fetchone()[0]
        self.assertEqual(d2["Alpha"]["players"], hand)
        self.assertNotIn("Gamma", d2)
        self.assertEqual(d2["Alpha"]["total_players"], 80)

    def test_explicit_pick_is_computed_then_stored(self):
        self.assertEqual(self.conn.execute(
            "SELECT COUNT(*) FROM archetype_field_stats WHERE scope_key='2,3'"
        ).fetchone()[0], 0)
        first = self.rows("masters", ids=[2, 3])
        stored = self.conn.execute(
            "SELECT COUNT(*) FROM archetype_field_stats WHERE scope_key='2,3' "
            "AND division='masters'").fetchone()[0]
        self.assertEqual(stored, len(first))
        with patch.object(analytics, "compute_field_stats",
                          side_effect=AssertionError("second read must use the table")):
            self.assertEqual(len(self.rows("masters", ids=[2, 3])), len(first))

    def test_trend_uses_three_newest_events(self):
        r = self.rows("masters")["Alpha"]
        self.assertEqual(r["recent_events"], 3)
        self.assertEqual(r["trend"], "flat")

    def test_warm_fills_both_scopes(self):
        analytics.warm_field_stats()
        keys = {r[0] for r in self.conn.execute(
            "SELECT DISTINCT scope_key FROM archetype_field_stats")}
        self.assertEqual(keys, {"current", "last6w"})

    def test_summary(self):
        s = analytics.field_summary("masters", None)
        self.assertEqual(s["events"], 4)
        self.assertEqual(s["total_players"], 160)
        self.assertEqual(s["cut_rule"], "top 32")
        self.assertFalse(s["thin"])


class BandAndTierTests(unittest.TestCase):
    def test_band_edges(self):
        got = [analytics.cut_band(v, 40) for v in
               (1.50, 1.49, 1.15, 1.14, 0.80, 0.79, 0.40, 0.39)]
        self.assertEqual(got, ["S", "A", "A", "B", "B", "C", "C", "D"])

    def test_band_caps_and_thin(self):
        self.assertEqual(analytics.cut_band(1.6, 29), "A")
        self.assertIsNone(analytics.cut_band(1.6, 14))
        self.assertIsNone(analytics.cut_band(None, 40))

    def test_tier_fixtures(self):
        self.assertEqual(tier_for(6, 49, 200, 1.6, 40)[0], 1)
        self.assertEqual(tier_for(6, 51, 200, 0.9, 40)[0], 2)
        self.assertEqual(tier_for(6, 51, 200, 0.9, 20)[0], 1)

    def test_tier_old_signature_unchanged(self):
        self.assertEqual(tier_for(6, 51, 200)[0], 1)
        self.assertEqual(tier_for(1, None, 40)[0], 3)
        self.assertEqual(tier_for(1, None, 5)[0], 0)


if __name__ == "__main__":
    unittest.main()
