"""Pure deck-page signal logic: matchup buckets, verdict tiers, featured lists.

Everything here takes plain data and returns plain data so it can be tested
without a database.
"""
import math
from collections import Counter

from .chance import beats_chance, share_gap
from .field_math import field_rate

FAVORABLE_AT = 53.0
UNFAVORABLE_AT = 47.0
THIN_GAMES = 100
EXCLUDED_OPPONENTS = {"unknown", "other", ""}
FEATURED_MIN_DISTANCE = 5
FEATURED_PER_TOURNAMENT = 2
FEATURED_MAX = 8
FEATURED_QUOTAS = {"masters": 4, "seniors": 2, "juniors": 2}
HEADLINE_MAX = 64
HEADLINE_MIN_LISTS = 30
HEADLINE_MIN_DELTA = 1.5
DAY2_MIN_LISTS = 20
DAY2_MIN_DELTA = 10.0
DAY2_MAX_ROWS = 5


def exact_rate(wins: int, losses: int, ties: int) -> float:
    games = wins + losses + ties
    return (wins + 0.5 * ties) * 100 / games if games else 0.0


def matchup_floor(deck_games: int) -> int:
    """Minimum games against one opponent before it can drive a signal.

    1% of the deck's games, held between 30 and THIN_GAMES: a popular deck must
    not hide an opponent it met 200 times. Decks under 300 games use 15.
    """
    if deck_games < 300:
        return 15
    return min(THIN_GAMES, max(30, round(deck_games * 0.01)))


def named_shares(shares) -> dict:
    """Shares of named decks only, rescaled so they add up to 100.

    Unknown lists say nothing about what a deck will face, so they are left
    out here whichever base the caller's shares use.
    """
    named = {n: float(v or 0) for n, v in shares.items()
             if (n or "").strip().lower() not in EXCLUDED_OPPONENTS and (v or 0) > 0}
    total = sum(named.values())
    return {n: v * 100.0 / total for n, v in named.items()} if total else {}


def family_rates(rows, family_of) -> dict:
    """{family: {rate, games, wins, losses, ties}} from version rows.

    W-L-T are added by family first and the rate is taken once, so a version
    with 10 games never weighs as much as one with 1,000.
    """
    sums = {}
    for r in rows:
        f = sums.setdefault(family_of(r["opponent"]), [0, 0, 0])
        f[0] += r["wins"]
        f[1] += r["losses"]
        f[2] += r["ties"]
    return {name: {"rate": exact_rate(w, l, t), "games": w + l + t,
                   "wins": w, "losses": l, "ties": t}
            for name, (w, l, t) in sums.items()}


FIELD_MIN_OPPONENTS = 3


def deck_field_rate(shares, rates, mirror, floor):
    """(rate or None, coverage percent): field_rate over the named field.

    None when fewer than FIELD_MIN_OPPONENTS decks count: a rate built on the
    mirror and one matchup says nothing about the field.
    """
    shares = named_shares(shares)
    rate, coverage = field_rate(shares, rates, mirror, floor)
    counted = sum(1 for n in shares if n in mirror
                  or (n in rates and rates[n]["games"] >= floor))
    return (rate if counted >= FIELD_MIN_OPPONENTS else None), coverage


DEFAULT_ROUNDS = {1: 9, 2: 6}
# These keep the published format whatever the data says.
FIXED_ROUNDS_DIVISIONS = ("masters", "all")
ROUNDS_MIN_SHARE = 0.10


