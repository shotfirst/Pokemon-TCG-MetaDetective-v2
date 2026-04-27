"""Analytics queries: archetype stats, matchups, insights."""
from __future__ import annotations

from collections import defaultdict
from typing import Optional

from . import db


def _division_filter(division: Optional[str]) -> tuple[str, list]:
    if division and division.lower() != "all":
        return " AND p.division = ? ", [division.lower()]
    return "", []


def archetype_stats(division: Optional[str] = None, min_players: int = 1) -> list[dict]:
    """Compute usage / win rate / avg placing / day-2 conversion / consistency for archetypes."""
    div_sql, div_args = _division_filter(division)

    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT p.deck_archetype AS archetype,
                   COUNT(*) AS player_count,
                   AVG(p.final_standing * 1.0) AS avg_placing,
                   SUM(p.record_wins) AS total_wins,
                   SUM(p.record_losses) AS total_losses,
                   SUM(p.record_ties) AS total_ties,
                   SUM(p.day2_flag) AS day2_count
            FROM players p
            WHERE 1=1 {div_sql}
            GROUP BY p.deck_archetype
            HAVING COUNT(*) >= ?
            """,
            div_args + [min_players],
        )
        rows = [dict(r) for r in cur.fetchall()]

        # Total field size for usage share
        cur.execute(
            f"SELECT COUNT(*) AS total FROM players p WHERE 1=1 {div_sql}", div_args
        )
        total_players = cur.fetchone()["total"] or 1

    results = []
    for r in rows:
        wins = r["total_wins"] or 0
        losses = r["total_losses"] or 0
        ties = r["total_ties"] or 0
        games = wins + losses + ties
        win_rate = (wins + 0.5 * ties) / games * 100 if games > 0 else 0.0
        usage_share = r["player_count"] / total_players * 100
        day2_rate = (r["day2_count"] or 0) / r["player_count"] * 100 if r["player_count"] else 0.0
        results.append({
            "archetype": r["archetype"] or "Unknown",
            "player_count": r["player_count"],
            "usage_share": round(usage_share, 2),
            "win_rate": round(win_rate, 2),
            "avg_placing": round(r["avg_placing"], 2) if r["avg_placing"] else None,
            "day2_conversion": round(day2_rate, 2),
            "wins": wins,
            "losses": losses,
            "ties": ties,
            "games": games,
            "consistency_score": 0.0,  # filled below
            "underperforming": False,
        })

    # Consistency score = 0.4 * win_rate_norm + 0.35 * day2_norm + 0.25 * placing_norm (inverted)
    if results:
        win_rates = [r["win_rate"] for r in results]
        day2s = [r["day2_conversion"] for r in results]
        placings = [r["avg_placing"] for r in results if r["avg_placing"] is not None]

        wr_min, wr_max = min(win_rates), max(win_rates)
        d2_min, d2_max = min(day2s), max(day2s)
        pl_min, pl_max = (min(placings), max(placings)) if placings else (0, 1)

        def norm(v: float, lo: float, hi: float) -> float:
            return 0.5 if hi == lo else (v - lo) / (hi - lo)

        avg_usage = sum(r["usage_share"] for r in results) / len(results)
        avg_winrate = sum(win_rates) / len(win_rates)

        for r in results:
            wr_n = norm(r["win_rate"], wr_min, wr_max)
            d2_n = norm(r["day2_conversion"], d2_min, d2_max)
            if r["avg_placing"] is None:
                pl_n = 0.5
            else:
                pl_n = 1 - norm(r["avg_placing"], pl_min, pl_max)  # invert
            score = wr_n * 0.4 + d2_n * 0.35 + pl_n * 0.25
            r["consistency_score"] = round(score * 100, 1)
            r["underperforming"] = (
                r["usage_share"] > avg_usage and r["win_rate"] < avg_winrate
            )

    results.sort(key=lambda r: r["player_count"], reverse=True)
    return results


def compare_divisions(top_n: int = 25, min_players: int = 2) -> dict:
    """Build an archetype × division comparison.

    Returns one row per archetype with usage% / win-rate / Day-2% in each
    division, plus an "all" overall column and a `lift` field that flags
    where a division is over- or under-represented vs the overall meta.

    The `top_n` archetypes are picked by overall player count.
    """
    overall_stats = archetype_stats(division="all", min_players=min_players)
    overall_by_arch = {s["archetype"]: s for s in overall_stats}
    top_arch = [s["archetype"] for s in overall_stats[:top_n]]

    division_stats: dict[str, dict[str, dict]] = {}
    division_field_size: dict[str, int] = {}
    with db.db_cursor() as cur:
        for div in ("masters", "seniors", "juniors"):
            row = cur.execute(
                "SELECT COUNT(*) AS n FROM players WHERE division = ?", (div,)
            ).fetchone()
            division_field_size[div] = row["n"] or 0

    for div in ("masters", "seniors", "juniors"):
        if division_field_size[div] == 0:
            division_stats[div] = {}
            continue
        stats = archetype_stats(division=div, min_players=1)
        division_stats[div] = {s["archetype"]: s for s in stats}

    rows = []
    overall_total_players = sum(division_field_size.values()) or 1
    for arch in top_arch:
        overall = overall_by_arch.get(arch, {})
        per_div: dict[str, dict] = {}
        usage_values: list[float] = []  # always 3 values, missing → 0.0
        for div in ("masters", "seniors", "juniors"):
            s = division_stats[div].get(arch)
            if not s:
                per_div[div] = {
                    "player_count": 0, "usage_share": 0.0,
                    "win_rate": None, "day2_conversion": None,
                    "lift": None,
                }
                usage_values.append(0.0)
                continue
            usage = s["usage_share"]
            overall_share = overall.get("usage_share") or 0
            lift = (usage - overall_share) if overall_share else 0.0
            per_div[div] = {
                "player_count": s["player_count"],
                "usage_share": usage,
                "win_rate": s["win_rate"],
                "day2_conversion": s["day2_conversion"],
                "lift": round(lift, 2),
            }
            usage_values.append(usage)
        rows.append({
            "archetype": arch,
            "overall": {
                "player_count": overall.get("player_count", 0),
                "usage_share": overall.get("usage_share", 0.0),
                "win_rate": overall.get("win_rate"),
                "day2_conversion": overall.get("day2_conversion"),
            },
            "divisions": per_div,
            # Spread = max - min across all 3 divisions, treating absences as 0%.
            "spread": round(max(usage_values) - min(usage_values), 2),
        })

    return {
        "rows": rows,
        "field_size": {
            **division_field_size,
            "all": overall_total_players,
        },
    }


def matchup_matrix(division: Optional[str] = None, min_matches: int = 5, top_n: int = 12) -> dict:
    """Build a head-to-head matchup matrix across top archetypes."""
    div_sql, div_args = _division_filter(division)

    # Determine top archetypes by player count
    stats = archetype_stats(division)
    top = [s["archetype"] for s in stats[:top_n] if s["archetype"]]
    top_set = set(top)

    matchups: dict[tuple[str, str], dict] = {}
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT r.result, r.player1_id, r.player2_id,
                   p1.deck_archetype AS arch1, p1.division AS div1,
                   p2.deck_archetype AS arch2
            FROM rounds r
            JOIN players p1 ON r.player1_id = p1.id
            JOIN players p2 ON r.player2_id = p2.id
            WHERE r.result IS NOT NULL
            """
        )
        rows = cur.fetchall()

    for r in rows:
        if division and division.lower() != "all" and r["div1"] != division.lower():
            continue
        a1, a2 = r["arch1"] or "Unknown", r["arch2"] or "Unknown"
        if a1 not in top_set or a2 not in top_set:
            continue
        for pair, outcome in [((a1, a2), r["result"])]:
            key = pair
            if key not in matchups:
                matchups[key] = {"wins": 0, "losses": 0, "ties": 0}
            if outcome == "win":
                matchups[key]["wins"] += 1
                rev = (a2, a1)
                matchups.setdefault(rev, {"wins": 0, "losses": 0, "ties": 0})["losses"] += 1
            elif outcome == "loss":
                matchups[key]["losses"] += 1
                rev = (a2, a1)
                matchups.setdefault(rev, {"wins": 0, "losses": 0, "ties": 0})["wins"] += 1
            elif outcome == "tie":
                matchups[key]["ties"] += 1
                rev = (a2, a1)
                matchups.setdefault(rev, {"wins": 0, "losses": 0, "ties": 0})["ties"] += 1

    matrix = []
    for a1 in top:
        row = []
        for a2 in top:
            if a1 == a2:
                row.append({"win_rate": None, "wins": 0, "losses": 0, "ties": 0, "games": 0})
                continue
            m = matchups.get((a1, a2), {"wins": 0, "losses": 0, "ties": 0})
            games = m["wins"] + m["losses"] + m["ties"]
            if games < min_matches:
                row.append({"win_rate": None, "wins": m["wins"], "losses": m["losses"],
                            "ties": m["ties"], "games": games})
            else:
                wr = (m["wins"] + 0.5 * m["ties"]) / games * 100
                row.append({"win_rate": round(wr, 1), "wins": m["wins"],
                            "losses": m["losses"], "ties": m["ties"], "games": games})
        matrix.append(row)
    return {"archetypes": top, "matrix": matrix}


