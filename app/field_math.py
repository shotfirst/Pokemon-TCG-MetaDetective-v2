"""Field arithmetic shared by the dashboard and the deck page. Pure functions."""
from __future__ import annotations

from decimal import Decimal, ROUND_HALF_UP
from typing import Iterable, Mapping, Optional

# Labels that are not a deck a player can prepare for.
UNNAMED_DECKS = frozenset({"", "unknown", "other", "n/a"})


def round1(value: float, digits: int = 1) -> float:
    """A rate or share as it is printed. Every page rounds here or with ui.one()
    in main.js, and the two agree: a half goes up. round() sends 53.25 to 53.2,
    a browser prints 53.3. The first round() only removes the dust of a division."""
    exact = Decimal(round(value, 6))
    return float(exact.quantize(Decimal(1).scaleb(-digits), rounding=ROUND_HALF_UP))


def rate1(wins: int, losses: int, ties: int) -> Optional[float]:
    """Win rate with one decimal, rounded once, from the games; None without any."""
    games = wins + losses + ties
    return round1((wins + 0.5 * ties) * 100 / games) if games else None


def is_unnamed(name: Optional[str]) -> bool:
    return (name or "").strip().lower() in UNNAMED_DECKS


def field_floor(deck_games: int) -> int:
    """Fewest games against one opponent before that result counts."""
    return min(100, max(30, round((deck_games or 0) * 0.01)))


def field_rate(shares: Mapping[str, float], rates: Mapping[str, dict],
               mirror: Iterable[str], floor: int) -> tuple[Optional[float], float]:
    """Win rate weighted by what the deck will face, and the share it covers.

    shares: {opponent: percent of the field}.
    rates: {opponent: {"rate": percent, "games": n}}.
    mirror: opponent names that are the deck itself; they count as 50.
    floor: fewest games against an opponent before its rate is used.

    Returns (rate, coverage), both unrounded, coverage in percent. The rate is
    None, with coverage 0, when no opponent other than the mirror qualifies.
    """
    mirror = set(mirror)
    total = covered = 0.0
    opponents = 0
    for name, share in shares.items():
        share = float(share or 0)
        if share <= 0 or is_unnamed(name):
            continue
        if name in mirror:
            rate = 50.0
        else:
            row = rates.get(name)
            if (not row or row.get("rate") is None
                    or (row.get("games") or 0) < max(1, floor)):
                continue
            rate = float(row["rate"])
            opponents += 1
        total += share * rate
        covered += share
    if not opponents:
        return None, 0.0
    return total / covered, covered
