"""Who made the cut at one event, by deck, against each deck's share of the field.

The table of a deck's best lists is not built here: app/deck_best.py gives that
one answer to this page and to the deck page.

Reads only. No table is added or changed.
"""
from __future__ import annotations

from collections import Counter
from typing import Optional

from . import analytics, chance, db
from .deck_best import CUTS, _cut_for
from .field_math import round1

REST_MIN = 20   # other lists of the deck needed before a share is printed as a percent
THIN = 20       # games under which a matchup rate is not printed


def events(division: Optional[str]) -> list[dict]:
    """Every scraped event, newest first, with its lists in this division."""
    div_sql, args = ("AND p.division = ?", [division]) if division else ("", [])
    with db.db_cursor() as cur:
        cur.execute(
            f"""SELECT t.id AS id, t.name AS name, t.date AS date,
                       COUNT(DISTINCT p.id) AS players,
                       COUNT(DISTINCT d.player_id) AS lists
                FROM tournaments t
                LEFT JOIN players p ON p.tournament_id = t.id {div_sql}
                LEFT JOIN decklists d ON d.player_id = p.id
                GROUP BY t.id, t.name, t.date
                ORDER BY t.date DESC, t.id DESC""", args)
        rows = [dict(r) for r in cur.fetchall()]
    for r in rows:
        r["short"] = (r["name"] or "").replace("Regional Championship ", "") \
            .replace("International Championship ", "").replace("World Championship ", "Worlds ")
    return rows


def _record(w, l, t):
    return f"{w}-{l}-{t}" if t else f"{w}-{l}"


def answer(tournament: Optional[int], division: Optional[str], cut: Optional[int] = None,
           deck: Optional[str] = None, n: int = 5, first: bool = False) -> dict:
    n = max(2, min(8, int(n or 5)))
    division = division or "masters"
    evs = events(division)
    if tournament is None:
        tournament = next((e["id"] for e in evs if e["lists"]), evs[0]["id"] if evs else None)
    event = next((e for e in evs if e["id"] == tournament), None)
    out = {"events": evs, "event": event, "division": division, "cut": cut or CUTS[-1], "n": n,
           "decks": [], "best": None, "cuts": list(CUTS)}
    if not event:
        return out

    with db.db_cursor() as cur:
        cur.execute(
            """SELECT id, name, deck_archetype AS arch, final_standing AS place,
                      record_wins AS w, record_losses AS l, record_ties AS t, country
               FROM players WHERE tournament_id = ? AND division = ?""",
            (tournament, division))
        players = [dict(r) for r in cur.fetchall()]
    for p in players:
        p["family"] = analytics._family_of(p["arch"])
    field = len(players)
    # A cut wider than the division is no cut; without a choice, the one its size speaks of.
    if field:
        out["cuts"] = [c for c in CUTS if c <= field] or [CUTS[0]]
    cut = out["cut"] = cut if cut in out["cuts"] else _cut_for(field) if field else CUTS[-1]
    placed = [p for p in players if p["place"]]
    in_cut = [p for p in placed if p["place"] <= cut]
    out["field"] = field
    out["cut_size"] = len(in_cut)
    out["has_places"] = bool(placed)
    out["has_lists"] = bool(event["lists"])
    # Results still coming in: these are places so far, nobody has won. `rounds`: how many the leaders have played.
    out["partial"] = bool(placed) and event["id"] in analytics.partial_event_ids([event["id"]])
    out["rounds"] = max((p["w"] or 0) + (p["l"] or 0) + (p["t"] or 0) for p in placed) if placed else 0

    # ---- 1. who made the cut, by deck, against its share of the field ----
    # Shares are of the players whose deck is known, as on every page, and so are the
    # places a share is held against. Only the row of players without a list is of all.
    known = sum(1 for p in players if p["family"] != "Unknown")
    slots = sum(1 for p in in_cut if p["family"] != "Unknown")
    out["known"] = known
    plays, cuts = Counter(p["family"] for p in players), Counter(p["family"] for p in in_cut)
    tests = max(1, len([d for d in cuts if d != "Unknown"]))
    for name, hits in cuts.most_common():
        base, places = (field, len(in_cut)) if name == "Unknown" else (known, slots)
        share = plays[name] / base if base else 0
        out["decks"].append({
            "archetype": name, "name": analytics.deck_display_label(name),
            "in_cut": hits, "players": plays[name], "share": round1(round(share * 100, 2)),
            "by_share": round1(places * share),
            # Bonferroni over the decks in the cut: one false claim in 20 pages.
            "more": name != "Unknown" and chance.cut_verdict(hits, slots, share, tests) == "more",
            "best": min(p["place"] for p in in_cut if p["family"] == name),
        })
    out["decks"].sort(key=lambda d: (-d["in_cut"], d["best"]))
    # The podium: the three best placed players and what they played. A place without a list keeps its step.
    out["podium"] = [{
        "place": p["place"], "player_id": p["id"], "name": p["name"],
        "archetype": p["family"], "deck": analytics.deck_display_label(p["family"]),
        "record": _record(p["w"], p["l"], p["t"]),
    } for p in sorted(placed, key=lambda p: p["place"])[:3]]
    # A wide screen opens the first deck beside the list: its lists go in this same answer.
    if first and out["has_lists"] and (not deck or deck not in {p["arch"] for p in players} | set(plays)):
        deck = out["first"] = next((d["archetype"] for d in out["decks"] if d["archetype"] != "Unknown"), None)
    # The deck somebody asked for has its row too, also when it missed the cut or
    # is one version of a family above: the page shows its lists beside this list.
    if deck and all(d["archetype"] != deck for d in out["decks"]):
        own = [p for p in players if deck in (p["arch"], p["family"])]
        if own:
            share = len(own) / known if known else 0
            hits = sum(1 for p in own if p["place"] and p["place"] <= cut)
            out["picked"] = {
                "archetype": deck, "name": analytics.deck_display_label(deck),
                "in_cut": hits, "players": len(own), "share": round1(round(share * 100, 2)),
                "by_share": round1(slots * share), "more": False,
                "best": min((p["place"] for p in own if p["place"]), default=None)}
    return out