def rounds_from_records(records):
    """{1: day 1 rounds, 2: day 2 rounds}, or None when nothing can be measured.

    records: (event, day2_flag, rounds played, players). An event counts once
    it has Day 2 players, so an unfinished event never shortens Day 1.
    Day 1 is the longest record that 10% of the players who missed Day 2
    reached (the rest dropped); Day 2 is the usual full record minus Day 1.
    The answer for a division is the commonest one across its events.
    """
    events = {}
    for event, day2, played, players in records:
        if played and played > 0 and players:
            days = events.setdefault(event, {0: Counter(), 1: Counter()})
            days[1 if day2 else 0][int(played)] += players
    day1, day2 = Counter(), Counter()
    for days in events.values():
        missed, made = days[0], days[1]
        if not missed or not made:
            continue
        need = sum(missed.values()) * ROUNDS_MIN_SHARE
        first = max((n for n, c in missed.items() if c >= need),
                    default=max(missed, key=missed.get))
        second = max(made, key=lambda n: (made[n], n)) - first
        day1[first] += 1
        if second > 0:
            day2[second] += 1
    if not day1:
        return None

    def usual(votes, fallback):
        return max(votes, key=lambda n: (votes[n], n)) if votes else fallback
    return {1: usual(day1, DEFAULT_ROUNDS[1]), 2: usual(day2, DEFAULT_ROUNDS[2])}


def bucket_for(rate: float) -> str:
    """Bucket from the exact (unrounded) rate."""
    if rate >= FAVORABLE_AT:
        return "favorable"
    if rate <= UNFAVORABLE_AT:
        return "unfavorable"
    return "even"


def matchup_cost(rate, share) -> float:
    """What a matchup does to a deck's results: how often it comes up times how
    far from 50% it is. Below zero it costs wins, above zero it gives them."""
    return round(float(share or 0) * (float(rate) - 50.0), 4)


def clear_call(rate, games) -> bool:
    """True when a matchup may be named: 100 games or more, a win or a loss by
    the buckets, and a likely range (95%) that stays on that side of 50."""
    if games < THIN_GAMES or bucket_for(rate) == "even":
        return False
    p = rate / 100.0
    return abs(rate - 50.0) > 1.96 * math.sqrt(p * (1 - p) / games) * 100


def matchup_calls(rows, keep=3) -> dict:
    """{losses, wins}: the matchups that cost a deck most, and give it most.

    The one rule for every sentence that names a deck's matchups: the board, the
    lines under its rows, the phone list and the deck page's headline.
    rows: dicts with rate (exact), games and share; they come back as they are."""
    def side(want, sign):
        got = [r for r in rows if bucket_for(r["rate"]) == want and clear_call(r["rate"], r["games"])]
        got.sort(key=lambda r: (sign * matchup_cost(r["rate"], r["share"]), -r["games"]))
        return got[:keep]
    return {"losses": side("unfavorable", 1), "wins": side("favorable", -1)}


def expected_faces(share, rounds) -> float:
    """Rounds you should spend on a deck with this share of the named field.

    The one rule behind the round bar, the matchup rows and round by round.
    Four places: the page rounds once, so 0.547 never turns into 0.6.
    """
    return round(rounds * float(share or 0) / 100.0, 4)


