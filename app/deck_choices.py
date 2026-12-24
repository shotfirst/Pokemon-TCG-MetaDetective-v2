"""Deck page choice signals: version splits, card adoption trend, card lift.

Pure functions take plain data; `compute_for_deck` and the readers use the
database. Everything is keyed on the family label and computed after each
scrape, for divisions masters and all and scopes current and last6w.
"""
import logging
import sys
import threading
import time
from collections import defaultdict
from typing import Optional

from . import config as _config
from . import db
from .chance import bar_for, beats_chance, rate_gap

log = logging.getLogger(__name__)

MIN_SIDE = 30
CUT_MAX = 32
SUPPORTED_DIVISIONS = ("masters", "all")
SUPPORTED_SCOPES = ("current", "last6w")
MAX_CHOICES = 3
VERSION_MIN_GAP = 1.5  # points between two versions before one can be the better one
DEDUPE_OVERLAP = 0.90
TREND_MIN_LISTS = 20
TREND_MIN_PTS = 20.0
TREND_MIN_COPIES = 0.5
LIFT_MIN_GAMES_VS = 60
LIFT_MIN_SIDE_GAMES = 30
LIFT_ADOPT_LO, LIFT_ADOPT_HI = 10.0, 90.0
LIFT_EDGE = 3.0
MAX_DECKS = 60
MIN_DECK_LISTS = 60
EXCLUDED_OPPONENTS = {"unknown", "other", ""}
# Stored rows carry the rules they were made by. Rows of an older version have
# none, so they are never shown and are made again.
RULES = 1
NO_CLEAR_CARD = "No single card clearly changes this matchup."


def card_key(name: str, card_type: Optional[str]) -> str:
    return sys.intern(f"{name}|{card_type or 'Other'}")


def _rate(w, l, t):
    games = w + l + t
    return (w + 0.5 * t) * 100 / games if games else None


def _bits(mask: int):
    """Indexes of the set bits, lowest first."""
    out = []
    while mask:
        low = mask & -mask
        out.append(low.bit_length() - 1)
        mask ^= low
    return out


def side_stats(mask: int, rows) -> dict:
    """Stats for the players whose bit is set; rows[i] = (w, l, t, day2, standing)."""
    w = l = t = d2 = cut = 0
    idx = _bits(mask)
    for i in idx:
        rw, rl, rt, day2, standing = rows[i]
        w += rw; l += rl; t += rt
        d2 += 1 if day2 else 0
        cut += 1 if (standing is not None and 1 <= standing <= CUT_MAX) else 0
    n = len(idx)
    rate = _rate(w, l, t)
    return {"players": n, "wr": None if rate is None else round(rate, 1),
            "d2": round(d2 * 100 / n, 1) if n else None, "cut": cut,
            "_rate": rate}


def choose_versions(masks1, masks2, total, rows) -> list:
    """Top split rows (kind A and B), best first, near duplicates dropped.

    masks1[card] / masks2[card]: bit i set when player i runs 1+ / 2+ copies.

    Every split is a fact worth reading; `clear` is the licence to name a better
    side. A deck has some 40 to 80 splits and the page shows the widest ones, so
    the bar rises with the number tried (Bonferroni): over a whole deck without
    any real difference, 1 page in 20 names a winner. No floor on players: a
    small side has a large standard error, which is the floor. Clear splits come
    first, so the page never leads with a gap that chance explains.
    """
    everyone = (1 << total) - 1
    cands = []
    for card, m1 in masks1.items():
        n1 = m1.bit_count()
        adopt = n1 * 100.0 / total if total else 0
        m2 = masks2.get(card, 0)
        share2 = m2.bit_count() * 100.0 / total if total else 0
        options = []
        if 20 <= adopt <= 80:
            options.append(("A", m1, everyone & ~m1, adopt))
        if adopt >= 80 and 20 <= share2 <= 80:
            options.append(("B", m2, m1 & ~m2, share2))
        for kind, with_m, without_m, shown in options:
            if with_m.bit_count() < MIN_SIDE or without_m.bit_count() < MIN_SIDE:
                continue
            a, b = side_stats(with_m, rows), side_stats(without_m, rows)
            if a["_rate"] is None or b["_rate"] is None:
                continue
            delta = a["_rate"] - b["_rate"]
            score = min(a["players"], b["players"]) * abs(delta)
            _gap, se = rate_gap(*([rows[i][:3] for i in _bits(m)] for m in (with_m, without_m)))
            cands.append({"card": card, "kind": kind, "adoption": round(shown, 1), "se": se,
                          "with": a, "without": b, "delta": round(delta, 1),
                          "score": score, "_with_mask": with_m})
    for c in cands:
        # Copies splits (kind B) compare only the lists that run the card.
        bar = bar_for(len(cands), c["with"]["players"] + c["without"]["players"])
        c["tested"] = len(cands)
        c["clear"] = beats_chance(c["delta"], c["se"], bar, VERSION_MIN_GAP)
    cands.sort(key=lambda c: (not c["clear"], -c["score"], c["card"], c["kind"]))
    chosen = []
    for c in cands:
        if len(chosen) >= MAX_CHOICES:
            break
        size = c["_with_mask"].bit_count()
        dup = any((c["_with_mask"] & k["_with_mask"]).bit_count() >= DEDUPE_OVERLAP * size
                  for k in chosen)
        if not dup:
            chosen.append(c)
    return chosen


