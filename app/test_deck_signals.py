"""Deck page signal logic (handoff 9.2 checks 10-19, 21)."""
import unittest
from collections import Counter

from . import analytics
from .deck_consensus import build_consensus
from .deck_signals import (bucket_for, build_signals, day2_delta, list_counts,
                           list_distance, matchup_floor, select_featured)


def row(opp, wins, losses, ties=0):
    return {"opponent": opp, "wins": wins, "losses": losses, "ties": ties,
            "games": wins + losses + ties}


class SignalTests(unittest.TestCase):
    def test_rate_formula(self):
        sig = build_signals([row("A", 60, 55, 15), row("B", 10, 30, 0)], [], {"A": 40, "B": 10})
        for r in sig["all"]:
            expect = (r["wins"] + 0.5 * r["ties"]) / r["games"] * 100
            self.assertLessEqual(abs(r["win_rate"] - expect), 0.05)

    def test_inverse_rates_sum_to_100(self):
        from .test_v4_field import temporary_database
        checked = 0
        with temporary_database():
            for deck in ("Crustle", "Gardevoir", "Slowking"):
                for m in analytics.deck_matchups(deck, "masters"):
                    if m["games"] < 1 or m["opponent"] == deck:  # a mirror is its own inverse
                        continue
                    # Family labels span several raw names; only single-name pairs invert exactly.
                    if (len(analytics._archetypes_for_label(deck)) != 1
                            or len(analytics._archetypes_for_label(m["opponent"])) != 1):
                        continue
                    back = {x["opponent"]: x for x in
                            analytics.deck_matchups(m["opponent"], "masters")}[deck]
                    a = (m["wins"] + 0.5 * m["ties"]) / m["games"] * 100
                    b = (back["wins"] + 0.5 * back["ties"]) / back["games"] * 100
                    self.assertAlmostEqual(a + b, 100.0, delta=0.1,
                                           msg=f"{deck} vs {m['opponent']}")
                    checked += 1
        self.assertGreater(checked, 10)

    def test_buckets_from_exact_rate(self):
        self.assertEqual([bucket_for(r) for r in (53.0, 52.9, 47.1, 47.0)],
                         ["favorable", "even", "even", "unfavorable"])

    def test_floor(self):
        self.assertEqual(matchup_floor(9345), 93)
        self.assertEqual(matchup_floor(250), 15)
        rows = [row("Small", 50, 42), row("Other", 4000, 5253)]
        sig = build_signals(rows, [], {})
        small = next(r for r in sig["all"] if r["opponent"] == "Small")
        self.assertEqual(small["games"], 92)
        self.assertFalse(small["eligible"])

    def test_exclusions(self):
        rows = [row("Self", 90, 10), row("Unknown", 90, 10), row("Foe", 90, 10), row("Bad", 10, 90)]
        sig = build_signals(rows, ["Self"], {})
        names = [r["opponent"] for r in sig["favorable"] + sig["unfavorable"]]
        self.assertNotIn("Self", names)
        self.assertNotIn("Unknown", names)
        self.assertIn("Foe", names)

    def test_favorable_order_by_share(self):
        rows = [row(n, 70, 30) for n in "ABCD"]
        sig = build_signals(rows, [], {"A": 5, "B": 20, "C": 10, "D": 15})
        shares = [r["opp_share"] for r in sig["favorable"]]
        self.assertEqual(shares, sorted(shares, reverse=True))


def lists_rows(n_with, n_total, name="Card", qty=2):
    rows = []
    for p in range(n_total):
        if p < n_with:
            rows.append({"player_id": p, "card_name": name, "quantity": qty,
                         "card_type": "Trainer", "set_code": "T", "card_number": "1"})
        rows.append({"player_id": p, "card_name": "Basic Energy", "quantity": 60 - (qty if p < n_with else 0),
                     "card_type": "Energy", "set_code": "T", "card_number": "2"})
    return rows


class CoreTests(unittest.TestCase):
    def names(self, rows):
        return [r["card_name"] for r in build_consensus(rows)["baseline"]]

    def test_80_percent_boundary_and_incomplete(self):
        self.assertIn("Card", self.names(lists_rows(16, 20)))
        self.assertNotIn("Card", self.names(lists_rows(15, 20)))
        incomplete = [{"player_id": 100 + i, "card_name": "Card", "quantity": 1,
                       "card_type": "Trainer", "set_code": "T", "card_number": "1"} for i in range(2)]
        res = build_consensus(lists_rows(16, 20) + incomplete)
        self.assertEqual(res["summary"]["total_lists"], 20)
        self.assertIn("Card", [r["card_name"] for r in res["baseline"]])