def build_signals(matchups, mirror_names, shares, rounds=None) -> dict:
    """Turn raw matchup rows into the signals block (handoff 4.4).

    With `rounds` each row also says how many of them to expect against it
    (`expected_faces`, from named lists only) and whether it is the deck itself.

    matchups: rows with opponent, wins, losses, ties, games.
    mirror_names: opponent labels that are the deck itself.
    shares: opponent label -> field share percent (may be missing).
    """
    mirror = set(mirror_names)
    named = named_shares(shares) if rounds else {}
    rows = [dict(m) for m in matchups]
    deck_games = sum(m["games"] for m in rows)
    floor = matchup_floor(deck_games)
    out_rows = []
    for m in rows:
        games = m["games"]
        rate = exact_rate(m["wins"], m["losses"], m["ties"])
        name = m["opponent"]
        label = (name or "").strip().lower()
        excluded = name in mirror or label in EXCLUDED_OPPONENTS or games == 0
        eligible = games >= floor
        share = shares.get(name)
        share_source = "field"
        if share is None:
            share = games * 100 / deck_games if deck_games else 0.0
            share_source = "games"
        row = {
            "opponent": name,
            "win_rate": round(rate, 1),
            "wins": m["wins"], "losses": m["losses"], "ties": m["ties"],
            "games": games,
            "opp_share": round(share, 1),
            "rounds_of_9": round(share * 9 / 100, 1),
            "thin": games < THIN_GAMES,
            "bucket": bucket_for(rate) if eligible else "below_floor",
            "eligible": eligible,
            "_excluded": excluded,
            "clear": eligible and not excluded and clear_call(rate, games),
            "_share": share,
            "_cost": matchup_cost(rate, share),
        }
        if share_source == "games":
            row["share_source"] = "games"
        if rounds:
            row["expected_faces"] = expected_faces(named.get(name), rounds)
            row["mirror"] = name in mirror
        out_rows.append(row)

    usable = [r for r in out_rows if r["eligible"] and not r["_excluded"]]
    # What costs or gives the most wins first (matchup_cost), as on the board.
    favorable = sorted([r for r in usable if r["bucket"] == "favorable"],
                       key=lambda r: (-r["_cost"], -r["win_rate"], -r["games"], r["opponent"]))
    unfavorable = sorted([r for r in usable if r["bucket"] == "unfavorable"],
                         key=lambda r: (r["_cost"], r["win_rate"], -r["games"], r["opponent"]))
    even_count = sum(1 for r in usable if r["bucket"] == "even")
    thin_count = sum(1 for r in usable if r["thin"])
    mirror_games = sum(r["games"] for r in out_rows if r["opponent"] in mirror)
    unknown_games = sum(
        r["games"] for r in out_rows
        if r["opponent"] not in mirror
        and (r["opponent"] or "").strip().lower() in EXCLUDED_OPPONENTS)
    out_rows.sort(key=lambda r: (-r["games"], r["opponent"]))

    def clean(r):
        return {k: v for k, v in r.items() if not k.startswith("_")}

    return {
        "floor_games": floor,
        "deck_games": deck_games,
        "favorable": [clean(r) for r in favorable],
        "unfavorable": [clean(r) for r in unfavorable],
        "even_count": even_count,
        "thin_count": thin_count,
        "below_floor_count": sum(1 for r in out_rows if not r["eligible"]),
        # Both seats of a mirror round are counted, so halve to get rounds.
        "mirror_games": mirror_games // 2,
        "unknown_games": unknown_games,
        "all": [clean(r) for r in out_rows],
    }


def family_signals(rates, mirror, shares, rounds, names=None) -> dict:
    """The signals block with one row per deck family.

    rates: family -> {wins, losses, ties, games} (see family_rates).
    shares: family -> field share percent. names: family -> name to print.

    Same families, shares, floor and buckets as round_projection, so the rows
    add up to the round bar. A mirror row counts each game once and has no
    wins or losses: every mirror game is one of each.
    """
    rows = [{"opponent": f, "wins": r["wins"], "losses": r["losses"],
             "ties": r["ties"], "games": r["games"]} for f, r in rates.items()]
    out = build_signals(rows, mirror, shares, rounds)
    names = names or {}
    for r in out["all"] + out["favorable"] + out["unfavorable"]:
        r["display_name"] = names.get(r["opponent"], r["opponent"])
        if r["mirror"]:
            r.update({"games": r["games"] // 2, "ties": r["ties"] // 2,
                      "wins": None, "losses": None, "win_rate": 50.0, "bucket": "even"})
    out["rounds"] = rounds
    return out


def field_weighted(signals):
    """(rate, weighted) using eligible opponents; falls back to None."""
    rows = [r for r in signals["all"] if r["eligible"] and r["opp_share"]]
    if len(rows) < 3:
        return None
    weight = sum(r["opp_share"] for r in rows)
    if not weight:
        return None
    return sum(r["win_rate"] * r["opp_share"] for r in rows) / weight


def tier_for(usage_share, field_rate, player_count, cut_index=None, cut_slots=0):
    cut_known = cut_slots >= 30
    base_tier1 = (field_rate is not None and usage_share >= 5.0
                  and field_rate >= 50.0)
    if base_tier1 and cut_known and (cut_index is None or cut_index < 1.0):
        base_tier1 = False
    cut_tier1 = (cut_known and cut_index is not None and cut_index >= 1.50
                 and usage_share >= 2.0)
    if base_tier1 or cut_tier1:
        return 1, "Tier 1"
    if usage_share >= 5.0 or (
            field_rate is not None and usage_share >= 2.0 and field_rate >= 48.0):
        return 2, "Tier 2"
    if player_count >= 30:
        return 3, "Tier 3"
    return 0, "Not enough data"