def deck_matchups(archetype: str, division: Optional[str] = None) -> list[dict]:
    """All matchups for a given archetype against every opponent."""
    rows = []
    with db.db_cursor() as cur:
        cur.execute(
            """
            SELECT r.result, p1.deck_archetype AS me, p2.deck_archetype AS opp,
                   p1.division AS div
            FROM rounds r
            JOIN players p1 ON r.player1_id = p1.id
            JOIN players p2 ON r.player2_id = p2.id
            WHERE r.result IS NOT NULL AND p1.deck_archetype = ?
            """,
            (archetype,),
        )
        rows = cur.fetchall()

    by_opp: dict[str, dict] = defaultdict(lambda: {"wins": 0, "losses": 0, "ties": 0})
    for r in rows:
        if division and division.lower() != "all" and r["div"] != division.lower():
            continue
        opp = r["opp"] or "Unknown"
        if r["result"] == "win":
            by_opp[opp]["wins"] += 1
        elif r["result"] == "loss":
            by_opp[opp]["losses"] += 1
        elif r["result"] == "tie":
            by_opp[opp]["ties"] += 1

    out = []
    for opp, m in by_opp.items():
        games = m["wins"] + m["losses"] + m["ties"]
        wr = (m["wins"] + 0.5 * m["ties"]) / games * 100 if games else 0
        out.append({
            "opponent": opp,
            "win_rate": round(wr, 1),
            "wins": m["wins"],
            "losses": m["losses"],
            "ties": m["ties"],
            "games": games,
        })
    out.sort(key=lambda r: r["win_rate"], reverse=True)
    return out


