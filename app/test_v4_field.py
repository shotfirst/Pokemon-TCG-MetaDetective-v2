"""v4 field rules, proved on a synthetic SQLite database with the real schema.

Six events in three divisions: five with lists and Day 2, and the newest one
like Las Vegas on 4 Dec 2026: no lists, everybody Unknown, results stop at
round 6. Run this file as `python3 -m app.test_v4_field PATH` to write the
database to PATH for a manual look."""
import json
import os
import random
import sys
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from datetime import date, timedelta
from unittest.mock import patch

from . import analytics, config, db, scrape_state, scraper
from .field_math import field_rate

# deck: (weight, strength). Three families have versions; "Basic Box" has one.
DECKS = {
    "Dragapult Dusknoir": (16, 3), "Dragapult Blaziken": (9, 1), "Dragapult": (4, 0),
    "Gardevoir": (12, 0), "Basic Box": (8, 4), "Alakazam Dudunsparce": (7, -2),
    "Alakazam": (3, -3), "N's Zoroark": (7, 1), "Slowking": (6, 2),
    "Raging Bolt": (5, -1), "Mega Lucario": (5, 0), "Crustle": (4, 5),
    "Festival Lead": (4, -4), "Ogerpon Box": (3, 1), "Mew Box": (3, -5),
    "Seaking": (2, 2), "Other": (2, -3),
}
SIZES = {"masters": 260, "seniors": 90, "juniors": 70}
DAY1 = {"masters": 9, "seniors": 8, "juniors": 7}
DAY2 = 4
LATE = 6  # id of the unpublished event