TREND_MIN_PTS = 1.0


def trend_direction(recent, recent_total, earlier, earlier_total) -> str:
    """"up", "down" or "flat" for a share of players, newest events against earlier.

    Two bars. 1 point: a smaller move does not change what anybody faces in nine
    rounds. 3 standard errors: a page holds some 60 decks, so at 2 errors chance
    alone would draw an arrow on three of them, at 3 on one page in six, and the
    first bar removes most of those. In Masters, with thousands of players, the
    point decides; for Juniors and small events the chance test does.
    """
    gap, se = share_gap(recent, recent_total, earlier, earlier_total)
    if gap is None:
        return "flat"
    shown = round(round(recent * 100.0 / recent_total, 2)
                  - round(earlier * 100.0 / earlier_total, 2), 1)
    if abs(shown) < TREND_MIN_PTS or not beats_chance(gap, se):
        return "flat"
    return "up" if gap > 0 else "down"


def list_counts(cards) -> Counter:
    """Copy counts keyed by card identity (Pokemon by printing, others by name)."""
    counts = Counter()
    for c in cards:
        if (c.get("card_type") or "").lower() == "pokemon":
            key = (c["card_name"], c.get("set_code") or "", c.get("card_number") or "")
        else:
            key = (c["card_name"],)
        counts[key] += c["quantity"]
    return counts


def list_distance(a: Counter, b: Counter) -> int:
    return sum(max(0, qty - b.get(key, 0)) for key, qty in a.items())


def _distance_ok(cand, chosen) -> bool:
    return not any(min(list_distance(cand["counts"], c["counts"]),
                       list_distance(c["counts"], cand["counts"])) < FEATURED_MIN_DISTANCE
                   for c in chosen)


def _greedy(ordered, chosen, per_event, limit, division=None):
    """Append up to `limit` more candidates to `chosen` by the distance rule."""
    taken = 0
    for cand in ordered:
        if taken >= limit:
            break
        if division is not None and cand.get("division") != division:
            continue
        if any(cand is c for c in chosen):
            continue
        key = (cand["tournament_id"], cand.get("division"))
        if per_event[key] >= FEATURED_PER_TOURNAMENT:
            continue
        if not _distance_ok(cand, chosen):
            continue
        chosen.append(cand)
        per_event[key] += 1
        taken += 1
    return taken


def select_featured(candidates, quotas=None, lead=None) -> list:
    """Pick finishers that differ from each other by >= 5 cards.

    candidates: dicts with place_pct, event_size, tournament_date, name,
    tournament_id, division, counts. Best finish first, at most two per
    tournament and division. With `quotas` ({division: n}) each division is
    filled in turn; a division that falls short is backfilled from Masters.
    Output order: Masters, Seniors, Juniors, each by place share. `lead` moves
    one division to the front, for picking and for output.
    """
    ordered = sorted(candidates, key=lambda c: c["name"])
    ordered.sort(key=lambda c: c.get("tournament_date") or "", reverse=True)
    ordered.sort(key=lambda c: -(c.get("event_size") or 0))
    ordered.sort(key=lambda c: c["place_pct"])
    chosen, per_event = [], Counter()
    if not quotas:
        _greedy(ordered, chosen, per_event, FEATURED_MAX)
        return chosen
    shortfall = 0
    divisions = sorted(("masters", "seniors", "juniors"), key=lambda d: d != lead)
    for div in divisions:
        quota = quotas.get(div, 0)
        got = _greedy(ordered, chosen, per_event, quota, division=div)
        if div != "masters":
            shortfall += quota - got
    if shortfall:
        _greedy(ordered, chosen, per_event, shortfall, division="masters")
    rank = {div: i for i, div in enumerate(divisions)}
    chosen.sort(key=lambda c: rank.get(c.get("division"), 9))  # stable: place order kept
    return chosen