def top_counters(archetype: str, division: Optional[str] = None,
                 n: int = 3, min_games: int = 3) -> list[dict]:
    """Top N decks that beat the given archetype, ranked by win rate against it.

    Returns counter decks where the COUNTER's win rate vs `archetype` is highest.
    Filters to decks with at least `min_games` recorded matches against the target
    and a positive win rate (> 50%); falls back to "best available" if fewer than
    `n` decks clear that bar.
    """
    rows = []
    with db.db_cursor() as cur:
        cur.execute(
            """
            SELECT r.result, p1.deck_archetype AS counter,
                   p2.deck_archetype AS target,
                   p1.division AS div
            FROM rounds r
            JOIN players p1 ON r.player1_id = p1.id
            JOIN players p2 ON r.player2_id = p2.id
            WHERE r.result IS NOT NULL AND p2.deck_archetype = ?
            """,
            (archetype,),
        )
        rows = cur.fetchall()

    by_counter: dict[str, dict] = defaultdict(lambda: {"wins": 0, "losses": 0, "ties": 0})
    for r in rows:
        if division and division.lower() != "all" and r["div"] != division.lower():
            continue
        counter = r["counter"] or "Unknown"
        if counter == archetype:
            continue  # mirror is not a counter
        if r["result"] == "win":
            by_counter[counter]["wins"] += 1
        elif r["result"] == "loss":
            by_counter[counter]["losses"] += 1
        elif r["result"] == "tie":
            by_counter[counter]["ties"] += 1

    candidates = []
    for counter, m in by_counter.items():
        games = m["wins"] + m["losses"] + m["ties"]
        if games < min_games:
            continue
        wr = (m["wins"] + 0.5 * m["ties"]) / games * 100 if games else 0
        candidates.append({
            "archetype": counter,
            "win_rate": round(wr, 1),
            "wins": m["wins"],
            "losses": m["losses"],
            "ties": m["ties"],
            "games": games,
        })

    # Prefer decks with a real edge (>50%); rank by win-rate then sample size.
    favorable = [c for c in candidates if c["win_rate"] > 50.0]
    favorable.sort(key=lambda c: (c["win_rate"], c["games"]), reverse=True)
    if len(favorable) >= n:
        return favorable[:n]
    # Fall back to the best available even if not >50%
    candidates.sort(key=lambda c: (c["win_rate"], c["games"]), reverse=True)
    return candidates[:n]