def counts(pairs):
    return Counter({(k,): v for k, v in pairs.items()})


class FeaturedTests(unittest.TestCase):
    def cand(self, name, place, tid, c):
        return {"name": name, "place_pct": place, "event_size": 100, "tournament_date": "2026-01-01",
                "tournament_id": tid, "counts": c}

    def test_distance_spacing(self):
        base = {f"k{i}": 1 for i in range(20)}
        a = counts(base)
        b = counts({**base, **{f"k{i}": 0 for i in range(4)}, **{f"b{i}": 1 for i in range(4)}})
        c = counts({**base, **{f"k{i}": 0 for i in range(10, 16)}, **{f"c{i}": 1 for i in range(6)}})
        self.assertEqual(list_distance(a, b), 4)
        self.assertEqual(list_distance(a, c), 6)
        out = select_featured([self.cand("A", 1, 1, a), self.cand("B", 2, 2, b), self.cand("C", 3, 3, c)])
        self.assertEqual([x["name"] for x in out], ["A", "C"])

    def test_per_tournament_cap_and_single(self):
        cs = [self.cand(f"P{i}", i, 1, counts({f"u{i}_{j}": 1 for j in range(10)})) for i in range(6)]
        self.assertEqual(len(select_featured(cs)), 2)
        self.assertEqual(len(select_featured(cs[:1])), 1)

    def test_distance_ignores_trainer_printing_and_counts_swaps(self):
        t1 = list_counts([{"card_name": "Boss", "card_type": "Trainer", "quantity": 2, "set_code": "A", "card_number": "1"}])
        t2 = list_counts([{"card_name": "Boss", "card_type": "Trainer", "quantity": 2, "set_code": "B", "card_number": "9"}])
        self.assertEqual(list_distance(t1, t2), 0)
        a = counts({"X": 2, "Y": 3, "Z": 55})
        b = counts({"Z": 55, "P": 1, "Q": 1, "R": 1, "S": 1, "T": 1})
        self.assertEqual(list_distance(a, b), 5)


class Day2Tests(unittest.TestCase):
    def test_gain_and_too_few(self):
        key = ("Card", "Trainer")
        allf = {key: {"frequency": 40.0}}
        d2 = {key: {"frequency": 60.0}}
        res = day2_delta(allf, d2, 20, 100)
        self.assertEqual(res["gained"][0]["delta"], 20.0)
        few = day2_delta(allf, d2, 19, 100)
        self.assertEqual((few["gained"], few["lost"], few["reason"]), ([], [], "too_few"))


class ExportTests(unittest.TestCase):
    def test_featured_decklists_roundtrip(self):
        from .app import app
        from .test_v4_field import temporary_database
        with temporary_database():
            data = app.test_client().get(
                "/api/decks/Basic?division=masters").get_json()["data"]
        self.assertTrue(data["featured_lists"])
        for f in data["featured_lists"][:3]:
            self.assertEqual(sum(c["quantity"] for c in f["decklist"]), 60)


class QuotaTests(unittest.TestCase):
    def cand(self, name, div, place, tid):
        key = f"{div}{name}"
        return {"name": name, "division": div, "place_pct": place, "event_size": 100,
                "tournament_date": "2026-01-01", "tournament_id": tid,
                "counts": counts({f"{key}_{j}": 1 for j in range(10)})}

    def test_junior_shortfall_backfills_masters_in_order(self):
        cs = [self.cand(f"M{i}", "masters", i / 100, 100 + i) for i in range(1, 8)]
        cs += [self.cand(f"S{i}", "seniors", i / 100, 200 + i) for i in range(1, 4)]
        cs += [self.cand("J1", "juniors", 0.01, 300)]
        from .deck_signals import FEATURED_QUOTAS
        out = select_featured(cs, quotas=FEATURED_QUOTAS)
        self.assertEqual([c["division"] for c in out],
                         ["masters"] * 5 + ["seniors"] * 2 + ["juniors"])
        self.assertEqual(len({c["name"] for c in out}), 8)
        for i, a in enumerate(out):
            for b in out[i + 1:]:
                self.assertGreaterEqual(min(list_distance(a["counts"], b["counts"]),
                                            list_distance(b["counts"], a["counts"])), 5)