def trend_rows(lists, meta, event_order) -> list:
    """Adoption change between the three newest events and the earlier ones."""
    recent_events = set(event_order[:3])
    recent = [p for p in lists if meta[p]["tid"] in recent_events]
    earlier = [p for p in lists if meta[p]["tid"] not in recent_events]
    if len(recent) < TREND_MIN_LISTS or len(earlier) < TREND_MIN_LISTS:
        return []
    cards = set()
    for p in lists:
        cards.update(lists[p])

    def agg(group):
        out = {}
        for p in group:
            for c, q in lists[p].items():
                n, tot = out.get(c, (0, 0))
                out[c] = (n + 1, tot + q)
        return out
    r, e = agg(recent), agg(earlier)
    rows = []
    for c in cards:
        rn, rt = r.get(c, (0, 0))
        en, et = e.get(c, (0, 0))
        r_ad, e_ad = rn * 100.0 / len(recent), en * 100.0 / len(earlier)
        r_avg = rt / rn if rn else 0.0
        e_avg = et / en if en else 0.0
        d_pts = r_ad - e_ad
        # Copy-count moves need the card in 10+ lists on each side, or one odd list swings it.
        d_cop = (r_avg - e_avg) if (rn >= 10 and en >= 10) else 0.0
        if abs(d_pts) >= TREND_MIN_PTS or abs(d_cop) >= TREND_MIN_COPIES:
            rows.append({"card": c, "recent_adoption": round(r_ad, 1),
                         "earlier_adoption": round(e_ad, 1),
                         "recent_avg": round(r_avg, 2), "earlier_avg": round(e_avg, 2),
                         "delta_pts": round(d_pts, 1), "delta_copies": round(d_cop, 2),
                         "recent_lists": len(recent), "earlier_lists": len(earlier)})
    return rows


def arrow_text(delta_pts, delta_copies) -> Optional[str]:
    if delta_pts is not None and abs(delta_pts) >= TREND_MIN_PTS:
        return ("\u25B2 +%d pts" % round(delta_pts)) if delta_pts > 0 else ("\u25BC \u2212%d pts" % round(-delta_pts))
    if delta_copies is not None and abs(delta_copies) >= TREND_MIN_COPIES:
        return ("\u25B2 +%.1f copies" % delta_copies) if delta_copies > 0 else ("\u25BC \u2212%.1f copies" % -delta_copies)
    return None


def flex_cards(lists) -> dict:
    """card_key -> adoption percent for cards that vary (consensus flex cards)."""
    total = len(lists)
    dist = defaultdict(lambda: defaultdict(int))
    for cards in lists.values():
        for c, q in cards.items():
            dist[c][q] += 1
    out = {}
    for c, d in dist.items():
        shared = max((q for q in d
                      if sum(n for v, n in d.items() if v >= q) * 100 >= total * 80),
                     default=0)
        if max(d) > shared:
            out[c] = sum(d.values()) * 100.0 / total
    return out


