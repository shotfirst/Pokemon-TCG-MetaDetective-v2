"""Read-only answers behind the deck, player, winners and matches pages.

Deck answers live in the shared analytics cache (one computation, a wait limit,
cleared after a scrape). Answers about one person or one typed name are not kept:
they are cheap, and there is no end of them, so they would push decks out.
"""
from __future__ import annotations

from typing import Optional

from . import analytics, db

_DIVISIONS = ("masters", "seniors", "juniors")
_DIVISION_ORDER = {d: i for i, d in enumerate(_DIVISIONS)}
_ROUND_THIN = 100      # meetings under which a round says little
_ROUND_OPPONENTS = 5
_GROUPED_MAX_ROWS = 1000


def _pct(part, whole, digits=2):
    return round(part * 100.0 / whole, digits) if whole else None


def _rate(wins, losses, ties, digits=2):
    games = wins + losses + ties
    return round((wins + 0.5 * ties) * 100.0 / games, digits) if games else None


def _city(location):
    return (location or "").split(",")[0].strip() or None


def _deck_sql(archetype: str, alias: str) -> tuple[str, list]:
    """Condition that keeps the players of a deck, a family or Unknown."""
    if analytics._is_unknown(archetype):
        return analytics._unknown_sql(alias), []
    names = analytics._archetypes_for_label(archetype)
    return f"{alias}.deck_archetype IN ({','.join('?' * len(names))})", list(names)


def _events_info(cur, ids) -> dict:
    ids = sorted(set(ids))
    if not ids:
        return {}
    marks = ",".join("?" * len(ids))
    cur.execute(f"SELECT id, name, location, date FROM tournaments WHERE id IN ({marks})", ids)
    return {r["id"]: dict(r) for r in cur.fetchall()}


def _by_date(info: dict):
    return lambda tid: ((info.get(tid) or {}).get("date") or "", tid)