def consensus_decklist(archetype: str) -> list[dict]:
    """Aggregate decklists for an archetype across all players."""
    with db.db_cursor() as cur:
        cur.execute(
            """
            SELECT d.card_name, d.card_type, d.quantity, d.player_id
            FROM decklists d
            JOIN players p ON d.player_id = p.id
            WHERE p.deck_archetype = ?
            """,
            (archetype,),
        )
        rows = cur.fetchall()

    by_card: dict[tuple, dict] = {}
    list_count_by_player: set = set()
    for r in rows:
        list_count_by_player.add(r["player_id"])
        key = (r["card_name"], r["card_type"] or "Other")
        if key not in by_card:
            by_card[key] = {
                "card_name": r["card_name"],
                "card_type": r["card_type"] or "Other",
                "total_copies": 0,
                "lists": set(),
            }
        by_card[key]["total_copies"] += r["quantity"]
        by_card[key]["lists"].add(r["player_id"])

    total_lists = max(len(list_count_by_player), 1)
    out = []
    for c in by_card.values():
        list_count = len(c["lists"])
        out.append({
            "card_name": c["card_name"],
            "card_type": c["card_type"],
            "avg_copies": round(c["total_copies"] / list_count, 2) if list_count else 0,
            "frequency": round(list_count / total_lists * 100, 1),
            "list_count": list_count,
        })

    type_order = {"Pokemon": 0, "Trainer": 1, "Energy": 2, "Other": 3}
    out.sort(key=lambda r: (type_order.get(r["card_type"], 9), -r["frequency"]))
    return out


def player_decklist(player_id: int) -> list[dict]:
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT card_name, card_type, quantity FROM decklists "
            "WHERE player_id = ? ORDER BY card_type, card_name",
            (player_id,),
        )
        return [dict(r) for r in cur.fetchall()]