class HeadlineTests(unittest.TestCase):
    def sig(self, fav, unf):
        row = lambda n, s: {"opponent": n, "opp_share": s}
        return {"favorable": [row(n, 9 - i) for i, n in enumerate(fav)],
                "unfavorable": [row(n, 9 - i) for i, n in enumerate(unf)]}

    def test_matchups_sparse_is_none_and_templates(self):
        from .deck_signals import headline_matchups
        self.assertIsNone(headline_matchups(self.sig(["A"], [])))
        self.assertIsNone(headline_matchups(self.sig(["A", "B"], ["C"])))
        self.assertIsNone(headline_matchups(self.sig(["A", "Unknown"], [])))
        self.assertEqual(headline_matchups(self.sig(["Ogerpon", "Zard"], ["Bolt", "Gouging"])),
                         "Beats Ogerpon and Zard, struggles against Bolt and Gouging.")
        long = headline_matchups(self.sig(["Ceruledge ex", "Gholdengo ex"], ["Dragapult ex", "Raging Bolt ex"]))
        self.assertEqual(long, "Beats Ceruledge ex, struggles against Dragapult ex.")
        self.assertLessEqual(len(long), 64)

    def test_calls_order_by_cost_and_need_proof(self):
        from .deck_signals import build_signals, headline_matchups, matchup_calls
        rows = [{"name": "often, a little", "rate": 46.0, "games": 2000, "share": 10.0},   # 40
                {"name": "less often, a lot", "rate": 38.0, "games": 900, "share": 6.0},   # 72
                {"name": "few games", "rate": 20.0, "games": 60, "share": 9.0},
                {"name": "could be chance", "rate": 46.0, "games": 150, "share": 30.0},
                {"name": "even", "rate": 48.0, "games": 9000, "share": 20.0},
                {"name": "win", "rate": 60.0, "games": 400, "share": 3.0}]
        calls = matchup_calls(rows)
        self.assertEqual([r["name"] for r in calls["losses"]], ["less often, a lot", "often, a little"])
        self.assertEqual([r["name"] for r in calls["wins"]], ["win"])
        # The deck page names the same decks in the same order.
        raw = [{"opponent": n, "wins": w, "losses": 1000 - w, "ties": 0, "games": 1000}
               for n, w in (("A", 460), ("B", 380), ("C", 600), ("D", 560))]
        sig = build_signals(raw, {"Me"}, {"A": 10.0, "B": 6.0, "C": 3.0, "D": 4.0})
        self.assertEqual([r["opponent"] for r in sig["unfavorable"]], ["B", "A"])
        self.assertEqual(headline_matchups(sig), "Beats C and D, struggles against B and A.")

    def test_build_sparse_none_and_precedence(self):
        from .deck_signals import headline_build
        self.assertIsNone(headline_build({"total_lists": 10, "baseline_card_count": 30, "flex_slots": 30}, []))
        summ = {"total_lists": 40, "baseline_card_count": 30, "flex_slots": 30}
        self.assertEqual(headline_build(summ, []), "Run these 30 cards, then spend 30 slots.")
        known = headline_build(summ, [{"card_name": "Boss", "delta_wr": 2.0, "clear": True}])
        self.assertEqual(known, "Run these 30 cards; the slot that matters most is Boss.")

    def test_version_sparse_none(self):
        from .deck_signals import headline_version
        self.assertIsNone(headline_version([]))
        self.assertIsNone(headline_version(None))
        self.assertIsNone(headline_version([{"card_name": "X", "delta_wr": 3, "clear": True, "with_players": 5, "without_players": 40}]))
        self.assertIn("with 2 or more", headline_version([{"card_name": "X", "delta_wr": 3, "clear": True, "with_players": 50,
                                                           "without_players": 40, "split_kind": "B",
                                                           "with_wr": 55.0, "without_wr": 52.0}]))
        self.assertIn("No version is clearly better", headline_version([{"card_name": "X", "delta_wr": 9.0}]))

    def test_lists_sparse_none(self):
        from .deck_signals import headline_lists
        self.assertIsNone(headline_lists([{}, {}], {}))
        self.assertEqual(headline_lists([{}] * 8, {}), "8 Day 2 lists that differ by five cards or more.")
        self.assertEqual(headline_lists([], {"gained": [{"card_name": "A"}], "lost": [{"card_name": "B"}]}),
                         "Day 2 players added A and cut B.")


if __name__ == "__main__":
    unittest.main()