def _game_spread(w, l, t, p) -> float:
    """Variance of one game around rate p; the added win and loss keep a sweep
    from looking certain."""
    return ((w + 1) * (1 - p) ** 2 + (l + 1) * p ** 2 + t * (0.5 - p) ** 2) / (w + l + t + 2)


def lift_rows(lists, flex, opp_counts, opp_share, family_of=lambda name: name) -> list:
    """One row per flex card and opponent: win rate with and without the card,
    and what the card does in general, with standard errors (SE) for both.

    opp_counts: opponent -> {pid: [w, l, t]} for list owners.

    `general` is the same with minus without gap over every opponent of another
    family, each game measured against the deck's own rate in that matchup, so
    a card met by easier opponents gains nothing. Good players run some cards
    more often: that shows up against everybody, so it is part of `general` and
    goes when the reader takes it off. All SEs count players, not games.
    """
    names, spread, base, fams = [], [], [], []
    by_pid: dict = {}
    all_w = all_l = all_t = 0
    whole_spread = 0.0
    for opp, per_pid in opp_counts.items():
        w, l, t = (sum(r[i] for r in per_pid.values()) for i in range(3))
        n = w + l + t
        if not n:
            continue
        p = (w + 0.5 * t) / n
        o = len(names)
        names.append(opp); base.append(p); fams.append(family_of(opp))
        spread.append(_game_spread(w, l, t, p))
        whole_spread += spread[o] * n
        all_w += w; all_l += l; all_t += t
        for pid, (pw, pl, pt) in per_pid.items():
            games = pw + pl + pt
            if games:
                by_pid.setdefault(pid, []).append((o, pw + 0.5 * pt - p * games, games))
    all_games = all_w + all_l + all_t
    if not all_games:
        return []
    whole_spread /= all_games
    # Per player: distance from expectation and games, in total and per family.
    whole, by_fam = {}, {}
    for pid, rows in by_pid.items():
        whole[pid] = (sum(r[1] for r in rows), sum(r[2] for r in rows))
        parts: dict = {}
        for o, off, games in rows:
            f = parts.setdefault(fams[o], [0.0, 0])
            f[0] += off; f[1] += games
        by_fam[pid] = parts

    def tally(pids):
        """Sums of distance, squared distance and games: per opponent, per
        family (with the product with the player's total), and overall."""
        per_opp = [[0.0, 0.0, 0] for _ in names]
        per_fam = {f: [0.0, 0.0, 0.0, 0] for f in fams}
        total = [0.0, 0.0, 0]
        for pid in pids:
            off_all, games_all = whole[pid]
            total[0] += off_all; total[1] += off_all * off_all; total[2] += games_all
            for o, off, games in by_pid[pid]:
                x = per_opp[o]
                x[0] += off; x[1] += off * off; x[2] += games
            for f, (off, games) in by_fam[pid].items():
                x = per_fam[f]
                x[0] += off; x[1] += off * off; x[2] += off * off_all; x[3] += games
        return per_opp, per_fam, total

    every = tally(by_pid)

    def rest(part):
        """What is left of `every` without `part`: the lists without the card."""
        return ([[a - b for a, b in zip(x, y)] for x, y in zip(every[0], part[0])],
                {f: [a - b for a, b in zip(every[1][f], part[1][f])] for f in every[1]},
                [a - b for a, b in zip(every[2], part[2])])

    def side_var(squares, games, one_game):
        return max(max(0.0, squares) / games ** 2, one_game / games)

    out = []
    for card, adopt in flex.items():
        if not (LIFT_ADOPT_LO <= adopt <= LIFT_ADOPT_HI):
            continue
        a = tally(pid for pid in by_pid if card in lists[pid])
        b = rest(a)
        general = {}
        for f in every[1]:
            sides = []
            for _per_opp, per_fam, total in (a, b):
                off, squares, product, games = per_fam[f]
                left = total[2] - games
                if left <= 0:
                    break
                sides.append(((total[0] - off) / left,
                              side_var(total[1] - 2 * product + squares, left, whole_spread)))
            if len(sides) == 2:
                general[f] = ((sides[0][0] - sides[1][0]) * 100,
                              (sides[0][1] + sides[1][1]) ** 0.5 * 100)
        for o, opp in enumerate(names):
            (off_a, sq_a, ga), (off_b, sq_b, gb) = a[0][o], b[0][o]
            if (ga + gb < LIFT_MIN_GAMES_VS or ga < LIFT_MIN_SIDE_GAMES
                    or gb < LIFT_MIN_SIDE_GAMES):
                continue
            ra, rb = (base[o] + off_a / ga) * 100, (base[o] + off_b / gb) * 100
            gen, gen_se = general.get(fams[o]) or (None, None)
            out.append({"card": card, "opponent": opp, "games_with": ga,
                        "rate_with": round(ra, 1), "games_without": gb,
                        "rate_without": round(rb, 1), "lift": round(ra - rb, 1),
                        "opp_share": round(opp_share.get(opp, 0.0), 2),
                        "se_with": side_var(sq_a, ga, spread[o]) ** 0.5 * 100,
                        "se_without": side_var(sq_b, gb, spread[o]) ** 0.5 * 100,
                        "general": gen, "general_se": gen_se})
    return out


