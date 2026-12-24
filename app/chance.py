"""One rule for "this beats chance", shared by every claim on the pages.

A claim is made only when the effect is large against its standard error (SE),
and large enough to matter. Two kinds of bar:

  SHOWN_AT   3 standard errors. One fixed claim: chance alone does it 1 time in 370.
  bar_for(n) the bar when n candidates were tried and the best ones are shown
             (Bonferroni): one false claim in 20 whole pages, not in 20 candidates.

Players, not games, are the independent draws: one player's games share one
pilot and one list. `rate_gap` therefore measures the spread between players and
never goes under the plain spread of the games.
"""
import math
from statistics import NormalDist
from typing import Iterable, Optional

SHOWN_AT = 3.0
FALSE_CLAIMS = 0.05


def beats_chance(effect: Optional[float], se: Optional[float], bar: float = SHOWN_AT,
                 minimum: float = 0.0) -> bool:
    """True when the effect passes both bars. No standard error, no claim."""
    if effect is None or not se or se <= 0:
        return False
    return abs(effect) >= minimum and abs(effect) >= bar * se


def bar_for(tests: int, players: Optional[int] = None,
            false_claims: float = FALSE_CLAIMS) -> float:
    """Standard errors asked for when `tests` candidates were tried (two sided).

    With `players` the bar follows Student's t: a standard error taken from a
    few dozen players is itself uncertain, so a small deck needs a bit more."""
    z = NormalDist().inv_cdf(1 - false_claims / (2 * max(1, int(tests))))
    return z if players is None else z + (z ** 3 + z) / (4 * max(1, players - 2))


def share_gap(a: int, a_total: int, b: int, b_total: int) -> tuple:
    """(gap, SE) in points between two shares of players, a minus b.

    The SE assumes there is no real gap, so a deck absent on one side works."""
    if not a_total or not b_total:
        return None, None
    p = (a + b) / (a_total + b_total)
    se = math.sqrt(p * (1 - p) * (1 / a_total + 1 / b_total)) * 100
    return (a / a_total - b / b_total) * 100, se


def rate_gap(a: Iterable, b: Iterable) -> tuple:
    """(gap, SE) in points between two win rates, a minus b.

    a, b: one (wins, losses, ties) per player."""
    a, b = list(a), list(b)
    w, l, t = (sum(r[i] for r in a) + sum(r[i] for r in b) for i in range(3))
    n = w + l + t
    if not n:
        return None, None
    p = (w + 0.5 * t) / n
    # One game's spread. The added win and loss keep it above zero in a sweep.
    game = ((w + 1) * (1 - p) ** 2 + (l + 1) * p ** 2 + t * (0.5 - p) ** 2) / (n + 2)

    def side(rows):
        games = sum(sum(r) for r in rows)
        if not games:
            return None, None
        off = [r[0] + 0.5 * r[2] - p * sum(r) for r in rows]
        return (p + sum(off) / games,
                max(sum(x * x for x in off) / games ** 2, game / games))
    rate_a, var_a = side(a)
    rate_b, var_b = side(b)
    if rate_a is None or rate_b is None:
        return None, None
    return (rate_a - rate_b) * 100, math.sqrt(var_a + var_b) * 100


def chance_of_at_least(hits: int, draws: int, p: float) -> float:
    """How often chance alone gives `hits` or more in `draws` (binomial)."""
    if hits <= 0:
        return 1.0
    if p <= 0 or hits > draws:
        return 0.0
    if p >= 1:
        return 1.0

    def exactly(k):
        return math.exp(math.lgamma(draws + 1) - math.lgamma(k + 1)
                        - math.lgamma(draws - k + 1)
                        + k * math.log(p) + (draws - k) * math.log1p(-p))
    if hits > draws * p:  # sum the short tail, which keeps small answers exact
        total, k = 0.0, hits
        while k <= draws:
            step = exactly(k)
            total += step
            if step < total * 1e-12:
                break
            k += 1
        return min(1.0, total)
    return max(0.0, 1.0 - sum(exactly(k) for k in range(hits)))


def cut_verdict(hits: int, places: int, share: float, decks: int) -> str:
    """"more", "fewer" or "": a deck's places in a cut against its share of the field.

    One answer for the list of decks and for the page of one deck: `decks` is
    how many made the cut, and each of them was looked at.
    """
    if not places or not share:
        return ""
    if hits > places * share and more_than_its_share(hits, places, share, decks):
        return "more"
    if hits < places * share and more_than_its_share(places - hits, places, 1 - share, decks):
        return "fewer"
    return ""


def more_than_its_share(hits: int, draws: int, p: float, tests: int,
                        false_claims: float = FALSE_CLAIMS) -> bool:
    """True when `hits` in `draws` beats chance `p`, with `tests` candidates tried."""
    return chance_of_at_least(hits, draws, p) <= false_claims / max(1, tests)