def day2_delta(all_freq, day2_freq, day2_lists, all_lists) -> dict:
    """Cards whose inclusion rate moved by 10+ points among Day 2 lists.

    all_freq / day2_freq: (card_name, card_type) -> {frequency, set_code,
    card_number}. Frequencies are percentages from build_consensus.
    """
    if day2_lists < DAY2_MIN_LISTS:
        return {"day2_lists": day2_lists, "all_lists": all_lists,
                "gained": [], "lost": [], "reason": "too_few"}
    gained, lost = [], []
    for key in set(all_freq) | set(day2_freq):
        a = all_freq.get(key)
        d = day2_freq.get(key)
        a_f = a["frequency"] if a else 0.0
        d_f = d["frequency"] if d else 0.0
        delta = round(d_f - a_f, 1)
        src = d or a
        row = {"card_name": key[0], "set_code": src.get("set_code"),
               "card_number": src.get("card_number"),
               "day2_freq": d_f, "all_freq": a_f, "delta": delta}
        if delta >= DAY2_MIN_DELTA:
            gained.append(row)
        elif delta <= -DAY2_MIN_DELTA:
            lost.append(row)
    gained.sort(key=lambda r: (-r["delta"], r["card_name"]))
    lost.sort(key=lambda r: (r["delta"], r["card_name"]))
    return {"day2_lists": day2_lists, "all_lists": all_lists,
            "gained": gained[:DAY2_MAX_ROWS], "lost": lost[:DAY2_MAX_ROWS],
            "reason": None}


def baseline_diff(cards, baseline_qty, printings) -> dict:
    """Diff one list against the baseline in (name, type) identity.

    cards: list rows; baseline_qty: (name,type) -> qty;
    printings: (name,type) -> (set_code, card_number) for display.
    """
    own = Counter()
    shown = {}
    for c in cards:
        key = (c["card_name"], c.get("card_type") or "Other")
        own[key] += c["quantity"]
        shown.setdefault(key, (c.get("set_code"), c.get("card_number")))
    added, removed = [], []
    for key in set(own) | set(baseline_qty):
        delta = own.get(key, 0) - baseline_qty.get(key, 0)
        sc, num = shown.get(key) or printings.get(key) or (None, None)
        row = {"card_name": key[0], "set_code": sc, "card_number": num,
               "delta": abs(delta), "baseline_quantity": baseline_qty.get(key, 0)}
        if delta > 0:
            added.append(row)
        elif delta < 0:
            removed.append(row)
    added.sort(key=lambda r: (-r["delta"], r["card_name"]))
    removed.sort(key=lambda r: (-r["delta"], r["card_name"]))
    return {"added": added[:3], "removed": removed[:2],
            "distance_from_baseline": sum(r["delta"] for r in added)}


ROUND_ROWS_MAX = 12


def _se(rate: float, games: int) -> float:
    p = rate / 100.0
    return (p * (1 - p) / games) ** 0.5 * 100 if games else 0.0