# ---------- database side ----------

def _scope_ids(scope_key: str):
    from . import analytics
    return analytics.last6w_tournament_ids() if scope_key == "last6w" else None


def _marker_present(cur, table, arch, div, scope_key) -> bool:
    if table == "deck_version_choices":
        cur.execute("SELECT 1 FROM deck_version_choices WHERE archetype=? AND division=? "
                    "AND scope_key=? AND rank=0 AND rules=?", (arch, div, scope_key, RULES))
    elif table == "deck_card_trend":
        cur.execute("SELECT 1 FROM deck_card_trend WHERE archetype=? AND division=? "
                    "AND scope_key=? AND card_key=''", (arch, div, scope_key))
    else:
        cur.execute("SELECT 1 FROM deck_card_lift WHERE archetype=? AND division=? "
                    "AND scope_key=? AND card_key='' AND opponent='' AND rules=?",
                    (arch, div, scope_key, RULES))
    return cur.fetchone() is not None


def _load_lists(arch, division, tids):
    """Complete lists as {pid: {card_key: qty}}, plus printings and player meta."""
    from . import analytics
    from .deck_consensus import is_complete_list
    lists, printing = {}, defaultdict(dict)
    for pid, _day2, cards in analytics._stream_player_lists(arch, division, tids):
        if not is_complete_list(cards):
            continue
        qty = defaultdict(int)
        for c in cards:
            k = card_key(c["card_name"], c["card_type"])
            qty[k] += c["quantity"]
            if c.get("set_code") and k not in printing:
                printing[k] = (c["set_code"], c.get("card_number"))
        lists[pid] = dict(qty)
    meta, event_dates = {}, {}
    if lists:
        names = analytics._archetypes_for_label(arch)
        ph = ",".join("?" * len(names))
        flt, args = analytics._player_filter(division, tids)
        with db.db_cursor() as cur:
            cur.execute(
                f"SELECT p.id, p.tournament_id, t.date, p.day2_flag, p.final_standing, "
                f"p.record_wins, p.record_losses, p.record_ties FROM players p "
                f"JOIN tournaments t ON t.id = p.tournament_id "
                f"WHERE p.deck_archetype IN ({ph}) {flt}",
                tuple(names) + tuple(args))
            for r in cur.fetchall():
                pid = int(r["id"])
                if pid not in lists:
                    continue
                meta[pid] = {"tid": int(r["tournament_id"]), "day2": int(r["day2_flag"] or 0),
                             "standing": r["final_standing"],
                             "w": int(r["record_wins"] or 0), "l": int(r["record_losses"] or 0),
                             "t": int(r["record_ties"] or 0)}
                event_dates[int(r["tournament_id"])] = (r["date"] or "", int(r["tournament_id"]))
        lists = {p: v for p, v in lists.items() if p in meta}
    order = sorted(event_dates, key=lambda t: event_dates[t], reverse=True)
    return lists, printing, meta, order