# ---------- one deck, event by event ----------
def _history_uncached(archetype, division=None, tournament_ids=None):
    base = analytics._event_base(division, tournament_ids)
    unknown = analytics._is_unknown(archetype)
    mine, mine_args = _deck_sql(archetype, "p")
    flt_sql, flt_args = analytics._player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT tid, div, COUNT(*) AS players, SUM(named) AS named,
                   SUM(CASE WHEN named = 1 THEN day2 ELSE 0 END) AS named_day2,
                   MAX(day2) AS any_day2, SUM(mine) AS deck,
                   SUM(CASE WHEN mine = 1 THEN w ELSE 0 END) AS wins,
                   SUM(CASE WHEN mine = 1 THEN l ELSE 0 END) AS losses,
                   SUM(CASE WHEN mine = 1 THEN t ELSE 0 END) AS ties,
                   SUM(CASE WHEN mine = 1 THEN day2 ELSE 0 END) AS deck_day2,
                   MIN(CASE WHEN mine = 1 THEN place END) AS best
            FROM (SELECT p.tournament_id AS tid, p.division AS div,
                         CASE WHEN {analytics._unknown_sql("p")} THEN 0 ELSE 1 END AS named,
                         CASE WHEN {mine} THEN 1 ELSE 0 END AS mine,
                         COALESCE(p.day2_flag, 0) AS day2, p.final_standing AS place,
                         COALESCE(p.record_wins, 0) AS w, COALESCE(p.record_losses, 0) AS l,
                         COALESCE(p.record_ties, 0) AS t
                  FROM players p WHERE 1=1 {flt_sql}) x
            GROUP BY tid, div
            """, tuple(mine_args) + tuple(flt_args))
        rows = [dict(r) for r in cur.fetchall()]
        info = _events_info(cur, [r["tid"] for r in rows])

    keys = ("known", "everyone", "known_day2", "deck", "wins", "losses", "ties", "deck_day2")
    events: dict = {}
    for r in rows:
        e = events.setdefault(r["tid"], dict.fromkeys(keys, 0) |
                              {"best": None, "day2": False, "listed": False})
        # A division counts once it has lists, as on every share of the site.
        # Unknown is measured on everybody: it is the players without one.
        listed = (r["tid"], r["div"]) in base["pairs"]
        if not (listed or unknown):
            continue
        e["listed"] = True
        e["day2"] = e["day2"] or bool(r["any_day2"])
        e["known"] += (r["named"] or 0) if listed else 0
        e["known_day2"] += (r["named_day2"] or 0) if listed else 0
        e["everyone"] += r["players"] or 0
        for k in ("deck", "wins", "losses", "ties", "deck_day2"):
            e[k] += r[k] or 0
        if r["best"] is not None:
            e["best"] = r["best"] if e["best"] is None else min(e["best"], r["best"])

    out = []
    for tid in sorted(events, key=_by_date(info)):
        e, t = events[tid], info.get(tid) or {}
        listed = e["listed"]
        out.append({
            "id": tid, "name": t.get("name"), "city": _city(t.get("location")), "date": t.get("date"),
            "players": e["known"],
            "deck_players": e["deck"] if listed else None,
            "share": _pct(e["deck"], e["everyone"] if unknown else e["known"]),
            "win_rate": _rate(e["wins"], e["losses"], e["ties"]),
            "games": e["wins"] + e["losses"] + e["ties"],
            "day2_rate": _pct(e["deck_day2"], e["deck"]) if e["day2"] else None,
            "field_day2_rate": _pct(e["known_day2"], e["known"]) if e["day2"] else None,
            "best_place": e["best"],
            "is_recent": tid in base["recent"],
        })
    return out


def deck_history(archetype: str, division: Optional[str] = None,
                 tournament_ids: Optional[list[int]] = None) -> list[dict]:
    """One row per event in scope, oldest first."""
    return analytics._cached_deck_call("deck_history", _history_uncached,
                                       archetype, division, tournament_ids)


# ---------- one deck, round by round ----------
def _by_round_uncached(archetype, division=None, tournament_ids=None):
    """From the rounds table. Each seat of the deck is one meeting, so a mirror
    gives two, as in the matchup table. A bye keeps a player in but meets nobody."""
    scope_sql, scope_args = db.tournament_scope_sql(tournament_ids, "r.tournament_id")
    mine, mine_args = _deck_sql(archetype, "me")
    div_sql, div_args = "", []
    if division and division != "all":
        div_sql, div_args = " AND me.division = ? ", [division]
    seats = []
    with db.db_cursor() as cur:
        for me, other, flip in (("player1_id", "player2_id", False),
                                ("player2_id", "player1_id", True)):
            cur.execute(
                f"""
                SELECT r.round_number AS rnd, r.tournament_id AS tid, me.division AS div,
                       opp.deck_archetype AS opp,
                       CASE WHEN opp.id IS NULL THEN 0 ELSE 1 END AS met,
                       r.result AS result, COUNT(*) AS n
                FROM players me
                JOIN rounds r ON r.{me} = me.id
                LEFT JOIN players opp ON opp.id = r.{other}
                WHERE {mine} AND {scope_sql} {div_sql}
                GROUP BY r.round_number, r.tournament_id, me.division, opp.deck_archetype,
                         CASE WHEN opp.id IS NULL THEN 0 ELSE 1 END, r.result
                """, tuple(mine_args) + tuple(scope_args) + tuple(div_args))
            seats += [(r["rnd"], r["tid"], r["div"], r["opp"], r["met"], r["result"],
                       r["n"], flip) for r in cur.fetchall()]

    day1_last = analytics._day1_last_rounds(tournament_ids) if seats else {}
    slot = {"win": 0, "loss": 1, "tie": 2}
    rounds: dict = {}
    for rnd, tid, div, opp, met, result, n, flip in seats:
        e = rounds.setdefault(rnd, {"still_in": 0, "meetings": 0, "record": [0, 0, 0],
                                    "days": set(), "opponents": {}, "named": 0})
        e["still_in"] += n
        last = day1_last.get((tid, div))
        if last is not None:
            e["days"].add(1 if rnd <= last else 2)
        if not met:
            continue
        e["meetings"] += n
        i = slot.get(result)
        if i is not None:
            if flip and i < 2:
                i = 1 - i
            e["record"][i] += n
        if analytics._is_unknown(opp):
            continue
        e["named"] += n
        o = e["opponents"].setdefault(analytics._family_of(opp), [0, 0, 0, 0])
        o[3] += n
        if i is not None:
            o[i] += n

    out = []
    for rnd in sorted(rounds):
        e = rounds[rnd]
        top = sorted(e["opponents"].items(), key=lambda kv: (-kv[1][3], kv[0]))[:_ROUND_OPPONENTS]
        out.append({
            "round": rnd,
            # None: this number was a Day 1 round at one event and Day 2 at another.
            "day": next(iter(e["days"])) if len(e["days"]) == 1 else None,
            "still_in": e["still_in"],
            "meetings": e["meetings"],
            "games": sum(e["record"]),
            "win_rate": _rate(*e["record"], digits=1),
            "thin": e["meetings"] < _ROUND_THIN,
            "opponents": [{
                "opponent": name, "display_name": analytics.deck_display_name(name),
                "share": _pct(o[3], e["named"], 1), "win_rate": _rate(*o[:3], digits=1),
                "games": sum(o[:3]), "meetings": o[3],
            } for name, o in top],
        })
    return out


def deck_by_round(archetype: str, division: Optional[str] = None,
                  tournament_ids: Optional[list[int]] = None) -> list[dict]:
    return analytics._cached_deck_call("deck_by_round", _by_round_uncached,
                                       archetype, division, tournament_ids)


# ---------- a name's other finishes ----------
# A name and a country are not a person. Finishes are only put side by side for
# Masters; Juniors and Seniors are children, and theirs are never joined.
_FINISH_SQL = (
    "SELECT p.id, p.name, p.division, p.deck_archetype, p.final_standing, "
    "p.record_wins, p.record_losses, p.record_ties, p.day2_flag, p.country, "
    "t.id AS tournament_id, t.name AS tournament_name, t.date AS tournament_date "
    "FROM players p JOIN tournaments t ON p.tournament_id = t.id ")


def _mark_partial(rows: list[dict]) -> list[dict]:
    partial = analytics.partial_event_ids(r["tournament_id"] for r in rows)
    for r in rows:
        if r["tournament_id"] in partial:
            r["partial"] = True
    return rows


def player_events(player_id: int, tournament_ids: Optional[list[int]] = None) -> Optional[dict]:
    """None when there is no such player."""
    with db.db_cursor() as cur:
        cur.execute(_FINISH_SQL + "WHERE p.id = ? AND t.scrape_status IN ('ok', 'success')",
                    (player_id,))
        me = cur.fetchone()
        if not me:
            return None
        me = dict(me)
        other = []
        if me["division"] == "masters" and (me["country"] or "").strip():
            scope_sql, scope_args = db.tournament_scope_sql(tournament_ids, "p.tournament_id")
            cur.execute(
                _FINISH_SQL + "WHERE p.name = ? AND p.country = ? AND p.division = 'masters' "
                f"AND p.tournament_id <> ? AND {scope_sql} "
                "ORDER BY t.date DESC, t.id DESC, p.id",
                (me["name"], me["country"], me["tournament_id"], *scope_args))
            other = [dict(r) | {"same_name": True} for r in cur.fetchall()]
        beside = {"prev": None, "next": None}
        if me["final_standing"] is not None:
            for key, op, order in (("prev", "<", "DESC"), ("next", ">", "ASC")):
                cur.execute(
                    "SELECT id, name, final_standing, deck_archetype FROM players "
                    "WHERE tournament_id = ? AND division = ? "
                    f"AND final_standing {op} ? ORDER BY final_standing {order}, id LIMIT 1",
                    (me["tournament_id"], me["division"], me["final_standing"]))
                row = cur.fetchone()
                beside[key] = dict(row) if row else None
    return {"same_name": True, "other": _mark_partial(other), **beside}


def group_finishes(rows: list[dict]) -> list[dict]:
    """Rows in finishing order -> groups by name and country, Masters only.
    Every other row stands alone. Groups keep the order of their best row."""
    groups: dict = {}
    for r in rows:
        joins = r["division"] == "masters" and (r["country"] or "").strip()
        key = (r["name"], r["country"]) if joins else r["id"]
        groups.setdefault(key, []).append(r)
    out = []
    for found in groups.values():
        first = found[0]
        # A place from an event that is still running is not a finish.
        places = [r["final_standing"] for r in found
                  if r["final_standing"] is not None and not r.get("partial")]
        out.append({
            "name": first["name"], "country": first["country"], "division": first["division"],
            "finishes": len(found), "best": min(places) if places else None,
            "rows": sorted(found, key=lambda r: (r["tournament_date"] or "", r["tournament_id"]),
                           reverse=True),
        })
    return out


def grouped_players(filters: str, args: list) -> list[dict]:
    """`filters` are AND conditions on players p and tournaments t.

    Whole groups only, about _GROUPED_MAX_ROWS rows at most: a count of
    finishes is never cut short."""
    with db.db_cursor() as cur:
        cur.execute(
            _FINISH_SQL + "WHERE 1=1 " + filters +
            " ORDER BY CASE WHEN p.final_standing IS NULL THEN 1 ELSE 0 END, "
            "p.final_standing ASC, t.date DESC, p.id", args)
        rows = [dict(r) for r in cur.fetchall()]
    out, taken = [], 0
    for group in group_finishes(_mark_partial(rows)):
        if out and taken + group["finishes"] > _GROUPED_MAX_ROWS:
            break
        out.append(group)
        taken += group["finishes"]
    return out


# ---------- winners ----------
def _winners_uncached(_name, division, tournament_ids):
    flt_sql, flt_args = analytics._player_filter(division, tournament_ids)
    with db.db_cursor() as cur:
        cur.execute(
            f"SELECT p.tournament_id AS tid, p.division AS div, COUNT(*) AS n "
            f"FROM players p WHERE 1=1 {flt_sql} GROUP BY p.tournament_id, p.division",
            tuple(flt_args))
        sizes = {(r["tid"], r["div"]): r["n"] for r in cur.fetchall()}
        cur.execute(
            f"SELECT p.tournament_id AS tid, p.division AS div, p.id AS player_id, p.name, "
            f"p.country, p.final_standing AS place, p.deck_archetype AS deck, "
            f"p.record_wins, p.record_losses, p.record_ties "
            f"FROM players p WHERE p.final_standing BETWEEN 1 AND 3 {flt_sql} "
            f"ORDER BY p.final_standing, p.id", tuple(flt_args))
        top: dict = {}
        for r in cur.fetchall():
            row = dict(r)
            top.setdefault((row.pop("tid"), row.pop("div")), []).append(row)
        info = _events_info(cur, [t for t, _ in sizes])
    partial = analytics.partial_event_ids(t for t, _ in sizes)
    newest = _by_date(info)
    keys = sorted(sizes, key=lambda k: _DIVISION_ORDER.get(k[1], 9))
    keys.sort(key=lambda k: newest(k[0]), reverse=True)
    out = []
    for tid, div in keys:
        t = info.get(tid) or {}
        out.append({
            "tournament_id": tid, "name": t.get("name"), "city": _city(t.get("location")),
            "date": t.get("date"), "division": div, "players": sizes[(tid, div)],
            "partial": tid in partial,
            # Standings that stop mid event name no winner.
            "top": [] if tid in partial else top.get((tid, div), []),
        })
    return out


def winners(division: Optional[str] = None,
            tournament_ids: Optional[list[int]] = None) -> list[dict]:
    """Per event and division, the top 3. Newest event first."""
    return analytics._cached_deck_call("winners", _winners_uncached,
                                       None, division, tournament_ids)


# ---------- one matchup, per version of the asked deck ----------
def matchup_by_version(archetype: str, opponent: str, division: Optional[str] = None,
                       tournament_ids: Optional[list[int]] = None,
                       tournament: Optional[int] = None, round_number: Optional[int] = None,
                       skip: tuple = (), opponent_exact: bool = False) -> dict:
    def compute(_archetype, _division, _ids):
        mine = analytics._archetypes_for_label(archetype)
        theirs = [opponent] if opponent_exact else analytics._archetypes_for_label(opponent)
        in_mine, in_theirs = ",".join("?" * len(mine)), ",".join("?" * len(theirs))
        scope_sql, scope_args = db.tournament_scope_sql(tournament_ids, "r.tournament_id")
        more, more_args = "", []
        if division and division != "all":
            more += " AND me.division = ? "
            more_args.append(division)
        if tournament is not None:
            more += " AND r.tournament_id = ? "
            more_args.append(tournament)
        if round_number is not None:
            more += " AND r.round_number = ? "
            more_args.append(round_number)
        if skip:
            more += f" AND r.tournament_id NOT IN ({','.join('?' * len(skip))}) "
            more_args.extend(skip)
        slot = {"win": 0, "loss": 1, "tie": 2}
        tally: dict = {}
        with db.db_cursor() as cur:
            for me, other, flip in (("player1_id", "player2_id", False),
                                    ("player2_id", "player1_id", True)):
                cur.execute(
                    f"""
                    SELECT me.deck_archetype AS version, r.result AS result, COUNT(*) AS n
                    FROM players me
                    JOIN rounds r ON r.{me} = me.id
                    JOIN players opp ON opp.id = r.{other}
                    WHERE me.deck_archetype IN ({in_mine}) AND opp.deck_archetype IN ({in_theirs})
                      AND r.result IN ('win', 'loss', 'tie') AND {scope_sql} {more}
                    GROUP BY me.deck_archetype, r.result
                    """, (*mine, *theirs, *scope_args, *more_args))
                for r in cur.fetchall():
                    i = slot[r["result"]]
                    if flip and i < 2:
                        i = 1 - i
                    tally.setdefault(r["version"], [0, 0, 0])[i] += r["n"]

        def line(w, lost, t):
            return {"wins": w, "losses": lost, "ties": t, "games": w + lost + t,
                    "win_rate": _rate(w, lost, t, digits=1)}
        versions = [{"version": v, **line(*rec)} for v, rec in tally.items()]
        versions.sort(key=lambda r: (-r["games"], r["version"]))
        total = [sum(rec[i] for rec in tally.values()) for i in range(3)]
        return {"archetype": archetype, "opponent": opponent,
                "versions": versions, "total": line(*total)}

    name = ("matchup_by_version", opponent, tournament, round_number, tuple(skip), opponent_exact)
    return analytics._cached_deck_call(repr(name), compute, archetype, division, tournament_ids)