def round_projection(opponents, rates, mirror_names, fw, floor, rounds) -> dict:
    """Expected wins over a fixed number of rounds against a field.

    opponents: [{"opponent", "share"}] family usage shares in percent.
    rates: family -> {"rate", "games"} from this deck's summed W-L-T.
    fw: the rate on the deck's tile, used when this field has no rate of its own.
    floor: matchup_floor(deck_games).

    Unknown lists are left out. Opponents under the floor are priced at this
    field's own rate, so expected wins = rounds x field_rate.
    """
    mirror = set(mirror_names)
    shares = named_shares({o["opponent"]: o["share"] for o in opponents})
    own, coverage = deck_field_rate(shares, rates, mirror, floor)
    fallback = own if own is not None else fw if fw is not None else 50.0
    items = []
    for name, share in shares.items():
        r = rates.get(name)
        is_mirror = name in mirror
        # Both seats of a mirror round are counted, so halve to get rounds.
        games = (int(r["games"]) // (2 if is_mirror else 1)) if r else 0
        eligible = not is_mirror and games >= floor and bool(r)
        rate = 50.0 if is_mirror else float(r["rate"]) if eligible else fallback
        items.append({"opponent": name, "share": share, "faces": rounds * share / 100.0,
                      "rate": rate, "games": games, "eligible": eligible,
                      "estimated": not is_mirror and not eligible, "mirror": is_mirror})

    def total(shift):
        if not items:
            return rounds * fallback / 100.0
        t = 0.0
        for i in items:
            rate = i["rate"]
            if i["eligible"]:
                rate = min(100.0, max(0.0, rate + shift * _se(rate, i["games"])))
            t += i["faces"] * rate / 100.0
        return t

    expected, low, high = total(0), total(-1), total(1)
    # low and high say how well the average itself is measured. One run of a
    # few rounds swings far more than that: see wins_spread.
    spread = wins_spread(expected, rounds)
    ranked = sorted(items, key=lambda i: (-i["faces"], i["opponent"]))
    shown, rest = ranked[:ROUND_ROWS_MAX], ranked[ROUND_ROWS_MAX:]
    rest_faces = sum(i["faces"] for i in rest) if items else float(rounds)
    rest_share = sum(i["share"] for i in rest) if items else 100.0
    rest_wr = (sum(i["faces"] * i["rate"] for i in rest) / rest_faces
               if items and rest_faces else fallback)
    return {
        "rounds": rounds,
        "expected_wins": round(expected, 1),
        "low": round(low, 1), "high": round(high, 1),
        **spread,
        "field_rate": round(fallback, 1),
        "coverage": round(coverage, 1),
        "rows": [{
            "opponent": i["opponent"], "share": round(i["share"], 1),
            "expected_faces": expected_faces(i["share"], rounds),
            "bucket": "even" if i["mirror"] else bucket_for(i["rate"]) if i["eligible"] else "below_floor",
            "win_rate": round(i["rate"], 1),
            "games": i["games"], "eligible": i["eligible"], "estimated": i["estimated"],
            "mirror": i["mirror"], "thin": i["games"] < THIN_GAMES,
        } for i in shown],
        "everyone_else": {
            "share": round(rest_share, 1),
            "expected_faces": round(rest_faces, 4),
            "win_rate": round(rest_wr, 1),
        },
        "floor_games": floor,
    }


# ---------- Headlines (Package I) ----------
def _clean_token(value) -> bool:
    text = (value or "").strip()
    return bool(text) and text.lower() not in ("unknown", "other")


def _fits(text, limit=HEADLINE_MAX):
    return text if text is not None and len(text) <= limit else None


def headline_matchups(signals):
    """One sentence naming the wins and struggles that weigh most, or None.

    Same rule as matchup_calls: only clear matchups are named, by cost."""
    if not signals:
        return None
    fav = [r.get("display_name") or r["opponent"] for r in signals.get("favorable") or [] if r.get("clear", True)]
    unf = [r.get("display_name") or r["opponent"] for r in signals.get("unfavorable") or [] if r.get("clear", True)]
    if not all(_clean_token(n) for n in fav[:2] + unf[:2]):
        return None
    if len(fav) >= 2 and len(unf) >= 2:
        two = f"Beats {fav[0]} and {fav[1]}, struggles against {unf[0]} and {unf[1]}."
        one = f"Beats {fav[0]}, struggles against {unf[0]}."
    elif len(fav) >= 2 and not unf:
        two = f"Beats {fav[0]} and {fav[1]}; nothing above the floor beats it yet."
        one = f"Beats {fav[0]}; nothing above the floor beats it yet."
    elif len(unf) >= 2 and not fav:
        two = f"Struggles against {unf[0]} and {unf[1]}; no clear favorable matchup yet."
        one = f"Struggles against {unf[0]}; no clear favorable matchup yet."
    else:
        return None
    return _fits(two) or _fits(one)


def wins_spread(expected, rounds, hold=0.75):
    """How many wins single runs end on, when the average is `expected`.

    Every round is a coin with the average win chance (binomial). `dist` is the
    share of runs with 0 to `rounds` wins. likely_low to likely_high is the
    shortest stretch of neighbouring results that holds `hold` of all runs; of
    two equally short ones, the one that holds more."""
    n = int(rounds or 0)
    if n < 1 or expected is None:
        return {"dist": [], "likely_low": None, "likely_high": None, "likely_share": None}
    p = min(1.0, max(0.0, float(expected) / n))
    dist = [math.comb(n, k) * p ** k * (1 - p) ** (n - k) for k in range(n + 1)]
    for width in range(1, n + 2):
        share, low = max((sum(dist[a:a + width]), -a) for a in range(n + 2 - width))
        if share >= hold - 1e-9:
            break
    low = -low
    return {"dist": [round(x, 3) for x in dist], "likely_low": low,
            "likely_high": low + width - 1, "likely_share": round(share, 3)}


def headline_matchups_sub(projection):
    if not projection or not projection.get("rows"):
        return None
    try:
        low, high = int(projection["likely_low"]), int(projection["likely_high"])
        land = f"between {low} and {high}" if high > low else f"on {low}"
        return (f"Expect about {projection['expected_wins']:.1f} wins in {projection['rounds']}. "
                f"Most runs land {land}.")
    except (KeyError, TypeError, ValueError):
        return None


def _copies(choice) -> str:
    return ("2+ " if choice.get("split_kind") == "B" else "") + choice["card_name"]


def headline_build(consensus_summary, version_choices):
    summary = consensus_summary or {}
    if int(summary.get("total_lists") or 0) < HEADLINE_MIN_LISTS:
        return None
    locked = summary.get("baseline_card_count")
    flex = summary.get("flex_slots")
    if locked is None:
        return None
    top = (version_choices or [None])[0]
    delta = (top.get("delta_wr") or 0) if top else 0
    # Only a split that beats chance may name a better side.
    if (top and top.get("clear") and abs(delta) >= HEADLINE_MIN_DELTA
            and _clean_token(top.get("card_name"))):
        # A card whose lists do worse is a warning, never "the slot that matters most".
        known = _fits(f"Run these {locked} cards; the slot that matters most is {top['card_name']}."
                      if delta > 0 else
                      f"Run these {locked} cards; lists with {_copies(top)} win less.")
        if known:
            return known
    if flex is None:
        return None
    return _fits(f"Run these {locked} cards, then spend {flex} slots.")


def headline_version(version_choices):
    rows = version_choices or []
    if not rows:
        return None
    top = rows[0]
    if not _clean_token(top.get("card_name")):
        return None
    if not any(r.get("clear") for r in rows):
        return "No clear difference between versions yet; play the one you know."
    if (top.get("clear") and abs(top.get("delta_wr") or 0) >= HEADLINE_MIN_DELTA
            and (top.get("with_players") or 0) >= 30 and (top.get("without_players") or 0) >= 30):
        name, better = top["card_name"], top["delta_wr"] > 0
        two = top.get("split_kind") == "B"
        a, b = f"{top['with_wr']:.1f}%", f"{top['without_wr']:.1f}%"
        with_txt = "with 2 or more" if two else "with it"
        short_with = "with 2+" if two else "with it"
        # Longest wording that fits; the last one always does.
        wordings = [f"{name} is the choice that matters: {a} {with_txt}, {b} without."] if better else [
            f"{name} lists do worse: {a} {with_txt}, {b} without."]
        wordings += [f"{name}: {a} {with_txt}, {b} without.",
                     f"{name}: {a} {short_with}, {b} without.",
                     f"One card choice moves win rate by {abs(top['delta_wr']):.1f} points."]
        return next(filter(None, map(_fits, wordings)), None)
    return None


def headline_lists(featured, delta):
    delta = delta or {}
    gained, lost = delta.get("gained") or [], delta.get("lost") or []
    if gained and lost and _clean_token(gained[0]["card_name"]) and _clean_token(lost[0]["card_name"]):
        known = _fits(f"Day 2 players added {gained[0]['card_name']} and cut {lost[0]['card_name']}.")
        if known:
            return known
    n = len(featured or [])
    if n >= 3:
        return f"{n} Day 2 lists that differ by five cards or more."
    return None