def _opp_counts(arch, division, tids, lists):
    from . import analytics
    names = set(analytics._archetypes_for_label(arch)) | {arch}
    ph = ",".join("?" * len(names))
    scope_sql, scope_args = db.tournament_scope_sql(tids, "r.tournament_id")
    div_sql, div_args = "", []
    if division and division.lower() != "all":
        div_sql, div_args = " AND {side}.division = ? ", [division.lower()]
    per = defaultdict(lambda: defaultdict(lambda: [0, 0, 0]))
    with db.db_cursor() as cur:
        for me, opp, flip in (("p1", "p2", False), ("p2", "p1", True)):
            cur.execute(
                f"SELECT r.result AS result, {me}.id AS pid, {opp}.deck_archetype AS opp "
                f"FROM rounds r JOIN players p1 ON r.player1_id = p1.id "
                f"JOIN players p2 ON r.player2_id = p2.id "
                f"WHERE r.result IS NOT NULL AND {me}.deck_archetype IN ({ph}) "
                f"AND {scope_sql} {div_sql.format(side=me)}",
                tuple(names) + tuple(scope_args) + tuple(div_args))
            for r in cur:
                o = r["opp"] or "Unknown"
                if o in names or o.strip().lower() in EXCLUDED_OPPONENTS:
                    continue
                res = r["result"]
                if flip and res in ("win", "loss"):
                    res = "loss" if res == "win" else "win"
                idx = {"win": 0, "loss": 1, "tie": 2}.get(res)
                if idx is None:
                    continue
                if r["pid"] in lists:
                    per[o][r["pid"]][idx] += 1
    return per


