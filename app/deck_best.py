"""The best lists of one deck at one event, in one division.

One answer for the deck page ("Best lists") and for /top. Reads players, decklists, rounds and tournaments;
writes nothing and adds no table.

What the answer may say, and what it may not:
  * The lists are picked by their result. Nothing here can show that a card
    caused a result, so no field carries that claim.
  * "More here than in the rest" is flagged only when chance alone would do it
    less often than 1 time in 20 over every card that was looked at
    (chance.more_than_its_share). Without at least REST_MIN other lists there
    is no rest to compare with and nothing is flagged.
  * Players who ran the same 60 are one column: one opinion, not several.
  * A matchup of a handful of players is a record, never a rate.
"""
from typing import Optional

from . import analytics, db
from .chance import cut_verdict, more_than_its_share
from .field_math import round1
from .page_answers import _city, _deck_sql

REST_MIN = 20      # other lists of the deck needed before any card is flagged
LEFT_OUT_AT = 50   # % of the rest that run a card none of the best run
PRESENCE_AT = 90   # under this % of the rest, a card all the best run is still a choice
SIZES = (3, 5, 8)


CUTS = (8, 16, 32, 64, 128)


def _cut_for(players: int) -> int:
    """The top cut that is spoken of in a division of this size: the largest one
    that holds at most a quarter of its players, so making it still says something."""
    return max([c for c in CUTS if c * 4 <= players], default=CUTS[0])


def _key(row) -> str:
    return (row["card_name"] or "") + "|" + (row["card_type"] or "Other")


def _lists(cur, ids):
    """player id -> {key: copies}, and the printed rows for copying."""
    counts, rows = {i: {} for i in ids}, {i: [] for i in ids}
    ids = list(ids)
    for at in range(0, len(ids), 400):
        part = ids[at:at + 400]
        cur.execute(
            "SELECT player_id, card_name, quantity, card_type, set_code, card_number "
            f"FROM decklists WHERE player_id IN ({','.join('?' * len(part))}) ORDER BY id",
            part)
        for r in cur.fetchall():
            r = dict(r)
            pid = r.pop("player_id")
            counts[pid][_key(r)] = counts[pid].get(_key(r), 0) + (r["quantity"] or 0)
            rows[pid].append(r)
    return counts, rows


def events_for(archetype: str, division: str) -> list[dict]:
    """Every scraped event where the deck was played in the division, newest first."""
    mine, args = _deck_sql(archetype, "p")
    with db.db_cursor() as cur:
        cur.execute(
            f"""SELECT t.id, t.name, t.location, t.date, COUNT(*) AS players,
                       SUM(CASE WHEN EXISTS (SELECT 1 FROM decklists d WHERE d.player_id = p.id)
                                THEN 1 ELSE 0 END) AS lists
                FROM players p JOIN tournaments t ON t.id = p.tournament_id
                WHERE {mine} AND p.division = ? AND t.scrape_status = 'ok'
                GROUP BY t.id, t.name, t.location, t.date
                ORDER BY t.date DESC, t.id DESC""", tuple(args) + (division,))
        return [{"id": r["id"], "name": r["name"], "city": _city(r["location"]),
                 "date": r["date"], "players": r["players"], "lists": r["lists"] or 0}
                for r in cur.fetchall()]


def _overlap(a: dict, b: dict) -> int:
    """Cards two lists have in common, copies counted."""
    return sum(min(n, b.get(k, 0)) for k, n in a.items())


def _most_alike(lists: list[dict], size: int) -> list[int]:
    """Indexes of the `size` lists that share the most cards with each other.

    Greedy from every list as a start: add the list that keeps the common part
    largest (ties: the one closest to those already in). Exact search over
    every group of five is not needed for a few dozen lists."""
    if len(lists) <= size:
        return list(range(len(lists)))
    best, best_score = None, (-1, -1)
    for start in range(len(lists)):
        group, common = [start], dict(lists[start])
        while len(group) < size:
            pick, pick_score, pick_common = None, (-1, -1), None
            for i, lst in enumerate(lists):
                if i in group:
                    continue
                kept = {k: min(n, lst.get(k, 0)) for k, n in common.items()}
                score = (sum(kept.values()), sum(_overlap(lst, lists[j]) for j in group))
                if score > pick_score:
                    pick, pick_score, pick_common = i, score, kept
            group.append(pick)
            common = pick_common
        score = (sum(common.values()),
                 sum(_overlap(lists[a], lists[b]) for a in group for b in group if a < b))
        if score > best_score:
            best, best_score = group, score
    return sorted(best)


