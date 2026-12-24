"""The best lists of one deck at one event (app/deck_best.py), checked against
plain counts of the rows: shape, order, the same 60, few lists, no lists, Most alike."""
import unittest
from urllib.parse import quote
from collections import Counter

from . import analytics, deck_best
from .field_math import round1
from .test_v4_deck import UNFINISHED, Season

DECK = "Dragapult"
KINDS = ["apart", "presence", "count", "left_out", "same"]


class BestLists(Season):
    def best(self, deck=DECK, **q):
        query = "&".join(f"{k}={v}" for k, v in q.items())
        return self.get(f"/api/decks/{deck}/best?{query}")

    def lists_of(self, tid, div, deck=DECK):
        """player id -> {card|type: copies}, by hand, for the family."""
        out = {}
        for r in self.sql(
                "SELECT p.id, p.deck_archetype AS deck, d.card_name, d.card_type, d.quantity "
                "FROM players p JOIN decklists d ON d.player_id = p.id "
                "WHERE p.tournament_id = ? AND p.division = ?", tid, div):
            if analytics._family_of(r["deck"]) == deck:
                key = f"{r['card_name']}|{r['card_type'] or 'Other'}"
                out.setdefault(r["id"], Counter())[key] += r["quantity"]
        return out

    def test_default_is_the_newest_event_with_lists(self):
        d = self.best(division="masters")
        self.assertIsNotNone(d["event"])
        self.assertTrue(d["event"]["lists"])
        self.assertNotEqual(d["event"]["id"], UNFINISHED)
        newer = [e for e in d["events"] if e["date"] > d["event"]["date"]]
        self.assertTrue(all(not e["lists"] for e in newer))

    def test_an_event_without_lists_is_never_chosen(self):
        d = self.best(division="masters", t=UNFINISHED)
        self.assertNotEqual(d["event"]["id"], UNFINISHED)
        self.assertTrue(d["lists"])

    def test_best_placed_columns_counts_and_shared(self):
        for div in ("masters", "juniors"):
            for size in (3, 5, 8):
                d = self.best(division=div, size=size)
                by_hand = self.lists_of(d["event"]["id"], div)
                places = [l["place"] for l in d["lists"]]
                self.assertEqual(places, sorted(places))
                self.assertLessEqual(len(d["lists"]), size)
                self.assertEqual(len(d["lists"]) + d["rest"], len(by_hand))
                cols = [by_hand[d["lists"][c["players"][0]]["player_id"]] for c in d["columns"]]
                keys = set().union(*cols)
                self.assertEqual(d["shared"], sum(min(c[k] for c in cols) for k in keys))
                for row in d["cards"]:
                    self.assertEqual(row["counts"], [c[row["key"]] for c in cols])
                # Every list is whole and can be copied as it was registered.
                for l in d["lists"]:
                    self.assertEqual(sum(c["quantity"] for c in l["cards"]), l["total"])

    def test_one_copy_no_other_list_runs_sets_nobody_apart(self):
        # 1 of 5 here and 0 of 190 there: at 0% chance would "never" do it, at the rate of all lists it does.
        self.assertTrue(deck_best.more_than_its_share(1, 5, 0.0, 40))
        self.assertFalse(deck_best.more_than_its_share(1, 5, 1 / 195, 40))
        for div in ("masters", "seniors", "juniors"):
            d = self.best(division=div)
            m = len(d["columns"])
            for r in d["cards"]:
                if r["flag"] == "more":
                    self.assertGreater(r["run"], 1)
                if r["flag"] == "fewer":
                    self.assertLess(r["run"], m - 1)

    def test_order_presence_first_then_counts_then_left_out_then_same(self):
        d = self.best(division="masters")
        kinds = [KINDS.index(r["kind"]) for r in d["cards"]]
        self.assertEqual(kinds, sorted(kinds))
        m = len(d["columns"])
        for r in d["cards"]:
            if r["kind"] == "same":
                self.assertEqual(len(set(r["counts"])), 1)
                self.assertEqual(r["run"], m)
            if r["kind"] == "count":
                self.assertEqual(r["run"], m)
                self.assertGreater(len(set(r["counts"])), 1)
            if r["kind"] == "left_out":
                self.assertEqual(r["run"], 0)
        gaps = [r["gap"] for r in d["cards"] if r["kind"] == "presence"]
        self.assertEqual(gaps, sorted(gaps, reverse=True))   # furthest from the others first

    def test_no_claim_without_enough_other_lists(self):
        d = self.best(division="juniors")
        if d["rest"] < deck_best.REST_MIN:
            self.assertFalse([r for r in d["cards"] if r["flag"]])

    def test_usual_count_of_the_rest(self):
        d = self.best(division="masters")
        by_hand = self.lists_of(d["event"]["id"], "masters")
        shown = {l["player_id"] for l in d["lists"]}
        rest = [c for pid, c in by_hand.items() if pid not in shown]
        for r in d["cards"]:
            have = [c[r["key"]] for c in rest if c[r["key"]]]
            if have:
                self.assertEqual(r["rest_run"], len(have))
                self.assertEqual(have.count(r["rest_usual"]), max(Counter(have).values()))

    def test_the_same_60_is_one_column(self):
        d = self.best(division="masters")
        ids = [l["player_id"] for l in d["lists"]]
        saved = {i: self.sql("SELECT * FROM decklists WHERE player_id = ?", i) for i in ids[1:]}
        first = self.sql("SELECT card_name, quantity, card_type, card_subtype, set_code, card_number "
                         "FROM decklists WHERE player_id = ?", ids[0])
        try:
            for i in ids[1:]:
                self.conn.execute("DELETE FROM decklists WHERE player_id = ?", (i,))
                self.conn.executemany(
                    "INSERT INTO decklists (player_id, card_name, quantity, card_type, card_subtype, "
                    "set_code, card_number) VALUES (?,?,?,?,?,?,?)", [(i, *tuple(r)) for r in first])
            self.conn.commit()
            same = deck_best.best_lists(DECK, "masters", d["event"]["id"], 5)
            self.assertEqual(len(same["columns"]), 1)
            self.assertEqual(same["columns"][0]["players"], list(range(len(ids))))
            self.assertEqual(same["shared"], 60)
            self.assertFalse([r for r in same["cards"] if r["kind"] not in ("same", "left_out")])
            alike = deck_best.best_lists(DECK, "masters", d["event"]["id"], 5, mode="alike")
            names = [c["players"] for c in alike["columns"]]
            self.assertEqual(len({i for c in names for i in c}), len(alike["lists"]))  # every name once
        finally:
            for i, rows in saved.items():
                self.conn.execute("DELETE FROM decklists WHERE player_id = ?", (i,))
                self.conn.executemany(
                    "INSERT INTO decklists (id, player_id, card_name, quantity, card_type, card_subtype, "
                    "set_code, card_number) VALUES (?,?,?,?,?,?,?,?)", [tuple(r) for r in rows])
            self.conn.commit()

    def test_two_lists_and_one_list(self):
        d = self.best(division="masters")
        for keep in (2, 1):
            ids = [r["id"] for r in self.sql(
                "SELECT p.id FROM players p WHERE p.tournament_id = ? AND p.division = 'masters' "
                "AND EXISTS (SELECT 1 FROM decklists x WHERE x.player_id = p.id) ORDER BY p.final_standing",
                d["event"]["id"]) ]
            mine = [i for i in ids if i in self.lists_of(d["event"]["id"], "masters")]
            # Ask as if only `keep` lists were in: a deck name nobody else has.
            self.conn.executemany("UPDATE players SET deck_archetype = 'Solo Test Deck' WHERE id = ?",
                                  [(i,) for i in mine[:keep]])
            self.conn.commit()
            try:
                few = deck_best.best_lists("Solo Test Deck", "masters", d["event"]["id"], 5)
                self.assertEqual(len(few["lists"]), keep)
                self.assertEqual(few["rest"], 0)
                self.assertFalse([r for r in few["cards"] if r["flag"]])
                self.assertIsNone(few["typical"])
                if keep == 1:
                    self.assertEqual(few["shared"], 60)
            finally:
                self.conn.execute("UPDATE players SET deck_archetype = ? WHERE deck_archetype = 'Solo Test Deck'",
                                  (DECK,))
                self.conn.commit()

    def test_most_alike_shares_at_least_as_much(self):
        for div in ("masters", "juniors"):
            placed = self.best(division=div)
            alike = self.best(division=div, mode="alike")
            self.assertEqual(alike["mode"], "alike")
            self.assertIn(alike["pool"]["kind"], ("cut", "day2", "all"))
            if alike["pool"]["different"] >= 5 and alike["pool"]["kind"] == "all":
                self.assertGreaterEqual(alike["shared"], placed["shared"])
            for c in alike["columns"]:
                self.assertTrue(c["alike"] is None or 0 <= c["alike"] <= 60)
            if alike["typical"] is not None:
                top = max(c["alike"] for c in alike["columns"])
                self.assertEqual(alike["columns"][alike["typical"]]["alike"], top)

    def test_most_alike_picker(self):
        a = {"x": 4, "y": 4, "z": 2}
        lists = [a, dict(a), {"x": 4, "y": 3, "z": 2, "w": 1}, {"q": 10}, {"x": 4, "y": 4, "z": 1, "w": 1}]
        self.assertEqual(deck_best._most_alike(lists, 3), [0, 1, 2])
        self.assertEqual(deck_best._overlap(lists[0], lists[2]), 9)

    def test_top_page_carries_the_same_answer(self):
        top = self.get(f"/api/event-top?division=masters&deck={DECK}&n=5")
        own = self.best(division="masters", t=top["event"]["id"], cut=top["cut"])
        self.assertEqual(top["best"]["cards"], own["cards"])
        self.assertEqual([l["player_id"] for l in top["best"]["lists"]],
                         [l["player_id"] for l in own["lists"]])
        self.assertTrue(top["decks"])

    def test_top_cut_shares_are_the_shares_of_the_field(self):
        """Of the players whose deck is known, on Top cut, the deck page and everywhere else."""
        for div in ("masters", "juniors"):
            top = self.get(f"/api/event-top?division={div}")
            field = {r["archetype"]: r for r in analytics.archetype_stats(
                div, merge_families=True, tournament_ids=[top["event"]["id"]])}
            named = [d for d in top["decks"] if d["archetype"] != "Unknown"]
            self.assertTrue(named)
            self.assertLessEqual(top["known"], top["field"])
            for row in named:
                own = field[row["archetype"]]
                self.assertEqual((row["players"], row["share"]),
                                 (own["player_count"], round1(own["usage_share"])), row["archetype"])
            best = self.get(f"/api/decks/{quote(named[0]['archetype'])}/best?division={div}&tournament={top['event']['id']}")
            self.assertEqual(best["field"]["field"], top["known"])

    def test_first_brings_the_lists_of_the_first_deck(self):
        plain = self.get("/api/event-top?division=masters")
        self.assertIsNone(plain["best"])
        top = self.get("/api/event-top?division=masters&first=1")
        self.assertEqual(top["first"], next(d["archetype"] for d in top["decks"] if d["archetype"] != "Unknown"))
        self.assertEqual(top["best"]["deck"], top["first"])
        self.assertNotIn("first", self.get(f"/api/event-top?division=masters&first=1&deck={DECK}"))

    def test_the_cut_fits_the_division(self):
        want = {2698: 128, 793: 128, 512: 128, 511: 64, 260: 64, 179: 32, 100: 16, 40: 8, 12: 8}
        self.assertEqual({n: deck_best._cut_for(n) for n in want}, want)
        for division in ("masters", "seniors", "juniors"):
            top = self.get(f"/api/event-top?division={division}")
            self.assertEqual(top["cut"], deck_best._cut_for(top["field"]))
            self.assertTrue(all(c <= top["field"] for c in top["cuts"]))
            for cut in top["cuts"]:   # a chosen one wins, also over a quarter
                self.assertEqual(self.get(f"/api/event-top?division={division}&cut={cut}")["cut"], cut)

    def test_top_page_has_a_row_for_the_picked_deck(self):
        wide = self.get("/api/event-top?division=masters&cut=128")
        cut = self.get("/api/event-top?division=masters&cut=8")
        inside = {d["archetype"] for d in cut["decks"]}
        self.assertNotIn("picked", cut)
        for name in [d["archetype"] for d in wide["decks"] if d["archetype"] not in inside][:3]:
            row = self.get(f"/api/event-top?division=masters&cut=8&deck={quote(name)}")["picked"]
            self.assertEqual((row["archetype"], row["in_cut"], row["more"]), (name, 0, False))
            self.assertGreater(row["players"], 0)
        held = next(d for d in cut["decks"] if d["archetype"] != "Unknown")["archetype"]
        self.assertNotIn("picked", self.get(f"/api/event-top?division=masters&cut=8&deck={quote(held)}"))

    def test_one_chance_verdict_on_the_list_of_decks_and_on_the_deck(self):
        from .chance import cut_verdict
        self.assertEqual(cut_verdict(6, 32, 0.0625, 1), "more")
        self.assertEqual(cut_verdict(6, 32, 0.0625, 15), "")   # 15 decks were looked at
        for div in ("masters", "juniors"):
            top = self.get(f"/api/event-top?division={div}&cut=32")
            for row in top["decks"]:
                if row["archetype"] == "Unknown":
                    continue
                f = self.get(f"/api/decks/{quote(row['archetype'])}/best?division={div}"
                             f"&tournament={top['event']['id']}&cut=32")["field"]
                self.assertEqual((f["in_cut"], f["expected"], f["more"]),
                                 (row["in_cut"], row["by_share"], row["more"]), row["archetype"])

    def test_lists_in_for_the_whole_division(self):
        d = self.best(division="masters")
        by_hand = self.sql(
            "SELECT COUNT(DISTINCT d.player_id) AS n FROM players p JOIN decklists d ON d.player_id = p.id "
            "WHERE p.tournament_id = ? AND p.division = 'masters'", d["event"]["id"])[0]["n"]
        self.assertEqual(d["event"]["field_lists"], by_hand)


if __name__ == "__main__":
    unittest.main()