def compute_for_deck(arch: str, division: str, scope_key: str) -> bool:
    """Compute and store whichever parts are enabled and missing. True if work ran."""
    from . import analytics
    flags = _config.FEATURE_FLAGS
    tids = _scope_ids(scope_key)
    div_arg = None if division == "all" else division
    need = {}
    with db.db_cursor() as cur:
        for key, table in (("version_choices", "deck_version_choices"),
                           ("card_trend", "deck_card_trend"),
                           ("card_lift", "deck_card_lift")):
            need[key] = flags.get(key, True) and not _marker_present(
                cur, table, arch, division, scope_key)
    if not any(need.values()):
        return False
    lists, printing, meta, order = _load_lists(arch, div_arg, tids)
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    def split(k):
        name, _, _t = k.partition("|")
        sc, num = printing.get(k, (None, None))
        return name, sc, num

    with db.db_cursor(commit=True) as cur:
        if need["version_choices"]:
            cur.execute("DELETE FROM deck_version_choices WHERE archetype=? AND division=? AND scope_key=?",
                        (arch, division, scope_key))
            rows = [(arch, division, scope_key, "", "", None, None, "", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.0, 0, now,
                     None, 0, 0, RULES)]
            if len(lists) >= MIN_SIDE * 2:
                order_ids = sorted(lists)
                rows_ix = [(meta[p]["w"], meta[p]["l"], meta[p]["t"], meta[p]["day2"],
                            meta[p]["standing"]) for p in order_ids]
                sets1, sets2 = defaultdict(int), defaultdict(int)
                for i, pid in enumerate(order_ids):
                    bit = 1 << i
                    for c, q in lists[pid].items():
                        sets1[c] |= bit
                        if q >= 2:
                            sets2[c] |= bit
                for rank, c in enumerate(choose_versions(sets1, sets2, len(lists), rows_ix), 1):
                    name, sc, num = split(c["card"])
                    w, wo = c["with"], c["without"]
                    rows.append((arch, division, scope_key, c["card"], name, sc, num, c["kind"],
                                 w["players"], w["wr"], w["d2"], w["cut"],
                                 wo["players"], wo["wr"], wo["d2"], wo["cut"],
                                 c["delta"], round(c["score"], 1), rank, c["adoption"], len(lists), now,
                                 round(c["se"], 2), c["tested"], int(c["clear"]), RULES))
            cur.executemany(
                "INSERT INTO deck_version_choices (archetype, division, scope_key, card_key, card_name, "
                "set_code, card_number, split_kind, with_players, with_wr, with_d2, with_cut, "
                "without_players, without_wr, without_d2, without_cut, delta_wr, score, rank, "
                "adoption, total_lists, computed_at, se, tested, clear, rules) "
                "VALUES (" + ",".join("?" * 26) + ")",
                rows)
        if need["card_trend"]:
            cur.execute("DELETE FROM deck_card_trend WHERE archetype=? AND division=? AND scope_key=?",
                        (arch, division, scope_key))
            rows = [(arch, division, scope_key, "", 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0, 0, now)]
            for r in trend_rows(lists, meta, order):
                rows.append((arch, division, scope_key, r["card"], r["recent_adoption"],
                             r["earlier_adoption"], r["recent_avg"], r["earlier_avg"],
                             r["delta_pts"], r["delta_copies"], r["recent_lists"],
                             r["earlier_lists"], now))
            cur.executemany(
                "INSERT INTO deck_card_trend (archetype, division, scope_key, card_key, recent_adoption, "
                "earlier_adoption, recent_avg, earlier_avg, delta_pts, delta_copies, recent_lists, "
                "earlier_lists, computed_at) VALUES (" + ",".join("?" * 13) + ")", rows)
        if need["card_lift"]:
            cur.execute("DELETE FROM deck_card_lift WHERE archetype=? AND division=? AND scope_key=?",
                        (arch, division, scope_key))
            rows = [(arch, division, scope_key, "", "", 0, 0.0, 0, 0.0, 0.0, 0.0, now,
                     None, None, None, None, RULES)]
            if len(lists) >= MIN_SIDE * 2:
                flex = flex_cards(lists)
                opp = _opp_counts(arch, div_arg, tids, lists) if flex else {}
                shares = {}
                if opp:
                    for r in analytics.read_field_stats(div_arg, None if scope_key == "last6w" else tids,
                                                        "variant", scope=("last6w" if scope_key == "last6w" else None)):
                        shares[r["archetype"]] = r["usage_share"] or 0.0
                    # Opponents here are versions, so each takes its own share, never its family's.
                    opp_share = {o: shares.get(o, 0.0) for o in opp}
                    for r in lift_rows(lists, flex, opp, opp_share, analytics._family_of):
                        rows.append((arch, division, scope_key, r["card"], r["opponent"],
                                     r["games_with"], r["rate_with"], r["games_without"],
                                     r["rate_without"], r["lift"], r["opp_share"], now,
                                     r["se_with"], r["se_without"], r["general"],
                                     r["general_se"], RULES))
            cur.executemany(
                "INSERT INTO deck_card_lift (archetype, division, scope_key, card_key, opponent, "
                "games_with, rate_with, games_without, rate_without, lift, opp_share, computed_at, "
                "se_with, se_without, general, general_se, rules) "
                "VALUES (" + ",".join("?" * 17) + ")", rows)
    return True


def warm(deadline: Optional[float] = None, logger=None) -> int:
    """Compute missing rows for the top decks of each supported division and scope."""
    from . import analytics
    _log = logger or log
    flags = _config.FEATURE_FLAGS
    if not any(flags.get(k, True) for k in ("version_choices", "card_trend", "card_lift")):
        return 0
    done = 0
    for scope_key in SUPPORTED_SCOPES:
        scope = "last6w" if scope_key == "last6w" else None
        for division in SUPPORTED_DIVISIONS:
            div_arg = None if division == "all" else division
            stats = analytics.read_field_stats(div_arg, None, "family", scope=scope)
            decks = [r["archetype"] for r in stats if (r["players"] or 0) >= MIN_DECK_LISTS][:MAX_DECKS]
            for arch in decks:
                if deadline is not None and time.monotonic() > deadline:
                    _log.info("Deck choices warmup out of budget at %s/%s", scope_key, division)
                    return done
                try:
                    if compute_for_deck(arch, division, scope_key):
                        done += 1
                except Exception:  # noqa: BLE001
                    _log.exception("Deck choices failed for %s/%s/%s", arch, division, scope_key)
    return done