def _simulate(rng, n, day1, day2, drift, stop_at=None):
    """Players with decks and records, and every round played."""
    names = list(DECKS)
    weights = [DECKS[d][0] + (drift if d.startswith("Gardevoir") else 0) for d in names]
    ps = [{"deck": rng.choices(names, weights)[0], "w": 0, "l": 0, "t": 0, "d2": 0}
          for _ in range(n)]
    rounds = []

    def play(number, field):
        order = sorted(field, key=lambda i: (-(ps[i]["w"] * 3 + ps[i]["t"]), rng.random()))
        while len(order) > 1:
            a, b = order.pop(0), order.pop(0)
            edge = 0.5 + (DECKS[ps[a]["deck"]][1] - DECKS[ps[b]["deck"]][1]) * 0.02
            x = rng.random()
            res = "tie" if x < 0.05 else "win" if x < 0.05 + 0.95 * edge else "loss"
            if rng.random() < 0.5:
                a, b, res = b, a, {"win": "loss", "loss": "win"}.get(res, "tie")
            rounds.append((number, a, b, res))
            for i, k in ((a, res), (b, {"win": "loss", "loss": "win"}.get(res, "tie"))):
                ps[i][{"win": "w", "loss": "l", "tie": "t"}[k]] += 1
        if order:  # a bye counts in the record but has no opponent
            rounds.append((number, order[0], None, "win"))
            ps[order[0]]["w"] += 1

    active = list(range(n))
    for r in range(1, (stop_at or day1) + 1):
        play(r, active)
        active = [i for i in active if ps[i]["l"] < 5]
    if not stop_at:
        made = sorted(range(n), key=lambda i: -(ps[i]["w"] * 3 + ps[i]["t"]))[:n // 5]
        for i in made:
            ps[i]["d2"] = 1
        for r in range(day1 + 1, day1 + day2 + 1):
            play(r, made)
    order = sorted(range(n), key=lambda i: (-ps[i]["d2"], -(ps[i]["w"] * 3 + ps[i]["t"])))
    for place, i in enumerate(order, 1):
        ps[i]["place"] = place
    return ps, rounds


def build_database(path, sizes=None, events=6, cards=6, seed=7):
    """Create the schema at *path* and fill it. Returns nothing."""
    sizes = sizes or SIZES
    rng = random.Random(seed)
    with patch.object(config, "DATABASE_PATH", path), \
            patch.object(config, "SEED_TOURNAMENT_URL", "https://labs.limitlesstcg.com/0101"):
        db.bump_db_epoch()
        db.init_db()
        newest = date.today() - timedelta(days=19)
        with db.db_cursor(commit=True) as cur:
            cur.execute("DELETE FROM tournaments")
            pid = 0
            for tid in range(1, events + 1):
                late = tid == events
                cur.execute(
                    "INSERT INTO tournaments (id, url, name, date, location, scrape_status, "
                    "is_active, is_meta_current, last_scraped_at) "
                    "VALUES (?, ?, ?, ?, ?, 'ok', 1, 1, 'x')",
                    (tid, f"https://labs.limitlesstcg.com/{100 + tid:04d}",
                     f"Regional Championship City {tid}",
                     (newest - timedelta(days=9 * (events - tid))).isoformat(),
                     f"City {tid}, US"))
                for div, n in sizes.items():
                    ps, rounds = _simulate(rng, n, DAY1[div], DAY2,
                                           drift=12 if tid >= events - 3 else 0,
                                           stop_at=6 if late else None)
                    ids = {}
                    for i, p in enumerate(ps):
                        pid += 1
                        ids[i] = pid
                        cur.execute(
                            "INSERT INTO players (id, tournament_id, name, external_player_id, "
                            "division, deck_archetype, final_standing, record_wins, "
                            "record_losses, record_ties, day2_flag, decklist_url, profile_url) "
                            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                            (pid, tid, f"{div} {tid} {i}", str(pid), div,
                             "Unknown" if late or rng.random() < 0.02 else p["deck"],
                             p["place"], p["w"], p["l"], p["t"], p["d2"],
                             None if late else f"https://labs.limitlesstcg.com/x/player/{pid}/decklist",
                             f"https://labs.limitlesstcg.com/x/player/{pid}"))
                        if not late:
                            cur.executemany(
                                "INSERT INTO decklists (player_id, card_name, quantity, "
                                "card_type, set_code, card_number) VALUES (?,?,?,?,?,?)",
                                [(pid, p["deck"].split()[0] + " ex", 60 - 60 // cards * (cards - 1),
                                  "Pokemon", "ASC", "160")]
                                + [(pid, f"Card {c}", 60 // cards, "Trainer", "MEG", str(c))
                                   for c in range(cards - 1)])
                    cur.executemany(
                        "INSERT INTO rounds (tournament_id, round_number, player1_id, "
                        "player2_id, result) VALUES (?,?,?,?,?)",
                        [(tid, r, ids[a], ids.get(b), res) for r, a, b, res in rounds])
                    stats = {}
                    for r, a, b, res in rounds:
                        if b is None:
                            continue
                        day = "d2" if r > DAY1[div] else "d1"
                        for i, k in ((a, res), (b, {"win": "loss", "loss": "win"}.get(res, "tie"))):
                            s = stats.setdefault(ps[i]["deck"], {})
                            f = day + {"win": "_wins", "loss": "_losses", "tie": "_ties"}[k]
                            s[f] = s.get(f, 0) + 1
                    for p in ps:
                        s = stats.setdefault(p["deck"], {})
                        s["players_d1"] = s.get("players_d1", 0) + 1
                        s["day2s"] = s.get("day2s", 0) + p["d2"]
                    for deck, s in stats.items():
                        cur.execute(
                            f"INSERT INTO archetype_day_stats (tournament_id, division, archetype, "
                            f"{', '.join(s)}) VALUES (?,?,?{',?' * len(s)})",
                            (tid, div, deck, *s.values()))
        db.bump_db_epoch()


@contextmanager
def temporary_database():
    """The synthetic database on its own file, for tests elsewhere."""
    with tempfile.TemporaryDirectory() as folder:
        path = os.path.join(folder, "t.db")
        build_database(path)
        with patch.object(config, "DATABASE_PATH", path), \
                patch("app.card_image.resolve_hint", return_value=None), \
                patch("app.card_image.resolve_hints_parallel",
                      side_effect=lambda hints, **kw: [None] * len(hints)):
            db.bump_db_epoch()
            analytics.invalidate_analytics_cache()
            try:
                yield path
            finally:
                analytics.invalidate_analytics_cache()
        db.bump_db_epoch()


class SyntheticDatabase(unittest.TestCase):
    """A fresh copy of the synthetic database for every test."""

    @classmethod
    def setUpClass(cls):
        fd, cls.master = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        os.unlink(cls.master)
        build_database(cls.master)
        with patch.object(config, "DATABASE_PATH", cls.master):
            db.bump_db_epoch()
            with db.db_cursor() as cur:
                cur.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        with open(cls.master, "rb") as f:
            cls.image = f.read()

    @classmethod
    def tearDownClass(cls):
        for end in ("", "-wal", "-shm"):
            if os.path.exists(cls.master + end):
                os.unlink(cls.master + end)
        db.bump_db_epoch()

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        path = os.path.join(self.dir.name, "t.db")
        with open(path, "wb") as f:
            f.write(self.image)
        for p in (patch.object(config, "DATABASE_PATH", path),
                  patch.object(config, "CACHE_DIR", self.dir.name),
                  patch.object(analytics, "_proc_rss_mb", return_value=100.0),
                  patch("app.deck_choices.spawn_warm"),
                  patch("app.card_image.resolve_hint", return_value=None),
                  patch("app.card_image.resolve_hints_parallel",
                        side_effect=lambda hints, **kw: [None] * len(hints))):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self._forget)
        self._forget()

    def _forget(self):
        db.bump_db_epoch()
        analytics.begin_request()
        analytics._invalidate_archetype_label_cache()
        analytics._card_hints_warmed = None
        with analytics._cache_lock:
            analytics._cache_store.clear()
            analytics._stale_snapshot_deadlines.clear()
            analytics._post_scrape_invalidation = False

    def one(self, sql, *args):
        with db.db_cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()[0]

    def meta(self, division="masters", day=None, merge="family", ids=None):
        rows = analytics.archetype_stats(division=division, merge_families=merge == "family",
                                         tournament_ids=ids, day=day)
        return analytics.attach_field_keys(rows, division, ids, merge, None, day)


class EventBaseTests(SyntheticDatabase):
    def test_shares_and_recent_shares_sum_to_100(self):
        for division in ("masters", "seniors", "juniors", None):
            for merge in ("family", "variant"):
                named = [r for r in self.meta(division, merge=merge) if not r["is_unknown"]]
                self.assertAlmostEqual(sum(r["usage_share"] for r in named), 100, delta=0.5)
                self.assertAlmostEqual(
                    sum(r["trend"]["recent_share"] for r in named), 100, delta=0.5)
                self.assertEqual({r["trend"]["recent_events"] for r in named}, {3})

    def test_trend_window_is_the_last_three_events_with_lists(self):
        self.assertEqual(analytics._event_base("masters", None)["recent"], [5, 4, 3])
        row = next(r for r in self.meta() if r["archetype"] == "Gardevoir")
        n = self.one("SELECT COUNT(*) FROM players WHERE division='masters' "
                     "AND tournament_id IN (3,4,5) AND deck_archetype='Gardevoir'")
        total = self.one("SELECT COUNT(*) FROM players WHERE division='masters' "
                         "AND tournament_id IN (3,4,5) AND deck_archetype != 'Unknown'")
        self.assertAlmostEqual(row["trend"]["recent_share"], n * 100 / total, delta=0.01)
        self.assertEqual(row["trend"]["direction"], "up")
        before = self.one("SELECT COUNT(*) FROM players WHERE division='masters' "
                          "AND tournament_id IN (1,2) AND deck_archetype='Gardevoir'")
        earlier = self.one("SELECT COUNT(*) FROM players WHERE division='masters' "
                           "AND tournament_id IN (1,2) AND deck_archetype != 'Unknown'")
        self.assertAlmostEqual(row["trend"]["baseline_share"], before * 100 / earlier, delta=0.01)
        self.assertAlmostEqual(row["trend"]["delta"],
                               row["trend"]["recent_share"] - row["trend"]["baseline_share"],
                               delta=0.06)

    def test_dashboard_and_deck_verdict_trends_agree(self):
        for division in ("masters", "seniors", "juniors", None):
            for merge in ("family", "variant"):
                for r in self.meta(division, merge=merge):
                    if r["is_unknown"]:
                        continue
                    verdict = analytics.deck_verdict(r["archetype"], division, None)["trend"]
                    row = r["trend"]
                    if merge == "variant" and r["archetype"] == analytics._family_of(r["archetype"]):
                        continue  # the page of that name is the family's page
                    self.assertEqual(verdict["direction"], row["direction"], r["archetype"])
                    self.assertEqual(verdict["delta"], row["delta"])
                    self.assertEqual(verdict["recent_events"], row["recent_events"])
                    self.assertAlmostEqual(verdict["recent_share"], row["recent_share"], delta=0.051)

    def test_unknown_is_last_and_never_ranked(self):
        for division in ("masters", "juniors", None):
            rows = self.meta(division)
            self.assertTrue(rows[-1]["is_unknown"])
            self.assertEqual([r["archetype"] for r in rows if r["is_unknown"]], ["Unknown"])
            u = rows[-1]
            for key in ("cut_index", "cut_band", "consistency_score", "field_rate"):
                self.assertIsNone(u[key], key)
            self.assertEqual(u["trend"]["direction"], "flat")
            everyone = self.one("SELECT COUNT(*) FROM players" + (
                f" WHERE division='{division}'" if division else ""))
            self.assertAlmostEqual(u["usage_share"], u["player_count"] * 100 / everyone, delta=0.01)
            names = [a["name"] for a in analytics.matchup_matrix(
                division, merge_families=True)["archetypes"]]
            self.assertEqual(len(names), 12)
            self.assertNotIn("Unknown", names)
            cards = analytics.signal_cards(division, None)["signal_cards"]
            self.assertNotIn("Unknown", [c["archetype"] for c in cards])
            self.assertNotIn("Unknown", [r["archetype"] for r in
                                         analytics.read_field_stats(division, None)])

    def test_unpublished_event_adds_no_cut_slots(self):
        rows = analytics.read_field_stats("masters", None)
        self.assertEqual(rows[0]["events"], 5)
        self.assertEqual(rows[0]["total_cut_slots"], self.one(
            "SELECT COUNT(*) FROM players WHERE division='masters' AND tournament_id < 6 "
            "AND final_standing <= 32 AND deck_archetype != 'Unknown'"))
        share = sum(r["cut_share"] for r in rows)
        self.assertAlmostEqual(share, 100, delta=0.5)

    def test_coverage_names_what_is_missing(self):
        s = analytics.field_summary("masters", None)
        c = s["coverage"]
        self.assertEqual(s["events"], 5)
        self.assertEqual(c["players"], 6 * SIZES["masters"])
        self.assertEqual(c["named_players"] + c["missing_players"], c["players"])
        self.assertEqual(s["total_players"], c["named_players"])
        self.assertEqual(c["missing_events"], [{
            "id": LATE, "name": "Regional Championship City 6", "city": "City 6",
            "date": c["missing_events"][0]["date"], "players": SIZES["masters"], "status": "not_published"}])
        self.assertRegex(c["missing_events"][0]["date"], r"^\d{4}-\d\d-\d\d")

    def test_only_unpublished_events_give_an_empty_field(self):
        s = analytics.field_summary("masters", [LATE])
        self.assertEqual((s["events"], s["total_players"]), (0, 0))
        self.assertEqual([r["archetype"] for r in self.meta(ids=[LATE])], ["Unknown"])
        self.assertEqual(analytics.signal_cards("masters", [LATE])["signal_cards"], [])

    def test_one_division_published_counts_only_there(self):
        with db.db_cursor(commit=True) as cur:
            cur.execute("UPDATE players SET deck_archetype='Seaking' "
                        "WHERE tournament_id=6 AND division='juniors'")
        self.assertEqual(analytics._event_base("juniors", None)["events"], 6)
        self.assertEqual(analytics._event_base("masters", None)["events"], 5)
        base = analytics._event_base(None, None)
        self.assertEqual(base["events"], 6)
        self.assertEqual(base["missing"], {6: SIZES["masters"] + SIZES["seniors"]})

    def test_display_name_and_versions(self):
        rows = {r["archetype"]: r for r in self.meta()}
        self.assertEqual(rows["Basic"]["display_name"], "Basic Box")
        self.assertEqual(rows["Dragapult"]["display_name"], "Dragapult")
        self.assertEqual(set(rows["Dragapult"]["versions"]),
                         {"Dragapult", "Dragapult Dusknoir", "Dragapult Blaziken"})
        self.assertEqual(rows["Dragapult"]["variant_count"], 3)

    def test_all_and_none_share_one_entry(self):
        a = analytics.archetype_stats(division="all", merge_families=True)
        self.assertIs(a, analytics.archetype_stats(division=None, merge_families=True))

    def test_rules_version_clears_stored_rows_once(self):
        analytics.read_field_stats("masters", None)
        with db.db_cursor(commit=True) as cur:
            cur.execute("INSERT INTO dashboard_snapshots VALUES ('old', '[]', NULL)")
        self.assertTrue(analytics.clear_outdated_derived_rows())
        self.assertEqual(self.one("SELECT COUNT(*) FROM archetype_field_stats"), 0)
        self.assertEqual(self.one("SELECT COUNT(*) FROM dashboard_snapshots"), 0)
        analytics.read_field_stats("masters", None)
        self.assertFalse(analytics.clear_outdated_derived_rows())
        self.assertGreater(self.one("SELECT COUNT(*) FROM archetype_field_stats"), 0)


class DayRoundTests(SyntheticDatabase):
    def test_day_one_ends_where_the_data_says(self):
        last = analytics._day1_last_rounds(None)
        for tid in range(1, 6):
            for div, n in DAY1.items():
                self.assertEqual(last[(tid, div)], n)
        self.assertEqual(last[(LATE, "masters")], 6)

    def test_pooled_win_rate_is_50_each_day(self):
        for division in ("masters", "juniors", None):
            for day in (1, 2):
                rows = analytics.archetype_stats(division, merge_families=True, day=day)
                games = sum(r["games"] for r in rows)
                points = sum(r["wins"] + 0.5 * r["ties"] for r in rows)
                self.assertGreater(games, 0)
                self.assertAlmostEqual(points * 100 / games, 50, delta=1)

    def test_day_two_record_is_only_day_two_rounds(self):
        rows = {r["archetype"]: r for r in analytics.archetype_stats("masters", day=2)}
        r = rows["Gardevoir"]
        seats = self.one(
            "SELECT COUNT(*) FROM rounds r JOIN players a ON a.id=r.player1_id "
            "JOIN players b ON b.id=r.player2_id JOIN players p ON p.id IN (a.id, b.id) "
            "WHERE r.round_number > 9 AND p.division='masters' AND p.deck_archetype='Gardevoir'")
        self.assertEqual(r["games"], seats)
        self.assertEqual(r["player_count"], self.one(
            "SELECT COUNT(*) FROM players WHERE division='masters' AND day2_flag=1 "
            "AND deck_archetype='Gardevoir'"))

    def test_matrix_days_add_up_to_all(self):
        def games(day):
            m = analytics.matchup_matrix("masters", merge_families=True, day=day, top_n=30)
            names = [a["name"] for a in m["archetypes"]]
            return m, {(a, b): m["matrix"][i][j]["games"]
                       for i, a in enumerate(names) for j, b in enumerate(names)}
        _, everything = games(None)
        _, one = games(1)
        m2, two = games(2)
        for pair, n in everything.items():
            self.assertEqual(n, one.get(pair, 0) + two.get(pair, 0), pair)
        self.assertLess(sum(two.values()), sum(one.values()) / 3)
        self.assertNotIn("Unknown", [a["name"] for a in m2["archetypes"]])

    def test_event_without_rounds_uses_its_day_stats(self):
        with db.db_cursor(commit=True) as cur:
            cur.execute("DELETE FROM rounds WHERE tournament_id = 2")
        rows = {r["archetype"]: r for r in analytics.archetype_stats("masters", day=2, tournament_ids=[2])}
        self.assertEqual(rows["Gardevoir"]["games"], self.one(
            "SELECT d2_wins + d2_losses + d2_ties FROM archetype_day_stats "
            "WHERE tournament_id=2 AND division='masters' AND archetype='Gardevoir'"))


class FieldRateTests(SyntheticDatabase):
    def test_pure_formula(self):
        rate, cover = field_rate(
            {"A": 40, "B": 30, "C": 20, "Unknown": 50, "D": 10},
            {"B": {"rate": 60, "games": 100}, "C": {"rate": 40, "games": 29},
             "Unknown": {"rate": 90, "games": 999}, "D": {"rate": 30, "games": 30}},
            {"A"}, 30)
        self.assertAlmostEqual(cover, 80)
        self.assertAlmostEqual(rate, (40 * 50 + 30 * 60 + 10 * 30) / 80)
        self.assertEqual(field_rate({"B": 10}, {}, set(), 30), (None, 0.0))

    def test_row_rate_matches_a_direct_count(self):
        rows = {r["archetype"]: r for r in self.meta()}
        me = rows["Dragapult"]
        tally = {}
        for opp in analytics.deck_matchups("Dragapult", "masters"):
            t = tally.setdefault(analytics._family_of(opp["opponent"]), [0, 0, 0])
            for i, k in enumerate(("wins", "losses", "ties")):
                t[i] += opp[k]
        floor = min(100, max(30, round(sum(map(sum, tally.values())) * 0.01)))
        named = {n: r["usage_share"] for n, r in rows.items() if n not in ("Unknown", "Other")}
        total = sum(named.values())
        num = den = 0
        for name, share in named.items():
            w, l, t = tally.get(name, (0, 0, 0))
            if name != "Dragapult" and w + l + t < floor:
                continue
            rate = 50 if name == "Dragapult" else (w + t / 2) * 100 / (w + l + t)
            num += share * rate
            den += share
        self.assertAlmostEqual(me["field_rate"], num / den, delta=0.051)
        self.assertAlmostEqual(me["field_coverage"], den * 100 / total, delta=0.051)
        self.assertLessEqual(me["field_coverage"], 100)


class ConversionBaseTests(SyntheticDatabase):
    """Conversion is measured on the same listed players as the Decks page."""

    KEYS = {"archetype", "players_d1", "day2s", "conv_pct", "d1_wins", "d1_losses", "d1_ties",
            "d1_wr", "d2_wins", "d2_losses", "d2_ties", "d2_wr", "delta_wr", "usage_share",
            "card_hint", "display_name", "base_events", "base_players"}

    def scopes(self):
        for division in ("masters", "seniors", "juniors", None):
            for merge in (True, False):
                yield division, merge

    def both(self, division, merge, ids=None):
        conv = analytics.archetype_conversion_stats(division, ids, merge)
        decks = {r["archetype"]: r for r in analytics.archetype_stats(
            division=division, merge_families=merge, tournament_ids=ids)}
        return conv, decks

    def test_players_share_and_day_two_match_the_decks_rows(self):
        for division, merge in self.scopes():
            conv, decks = self.both(division, merge)
            self.assertTrue(conv, (division, merge))
            for r in conv:
                deck = decks[r["archetype"]]
                self.assertEqual(r["players_d1"], deck["player_count"], r["archetype"])
                self.assertEqual(r["usage_share"], deck["usage_share"], r["archetype"])
                self.assertEqual(r["conv_pct"], deck["day2_conversion"], r["archetype"])
                self.assertEqual(r["day2s"], deck["day2_count"], r["archetype"])
                self.assertEqual(r["display_name"], deck["display_name"])

    def test_every_key_stays(self):
        for division, merge in self.scopes():
            conv, _ = self.both(division, merge)
            want = self.KEYS | ({"variant_count"} if merge else set())
            for r in conv:
                self.assertEqual(set(r), want)

    def test_unknown_and_events_without_lists_are_left_out(self):
        conv, decks = self.both("masters", True)
        self.assertNotIn("Unknown", [r["archetype"] for r in conv])
        with_late = self.one("SELECT COUNT(*) FROM players WHERE division = 'masters'")
        late = self.one("SELECT COUNT(*) FROM players WHERE division = 'masters' "
                        "AND tournament_id = ?", LATE)
        self.assertEqual(conv[0]["base_events"], LATE - 1)
        self.assertLessEqual(conv[0]["base_players"], with_late - late)
        self.assertEqual(analytics.archetype_conversion_stats("masters", [LATE], True), [])

    def test_day_records_match_the_day_filter(self):
        conv, _ = self.both("masters", True)
        for day, pre in ((1, "d1"), (2, "d2")):
            rows = {r["archetype"]: r for r in analytics.archetype_stats(
                division="masters", merge_families=True, day=day)}
            for r in conv:
                got = (r[pre + "_wins"], r[pre + "_losses"], r[pre + "_ties"])
                row = rows[r["archetype"]]
                self.assertEqual(got, (row["wins"], row["losses"], row["ties"]), r["archetype"])


class AntiMetaNameTests(SyntheticDatabase):
    def test_a_target_names_every_deck_it_counts(self):
        with db.db_cursor(commit=True) as cur:
            cur.execute("UPDATE players SET deck_archetype = 'Lucario Hariyama' WHERE id IN "
                        "(SELECT id FROM players WHERE deck_archetype = 'Mega Lucario' "
                        "AND division = 'masters' ORDER BY id LIMIT 2)")
        data = analytics.anti_meta_stats(division="masters")
        lucario = next(t for t in data["targets"] if t["family"] == "Lucario")
        self.assertEqual(lucario["display_name"], "Mega Lucario + Lucario Hariyama")
        self.assertEqual(next(t for t in data["targets"] if t["family"] == "Dragapult")["display_name"],
                         "Dragapult")


class CardResultsTests(SyntheticDatabase):
    def test_the_tech_card_compares_lists_with_and_without_it(self):
        card = analytics._TECH_CARD
        before = analytics.anti_meta_stats(division="masters")["card_results"]
        self.assertEqual(before["with"], {"games": 0, "win_rate": None})
        self.assertGreater(before["without"]["games"], 0)
        with db.db_cursor(commit=True) as cur:
            cur.execute("INSERT INTO decklists (player_id, card_name, quantity) "
                        "SELECT id, ?, 1 FROM players WHERE division = 'masters' AND id % 2 = 0", (card,))
        after = analytics._anti_meta_uncached("masters", None)["card_results"]
        self.assertGreater(after["with"]["games"], 0)
        self.assertEqual(after["with"]["games"] + after["without"]["games"], before["without"]["games"])

    def test_the_advice_gives_no_order(self):
        text = analytics.anti_meta_stats(division="masters")["recommendation_reason"]
        self.assertRegex(text, "if you expect to meet them")
        self.assertNotRegex(text, "pays off|strong case")


class PayloadNameTests(SyntheticDatabase):
    def test_names_and_rounds_reach_every_payload(self):
        from . import app as web_app
        client = web_app.app.test_client()

        def data(url):
            r = client.get(url)
            self.assertEqual(r.status_code, 200, url)
            return r.get_json()["data"]
        with patch.object(web_app, "_rss_mb", return_value=100.0):
            matrix = data("/api/matchup-matrix?division=juniors")
            self.assertEqual({a["name"]: a["display_name"] for a in matrix["archetypes"]}["Basic"],
                             "Basic Box")
            self.assertEqual(matrix["rounds"]["1"], analytics.division_rounds("juniors")[1])
            # The finder's line is the board's own first loss, for every deck and not only the grid's.
            self.assertNotIn("costs", matrix)
            board = data("/api/matchup-matrix?division=masters&merge=family")["archetypes"]
            costs = data("/api/matchup-costs?division=masters&merge=family")
            self.assertEqual(set(costs), {r["archetype"] for r in data("/api/decks?division=masters&merge=family")
                                          if not r["is_unknown"]})
            for a in board:
                first = (a["calls"]["losses"] or [None])[0]
                self.assertEqual((costs[a["name"]] or {}).get("rate"), first and first["rate"])
            conv = {r["archetype"]: r["display_name"] for r in data("/api/conversion?division=masters")}
            self.assertEqual(conv["Basic"], "Basic Box")
            rows = data("/api/decks/Dragapult/round?division=masters&field=1")["rows"]
            self.assertIn(("Basic", "Basic Box"), [(r["opponent"], r["display_name"]) for r in rows])
            names, at = [], next(r["archetype"] for r in data("/api/decks?division=masters"))
            while at:
                names.append(at)
                n = data(f"/api/decks/{at}/neighbors?division=masters")
                self.assertEqual(n["next_display_name"], None if n["next"] is None
                                 else analytics.deck_display_label(n["next"]))
                at = n["next"]
            self.assertEqual(len(names), n["total"])
            self.assertNotIn("Unknown", names)
            self.assertIn("Basic", names)
            lost = data("/api/decks/Unknown/neighbors?division=masters")
            self.assertEqual((lost["prev"], lost["next"], lost["position"]), (None, None, None))


class SignalCardTests(SyntheticDatabase):
    def test_a_deck_has_one_card_while_three_remain(self):
        def card(rule, deck):
            return {"rule": rule, "label": f"R{rule}", "archetype": deck,
                    "value_text": str(rule), "support": []}
        out = analytics.fold_repeat_cards(
            [card(1, "A"), card(2, "B"), card(3, "A"), card(4, "C"), card(5, "A")])
        self.assertEqual([c["rule"] for c in out], [1, 2, 4])
        self.assertEqual(out[0]["support"], [{"label": "R3", "value": "3"},
                                             {"label": "R5", "value": "5"}])
        out = analytics.fold_repeat_cards([card(1, "A"), card(2, "A"), card(3, "A"), card(4, "A")])
        self.assertEqual(len(out), 3)

    def test_floors_and_split_text(self):
        for division in ("masters", "seniors", "juniors", None):
            rows = {r["archetype"]: r for r in analytics.read_field_stats(division, None)}
            cards = analytics.signal_cards(division, None)["signal_cards"]
            self.assertGreaterEqual(len(cards), 3)
            for c in cards:
                self.assertTrue(c["main_text"] and c["unit_text"] and c["value_text"])
                if c["rule"] in (5, 6):
                    self.assertGreaterEqual(rows[c["archetype"]]["players"], 30)
                    self.assertGreaterEqual(rows[c["archetype"]]["games"], 100)


class DayScopeTests(SyntheticDatabase):
    """Day 1 or Day 2 reaches the measured line, the cards and the pictures."""

    def test_summary_counts_the_day_and_all_days_is_unchanged(self):
        for division in ("masters", "seniors", "juniors", None):
            plain = analytics.field_summary(division, None)
            self.assertNotIn("day", plain)
            for day in (1, 2):
                s = analytics.field_summary(division, None, day=day)
                self.assertEqual({k: s[k] for k in plain}, plain)
                self.assertEqual(s["day"], day)
                self.assertEqual(s["day_players"], sum(
                    r["player_count"] for r in self.meta(division, day=day) if not r["is_unknown"]))
            self.assertLess(s["day_players"], plain["total_players"] / 2)

    def test_no_day_two_yet_counts_nobody(self):
        s = analytics.field_summary("masters", [LATE], day=2)
        self.assertEqual((s["day"], s["day_players"]), (2, 0))
        self.assertEqual(analytics.signal_cards("masters", [LATE], day=2)["signal_cards"], [])

    def test_every_card_number_is_the_lists_number_for_that_day(self):
        for division in ("masters", "seniors", "juniors", None):
            for day in (1, 2):
                rows = {r["archetype"]: r for r in self.meta(division, day=day)}
                out = analytics.signal_cards(division, None, day=day)
                self.assertEqual(out["day"], day)
                self.assertTrue(out["signal_cards"])
                for c in out["signal_cards"]:
                    r = rows[c["archetype"]]
                    facts = {f["label"]: f["value"] for f in c["support"]}
                    if "Win rate" in facts:
                        self.assertEqual(facts["Win rate"], f"{round(r['win_rate'], 1):.1f}%")
                    for label in ("Share", "Overall"):
                        if label in facts:
                            self.assertEqual(facts[label], f"{r['usage_share']:.1f}%")
                    if c["rule"] == 1:
                        self.assertEqual(c["main_text"], f"{r['usage_share']:.1f}%")
                        self.assertEqual(facts["Players"], str(r["player_count"]))
                        self.assertEqual(r["usage_share"], max(
                            x["usage_share"] for x in rows.values() if not x["is_unknown"]))
                    if c["rule"] == 2:
                        self.assertEqual(c["main_text"], f"{r['cut_index']:.2f}x")
                    if c["rule"] in (3, 4):
                        self.assertIn(f"{abs(r['trend']['delta']):.1f}", c["main_text"])

    def test_day_two_rate_has_no_card_on_day_two(self):
        def rules(day):
            with patch.object(analytics, "_CARDS_MIN", 99):  # no folding: see every rule
                return {c["rule"] for c in analytics.signal_cards(
                    "masters", None, day=day)["signal_cards"]}
        self.assertIn(7, rules(None))
        self.assertIn(7, rules(1))
        self.assertNotIn(7, rules(2))

    def test_day_two_trend_and_cut_use_the_day_two_field(self):
        named = [r for r in self.meta(day=2) if not r["is_unknown"]]
        self.assertAlmostEqual(sum(r["trend"]["baseline_share"] for r in named), 100, delta=0.5)
        self.assertAlmostEqual(sum(r["trend"]["recent_share"] for r in named), 100, delta=0.5)
        self.assertAlmostEqual(sum(r["cut_share"] for r in named), 100, delta=0.5)

    def test_cards_reuse_the_cached_day_rows(self):
        self.meta(day=2)
        with patch.object(analytics, "_archetype_stats_uncached",
                          side_effect=AssertionError("second computation")):
            analytics.signal_cards("masters", None, day=2)
            analytics.field_summary("masters", None, day=2)

    def test_routes_pass_the_day_and_the_memory_gate_holds(self):
        from . import app as web_app
        client = web_app.app.test_client()
        with patch.object(web_app, "_rss_mb", return_value=100.0) as rss:
            self.assertEqual(client.get("/api/field-summary?division=masters&day=2").get_json()["data"]["day"], 2)
            rss.return_value = 301.0
            with patch("app.pressure_recovery.release_memory"), \
                    patch("app.pressure_recovery.request_recycle"):
                cold = client.get("/api/signal-cards?division=masters&day=2")
                self.assertEqual(cold.status_code, 503)
                analytics.archetype_stats("masters", merge_families=True, day=2)
                warm = client.get("/api/signal-cards?division=masters&day=2")
                self.assertEqual(warm.get_json()["data"]["day"], 2)
                self.assertEqual(client.get("/api/signal-cards?division=masters").status_code, 200)

    def test_anti_meta_columns_mean_the_same_on_every_day(self):
        from . import app as web_app
        client = web_app.app.test_client()
        with patch.object(web_app, "_rss_mb", return_value=100.0):
            for division in ("masters", "juniors", "all"):
                answers = [client.get(f"/api/anti-meta?division={division}{day}").get_json()["data"]
                           for day in ("", "&day=1", "&day=2")]
                self.assertEqual(answers[0], answers[1])
                self.assertEqual(answers[0], answers[2])
        drag = next(t for t in analytics.anti_meta_stats("masters", day=2)["targets"]
                    if t["family"] == "Dragapult")
        rows = {day: next(r for r in self.meta(day=day) if r["archetype"] == "Dragapult")
                for day in (1, 2)}
        self.assertEqual(drag["player_count"], rows[1]["player_count"])
        self.assertEqual(drag["day2_count"], rows[2]["player_count"])
        self.assertAlmostEqual(drag["pct"], rows[1]["usage_share"], delta=0.051)
        self.assertAlmostEqual(drag["day2_pct"], rows[2]["usage_share"], delta=0.051)

    def test_first_matrix_answer_has_its_pictures(self):
        with patch("app.card_image.resolve_hint", side_effect=lambda h, **k: "u:" + h["card_name"]):
            for day in (None, 1, 2):
                m = analytics.matchup_matrix("masters", merge_families=True, day=day)
                self.assertTrue(all(a["card_image_url"] for a in m["archetypes"]), day)


class WarmupTests(SyntheticDatabase):
    def _clock(self):
        now = [1000.0]
        p = patch.object(analytics._time, "monotonic", side_effect=lambda: now[0])
        p.start()
        self.addCleanup(p.stop)
        return now

    def test_no_cold_minute_for_any_default_division_in_160(self):
        now = self._clock()
        start = now[0]
        next_run = start + 2
        cold = {d: 0 for d in analytics._WARM_DIVISIONS}
        for second in range(0, 160 * 60, 20):
            now[0] = start + second
            if now[0] >= next_run:
                analytics.warmup_cache()
                next_run = now[0] + 480
            if second >= 60:
                for d in cold:
                    cold[d] += any(not analytics._cget(k)[1]
                                   for k in analytics._division_dashboard_keys(d))
        self.assertEqual(cold["masters"], 0)
        self.assertEqual(set(cold.values()), {0})

    def test_order_starts_with_masters_and_skips_insights(self):
        seen = []
        with patch.object(analytics, "insights", side_effect=AssertionError("not warmed")), \
                patch.object(analytics, "_cput", side_effect=lambda k, v: seen.append(k)):
            analytics.warmup_cache()
        order = [k for k in seen if k in analytics._DEFAULT_DASHBOARD_KEYS]
        self.assertEqual(order[0], analytics._division_dashboard_keys("masters")[0])

    def test_empty_results_come_before_refreshes(self):
        now = self._clock()
        analytics.archetype_stats("masters", merge_families=True)
        now[0] += 400
        done = []
        real = analytics._cput
        with patch.object(analytics, "_cput",
                          side_effect=lambda k, v: (done.append(k), real(k, v))):
            analytics.warmup_cache()
        stats = [k for k in done if "archetype_stats" in k and k in analytics._DEFAULT_DASHBOARD_KEYS]
        self.assertIn(analytics._division_dashboard_keys(None)[0], stats)
        self.assertIn(analytics._division_dashboard_keys("masters")[0], stats)

    def test_rss_gate_stops_the_warmup(self):
        with patch.object(analytics, "_proc_rss_mb", return_value=251.0), \
                patch.object(analytics, "_event_base", side_effect=AssertionError("query")):
            analytics.warmup_cache()
        self.assertFalse(analytics._cache_store)

    def test_snapshots_cover_four_divisions(self):
        analytics.warmup_cache()
        # The dashboard's sixteen; the saved deck answers have rows of their own.
        self.assertEqual(self.one("SELECT COUNT(*) FROM dashboard_snapshots "
                                  "WHERE cache_key NOT LIKE 'deck-light|%'"), 16)

    def _client(self):
        from . import app as web_app
        p = patch.object(web_app, "_rss_mb", return_value=100.0)
        p.start()
        self.addCleanup(p.stop)
        return web_app.app.test_client()

    def test_restart_answers_from_the_snapshot_without_computing(self):
        client = self._client()
        analytics.warmup_cache()
        paths = [f"/api/{p}?division={d}" for d in ("masters", "juniors", "all")
                 for p in ("meta", "matchup-matrix", "conversion", "anti-meta", "decks")]
        before = {p: client.get(p).get_json()["data"] for p in paths}
        self._forget()
        with patch.object(analytics, "spawn_warmup_if_idle", return_value=True) as spawn, \
                patch.object(analytics, "_archetype_stats_uncached",
                             side_effect=AssertionError("cold")), \
                patch.object(analytics, "_matchup_matrix_uncached",
                             side_effect=AssertionError("cold")):
            for p in paths:
                self.assertEqual(client.get(p).get_json()["data"], before[p], p)
        self.assertTrue(spawn.called)

    def test_after_a_scrape_the_old_answer_is_marked_and_then_replaced(self):
        client = self._client()
        analytics.warmup_cache()
        analytics.invalidate_analytics_cache()
        with patch.object(analytics, "spawn_warmup_if_idle", return_value=True):
            r = client.get("/api/meta?division=masters")
        self.assertEqual(r.headers["X-Dashboard-Data-Stale"], "true")
        self.assertEqual(r.headers["Cache-Control"], "no-cache")
        # Everything that is not a dashboard request computes from new data.
        self.assertFalse(analytics._cget(analytics._division_dashboard_keys("juniors")[0])[1])
        with patch.object(analytics, "spawn_warmup_if_idle", return_value=False):
            r = client.get("/api/meta?division=masters")
        self.assertNotIn("X-Dashboard-Data-Stale", r.headers)

    def test_expired_entry_is_served_and_refreshed_behind(self):
        now = self._clock()
        client = self._client()
        analytics.warmup_cache()
        now[0] += 5000
        with patch.object(analytics, "spawn_warmup_if_idle", return_value=True) as spawn, \
                patch.object(analytics, "_archetype_stats_uncached",
                             side_effect=AssertionError("cold")):
            self.assertEqual(client.get("/api/meta?division=seniors").status_code, 200)
        self.assertTrue(spawn.called)

    def test_default_entries_survive_the_size_cap(self):
        analytics.warmup_cache()
        for i in range(analytics._CACHE_MAX_SIZE + 20):
            analytics._cput(f"extra{i}", i)
        for k in analytics._WARMED_DASHBOARD_KEYS:
            self.assertTrue(analytics._cget(k)[1])
        self.assertLessEqual(len(analytics._cache_store), analytics._CACHE_MAX_SIZE)


class LateEventTests(SyntheticDatabase):
    """Event 6 publishes its lists, its Day 2 and its last rounds later."""

    def setUp(self):
        super().setUp()
        for p in (patch.object(scraper, "_start_warmup_thread"),
                  patch.object(config, "REQUEST_DELAY_SECONDS", 0)):
            p.start()
            self.addCleanup(p.stop)
        saved, _ = scraper._load_saved_players(LATE)
        self.saved = saved
        rng = random.Random(3)
        self.players = []
        for p in saved:
            new = {k: p[k] for k in ("name", "division", "final_standing", "record_wins",
                                     "record_losses", "record_ties", "external_player_id",
                                     "profile_url", "country")}
            new.update(deck_archetype=rng.choice(list(DECKS)), day2_flag=int(p["final_standing"] <= 20),
                       decklist_url=f"https://labs.limitlesstcg.com/0106/player/{p['id']}/decklist")
            new["record_wins"] += 2
            self.players.append(new)
        # The top two trade places, and somebody new appears.
        a, b = self.players[0], self.players[1]
        a["final_standing"], b["final_standing"] = b["final_standing"], a["final_standing"]
        self.players.append(dict(a, name="Newcomer", external_player_id="999999", final_standing=900))
        self.info = {d: {"round": 8} for d in SIZES}
        self.fail_round = None

    def _round(self, base, seg, number, force=False, limitless_id=None):
        if number == self.fail_round:
            raise scraper.CoreRequestFailure("pairings", "masters", number)
        div = {"": "masters", "SR": "seniors", "JR": "juniors"}[seg]
        ps = [p for p in self.players if p["division"] == div]
        return [{"round_number": number, "table_number": i, "result": "win",
                 "player1_name": x["name"], "player2_name": y["name"],
                 "player1_external_id": x["external_player_id"],
                 "player2_external_id": y["external_player_id"]}
                for i, (x, y) in enumerate(zip(ps[::2], ps[1::2]))]

    def _run(self, core=None):
        meta = {"name": "Regional Championship City 6", "date": None, "location": "City 6, US",
                "format": None, "division": None}
        with patch.object(scraper, "_fetch_core_event",
                          side_effect=core or (lambda *a, **k: (dict(meta), self.players, self.info))), \
                patch.object(scraper, "_fetch_parse_pairings_round", side_effect=self._round), \
                patch.object(scraper, "fetch", return_value=None), \
                patch.object(scraper, "scrape_tournament", return_value=True) as lists:
            return scraper.recheck_late_event(LATE), lists

    def _dump(self):
        with db.db_cursor() as cur:
            return [[tuple(r) for r in cur.execute(q).fetchall()] for q in (
                "SELECT * FROM players ORDER BY id", "SELECT * FROM rounds ORDER BY id",
                "SELECT * FROM archetype_day_stats ORDER BY id",
                "SELECT COUNT(*) FROM decklists")]

    def test_only_the_late_event_is_due_and_once_per_12_hours(self):
        self.assertEqual(scraper.late_event_candidates(), [LATE])
        scraper._record_late_check(LATE, "unchanged")
        self.assertEqual(scraper.late_event_candidates(), [])
        self.assertEqual(scraper.late_event_candidates(time.time() + 12.1 * 3600), [LATE])
        self.assertEqual(scraper.late_event_candidates(time.time() + 60 * 86400), [])

    def test_late_lists_replace_unknown_and_the_event_counts(self):
        self.assertEqual(analytics._event_base("masters", None)["events"], 5)
        ids = {p["external_player_id"]: p["id"] for p in self.saved}
        outcome, lists = self._run()
        self.assertEqual(outcome, "lists")
        lists.assert_called_once_with(LATE, force=True)
        now, _ = scraper._load_saved_players(LATE)
        self.assertEqual(len(now), len(self.saved) + 1)
        for p in now:
            if p["name"] != "Newcomer":
                self.assertEqual(ids[p["external_player_id"]], p["id"])
        self.assertEqual(sum(p["day2_flag"] for p in now), 61)
        self.assertEqual(self.one("SELECT MAX(round_number) FROM rounds WHERE tournament_id=6"), 8)
        self.assertEqual(self.one("SELECT COUNT(*) FROM rounds WHERE tournament_id=6 "
                                  "AND (player1_id IS NULL OR player2_id IS NULL)"), 0)
        self.assertEqual(analytics._event_base("masters", None)["events"], 6)
        self.assertEqual(db.tournament_import_progress(LATE), "decklists")
        self.assertEqual(scraper.late_event_candidates(), [])

    def test_failures_keep_every_saved_row(self):
        before = self._dump()

        def broken(*a, **k):
            raise scraper.CoreRequestFailure("standings", "masters")
        self.assertEqual(self._run(broken)[0], "failed")
        self.assertEqual(self._dump(), before)

        self.fail_round = 7
        self.assertEqual(self._run()[0], "failed")
        self.assertEqual(self._dump(), before)
        self.fail_round = None

        real = scraper._resolve_player_id
        with patch.object(scraper, "_resolve_player_id", side_effect=RuntimeError("mid write")):
            self.assertEqual(self._run()[0], "failed")
        self.assertIs(scraper._resolve_player_id, real)
        self.assertEqual(self._dump(), before)

        full = self.players
        self.players = full[:50]
        self.assertIn("refused", self._run()[0])
        self.assertEqual(self._dump(), before)
        self.players = full
        self.assertEqual(self.one("SELECT COUNT(*) FROM tournaments WHERE scrape_status='ok'"), 6)

    def test_an_empty_saved_list_page_is_asked_for_again(self):
        """A restart midway trusted pages saved before the lists were out (Replit, 24 Dec 2026)."""
        asked = []

        def page(url, force=False):
            asked.append(force)
            return "full" if force else "empty"
        with patch.object(scraper, "fetch", side_effect=page), \
                patch.object(scraper, "parse_decklist", side_effect=lambda h: [{"card_name": "Pikachu"}] if h == "full" else []), \
                patch.object(scraper.os.path, "exists", return_value=True):
            self.assertEqual(scraper._fetch_list("https://x/list"), ("full", [{"card_name": "Pikachu"}]))
            self.assertEqual(asked, [False, True])
            asked.clear()
            scraper._fetch_list("https://x/list", force=True)
            self.assertEqual(asked, [True])  # fresh already: no second request

    def test_new_ids_same_names_and_a_line_listed_twice(self):
        """Seen on Replit, 24 Dec 2026, event 19: the re-check met the unique index and was lost."""
        masters = [p for p in self.players if p["division"] == "masters"]
        moved, twin = masters[5], masters[6]
        moved["external_player_id"] = "777001"           # the source gave a new id to the same person
        self.players.append(dict(twin))                  # one line twice
        # A saved person nobody claims stands where another of that name now stands.
        ghost, now_there = masters[8], masters[9]
        with db.db_cursor(commit=True) as cur:
            cur.execute("UPDATE players SET name = ? WHERE tournament_id = ? AND external_player_id = ?",
                        (now_there["name"], LATE, ghost["external_player_id"]))
        now_there["final_standing"], ghost_place = ghost["final_standing"], now_there["final_standing"]
        self.players.remove(ghost)
        outcome, _ = self._run()
        self.assertEqual(outcome, "lists")
        rows, _ = scraper._load_saved_players(LATE)
        self.assertEqual([r["external_player_id"] for r in rows if r["name"] == moved["name"]], ["777001"])
        self.assertEqual(sum(r["name"] == twin["name"] for r in rows), 1)
        there = [r for r in rows if r["name"] == now_there["name"]]
        self.assertEqual({r["external_player_id"]: r["final_standing"] for r in there},
                         {now_there["external_player_id"]: ghost["final_standing"],
                          ghost["external_player_id"]: None})
        self.assertNotEqual(ghost_place, ghost["final_standing"])

    def test_nothing_new_writes_nothing(self):
        self.players = [dict(p) for p in self.saved]
        before = self._dump()
        self.assertEqual(self._run()[0], "unchanged")
        self.assertEqual(self._dump(), before)

    def test_named_decks_and_lists_are_never_lost(self):
        with db.db_cursor(commit=True) as cur:
            cur.execute("UPDATE players SET deck_archetype='Seaking', decklist_url='kept' WHERE id=?",
                        (self.saved[4]["id"],))
        target = next(p for p in self.players
                      if p["external_player_id"] == self.saved[4]["external_player_id"])
        target.update(deck_archetype="Unknown", decklist_url=None)
        self._run()
        self.assertEqual(self.one("SELECT deck_archetype || decklist_url FROM players WHERE id=?",
                                  self.saved[4]["id"]), "Seakingkept")

    def test_goes_through_the_scrape_lock(self):
        done = threading.Event()
        with patch.object(scraper, "recheck_late_event", side_effect=lambda t: done.set()) as run:
            self.assertTrue(scrape_state.try_begin("other"))
            self.assertEqual(scraper.spawn_late_event_recheck(), "busy")
            run.assert_not_called()
            scrape_state.end()
            self.assertEqual(scraper.spawn_late_event_recheck(), "started")
            self.assertTrue(done.wait(5))
            run.assert_called_once_with(LATE)
        for _ in range(100):
            if not scrape_state.is_running():
                break
            time.sleep(0.02)
        self.assertFalse(scrape_state.is_running())

    def test_given_up_lists_retry_once_a_day_and_in_batches(self):
        old = "2026-01-01T00:00:00+00:00"
        with db.db_cursor(commit=True) as cur:
            cur.execute("DELETE FROM decklists WHERE player_id IN "
                        "(SELECT id FROM players WHERE tournament_id=5)")
            cur.execute("INSERT INTO decklist_imports (player_id, tournament_id, status, attempts, "
                        "created_at, updated_at) SELECT id, tournament_id, 'failed', 3, ?, ? "
                        "FROM players WHERE tournament_id IN (5, 6)", (old, old))
        with patch.object(config, "FAILED_LIST_RETRY_BATCH", 100):
            self.assertEqual(scraper.retry_failed_decklists(), 100)
        self.assertEqual(self.one("SELECT COUNT(*) FROM decklist_imports "
                                  "WHERE status='pending' AND attempts=2"), 100)
        # Event 6 has no published links, so nothing there is retried.
        self.assertEqual(self.one("SELECT COUNT(*) FROM decklist_imports "
                                  "WHERE status='pending' AND tournament_id=6"), 0)
        forced = []
        page = [{"card_name": "X", "quantity": 60, "card_type": "Trainer"}]

        def fetch(url, force=False):
            forced.append(force)
            return "page" if len(forced) % 2 else None
        with patch.object(scraper, "fetch", side_effect=fetch), \
                patch.object(scraper, "parse_decklist", return_value=page):
            result = scraper.backfill_missing_decklists(5)
        self.assertEqual(result["claimed"], 100)
        self.assertEqual(set(forced), {True})
        self.assertEqual(result["inserted"] + result["failed"], 100)
        with patch.object(config, "FAILED_LIST_RETRY_BATCH", 10000):
            left = 420 - 100
            self.assertEqual(scraper.retry_failed_decklists(), left)
            self.assertEqual(scraper.retry_failed_decklists(), 0)


class OneRounding(unittest.TestCase):
    def test_every_value_that_ends_in_5_reads_the_same_on_both_sides(self):
        """53.25 was 53.2 on a card and 53.3 in the list under it."""
        import re
        import shutil
        import subprocess
        from .field_math import rate1, round1
        self.assertEqual([round1(v) for v in (53.25, 53.75, 0.25, 53.249999999999993, 51.64)],
                         [53.3, 53.8, 0.3, 53.3, 51.6])
        self.assertEqual((rate1(213, 187, 0), rate1(0, 0, 0)), (53.3, None))
        values = [k / 100 for k in range(5, 10000, 10)]   # 0.05, 0.15 ... 99.95
        for v in values:
            self.assertLessEqual(abs(round1(v) - v), 0.0500001)
            self.assertEqual(round1(round1(v)), round1(v))
        node = shutil.which("node")
        if not node:
            self.skipTest("no node here")
        with open(os.path.join(os.path.dirname(__file__), "static", "js", "main.js"), encoding="utf-8") as f:
            one = re.search(r"^    (one\(v, d\) \{.*\}),$", f.read(), re.M).group(1)
        said = subprocess.run([node, "-e", "const ui = {%s}; console.log(JSON.stringify(%s.map(v => ui.one(v))))"
                               % (one, json.dumps(values))], capture_output=True, text=True, check=True).stdout
        self.assertEqual(json.loads(said), ["%.1f" % round1(v) for v in values])


if __name__ == "__main__" and len(sys.argv) > 1 and not sys.argv[1].startswith("-"):
    big = len(sys.argv) > 2 and sys.argv[2] == "big"
    build_database(sys.argv[1], *(
        ({"masters": 2200, "seniors": 260, "juniors": 175}, 12, 20) if big else ()))
    print("written", sys.argv[1])
    sys.exit(0)

if __name__ == "__main__":
    unittest.main()
