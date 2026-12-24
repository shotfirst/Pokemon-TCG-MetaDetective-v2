"""Fields and rules the pages of loop 1 build on: one test per promise."""
import re
import unittest
from unittest.mock import patch

from . import analytics, db, deck_signals
from . import app as web
from .test_v4_deck import UNFINISHED, Season


class WinsSpreadTests(unittest.TestCase):
    def test_known_values(self):
        for args, want in (((4.7, 9), (3, 6)), ((3.9, 9), (2, 5)), ((4.4, 8), (3, 6))):
            s = deck_signals.wins_spread(*args)
            self.assertEqual((s["likely_low"], s["likely_high"]), want, args)
            self.assertEqual(len(s["dist"]), args[1] + 1)
            self.assertAlmostEqual(sum(s["dist"]), 1, places=2)
        self.assertAlmostEqual(deck_signals.wins_spread(4.7, 9)["likely_share"], 0.816, places=3)

    def test_edges(self):
        self.assertEqual(deck_signals.wins_spread(0, 5)["likely_high"], 0)
        self.assertEqual(deck_signals.wins_spread(5, 5)["likely_low"], 5)
        self.assertIsNone(deck_signals.wins_spread(1, 0)["likely_low"])
        self.assertIsNone(deck_signals.wins_spread(None, 9)["likely_share"])

    def test_headline(self):
        p = {"rows": [1], "expected_wins": 4.7, "rounds": 9, "low": 4.6, "high": 4.7,
             **deck_signals.wins_spread(4.7, 9)}
        self.assertEqual(deck_signals.headline_matchups_sub(p),
                         "Expect about 4.7 wins in 9. Most runs land between 3 and 6.")
        self.assertIsNone(deck_signals.headline_matchups_sub(None))


class NameTests(unittest.TestCase):
    def test_words_in_any_order_without_marks(self):
        for typed, name in (("montgomery hartfield alexandria", "Alexandria Montgomery-Hartfield"),
                            ("Montgomery-Hartfield Alexandria", "Alexandria Montgomery-Hartfield"),
                            ("garcia", "Ana Garc\u00eda"), ("GARC\u00cdA ana", "Ana Garcia"),
                            ("ns zoroark", "N's Zoroark"), ("n\u2019s zor", "N's Zoroark")):
            self.assertTrue(db.words_match(name, db.fold_name(typed)), typed)
        self.assertFalse(db.words_match("Ana Garcia", db.fold_name("ana lopez")))
        self.assertFalse(db.words_match(None, "ana"))

    def test_nothing_typed_matches_nothing(self):
        self.assertEqual(db.name_match_sql("name", " - ")[0], "1 = 0")

    def test_postgres_takes_each_word(self):
        with patch("app.postgres_backend.backend_name", return_value="postgres"):
            sql, args = db.name_match_sql("p.name", "ana lopez")
        self.assertEqual((sql, args), ("p.name LIKE ? AND p.name LIKE ?", ["%ana%", "%lopez%"]))


class HeaderTests(Season):
    def head(self, path):
        r = self.client.get(path)
        return r.status_code, r.headers.get("Cache-Control")

    def test_only_a_good_answer_may_be_kept(self):
        self.assertEqual(self.head("/api/decks?division=masters"),
                         (200, "public, max-age=60, stale-while-revalidate=300"))
        for path in ("/api/healthz", "/api/health", "/api/settings/tournaments-list"):
            self.assertEqual(self.head(path), (200, "no-store"), path)
        self.assertEqual(self.head("/api/nothing-here"), (404, "no-store"))
        with patch.object(analytics, "compare_divisions", side_effect=ValueError("boom")):
            self.assertEqual(self.head("/api/compare-divisions"), (500, "no-store"))
        with patch.object(analytics, "compare_divisions", side_effect=RuntimeError("database is locked")):
            r = self.client.get("/api/compare-divisions")
        self.assertEqual((r.status_code, r.headers["Retry-After"], r.headers["Cache-Control"]),
                         (503, "3", "no-store"))

    def test_older_results_still_say_no_cache(self):
        with patch.object(analytics, "dashboard_snapshot_is_stale", return_value=True):
            self.assertEqual(self.head("/api/decks?division=masters"), (200, "no-cache"))

    def test_file_stamp_follows_the_files(self):
        self.assertRegex(web.app._STATIC_VERSION if hasattr(web, "app") and hasattr(web.app, "_STATIC_VERSION")
                         else web._STATIC_VERSION, r"^[0-9a-f]{10}$")
        self.assertEqual(web._static_stamp(), web._STATIC_VERSION)