_warm_lock = threading.Lock()


def spawn_warm(logger=None, lock=None) -> None:
    """Single-flight background compute, started after the analytics warmup ends."""
    def _run():
        if not _warm_lock.acquire(blocking=False):
            return
        try:
            from . import analytics
            analytics.wait_for_warmup(timeout=300)
            warm(deadline=time.monotonic() + 900, logger=logger)
        except Exception:  # noqa: BLE001
            (logger or log).exception("Deck choices warmup failed (non-fatal)")
        finally:
            _warm_lock.release()
    threading.Thread(target=_run, daemon=True, name="deck-choices-warm").start()


def invalidate() -> None:
    for table in ("deck_version_choices", "deck_card_trend", "deck_card_lift"):
        try:
            with db.db_cursor(commit=True) as cur:
                cur.execute(f"DELETE FROM {table}")
        except Exception as exc:  # noqa: BLE001
            if "no such table" not in str(exc) and "does not exist" not in str(exc):
                raise


# ---------- readers ----------

def supported(division: Optional[str], tournament_ids, scope: Optional[str]):
    """(division label, scope_key) when computed for this request, else None."""
    div = (division or "all").lower()
    if div not in SUPPORTED_DIVISIONS or (tournament_ids and scope != "last6w"):
        return None
    return div, ("last6w" if scope == "last6w" else "current")


def read_version_choices(arch, div, scope_key) -> list:
    with db.db_cursor() as cur:
        cur.execute("SELECT * FROM deck_version_choices WHERE archetype=? AND division=? "
                    "AND scope_key=? AND rank > 0 AND rules=? ORDER BY rank",
                    (arch, div, scope_key, RULES))
        rows = [dict(r) for r in cur.fetchall()]
    for r in rows:
        r["clear"] = bool(r["clear"])
        r["with_label"] = (f"Runs 2+ {r['card_name']} ({r['adoption']:.0f}%)" if r["split_kind"] == "B"
                           else f"Runs {r['card_name']} ({r['adoption']:.0f}%)")
    return rows


def read_card_trend(arch, div, scope_key) -> dict:
    with db.db_cursor() as cur:
        cur.execute("SELECT * FROM deck_card_trend WHERE archetype=? AND division=? "
                    "AND scope_key=? AND card_key != ''", (arch, div, scope_key))
        rows = [dict(r) for r in cur.fetchall()]
    out = {}
    for r in rows:
        txt = arrow_text(r["delta_pts"], r["delta_copies"])
        if txt:
            out[r["card_key"]] = {"delta_pts": r["delta_pts"], "delta_copies": r["delta_copies"],
                                  "arrow_text": txt}
    return out


def card_lift_available(arch, div, scope_key) -> bool:
    with db.db_cursor() as cur:
        cur.execute("SELECT 1 FROM deck_card_lift WHERE archetype=? AND division=? "
                    "AND scope_key=? AND card_key != '' AND rules=? LIMIT 1",
                    (arch, div, scope_key, RULES))
        return cur.fetchone() is not None


def pool_lift(rows, family_of) -> list:
    """One row per card and opponent family from rows per opponent version.

    Rates are weighted by games, so a version met 10 times never counts as much
    as one met 1,000 times. Shares of the versions add up to the family's.
    """
    groups = {}
    for r in rows:
        groups.setdefault((r["card_key"], family_of(r["opponent"])), []).append(r)
    out = []
    for (_card, family), part in groups.items():
        def mean(rate, games):
            n = sum(p[games] or 0 for p in part)
            return (sum((p[rate] or 0) * (p[games] or 0) for p in part) / n if n else None), n
        with_rate, with_n = mean("rate_with", "games_with")
        without_rate, without_n = mean("rate_without", "games_without")
        if with_rate is None or without_rate is None:
            continue

        def error(se, games, n):
            if any(p.get(se) is None for p in part):
                return None
            return sum((p[se] * p[games] / n) ** 2 for p in part) ** 0.5
        out.append({**part[0], "opponent": family,
                    "se_with": error("se_with", "games_with", with_n),
                    "se_without": error("se_without", "games_without", without_n),
                    "games_with": with_n, "games_without": without_n,
                    "rate_with": round(with_rate, 1), "rate_without": round(without_rate, 1),
                    "lift": round(with_rate - without_rate, 1),
                    "opp_share": round(sum(p["opp_share"] or 0 for p in part), 2)})
    return out


