"""The answers added for loops 2 and 3, checked against plain counts of the rows.

Every route meets Unknown, a small deck, Juniors, one event and the event whose
lists were never published (event 4 of the season).
"""
import unittest
from collections import Counter

from . import analytics
from .test_v4_deck import UNFINISHED, Season

SMALL = "Cynthia's Garchomp"
DECKS = ("Dragapult", "Dragapult Dusknoir", SMALL, "Unknown")
SCOPES = ("", "masters", "juniors")


def family(name):
    return analytics._family_of(name)


class PageAnswers(Season):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        # One name and country at several events, per division; one namesake abroad.
        def pid(tid, div, place):
            return cls.conn.execute(
                "SELECT id FROM players WHERE tournament_id=? AND division=? AND final_standing=?",
                (tid, div, place)).fetchone()[0]
        cls.masters = [pid(1, "masters", 5), pid(2, "masters", 2), pid(3, "masters", 9),
                       pid(4, "masters", 1)]
        cls.juniors = [pid(1, "juniors", 3), pid(2, "juniors", 4)]
        cls.abroad = pid(2, "masters", 30)
        mark = lambda ids, name, country: cls.conn.executemany(
            "UPDATE players SET name=?, country=? WHERE id=?", [(name, country, i) for i in ids])
        mark(cls.masters, "Alex Sample", "CA")
        mark(cls.juniors, "Alex Sample", "CA")
        mark([cls.abroad], "Alex Sample", "US")
        cls.conn.commit()

    def of_deck(self, deck, alias="players"):
        """A test on a deck name, by hand."""
        if deck == "Unknown":
            return lambda d: d == "Unknown"
        return lambda d: d == deck or family(d) == deck

    # ---- light deck answer
    def test_light_deck_and_roster(self):
        for deck in DECKS:
            for div in SCOPES:
                full = self.get(f"/api/decks/{deck}?division={div}")
                light = self.get(f"/api/decks/{deck}?division={div}&roster=0")
                left_out = ("players", "matchups", "consensus_variations")
                self.assertEqual(light["roster_count"], len(full["players"]))
                self.assertEqual({k: v for k, v in full.items() if k not in left_out},
                                 {k: v for k, v in light.items() if k != "roster_count"})
                # What the light form drops as a copy really is one.
                flex = [{k: v for k, v in r.items() if k != "slot_cost"} for r in full["core"]["flex"]]
                by_name = lambda r: (r["card_name"], r["card_type"])
                self.assertEqual(sorted(flex, key=by_name),
                                 sorted(full["consensus_variations"], key=by_name))
                every = {r["opponent"]: r for r in full["signals"]["all"]}
                for m in full["matchups"]:
                    self.assertEqual({k: every[m["opponent"]][k] for k in m}, m)
                self.assertEqual(self.get(f"/api/decks/{deck}/roster"), full["players"])
        one = self.get("/api/decks/Dragapult/roster?tournament_ids=2")
        self.assertEqual({p["tournament_id"] for p in one}, {2})
        self.assertEqual(self.get(f"/api/decks/Dragapult/roster?tournament_ids={UNFINISHED}"), [])

    # ---- history
    def test_history_against_the_rows(self):
        for deck in DECKS:
            mine = self.of_deck(deck)
            for div in SCOPES:
                rows = self.get(f"/api/decks/{deck}/history?division={div}")
                self.assertEqual([r["id"] for r in rows], [1, 2, 3, 4], (deck, div))
                for r in rows:
                    players = [p for p in self.sql(
                        "SELECT * FROM players WHERE tournament_id=?", r["id"])
                        if not div or p["division"] == div]
                    known = [p for p in players if p["deck_archetype"] != "Unknown"]
                    held = [p for p in players if mine(p["deck_archetype"])]
                    self.assertEqual(r["players"], len(known))
                    if r["id"] == UNFINISHED and deck != "Unknown":
                        self.assertEqual(
                            (r["players"], r["deck_players"], r["share"], r["win_rate"], r["games"],
                             r["day2_rate"], r["field_day2_rate"], r["best_place"], r["is_recent"]),
                            (0, None, None, None, 0, None, None, None, False))
                        continue
                    self.assertEqual(r["deck_players"], len(held))
                    whole = players if deck == "Unknown" else known
                    self.assertAlmostEqual(r["share"], len(held) * 100 / len(whole), delta=0.01)
                    games = sum(p["record_wins"] + p["record_losses"] + p["record_ties"] for p in held)
                    self.assertEqual(r["games"], games)
                    if games:
                        score = sum(p["record_wins"] + p["record_ties"] / 2 for p in held)
                        self.assertAlmostEqual(r["win_rate"], score * 100 / games, delta=0.0501)   # one decimal, rounded once
                    self.assertEqual(r["best_place"],
                                     min((p["final_standing"] for p in held), default=None))
                    if r["id"] != UNFINISHED:
                        self.assertAlmostEqual(
                            r["field_day2_rate"],
                            sum(p["day2_flag"] for p in known) * 100 / len(known), delta=0.01)

    def test_history_adds_up_to_the_deck_page(self):
        rows = self.get("/api/decks/Dragapult/history?division=masters")
        share = self.get("/api/decks/Dragapult?division=masters&roster=0")["summary"]["usage_share"]
        self.assertAlmostEqual(
            sum(r["deck_players"] or 0 for r in rows) * 100 / sum(r["players"] for r in rows),
            share, delta=0.01)

    def test_history_one_event(self):
        rows = self.get("/api/decks/Dragapult/history?tournament_ids=2")
        self.assertEqual([(r["id"], r["is_recent"]) for r in rows], [(2, True)])

    # ---- by round
    def plain_meetings(self, deck, div="", event=None):
        mine = self.of_deck(deck)
        out = Counter()
        for seat in (1, 2):
            for r in self.sql(
                    f"SELECT r.round_number AS n, r.tournament_id AS t, p{seat}.deck_archetype AS d, "
                    f"p{seat}.division AS v FROM rounds r JOIN players p1 ON p1.id=r.player1_id "
                    "JOIN players p2 ON p2.id=r.player2_id"):
                if mine(r["d"]) and (not div or r["v"] == div) and (event is None or r["t"] == event):
                    out[r["n"]] += 1
        return dict(out)

    def test_meetings_equal_a_plain_count(self):
        for deck in DECKS:
            for div in SCOPES:
                for event in (None, 2, UNFINISHED):
                    url = f"/api/decks/{deck}/by-round?division={div}"
                    rows = self.get(url + (f"&event={event}" if event else ""))
                    self.assertEqual({r["round"]: r["meetings"] for r in rows if r["meetings"]},
                                     self.plain_meetings(deck, div, event), (deck, div, event))
                    for r in rows:
                        self.assertEqual(r["thin"], r["meetings"] < 100)
                        self.assertGreaterEqual(r["still_in"], r["meetings"])
                        self.assertLessEqual(r["games"], r["meetings"])
                        self.assertLessEqual(len(r["opponents"]), 5)
                        self.assertNotIn("Unknown", [o["opponent"] for o in r["opponents"]])

    def test_round_one_by_hand(self):
        rate = Counter()
        opp = Counter()
        for a, b, result in self.sql(
                "SELECT p1.deck_archetype, p2.deck_archetype, r.result FROM rounds r "
                "JOIN players p1 ON p1.id=r.player1_id JOIN players p2 ON p2.id=r.player2_id "
                "WHERE r.round_number=1 AND p1.division='masters'"):
            for me, other, mine in ((a, b, result), (b, a, {"win": "loss", "loss": "win"}.get(result, result))):
                if family(me) == "Dragapult":
                    rate[mine] += 1
                    if other != "Unknown":
                        opp[family(other)] += 1
        got = self.get("/api/decks/Dragapult/by-round?division=masters")[0]
        games = sum(rate.values())
        self.assertEqual((got["round"], got["day"], got["games"]), (1, 1, games))
        self.assertAlmostEqual(got["win_rate"], (rate["win"] + rate["tie"] / 2) * 100 / games, delta=0.05)
        top = got["opponents"][0]
        self.assertEqual(top["meetings"], max(opp.values()))
        self.assertAlmostEqual(top["share"], top["meetings"] * 100 / sum(opp.values()), delta=0.05)

    def test_days_and_empty_scopes(self):
        rows = self.get("/api/decks/Dragapult/by-round?division=masters")
        self.assertEqual([r["day"] for r in rows], [1] * 9 + [2] * 5)
        # Juniors play 8 and 2 rounds: together with Masters, round 9 is both days.
        both = self.get("/api/decks/Dragapult/by-round")
        self.assertIsNone(both[8]["day"])
        self.assertEqual(self.get(f"/api/decks/Dragapult/by-round?event={UNFINISHED}"), [])
        self.assertEqual(self.get("/api/decks/Dragapult/by-round?event=999"), [])

    # ---- one name
    def test_masters_finishes_sit_side_by_side(self):
        got = self.get(f"/api/players/{self.masters[0]}/events")
        self.assertTrue(got["same_name"])
        self.assertEqual([r["id"] for r in got["other"]], self.masters[:0:-1])
        self.assertTrue(all(r["same_name"] for r in got["other"]))
        self.assertTrue(got["other"][0]["partial"])
        self.assertNotIn(self.abroad, [r["id"] for r in got["other"]])
        self.assertEqual((got["prev"]["final_standing"], got["next"]["final_standing"]), (4, 6))
        one = self.get(f"/api/players/{self.masters[0]}/events?tournament_ids=2")
        self.assertEqual([r["id"] for r in one["other"]], [self.masters[1]])

    def test_children_are_never_joined(self):
        for pid in self.juniors:
            got = self.get(f"/api/players/{pid}/events")
            self.assertEqual(got["other"], [])
            self.assertIsNotNone(got["next"])
        first = self.sql("SELECT id FROM players WHERE tournament_id=1 AND division='juniors' "
                         "AND final_standing=1")[0][0]
        self.assertIsNone(self.get(f"/api/players/{first}/events")["prev"])
        self.assertEqual(self.client.get("/api/players/999999/events").status_code, 404)

    def test_place_comes_with_the_players_of_that_event_and_division(self):
        for pid in self.masters + self.juniors:
            me = self.get(f"/api/players/{pid}")["player"]
            n = self.conn.execute("SELECT COUNT(*) FROM players WHERE tournament_id=? AND division=?",
                                  (me["tournament_id"], me["division"])).fetchone()[0]
            self.assertEqual(me["field_size"], n)

    def test_usual_rates_are_the_matchups_without_mirror_and_unknown(self):
        for deck in DECKS:
            for div in SCOPES:
                got = self.get(f"/api/decks/{deck}/usual?division={div}")["usual"]
                want = {} if deck == "Unknown" else {
                    m["opponent"]: [m["win_rate"], m["games"]]
                    for m in self.get(f"/api/decks/{deck}?division={div}")["matchups"]
                    if m["opponent"] not in (deck, "Unknown")}
                self.assertEqual(got, want)

    def test_grouped_names(self):
        groups = self.get("/api/players?name=alex+sample&group=1")
        shape = sorted((g["country"], g["division"], g["finishes"]) for g in groups)
        self.assertEqual(shape, [("CA", "juniors", 1), ("CA", "juniors", 1),
                                 ("CA", "masters", 4), ("US", "masters", 1)])
        big = next(g for g in groups if g["finishes"] == 4)
        self.assertEqual([r["id"] for r in big["rows"]], self.masters[::-1])
        self.assertEqual(big["best"], 2)  # the 1st place is from a running event
        self.assertEqual(groups[0], big)
        juniors = self.get("/api/players?name=alex+sample&group=1&division=juniors")
        self.assertEqual([g["finishes"] for g in juniors], [1, 1])
        one = self.get("/api/players?name=alex+sample&group=1&tournament=2")
        self.assertEqual({g["finishes"] for g in one}, {1})
        unnamed = self.get(f"/api/players?group=1&tournament={UNFINISHED}&archetype=Unknown")
        self.assertEqual(self.get("/api/players?group=1&archetype=" + SMALL + "&tournament=" + str(UNFINISHED)), [])
        self.assertTrue(unnamed)
        self.assertLessEqual(sum(g["finishes"] for g in unnamed), 1000)
        self.assertIsInstance(self.get("/api/players?name=alex+sample")[0]["id"], int)  # old form

    # ---- winners
    def test_winners(self):
        rows = self.get("/api/winners")
        self.assertEqual([(r["tournament_id"], r["division"]) for r in rows],
                         [(t, d) for t in (4, 3, 2, 1) for d in ("masters", "seniors", "juniors")])
        for r in rows:
            if r["tournament_id"] == UNFINISHED:
                self.assertEqual((r["partial"], r["top"]), (True, []))
                continue
            want = self.sql("SELECT id, deck_archetype, record_wins FROM players WHERE tournament_id=? "
                            "AND division=? AND final_standing<=3 ORDER BY final_standing",
                            r["tournament_id"], r["division"])
            self.assertEqual([(p["player_id"], p["deck"], p["record_wins"]) for p in r["top"]],
                             [tuple(w) for w in want])
        self.assertEqual({r["division"] for r in self.get("/api/winners?division=juniors")}, {"juniors"})
        self.assertEqual(len(self.get("/api/winners?division=masters&tournament_ids=2")), 1)

    # ---- core
    def test_core_is_the_deck_answers_core(self):
        for deck in DECKS:
            for div in SCOPES:
                for extra in ("", "&tournament_ids=2", f"&tournament_ids={UNFINISHED}"):
                    full = self.get(f"/api/decks/{deck}?division={div}{extra}")
                    core = self.get(f"/api/decks/{deck}/core?division={div}{extra}")
                    self.assertEqual(core, {k: full[k] for k in ("consensus", "consensus_summary")})

    # ---- matchup by version
    def pooled(self, deck, opponent, div, event=None):
        ids = [event] if event else None
        rows = [r for r in analytics.deck_matchups(deck, div or None, ids)
                if family(r["opponent"]) == opponent]
        return {k: sum(r[k] for r in rows) for k in ("wins", "losses", "ties", "games")}

    def test_versions_add_up_to_the_matchup(self):
        for opponent in ("Slowking", "Dragapult", "Unknown"):
            for div in SCOPES:
                for event in (None, 2, UNFINISHED):
                    url = f"/api/matches?by_version=1&archetype=Dragapult&opponent={opponent}&division={div}"
                    got = self.get(url + (f"&tournament={event}" if event else ""))
                    want = self.pooled("Dragapult", opponent, div, event)
                    self.assertEqual({k: got["total"][k] for k in want}, want, (opponent, div, event))
                    self.assertEqual(sum(v["games"] for v in got["versions"]), want["games"])
                    for v in got["versions"]:
                        self.assertEqual(family(v["version"]), "Dragapult")
                        self.assertAlmostEqual(
                            v["win_rate"], (v["wins"] + v["ties"] / 2) * 100 / v["games"], delta=0.05)

    def test_versions_small_deck_and_bad_ask(self):
        got = self.get(f"/api/matches?by_version=1&archetype={SMALL}&opponent=Dragapult&division=juniors")
        self.assertLessEqual(len(got["versions"]), 1)
        self.assertEqual(self.client.get("/api/matches?by_version=1&archetype=Dragapult").status_code, 400)
        self.assertIsInstance(self.get("/api/matches?archetype=Dragapult&limit=1"), list)


if __name__ == "__main__":
    unittest.main()