class SideTests(Season):
    URL = "/api/matches?division=masters&paged=1&limit=1000"

    def by_hand(self, own, field="deck_archetype"):
        out = {"won": 0, "lost": 0, "tie": 0, "mirror": 0}
        for a, b, res in self.sql(
                f"SELECT p1.{field}, p2.{field}, r.result FROM rounds r JOIN players p1 ON p1.id=r.player1_id "
                "JOIN players p2 ON p2.id=r.player2_id WHERE p1.division='masters'"):
            one, two = own(a), own(b)
            if one and two:
                out["mirror"] += 1
            elif one or two:
                out["tie" if res == "tie" else "won" if (res == "win") == one else "lost"] += 1
        return out

    def test_deck_side(self):
        want = self.by_hand(lambda d: analytics._family_of(d) == "Dragapult")
        got = self.get(self.URL + "&archetype=Dragapult")
        self.assertEqual(got["totals"], want)
        self.assertGreater(want["mirror"], 0)
        self.assertEqual(sum(want.values()), got["total"])
        for outcome in ("won", "lost", "tie"):
            page = self.get(self.URL + "&archetype=Dragapult&outcome=" + outcome)
            self.assertEqual((page["total"], page["totals"]), (want[outcome], want))
            for r in page["rows"]:
                self.assertNotIn("mirror", r)
                left = {"won": "win", "lost": "loss", "tie": "tie"}[outcome]
                right = {"win": "loss", "loss": "win", "tie": "tie"}[left]
                self.assertEqual(r["result"], left if r["side"] == 1 else right)
        self.assertEqual(sum(1 for r in got["rows"] if r.get("mirror")),
                         sum(1 for r in got["rows"] if all(
                             analytics._family_of(r[k]) == "Dragapult" for k in ("deck1", "deck2"))))

    def test_player_side_and_nobody(self):
        want = self.by_hand(lambda n: db.words_match(n, "player 7"), "name")
        self.assertEqual(self.get(self.URL + "&player=player 7")["totals"], want)
        self.assertIsNone(self.get(self.URL)["totals"])
        self.assertEqual(self.get(self.URL + "&outcome=won")["total"], self.get(self.URL)["total"])


class FieldTests(Season):
    def test_events_say_what_they_hold(self):
        rows = {r["id"]: r for r in self.get("/api/settings/tournaments-list")}
        for tid, r in rows.items():
            players, named = self.sql(
                "SELECT COUNT(*), SUM(deck_archetype != 'Unknown') FROM players WHERE tournament_id=?", tid)[0]
            self.assertEqual((r["players"], r["named"], sum(r["players_by_division"].values())),
                             (players, named, players))
            self.assertIn("last_checked", r)
        self.assertEqual(rows[UNFINISHED]["lists"], "none")

    def test_siblings(self):
        n = self.get("/api/decks/Dragapult/neighbors?division=masters")
        self.assertEqual(n["family"]["archetype"], "Dragapult")
        self.assertGreater(len(n["siblings"]), 1)
        self.assertEqual(sum(s["player_count"] for s in n["siblings"]), n["family"]["player_count"])
        counts = [s["player_count"] for s in n["siblings"]]
        self.assertEqual(counts, sorted(counts, reverse=True))
        self.assertFalse(any(s["is_current"] for s in n["siblings"]))
        version = next(s["archetype"] for s in n["siblings"] if s["archetype"] != "Dragapult")
        v = self.get(f"/api/decks/{version}/neighbors?division=masters")
        self.assertEqual([s["archetype"] for s in v["siblings"] if s["is_current"]], [version])
        self.assertEqual(self.get("/api/decks/Slowking/neighbors?division=masters")["siblings"], [])

    def test_one_consistency_scale(self):
        fam = {r["archetype"]: r for r in analytics.archetype_stats("masters", merge_families=True)}
        for r in analytics.archetype_stats("masters", merge_families=False):
            if r["is_unknown"]:
                continue
            self.assertTrue(0 <= r["consistency_score"] <= 100)
            same = next((f for f in fam.values() if f["versions"] == [r["archetype"]]), None)
            if same:
                self.assertEqual(r["consistency_score"], same["consistency_score"], r["archetype"])

    def test_conversion_for_all(self):
        plain = self.get("/api/conversion?division=masters")
        every = self.get("/api/conversion?division=masters&all=1")
        names = {r["archetype"] for r in every}
        self.assertTrue({r["archetype"] for r in plain} <= names)
        self.assertTrue({r["archetype"] for r in analytics.archetype_stats("masters", merge_families=True)
                         if r["player_count"] >= 30 and not r["is_unknown"]} <= names)
        self.assertTrue(all(r["thin"] == (r["players_d1"] < 100) for r in every))
        self.assertTrue(all("thin" not in r for r in plain))

    def test_rounds_know_their_day(self):
        pid, day2 = self.sql("SELECT id, day2_flag FROM players WHERE day2_flag=1 AND tournament_id=1 LIMIT 1")[0]
        p = self.get(f"/api/players/{pid}")
        self.assertTrue(p["day1_rounds"])
        self.assertEqual({r["day"] for r in p["rounds"]}, {1, 2})
        for r in p["rounds"]:
            self.assertEqual(r["day"], 1 if r["round_number"] <= p["day1_rounds"] else 2)

    def test_projection_and_round_carry_the_range(self):
        page = self.get("/api/decks/Slowking?division=masters")["projection"]
        bar = self.get("/api/decks/Slowking/round?division=masters")
        for k in ("dist", "likely_low", "likely_high", "likely_share", "low", "high"):
            self.assertEqual(page[k], bar[k])

    def test_compare_reaches_past_sixty(self):
        with patch.object(analytics, "compare_divisions", return_value={}) as c:
            self.get("/api/compare-divisions?top_n=500")
        self.assertEqual(c.call_args.kwargs["top_n"], 200)

    def test_deck_page_prints_the_name(self):
        html = self.client.get("/decks/Dragapult").get_data(as_text=True)
        self.assertTrue(re.search(r'id="deck-title">Dragapult</h1>', html))