def own_effect(row) -> dict:
    """The stored row with `lift` as the card's effect in this matchup alone: the
    gap with and without it, less the gap it shows against everybody else.

    `clear` is the only licence to call it an effect: 3 standard errors and
    LIFT_EDGE points. `raw_lift` is the plain gap between the two rates."""
    raw, general = row["lift"], row.get("general")
    parts = (row.get("se_with"), row.get("se_without"), row.get("general_se"))
    known = general is not None and all(p is not None for p in parts)
    se = sum(p * p for p in parts) ** 0.5 if known else None
    lift = round(raw - general, 1) if known else raw
    out = {k: v for k, v in row.items() if k not in ("se_with", "se_without", "general_se", "rules")}
    out.update(lift=lift, raw_lift=raw, se=None if se is None else round(se, 2),
               general=None if general is None else round(general, 1),
               clear=beats_chance(lift, se, minimum=LIFT_EDGE))
    return out


def read_card_lift(arch, div, scope_key, card: Optional[str] = None,
                   opponent: Optional[str] = None, family_of=None) -> dict:
    with db.db_cursor() as cur:
        if card:
            cur.execute("SELECT * FROM deck_card_lift WHERE archetype=? AND division=? AND scope_key=? "
                        "AND rules=? AND card_key=?", (arch, div, scope_key, RULES, card))
        elif opponent and family_of:
            cur.execute("SELECT * FROM deck_card_lift WHERE archetype=? AND division=? AND scope_key=? "
                        "AND rules=? AND card_key != ''", (arch, div, scope_key, RULES))
        elif opponent:
            cur.execute("SELECT * FROM deck_card_lift WHERE archetype=? AND division=? AND scope_key=? "
                        "AND rules=? AND opponent=?", (arch, div, scope_key, RULES, opponent))
        else:
            return {"card": None, "adoption": None, "answers": [], "hurts": [],
                    "no_effect_count": 0, "rows": [], "message": None}
        rows = [dict(r) for r in cur.fetchall()]
        if family_of:
            if opponent:
                want = family_of(opponent)
                rows = [r for r in rows if family_of(r["opponent"]) == want]
            rows = pool_lift(rows, family_of)
        trend = None
        if card:
            cur.execute("SELECT * FROM deck_card_trend WHERE archetype=? AND division=? AND scope_key=? "
                        "AND card_key=?", (arch, div, scope_key, card))
            t = cur.fetchone()
            trend = dict(t) if t else None

    def shape(r):
        thin = (r["games_with"] + r["games_without"]) < 100
        return {**r, "relevance": round(r["lift"] * (r["opp_share"] or 0), 3), "thin": thin}
    rows = [shape(own_effect(r)) for r in rows]
    out = {"card": card, "opponent": opponent, "adoption": None,
           "trend": ({"delta_pts": trend["delta_pts"], "delta_copies": trend["delta_copies"],
                      "arrow_text": arrow_text(trend["delta_pts"], trend["delta_copies"])}
                     if trend else None)}
    clear = [r for r in rows if r["clear"]]
    if card:
        answers = sorted([r for r in clear if r["lift"] > 0], key=lambda r: -r["relevance"])[:3]
        hurts = sorted([r for r in clear if r["lift"] < 0], key=lambda r: r["relevance"])[:2]
        out.update({"answers": answers, "hurts": hurts,
                    "no_effect_count": len(rows) - len(clear), "rows": rows, "message": None})
    else:
        top = sorted(clear, key=lambda r: -abs(r["relevance"]))[:5]
        out.update({"answers": [], "hurts": [], "no_effect_count": len(rows) - len(clear),
                    "rows": top, "message": None if top else NO_CLEAR_CARD})
    return out