def players_for_archetype(archetype: str) -> list[dict]:
    with db.db_cursor() as cur:
        cur.execute(
            """
            SELECT p.id, p.name, p.division, p.final_standing,
                   p.record_wins, p.record_losses, p.record_ties,
                   t.name AS tournament_name, t.id AS tournament_id
            FROM players p
            JOIN tournaments t ON p.tournament_id = t.id
            WHERE p.deck_archetype = ?
            ORDER BY p.final_standing ASC NULLS LAST
            """,
            (archetype,),
        )
        return [dict(r) for r in cur.fetchall()]


def insights(division: Optional[str] = None) -> list[dict]:
    stats = archetype_stats(division)
    if not stats:
        return []
    cards: list[dict] = []
    div_label = (division or "all").capitalize()
    if division and division.lower() != "all":
        div_prefix = f"In {div_label}, "
    else:
        div_prefix = ""

    # 1. Most played
    most = max(stats, key=lambda r: r["player_count"])
    cards.append({
        "type": "most_played",
        "icon": "🃏",
        "stat": f"{most['usage_share']:.0f}%",
        "label": f"{div_prefix}{most['archetype']} is the #1 played deck ({most['player_count']} players, {most['usage_share']:.1f}% of field).",
        "archetype": most["archetype"],
    })

    # 2. Overrepresented but underperforming
    under = [s for s in stats if s["underperforming"] and s["player_count"] >= 3]
    if under:
        u = max(under, key=lambda r: r["usage_share"])
        cards.append({
            "type": "overrepresented",
            "icon": "⚠️",
            "stat": f"{u['win_rate']:.0f}%",
            "label": f"{u['archetype']} wins less than expected for its popularity ({u['usage_share']:.1f}% of field, {u['win_rate']:.1f}% win rate). Consider teching against it.",
            "archetype": u["archetype"],
        })

    # 3. Highest win rate (with sample size)
    eligible_wr = [s for s in stats if s["games"] >= 10]
    if eligible_wr:
        best = max(eligible_wr, key=lambda r: r["win_rate"])
        cards.append({
            "type": "highest_winrate",
            "icon": "🏆",
            "stat": f"{best['win_rate']:.0f}%",
            "label": f"{best['archetype']} has the best win rate ({best['win_rate']:.1f}% across {best['games']} games).",
            "archetype": best["archetype"],
        })

    # 4. Sleeper pick (low usage, high win rate)
    avg_usage = sum(s["usage_share"] for s in stats) / len(stats)
    avg_wr = sum(s["win_rate"] for s in stats) / len(stats)
    sleepers = [
        s for s in stats
        if s["usage_share"] < avg_usage and s["win_rate"] > avg_wr and s["games"] >= 5
    ]
    if sleepers:
        sleeper = max(sleepers, key=lambda r: r["win_rate"])
        cards.append({
            "type": "sleeper",
            "icon": "⚡",
            "stat": f"{sleeper['win_rate']:.0f}%",
            "label": f"{sleeper['archetype']} is underplayed ({sleeper['usage_share']:.1f}%) but winning above average ({sleeper['win_rate']:.1f}%) — potential sleeper pick.",
            "archetype": sleeper["archetype"],
        })

    # 5. Best Day 2 converter
    eligible_d2 = [s for s in stats if s["player_count"] >= 3 and s["day2_conversion"] > 0]
    if eligible_d2:
        d2 = max(eligible_d2, key=lambda r: r["day2_conversion"])
        cards.append({
            "type": "day2",
            "icon": "📊",
            "stat": f"{d2['day2_conversion']:.0f}%",
            "label": f"{d2['archetype']} converts to Day 2 more than any other archetype ({d2['day2_conversion']:.0f}% conversion).",
            "archetype": d2["archetype"],
        })

    # 6. Diversity
    diversity = len(stats)
    cards.append({
        "type": "diversity",
        "icon": "🎯",
        "stat": str(diversity),
        "label": f"{div_prefix}the field shows {diversity} distinct archetypes — "
                 f"{'a diverse meta' if diversity >= 10 else 'a concentrated meta'}.",
        "archetype": None,
    })

    return cards
