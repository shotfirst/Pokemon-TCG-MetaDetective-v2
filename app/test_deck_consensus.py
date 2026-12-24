"""Offline coverage of shared quantities, scopes, and Day Two saved-list eligibility."""
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from . import analytics, config, db
from .deck_consensus import build_consensus


def card(player, name, quantity, set_code="TEST", number="1", kind="Pokemon"):
    return {
        "player_id": player, "card_name": name, "quantity": quantity,
        "card_type": kind, "set_code": set_code, "card_number": number,
    }


def complete_list(player, cards):
    total = sum(row["quantity"] for row in cards)
    return cards + ([card(player, "Basic Energy", 60 - total, kind="Energy")]
                    if total < 60 else [])


class ConsensusQuantityTests(unittest.TestCase):
    def test_four_of_five_lists_meets_exact_80_percent(self):
        rows = []
        for player in range(5):
            rows += complete_list(player, [card(player, "Shared", 2)] if player < 4 else [])
        result = build_consensus(rows)
        shared = next(row for row in result["baseline"] if row["card_name"] == "Shared")
        self.assertEqual((shared["quantity"], shared["frequency"]), (2, 80.0))
        self.assertEqual(result["summary"]["total_lists"], 5)
        self.assertEqual(result["summary"]["agreement_threshold"], 80)

    def test_three_of_four_lists_is_below_threshold(self):
        rows = []
        for player in range(4):
            rows += complete_list(player, [card(player, "Shared", 2)] if player < 3 else [])
        result = build_consensus(rows)
        self.assertNotIn("Shared", [row["card_name"] for row in result["baseline"]])

    def test_qty_uses_agreement_not_average_among_players_using_card(self):
        rows = []
        for player, qty in enumerate([3, 3, 3, 4]):
            rows += complete_list(player, [card(player, "Shared", qty)])
        result = build_consensus(rows)
        shared = next(row for row in result["baseline"] if row["card_name"] == "Shared")
        extra = next(row for row in result["variations"] if row["card_name"] == "Shared")
        self.assertEqual(shared["quantity"], 3)
        self.assertEqual(extra["variation_frequency"], 25.0)
        self.assertEqual(extra["quantity_options"], [
            {"quantity": 3, "lists": 3, "frequency": 75.0},
            {"quantity": 4, "lists": 1, "frequency": 25.0},
        ])

    def test_absence_counts_as_zero_and_rare_cards_stay_in_variations(self):
        rows = []
        for player in range(4):
            rows += complete_list(player, [card(player, "Optional", 4)] if player < 2 else [])
        result = build_consensus(rows)
        self.assertNotIn("Optional", [row["card_name"] for row in result["baseline"]])
        optional = next(row for row in result["variations"] if row["card_name"] == "Optional")
        self.assertEqual((optional["baseline_quantity"], optional["frequency"]), (0, 50.0))

    def test_rounded_frequency_cannot_promote_below_threshold(self):
        rows = []
        for player in range(4000):
            rows += complete_list(player, [card(player, "Below", 1)] if player < 3199 else [])
        result = build_consensus(rows)
        self.assertNotIn("Below", [row["card_name"] for row in result["baseline"]])
        self.assertEqual(next(row for row in result["variations"]
                              if row["card_name"] == "Below")["frequency"], 80.0)

    def test_incomplete_or_invalid_lists_do_not_change_denominator(self):
        rows = complete_list(1, [card(1, "Shared", 4)])
        rows += [card(2, "Partial", 59), card(3, "Invalid", -1), card(3, "Other", 61)]
        result = build_consensus(rows)
        self.assertEqual(result["summary"]["total_lists"], 1)
        self.assertEqual(result["summary"]["excluded_incomplete_lists"], 2)
        self.assertTrue(all(row["frequency"] == 100 for row in result["baseline"]))
        self.assertEqual(result["summary"]["baseline_card_count"], 60)

    def test_split_printings_count_one_player_and_preserve_display_identity(self):
        rows = []
        for player in range(4):
            rows += complete_list(player, [
                card(player, "Shared", 2, "A", "10"),
                card(player, "Shared", 1, "B", "20"),
            ])
        shared = next(row for row in build_consensus(rows)["baseline"]
                      if row["card_name"] == "Shared")
        self.assertEqual((shared["quantity"], shared["list_count"]), (3, 4))
        self.assertEqual((shared["set_code"], shared["card_number"]), ("A", "10"))

    def test_empty_and_no_agreement_are_distinct(self):
        self.assertEqual(build_consensus([])["summary"]["total_lists"], 0)
        result = build_consensus([card(1, "One", 60), card(2, "Two", 60)])
        self.assertEqual(result["baseline"], [])
        self.assertEqual(result["summary"]["total_lists"], 2)
        self.assertEqual(result["summary"]["flex_slots"], 60)

    def test_overlapping_shared_choices_are_flagged_not_arbitrarily_truncated(self):
        rows = [card(player, f"Card {index}", 1)
                for player in range(5) for index in range(75)
                if index // 15 != player]
        result = build_consensus(rows)
        self.assertEqual(result["summary"]["baseline_card_count"], 75)
        self.assertEqual(result["summary"]["baseline_overflow"], 15)
        self.assertEqual(result["summary"]["flex_slots"], 0)


class DeckSelectionScopeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.close_connection()
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(config, "DATABASE_PATH", str(Path(self.tmp.name) / "db.sqlite")))
        self.stack.enter_context(patch("app.postgres_backend.backend_name", return_value="sqlite"))
        self.stack.enter_context(patch.object(analytics, "_archetypes_for_label", return_value=["Deck"]))
        self.stack.enter_context(patch.object(analytics, "player_headline_cards", return_value={}))
        self.stack.enter_context(patch.object(
            analytics._card_image, "resolve_hints_parallel",
            side_effect=lambda hints, **kwargs: [None] * len(hints),
        ))
        self.addCleanup(self.close_connection)
        db.init_db()
        analytics.invalidate_analytics_cache()  # deck calls are cached per process
        with db.db_cursor(commit=True) as cur:
            cur.execute("UPDATE tournaments SET is_meta_current=0")
        self.current = self.event("Current", True, "2026-10-20")
        self.history = self.event("History", False, "2026-09-20")

    @staticmethod
    def close_connection():
        conn = getattr(db._threadlocal, "conn", None)
        if conn is not None:
            conn.close()
            del db._threadlocal.conn

    def event(self, name, current, date):
        with db.db_cursor(commit=True) as cur:
            cur.execute(
                "INSERT INTO tournaments(url,name,date,scrape_status,is_meta_current) "
                "VALUES(?,?,?,'ok',?)", (f"https://example.test/{name}", name, date, int(current)),
            )
            return cur.lastrowid

    def player(self, name, rank, day2=1, qty=60, division="masters", event=None):
        with db.db_cursor(commit=True) as cur:
            cur.execute(
                "INSERT INTO players(tournament_id,name,division,deck_archetype,final_standing,day2_flag) "
                "VALUES(?,?,?,'Deck',?,?)", (event or self.current, name, division, rank, day2),
            )
            player_id = cur.lastrowid
            if qty:
                cur.execute(
                    "INSERT INTO decklists(player_id,card_name,quantity,card_type,set_code,card_number) "
                    "VALUES(?, ?, ?, 'Energy', 'TEST', '1')", (player_id, name + " Energy", qty),
                )
            return player_id

    def test_selector_excludes_day_one_missing_and_incomplete_lists(self):
        self.player("Day One winner", 1, day2=0)
        self.player("Missing", 2, qty=0)
        self.player("Partial", 3, qty=59)
        second = self.player("Second", 5)
        first = self.player("First", 4)
        self.assertEqual([row["id"] for row in analytics.players_for_archetype("Deck")], [first, second])

    def test_consensus_includes_day_one_but_selector_does_not(self):
        self.player("Day One", 1, day2=0)
        self.player("Day Two", 2)
        profile = analytics.consensus_profile("Deck")
        self.assertEqual(profile["summary"]["total_lists"], 2)
        self.assertEqual(len(analytics.players_for_archetype("Deck")), 1)

    def test_division_and_explicit_history_scopes_apply_to_both_populations(self):
        masters = self.player("Current Master", 2)
        self.player("Current Senior", 1, division="seniors")
        historic = self.player("Historical Master", 1, event=self.history)
        self.assertEqual([row["id"] for row in analytics.players_for_archetype(
            "Deck", division="masters")], [masters])
        self.assertEqual([row["id"] for row in analytics.players_for_archetype(
            "Deck", division="masters", tournament_ids=[self.history])], [historic])
        self.assertEqual(analytics.consensus_profile(
            "Deck", division="masters", tournament_ids=[self.history])["summary"]["total_lists"], 1)
        self.assertEqual(analytics.players_for_archetype("Deck", tournament_ids=[]), [])
        self.assertEqual(analytics.consensus_profile("Deck", tournament_ids=[])["summary"]["total_lists"], 0)

    def test_selector_ties_are_deterministic_and_unranked_are_last(self):
        unranked = self.player("No Rank", None)
        older = self.player("Older", 1, event=self.history)
        newer = self.player("Newer", 1)
        result = analytics.players_for_archetype("Deck", tournament_ids=[self.current, self.history])
        self.assertEqual([row["id"] for row in result], [newer, older, unranked])

    def test_export_uses_exact_day_two_list_and_never_invents_consensus_deck(self):
        from .app import app
        self.player("Day One", 1, day2=0)
        with app.test_client() as client:
            response = client.get("/api/decks/Deck/export?division=masters")
            self.assertEqual(response.status_code, 404)
            self.assertIn("Day Two", response.json["error"])
            winner = self.player("Day Two", 2)
            analytics.invalidate_analytics_cache()
            response = client.get("/api/decks/Deck/export?division=masters")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json["data"]["source_player"]["id"], winner)
            self.assertIn("60 Day Two Energy TEST 1", response.json["data"]["text"])


if __name__ == "__main__":
    unittest.main()