def best_lists(archetype: str, division: Optional[str] = None,
               event: Optional[int] = None, size: int = 5, cut: Optional[int] = None,
               mode: str = "placed") -> dict:
    division = division if division in ("masters", "seniors", "juniors") else "masters"
    size = size if size in SIZES else 5
    events = events_for(archetype, division)
    mode = "alike" if mode == "alike" else "placed"
    out = {"deck": archetype, "division": division, "size": size, "mode": mode, "pool": None,
           "typical": None, "events": events,
           "event": None, "newer_without_lists": [], "lists": [], "columns": [],
           "cards": [], "shared": 0, "field": None, "rest": 0, "matchups": [],
           "no_list": [], "tests": 0}
    chosen = next((e for e in events if e["id"] == event), None) if event else None
    if chosen is None:
        chosen = next((e for e in events if e["lists"]), None)
        # The newest events that could not be used say so, by name.
        out["newer_without_lists"] = [e for e in events if not e["lists"]
                                      and chosen and (e["date"] or "") > (chosen["date"] or "")]
    if chosen is None:
        return out
    out["event"] = chosen
    if not event:
        # A newer event where nobody has a list yet has no named decks either:
        # it is missing from `events`, so it is named here.
        with db.db_cursor() as cur:
            cur.execute(
                """SELECT t.id, t.name, t.location, t.date FROM tournaments t
                   WHERE t.scrape_status = 'ok' AND t.date > ?
                     AND NOT EXISTS (SELECT 1 FROM players p JOIN decklists d ON d.player_id = p.id
                                     WHERE p.tournament_id = t.id AND p.division = ?)
                   ORDER BY t.date DESC""", (chosen["date"] or "", division))
            known = {e["id"] for e in out["newer_without_lists"]}
            out["newer_without_lists"] += [
                {"id": r["id"], "name": r["name"], "city": _city(r["location"]), "date": r["date"]}
                for r in cur.fetchall() if r["id"] not in known]
    mine, args = _deck_sql(archetype, "p")
    with db.db_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM players WHERE tournament_id = ? AND division = ?",
                    (chosen["id"], division))
        field_players = cur.fetchone()["n"]
        cur.execute(
            """SELECT COUNT(DISTINCT d.player_id) AS n FROM players p
               JOIN decklists d ON d.player_id = p.id
               WHERE p.tournament_id = ? AND p.division = ?""", (chosen["id"], division))
        # How many lists of the whole division are in: an event half imported says so.
        out["event"] = chosen = dict(chosen, field=field_players, field_lists=cur.fetchone()["n"])
        cur.execute(
            f"""SELECT p.id, p.name, p.country, p.final_standing AS place, p.deck_archetype AS deck,
                       p.record_wins AS w, p.record_losses AS l, p.record_ties AS t, p.day2_flag AS day2
                FROM players p WHERE {mine} AND p.tournament_id = ? AND p.division = ?
                ORDER BY CASE WHEN p.final_standing IS NULL THEN 1 ELSE 0 END,
                         p.final_standing, p.id""", tuple(args) + (chosen["id"], division))
        people = [dict(r) for r in cur.fetchall()]
        counts, printed = _lists(cur, [p["id"] for p in people])

        with_list = [p for p in people if counts[p["id"]]]
        cut = cut if cut in CUTS else _cut_for(field_players)
        sig_of = {p["id"]: tuple(sorted(counts[p["id"]].items())) for p in with_list}
        best = with_list[:size]
        if mode == "alike":
            # The lists of the top cut that share the most with each other; with too
            # few different 60s there, every Day 2 list of the deck; then every list.
            for kind, pool in (("cut", [p for p in with_list if p["place"] and p["place"] <= cut]),
                               ("day2", [p for p in with_list if p["day2"]]),
                               ("all", with_list)):
                groups: dict = {}
                for p in pool:                      # the same 60 counts once
                    groups.setdefault(sig_of[p["id"]], []).append(p)
                if len(groups) >= size or kind == "all":
                    break
            sigs = list(groups)
            picked = _most_alike([dict(sg) for sg in sigs], size)
            best = sorted((p for i in picked for p in groups[sigs[i]]),
                          key=lambda p: (p["place"] is None, p["place"] or 0, p["id"]))
            out["pool"] = {"kind": kind, "lists": len(pool), "different": len(groups), "cut": cut}
        best_ids = {p["id"] for p in best}
        # Better placed players of the deck whose list is not published: named, never ranked.
        last_place = best[-1]["place"] if best else None
        out["no_list"] = [{"player_id": p["id"], "name": p["name"], "place": p["place"]}
                          for p in people if not counts[p["id"]] and last_place
                          and p["place"] and p["place"] < last_place]

        # Same 60 under several names is one column.
        columns, seen = [], {}
        for i, p in enumerate(best):
            sig = tuple(sorted(counts[p["id"]].items()))
            if sig in seen:
                columns[seen[sig]]["players"].append(i)
            else:
                seen[sig] = len(columns)
                columns.append({"players": [i]})
        # How close each column is to the others: cards in common, on average.
        col_lists = [counts[best[c["players"][0]]["id"]] for c in columns]
        for ci, c in enumerate(columns):
            others = [_overlap(col_lists[ci], x) for j, x in enumerate(col_lists) if j != ci]
            c["alike"] = round(sum(others) / len(others)) if others else None
        if len(columns) >= 3:
            out["typical"] = max(range(len(columns)), key=lambda i: (columns[i]["alike"], -i))
        out["columns"] = columns
        out["lists"] = [{"player_id": p["id"], "name": p["name"], "country": p["country"],
                         "place": p["place"], "deck": p["deck"],
                         "record": [p["w"] or 0, p["l"] or 0, p["t"] or 0],
                         "total": sum(counts[p["id"]].values()),
                         "cards": printed[p["id"]]} for p in best]

        # Deck or player: seats in the cut against the deck's share of the field. The base
        # is everyone whose deck is known, and so are the places, as on every page.
        in_cut = sum(1 for p in people if p["place"] and p["place"] <= cut)
        cur.execute(f"SELECT COUNT(*) AS n FROM players p WHERE NOT {analytics._unknown_sql('p')} "
                    "AND p.tournament_id = ? AND p.division = ?", (chosen["id"], division))
        known_players = cur.fetchone()["n"]
        share = len(people) / known_players if known_players else 0
        # The same places and the same number of decks as on the page "Who made the top 128".
        cur.execute("SELECT deck_archetype AS deck FROM players WHERE tournament_id = ? AND division = ? AND final_standing BETWEEN 1 AND ?",
                    (chosen["id"], division, cut))
        made = [analytics._family_of(r["deck"]) for r in cur.fetchall() if not analytics._is_unknown(r["deck"])]
        slots = len(made)
        verdict = cut_verdict(in_cut, slots, share, max(1, len(set(made))))
        out["field"] = {
            "players": len(people), "field": known_players, "share": round1(round(share * 100, 2)),
            "cut": cut, "in_cut": in_cut, "expected": round1(slots * share),
            "more": verdict == "more", "fewer": verdict == "fewer",
        }

        # The cards: one row per name, one count per column, and the rest of the deck.
        rest = [counts[p["id"]] for p in with_list if p["id"] not in best_ids]
        out["rest"] = len(rest)
        col_counts = [counts[best[c["players"][0]]["id"]] for c in columns]
        info = {}
        for pid in best_ids:
            for r in printed[pid]:
                info.setdefault(_key(r), r)
        keys = set().union(*col_counts) if col_counts else set()
        left_out = set()
        # One print per card, for its picture: the best lists' own, else another list's.
        for p in with_list:
            for r in printed[p["id"]]:
                info.setdefault(_key(r), r)
        if len(rest) >= REST_MIN:
            tally = {}
            for lst in rest:
                for k in lst:
                    tally[k] = tally.get(k, 0) + 1
            left_out = {k for k, n in tally.items()
                        if k not in keys and n * 100 >= LEFT_OUT_AT * len(rest)}
        tests = len(keys) + len(left_out)
        out["tests"] = tests
        m = len(columns)
        cards = []
        for k in keys | left_out:
            per = [c.get(k, 0) for c in col_counts]
            run = sum(1 for n in per if n)
            name, kind = k.rsplit("|", 1)
            row = {"key": k, "name": name, "type": kind, "counts": per, "run": run,
                   "set_code": info[k]["set_code"], "card_number": info[k]["card_number"],
                   "rest_share": None, "rest_run": None, "rest_usual": None, "flag": None, "gap": 0}
            if rest:
                have = [lst[k] for lst in rest if lst.get(k)]
                r_share = len(have) / len(rest)
                row["rest_share"] = round(r_share * 100)
                row["rest_run"] = len(have)
                # The count most of the others run: what "usually 4" means.
                row["rest_usual"] = max(set(have), key=lambda n: (have.count(n), -n)) if have else 0
                row["gap"] = round(abs(run * 100 / m - r_share * 100)) if m else 0
                if len(rest) >= REST_MIN and m >= 3:
                    # If the best were no different, every list here would run it at one
                    # rate: the rate of all of them. The rest alone would say 0% for a card
                    # only one list runs, and then one copy would look like a finding.
                    every = (run + len(have)) / (m + len(rest))
                    if run / m > r_share and more_than_its_share(run, m, every, tests):
                        row["flag"] = "more"
                    elif run / m < r_share and more_than_its_share(m - run, m, 1 - every, tests):
                        row["flag"] = "fewer"
            # What kind of row it is. The page prints them in this order.
            known = len(rest) >= REST_MIN
            same = min(per) == max(per)
            if row["flag"]:
                row["kind"] = "apart"
            elif run == 0:
                row["kind"] = "left_out"
            elif run < m or (known and row["rest_share"] < PRESENCE_AT):
                row["kind"] = "presence"      # run by some of the best, or by the best and not the rest
            elif not same:
                row["kind"] = "count"         # everybody runs it, the copies differ
            else:
                row["kind"] = "same"
            cards.append(row)
        order = {"Pokemon": 0, "Trainer": 1, "Energy": 2}
        kinds = {"apart": 0, "presence": 1, "count": 2, "left_out": 3, "same": 4}
        cards.sort(key=lambda r: (
            kinds[r["kind"]],
            -r["gap"] if r["kind"] in ("apart", "presence", "left_out") else 0,   # furthest from the others first
            -(max(r["counts"]) - min(r["counts"])),
            -r["run"], order.get(r["type"], 3), r["name"]))
        out["cards"] = cards
        out["shared"] = sum(min(r["counts"]) for r in cards) if cards else 0

        # Matchups: every round of the best, by opponent deck family; beside it
        # the deck's own record against that family at this event and division.
        if best:
            marks = ",".join("?" * len(best_ids))
            mine_me, args_me = _deck_sql(archetype, "me")
            per_col = {b["id"]: ci for ci, c in enumerate(columns) for b in
                       [best[i] for i in c["players"]]}
            idx = {b["id"]: i for i, b in enumerate(best)}
            table, normal = {}, {}
            for me, other, flip in (("player1_id", "player2_id", False),
                                    ("player2_id", "player1_id", True)):
                cur.execute(
                    f"""SELECT me.id AS pid, r.round_number AS rnd, r.result AS result,
                               opp.deck_archetype AS opp
                        FROM rounds r JOIN players me ON me.id = r.{me}
                        JOIN players opp ON opp.id = r.{other}
                        WHERE r.tournament_id = ? AND me.division = ? AND {mine_me}
                          AND r.result IN ('win', 'loss', 'tie')""",
                    (chosen["id"], division) + tuple(args_me))
                for r in cur.fetchall():
                    res = r["result"]
                    if flip and res != "tie":
                        res = "loss" if res == "win" else "win"
                    fam = analytics._family_of(r["opp"]) if not analytics._is_unknown(r["opp"]) else "Unknown"
                    slot = "wlt"["win loss tie".split().index(res)]
                    n = normal.setdefault(fam, {"w": 0, "l": 0, "t": 0})
                    n[slot] += 1
                    if r["pid"] in best_ids:
                        row = table.setdefault(fam, [[] for _ in best])
                        row[idx[r["pid"]]].append([r["rnd"], slot])
            rows = []
            for fam, cells in table.items():
                for c in cells:
                    c.sort()
                flat = [x[1] for c in cells for x in c]
                n = normal[fam]
                games = n["w"] + n["l"] + n["t"]
                rows.append({"opponent": fam, "name": analytics.deck_display_label(fam), "cells": cells,
                             "record": [flat.count("w"), flat.count("l"), flat.count("t")],
                             "deck_rate": int(round1((n["w"] + 0.5 * n["t"]) * 100 / games, 0)) if games else None,
                             "deck_games": games})
            rows.sort(key=lambda r: (-sum(r["record"]), r["opponent"]))
            out["matchups"] = rows
            del per_col
    return out
