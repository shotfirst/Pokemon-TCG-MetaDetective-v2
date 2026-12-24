"""Shared deck quantities, counted once per complete submitted player list."""
from collections import Counter, defaultdict

# Whole-copy agreement needed for a card to be part of the shared baseline.
AGREEMENT_THRESHOLD = 80


def is_complete_list(cards) -> bool:
    quantities = [card["quantity"] for card in cards]
    return (all(isinstance(qty, int) and qty > 0 for qty in quantities)
            and sum(quantities) == 60)


def complete_lists(rows) -> dict:
    """Group rows by player and keep only complete 60-card lists."""
    by_player = defaultdict(list)
    for row in rows:
        by_player[row["player_id"]].append(row)
    complete = {}
    for player_id, cards in by_player.items():
        quantities = [card["quantity"] for card in cards]
        if (all(isinstance(qty, int) and qty > 0 for qty in quantities)
                and sum(quantities) == 60):
            complete[player_id] = cards
    return complete


class ConsensusBuilder:
    """Accumulate card-count totals one player list at a time.

    Memory stays proportional to the number of distinct cards, not to the
    number of decklist rows, so a very popular deck costs the same as a rare one.
    """

    def __init__(self):
        self.by_card = {}
        self.total_lists = 0
        self.players_seen = 0

    def add(self, cards) -> bool:
        """Count one player's rows. Returns True if the list was complete."""
        return self.add_tally(self.tally(cards))

    @staticmethod
    def tally(cards):
        """(copies per card, printing vote per card), or None if incomplete.

        Split from `add` so one read of a list can feed several builders.
        """
        if not is_complete_list(cards):
            return None
        quantities = {}
        printings = defaultdict(Counter)
        for card in cards:
            key = (card["card_name"], card["card_type"] or "Other")
            quantities[key] = quantities.get(key, 0) + card["quantity"]
            if card["set_code"]:
                printings[key][(card["set_code"], card["card_number"] or "")] += card["quantity"]
        # One printing vote per player/card, even with split printings.
        return quantities, {
            key: min(votes, key=lambda item: (-votes[item], item))
            for key, votes in printings.items()}

    def add_tally(self, tally) -> bool:
        self.players_seen += 1
        if tally is None:
            return False
        self.total_lists += 1
        quantities, printings = tally
        for key, qty in quantities.items():
            entry = self.by_card.get(key)
            if entry is None:
                entry = self.by_card[key] = {
                    "card_name": key[0], "card_type": key[1],
                    "distribution": Counter(), "printings": Counter(),
                }
            entry["distribution"][qty] += 1
        for key, printing in printings.items():
            self.by_card[key]["printings"][printing] += 1
        return True

    def result(self) -> dict:
        total_lists = self.total_lists
        baseline = []
        variations = []
        for entry in self.by_card.values():
            distribution = entry["distribution"]
            present = sum(distribution.values())
            shared = max(
                (qty for qty in distribution
                 if sum(count for value, count in distribution.items() if value >= qty) * 100
                 >= total_lists * AGREEMENT_THRESHOLD),
                default=0,
            )
            votes = entry["printings"]
            printing = min(votes, key=lambda item: (-votes[item], item)) if votes else (None, None)
            common = {
                "card_name": entry["card_name"],
                "card_type": entry["card_type"],
                "set_code": printing[0], "card_number": printing[1] or None,
                "frequency": round(present * 100 / total_lists, 1),
                "list_count": present, "total_lists": total_lists,
            }
            if shared:
                baseline.append({
                    **common, "quantity": shared, "avg_copies": shared,
                    "quantity_agreement": round(
                        sum(count for qty, count in distribution.items() if qty >= shared)
                        * 100 / total_lists, 1,
                    ),
                })
            if max(distribution) > shared:
                variations.append({
                    **common, "baseline_quantity": shared,
                    "max_quantity": max(distribution),
                    "variation_frequency": round(
                        sum(count for qty, count in distribution.items() if qty > shared)
                        * 100 / total_lists, 1,
                    ),
                    "quantity_options": [
                        {"quantity": qty, "lists": distribution[qty],
                         "frequency": round(distribution[qty] * 100 / total_lists, 1)}
                        for qty in sorted(distribution)
                    ],
                })
        type_order = {"Pokemon": 0, "Trainer": 1, "Energy": 2, "Other": 3}
        baseline.sort(key=lambda card: (
            type_order.get(card["card_type"], 9), -card["frequency"], card["card_name"],
        ))
        variations.sort(key=lambda card: (-card["variation_frequency"], card["card_name"]))
        total = sum(card["quantity"] for card in baseline)
        return {
            "baseline": baseline, "variations": variations,
            "summary": {
                "total_lists": total_lists,
                "excluded_incomplete_lists": self.players_seen - total_lists,
                "agreement_threshold": AGREEMENT_THRESHOLD,
                "baseline_card_count": total,
                "flex_slots": max(0, 60 - total),
                "baseline_overflow": max(0, total - 60),
            },
        }


def build_consensus(rows) -> dict:
    """Find each card's highest copy count supported by at least 80% of lists.

    Missing cards count as zero copies. Different printings with the same
    existing card name/type identity count together within a player's list.
    Takes any row iterable; callers with many rows should feed
    ConsensusBuilder one player at a time instead.
    """
    by_player = defaultdict(list)
    for row in rows:
        by_player[row["player_id"]].append(row)
    builder = ConsensusBuilder()
    for cards in by_player.values():
        builder.add(cards)
    return builder.result()
