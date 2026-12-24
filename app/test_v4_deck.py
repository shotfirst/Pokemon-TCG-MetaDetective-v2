"""v4 deck page rules, proved on a synthetic season (no real database needed).

Three finished events plus one unfinished event whose lists were never
published. Every expected number is worked out by hand here from the raw rows.
"""
import json
import random
import sqlite3
import threading
import unittest
from collections import Counter, defaultdict
from contextlib import contextmanager
from unittest.mock import patch

from . import analytics, card_image, db, deck_choices, quiz
from .deck_consensus import build_consensus
from .deck_signals import (FEATURED_QUOTAS, HEADLINE_MAX, day2_delta, family_rates,
                           headline_build, headline_version, matchup_floor,
                           named_shares, round_projection, rounds_from_records,
                           select_featured)
from .field_math import field_rate

# (version, weight in the field, strength)
DECKS = [("Dragapult Dusknoir", 14, 3), ("Dragapult Blaziken", 9, 2), ("Dragapult", 4, 2),
         ("Basic Box", 12, 1), ("Alakazam Dudunsparce", 9, 0), ("Alakazam Powerful", 3, 0),
         ("Slowking", 8, 4), ("Crustle", 7, 1), ("N's Zoroark", 7, 2), ("Mew Box", 5, -4),
         ("Raging Bolt Ogerpon", 5, -1), ("Lucario Hariyama", 4, -2), ("Festival Lead", 3, 0),
         ("Cynthia's Garchomp", 3, -1), ("Unknown", 4, 0)]
FIELD = {"masters": 260, "seniors": 110, "juniors": 80}
ROUNDS = {"masters": (9, 5), "seniors": (8, 3), "juniors": (8, 2)}
EVENTS = [(1, "Lille", "2026-09-01"), (2, "Frankfurt", "2026-09-26"),
          (3, "Louisville", "2026-10-09"), (4, "Las Vegas", "2026-12-04")]
UNFINISHED = 4


def _cards(rnd, deck):
    """One 60-card list: shared core, choices that vary, sometimes broken."""
    rows = [[f"{deck.split()[0]} ex", "Pokemon", 3, "TWM", "130"],
            ["Dreepy", "Pokemon", 4, "TWM", "128"], ["Ultra Ball", "Trainer", 4, "SVI", "196"],
            ["Boss's Orders", "Trainer", rnd.choice([1, 2, 2, 3]), "PAL", "172"],
            ["Judge", "Trainer", rnd.choice([0, 0, 1, 2]), "SVI", "176"],
            ["Special Red Card", "Trainer", rnd.choice([0, 1]), "PRE", "1"],
            ["Iono", "Trainer", rnd.choice([3, 4]), rnd.choice(["PAL", "PAF"]), "185"],
            ["Odd Card", None, rnd.choice([0, 0, 0, 1]), None, None]]
    if rnd.random() < 0.1:  # the same card in two printings
        rows.append(["Iono", "Trainer", 1, "SVP", "124"])
    rows = [r for r in rows if r[2]]
    rows.append(["Psychic Energy", "Energy", 60 - sum(r[2] for r in rows), "SVE", "5"])
    if rnd.random() < 0.06:
        rows.pop(0)  # incomplete list
    return rows


def build_season(conn, seed=11):
    rnd = random.Random(seed)
    conn.executescript(db.SCHEMA)
    conn.executemany(
        "INSERT INTO tournaments (id, url, name, date, scrape_status, is_meta_current) "
        "VALUES (?, ?, ?, ?, 'ok', 1)", [(i, f"u{i}", n, d) for i, n, d in EVENTS])
    names, weights = [d[0] for d in DECKS], [d[1] for d in DECKS]
    strength = {d[0]: d[2] for d in DECKS}
    pid = 0
    for tid, _name, _date in EVENTS:
        for div, size in FIELD.items():
            day1, day2 = ROUNDS[div]
            if tid == UNFINISHED:
                day1, day2 = 6, 0
            players = []
            for _ in range(size):
                pid += 1
                deck = "Unknown" if tid == UNFINISHED else rnd.choices(names, weights)[0]
                players.append({"id": pid, "name": f"Player {pid}", "deck": deck,
                                "w": 0, "l": 0, "t": 0, "in": True, "day2": 0})

            def play(pool, number):
                rnd.shuffle(pool)
                pool.sort(key=lambda p: -p["w"])
                for a, b in zip(pool[::2], pool[1::2]):
                    edge = 0.5 + (strength[a["deck"]] - strength[b["deck"]]) * 0.02
                    roll = rnd.random()
                    res = "tie" if roll < 0.08 else "win" if rnd.random() < edge else "loss"
                    for p, r in ((a, res), (b, {"win": "loss", "loss": "win"}.get(res, res))):
                        p[r[0]] += 1
                    conn.execute(
                        "INSERT INTO rounds (tournament_id, round_number, player1_id, player2_id, "
                        "player1_name, player2_name, result, table_number) VALUES (?,?,?,?,?,?,?,1)",
                        (tid, number, a["id"], b["id"], a["name"], b["name"], res))
                if len(pool) % 2:
                    pool[-1]["w"] += 1  # bye

            conn.executemany(
                "INSERT INTO players (id, tournament_id, name, division) VALUES (?,?,?,?)",
                [(p["id"], tid, p["name"], div) for p in players])
            for n in range(1, day1 + 1):
                play([p for p in players if p["in"]], n)
                for p in players:
                    if p["l"] >= 4 and rnd.random() < 0.35:
                        p["in"] = False
            players.sort(key=lambda p: (-(p["w"] * 3 + p["t"]), p["id"]))
            if day2:
                for p in players[:size // 4]:
                    p["day2"] = 1
                for n in range(day1 + 1, day1 + day2 + 1):
                    play([p for p in players if p["day2"]], n)
                players.sort(key=lambda p: (-p["day2"], -(p["w"] * 3 + p["t"]), p["id"]))
            for place, p in enumerate(players, 1):
                conn.execute(
                    "UPDATE players SET deck_archetype=?, final_standing=?, record_wins=?, "
                    "record_losses=?, record_ties=?, day2_flag=?, country='CA' WHERE id=?",
                    (p["deck"], place, p["w"], p["l"], p["t"], p["day2"], p["id"]))
                if p["deck"] != "Unknown" and (p["day2"] or rnd.random() < 0.7):
                    conn.executemany(
                        "INSERT INTO decklists (player_id, card_name, card_type, quantity, "
                        "set_code, card_number) VALUES (?,?,?,?,?,?)",
                        [(p["id"], *c) for c in _cards(rnd, p["deck"])])
    conn.commit()


def _cursor_factory(conn):
    """The app gives every thread its own connection; these tests share one in memory. So the
    threads take turns: two at once on one connection mix up answers and can crash SQLite."""
    turn = threading.RLock()

    @contextmanager
    def cursor(commit=False):
        with turn:
            cur = conn.cursor()
            try:
                yield cur
                if commit:
                    conn.commit()
            finally:
                cur.close()
    return cursor


class Season(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from .app import app
        cls.conn = sqlite3.connect(":memory:", check_same_thread=False)
        db.register_functions(cls.conn)
        cls.conn.row_factory = sqlite3.Row
        build_season(cls.conn)
        cls._patch = patch.object(db, "db_cursor", _cursor_factory(cls.conn))
        cls._patch.start()
        cls._no_images = patch.object(card_image, "_BG_EXECUTOR")  # no network in tests
        cls._no_images.start()
        analytics.invalidate_analytics_cache()
        cls.client = app.test_client()

    @classmethod
    def tearDownClass(cls):
        # A warm-up may still be reading. Closing the database under it crashes SQLite, so it ends first.
        for thread in threading.enumerate():
            if thread is not threading.current_thread() and thread.name in (
                    "deck-choices-warm", "cache-rewarm", "field-stats-first-fill"):
                thread.join(120)
        analytics.invalidate_analytics_cache()
        cls._no_images.stop()
        cls._patch.stop()
        # Not closed by hand: a job of another name may still hold it, and closing under a reader crashes SQLite.
        # It goes when the last one lets go.
        cls.conn = None

    def get(self, url):
        res = self.client.get(url)
        self.assertEqual(res.status_code, 200, url)
        return res.get_json()["data"]

    def sql(self, text, *args):
        return self.conn.execute(text, args).fetchall()


class FieldMathTests(unittest.TestCase):
    def test_rate_and_coverage(self):
        shares = {"Me": 20, "A": 30, "B": 10, "Thin": 40}
        rates = {"A": {"rate": 60, "games": 50}, "B": {"rate": 40, "games": 30},
                 "Thin": {"rate": 99, "games": 29}}
        rate, coverage = field_rate(shares, rates, {"Me"}, 30)
        self.assertAlmostEqual(rate, (20 * 50 + 30 * 60 + 10 * 40) / 60)
        self.assertEqual(coverage, 60)
        self.assertEqual(field_rate({"A": 5}, {}, set(), 30), (None, 0))

    def test_floor_is_capped(self):
        self.assertEqual([matchup_floor(n) for n in (299, 300, 9345, 55828)], [15, 30, 93, 100])

    def test_family_rate_sums_before_dividing(self):
        rows = [{"opponent": "A x", "wins": 1, "losses": 0, "ties": 0},
                {"opponent": "A y", "wins": 40, "losses": 59, "ties": 0}]
        self.assertAlmostEqual(family_rates(rows, lambda n: n.split()[0])["A"]["rate"], 41.0)

    def test_unknown_never_weighs(self):
        self.assertEqual(named_shares({"A": 60, "B": 20, "Unknown": 20}), {"A": 75.0, "B": 25.0})

    def test_field_with_no_named_list(self):
        out = round_projection([{"opponent": "Unknown", "share": 100}], {}, {"A"}, 52.0, 30, 9)
        self.assertEqual((out["expected_wins"], out["rows"], out["coverage"]), (4.7, [], 0))
        self.assertEqual(out["everyone_else"],
                         {"share": 100.0, "expected_faces": 9.0, "win_rate": 52.0})


class FieldRateTests(Season):
    def test_opponent_weights_sum_to_100_or_less(self):
        for div in ("masters", "seniors", "juniors", None):
            shares = analytics._opponent_shares(div, None)
            named = sum(v for n, v in shares.items() if n != "Unknown")
            self.assertLessEqual(named, 100.05)
            self.assertNotIn("Alakazam", shares)  # a family with no plain version
            sig = analytics.deck_matchup_signals("Dragapult", div)
            total = sum(r["opp_share"] for r in sig["all"] if r["opponent"] != "Unknown")
            self.assertLessEqual(total, 100.5)  # each row is rounded to 0.1

    def test_plain_version_does_not_carry_the_family_share(self):
        sig = analytics.deck_matchup_signals("Slowking", "masters")
        got = next(r for r in sig["all"] if r["opponent"] == "Dragapult")["opp_share"]
        want = next(r["usage_share"] for r in analytics.archetype_stats("masters")
                    if r["archetype"] == "Dragapult")
        self.assertAlmostEqual(got, want, delta=0.05)

    def test_no_big_opponent_is_estimated_when_a_version_has_games(self):
        checked = 0
        for deck in ("Dragapult", "Slowking", "Basic", "Dragapult Dusknoir"):
            versions = {m["opponent"]: m["games"]
                        for m in analytics.deck_matchups(deck, "masters")}
            for day in (1, 2):
                out = self.get(f"/api/decks/{deck}/round?division=masters&field={day}")
                for row in out["rows"]:
                    best = max((g for v, g in versions.items()
                                if analytics._family_of(v) == row["opponent"]), default=0)
                    if best >= out["floor_games"]:
                        self.assertFalse(row["estimated"], (deck, row))
                        checked += row["share"] >= 5
        self.assertGreater(checked, 10)

    def test_tile_equals_projection_over_rounds(self):
        for deck in ("Dragapult", "Dragapult Dusknoir", "Basic", "Slowking", "Crustle"):
            for div in ("masters", "seniors", "juniors", "all"):
                tile = self.get(f"/api/decks/{deck}?division={div}")["verdict"]
                out = self.get(f"/api/decks/{deck}/round?division={div}")
                self.assertAlmostEqual(tile["field_weighted_win_rate"] * out["rounds"] / 100,
                                       out["expected_wins"], delta=0.1)
                self.assertEqual(tile["field_weighted_win_rate"], out["field_rate"])
                self.assertEqual(tile["field_coverage"], out["coverage"])
                self.assertLessEqual(out["coverage"], 100)

    def test_tile_matches_hand_sum(self):
        """Slowking, Masters: rate and coverage straight from the rounds table."""
        fam = analytics._family_of
        wlt = defaultdict(lambda: [0, 0, 0])
        for r in self.sql(
                "SELECT a.deck_archetype me, b.deck_archetype opp, r.result res FROM rounds r "
                "JOIN players a ON a.id=r.player1_id JOIN players b ON b.id=r.player2_id "
                "WHERE a.division='masters'"):
            i = {"win": 0, "loss": 1, "tie": 2}[r["res"]]
            if r["me"] == "Slowking":
                wlt[fam(r["opp"])][i] += 1
            if r["opp"] == "Slowking":
                wlt[fam(r["me"])][{0: 1, 1: 0}.get(i, i)] += 1
        field = Counter(fam(r[0]) for r in self.sql(
            "SELECT deck_archetype FROM players WHERE division='masters' "
            "AND deck_archetype != 'Unknown'"))
        floor = matchup_floor(sum(map(sum, wlt.values())))
        num = den = 0
        for name, players in field.items():
            w, l, t = wlt[name]
            if name == "Slowking":
                num, den = num + players * 50, den + players
            elif w + l + t >= floor:
                num, den = num + players * (w + t / 2) * 100 / (w + l + t), den + players
        v = analytics.deck_verdict("Slowking", "masters")
        self.assertAlmostEqual(v["field_weighted_win_rate"], num / den, delta=0.06)
        self.assertAlmostEqual(v["field_coverage"], den * 100 / sum(field.values()), delta=0.1)

    def test_mirror(self):
        fam = self.get("/api/decks/Dragapult/round?division=masters")["rows"]
        self.assertEqual([r["win_rate"] for r in fam if r["mirror"]], [50.0])
        # A version meets its siblings: a real record, not a mirror.
        ver = self.get("/api/decks/Dragapult Dusknoir/round?division=masters")["rows"]
        self.assertFalse(any(r["mirror"] for r in ver))

    def test_card_lift_share_is_the_versions_own(self):
        with patch.multiple(deck_choices, MIN_SIDE=5, LIFT_MIN_GAMES_VS=10,
                            LIFT_MIN_SIDE_GAMES=3):
            deck_choices.compute_for_deck("Slowking", "masters", "current")
        rows = self.sql("SELECT DISTINCT opponent, opp_share FROM deck_card_lift "
                        "WHERE archetype='Slowking' AND opponent != ''")
        self.assertGreater(len(rows), 2)
        want = {r["archetype"]: r["usage_share"]
                for r in analytics.read_field_stats("masters", None, "variant")}
        for r in rows:
            self.assertAlmostEqual(r["opp_share"], want[r["opponent"]], delta=0.01)


class FamilyMatchupTests(Season):
    DECKS = ("Dragapult", "Basic", "Slowking", "Crustle", "Dragapult Dusknoir")

    def test_rows_equal_the_round_bar(self):
        checked = 0
        for deck in self.DECKS:
            for div in ("masters", "seniors", "juniors", "all"):
                page = self.get(f"/api/decks/{deck}?division={div}")
                fam = page["signals_family"]
                bar = self.get(f"/api/decks/{deck}/round?division={div}")
                rows = {r["opponent"]: r for r in fam["all"]}
                self.assertEqual(fam["rounds"], bar["rounds"])
                self.assertEqual(fam["floor_games"], bar["floor_games"])
                self.assertLessEqual(sum(r["expected_faces"] for r in fam["all"]),
                                     bar["rounds"] + 0.1)
                for b in bar["rows"]:
                    r = rows.get(b["opponent"])
                    if r is None:
                        self.assertEqual(b["games"], 0)
                        continue
                    self.assertEqual(
                        (r["games"], r["bucket"], r["mirror"]),
                        (b["games"], b["bucket"], b["mirror"]), (deck, div, b))
                    self.assertAlmostEqual(r["expected_faces"], b["expected_faces"], delta=0.011)
                    checked += 1
                    if not b["estimated"]:
                        self.assertEqual(r["win_rate"], b["win_rate"])
                self.assertEqual(page["projection"]["expected_wins"], bar["expected_wins"])
        self.assertGreater(checked, 100)

    def test_family_rows_are_the_sum_of_their_versions(self):
        page = self.get("/api/decks/Slowking?division=masters")
        for r in page["signals_family"]["all"]:
            part = [v for v in page["signals"]["all"]
                    if analytics._family_of(v["opponent"]) == r["opponent"]]
            half = 2 if r["mirror"] else 1
            self.assertEqual(r["games"], sum(v["games"] for v in part) // half)
        self.assertGreater(len(page["signals"]["all"]), len(page["signals_family"]["all"]))

    def test_mirror_counts_each_game_once(self):
        fam = self.get("/api/decks/Slowking?division=masters")["signals_family"]
        row = next(r for r in fam["all"] if r["mirror"])
        n, ties = self.sql(
            "SELECT COUNT(*), SUM(r.result = 'tie') FROM rounds r "
            "JOIN players a ON a.id = r.player1_id JOIN players b ON b.id = r.player2_id "
            "WHERE a.division = 'masters' AND a.deck_archetype = 'Slowking' "
            "AND b.deck_archetype = 'Slowking'")[0]
        self.assertGreater(n, 0)
        self.assertEqual((row["games"], row["ties"], row["wins"], row["losses"], row["win_rate"]),
                         (n, ties, None, None, 50.0))
        self.assertEqual(fam["mirror_games"], n)
        self.assertNotIn(row["opponent"],
                         [r["opponent"] for r in fam["favorable"] + fam["unfavorable"]])

    def test_headline_names_families_as_printed(self):
        page = self.get("/api/decks/Slowking?division=masters")
        fam = page["signals_family"]
        shown = {r["display_name"] for r in fam["all"]}
        self.assertIn("Basic Box", shown)
        self.assertIn("Alakazam", shown)
        if page["headlines"]["matchups"]:
            first = (fam["favorable"] or fam["unfavorable"])[0]["display_name"]
            self.assertIn(first, page["headlines"]["matchups"])

    def test_old_keys_are_unchanged(self):
        from .deck_signals import build_signals
        rows = analytics.deck_matchups("Dragapult", "masters")
        names = set(analytics._archetypes_for_label("Dragapult")) | {"Dragapult"}
        shares = analytics._opponent_shares("masters", None)
        old = build_signals(rows, names, shares)
        new = build_signals(rows, names, shares, 9)
        for key in ("all", "favorable", "unfavorable"):
            self.assertEqual(old[key], [{k: v for k, v in r.items()
                                         if k not in ("expected_faces", "mirror")} for r in new[key]])

    def test_card_effects_pool_by_family(self):
        rows = [{"card_key": "Judge|Trainer", "opponent": "Alakazam A", "games_with": 100,
                 "games_without": 50, "rate_with": 60.0, "rate_without": 50.0, "lift": 10.0, "opp_share": 5.0},
                {"card_key": "Judge|Trainer", "opponent": "Alakazam B", "games_with": 300,
                 "games_without": 150, "rate_with": 40.0, "rate_without": 50.0, "lift": -10.0, "opp_share": 2.0}]
        got = deck_choices.pool_lift(rows, lambda n: n.split()[0])
        self.assertEqual([(r["opponent"], r["games_with"], r["games_without"], r["rate_with"],
                           r["rate_without"], r["lift"], r["opp_share"]) for r in got],
                         [("Alakazam", 400, 200, 45.0, 50.0, -5.0, 7.0)])

    def test_card_effects_for_both_grains(self):
        with patch.multiple(deck_choices, MIN_SIDE=5, LIFT_MIN_GAMES_VS=5, LIFT_MIN_SIDE_GAMES=1,
                            LIFT_EDGE=0.0, beats_chance=lambda *a, **k: True):
            deck_choices.compute_for_deck("Slowking", "masters", "current")
            fam = self.get("/api/decks/Slowking/card-lift?division=masters&opponent=Alakazam&merge=family")
            ver = self.get("/api/decks/Slowking/card-lift?division=masters&opponent=Alakazam Dudunsparce")
        self.assertTrue(fam["rows"] and ver["rows"])
        self.assertEqual({r["opponent"] for r in fam["rows"]}, {"Alakazam"})
        self.assertEqual({r["opponent"] for r in ver["rows"]}, {"Alakazam Dudunsparce"})


class DeckNameTests(Season):
    def test_every_real_deck_opens(self):
        for name in {d[0] for d in DECKS} | {analytics._family_of(d[0]) for d in DECKS}:
            self.assertEqual(self.client.get(f"/decks/{name}").status_code, 200, name)

    def test_wrong_name_is_a_404_with_the_closest_decks(self):
        for wrong, want in (("Dragapul", "Dragapult"), ("slowkin", "Slowking"),
                            ("Crustel", "Crustle"), ("N Zoroark", "N's Zoroark")):
            res = self.client.get(f"/decks/{wrong}")
            self.assertEqual(res.status_code, 404, wrong)
            self.assertEqual(analytics.closest_decks(wrong)[0]["archetype"], want)
            self.assertIn("Find a deck", res.get_data(as_text=True))
        # Nothing alike: no guess, the most played decks instead.
        for wrong in ("zzz", "Nopedeck", "Xylophone Box"):
            self.assertEqual(analytics.closest_decks(wrong), [], wrong)
            body = self.client.get(f"/decks/{wrong}").get_data(as_text=True)
            self.assertIn("Most played", body)
            self.assertNotIn("Did you mean", body)
        top = analytics.most_played_decks()
        field = Counter(analytics._family_of(r[0]) for r in self.sql(
            "SELECT deck_archetype FROM players WHERE division='masters' AND deck_archetype != 'Unknown'"))
        self.assertEqual({d["archetype"] for d in top}, {d for d, _n in field.most_common(3)})

    def test_suggestions_never_repeat_a_label(self):
        for wrong in ("Basic Bx", "Festival Leed", "Dragapul", "Lucario Harri", "zzz", "Crustl"):
            got = analytics.closest_decks(wrong, 6)
            self.assertEqual(len({d["label"] for d in got}), len(got), got)
            self.assertEqual(len({d["archetype"] for d in got}), len(got), got)
        # A family with one version is one page, under its full name.
        self.assertEqual(analytics.closest_decks("Basic Bx")[0],
                         {"archetype": "Basic", "display_name": "Basic Box", "label": "Basic Box"})
        labels = {d["archetype"]: d["label"] for d in analytics.closest_decks("Dragapul", 4)}
        self.assertEqual(labels["Dragapult"], "Dragapult (all versions)")
        self.assertEqual(labels["Dragapult Dusknoir"], "Dragapult Dusknoir (version)")

    def test_any_case_goes_to_the_real_name(self):
        for typed, want in (("dragapult", "/decks/Dragapult"), ("DRAGAPULT  dusknoir", "/decks/Dragapult%20Dusknoir"),
                            ("basic box", "/decks/Basic%20Box"), ("unknown", "/decks/Unknown")):
            res = self.client.get(f"/decks/{typed}?division=juniors&t=2")
            self.assertEqual(res.status_code, 302, typed)
            self.assertEqual(res.headers["Location"], want + "?division=juniors&t=2")
        for right in ("Dragapult", "Dragapult Dusknoir", "Unknown"):
            self.assertEqual(self.client.get(f"/decks/{right}").status_code, 200)

    def test_every_division_is_counted_on_a_version_page(self):
        for deck in ("Dragapult Dusknoir", "Basic Box", "Dragapult", "Basic", "Slowking"):
            names = [n for n in {d[0] for d in DECKS}
                     if n == deck or (deck in ("Dragapult", "Basic") and analytics._family_of(n) == deck)]
            marks = ",".join("?" * len(names))
            for at in ("masters", "juniors"):
                got = {d["division"]: d["games"] for d in
                       self.get(f"/api/decks/{deck}?division={at}")["divisions"]}
                want = {r[0]: r[1] for r in self.sql(
                    f"SELECT division, SUM(record_wins + record_losses + record_ties) FROM players "
                    f"WHERE deck_archetype IN ({marks}) GROUP BY division", *names)}
                self.assertEqual(got, want, (deck, at))

    def test_version_page_says_the_rank_is_the_familys(self):
        rank = {d: self.get(f"/api/decks/{d}/neighbors?division=masters")
                for d in ("Dragapult Dusknoir", "Dragapult", "Basic Box", "Slowking")}
        self.assertEqual({d: r["is_family_rank"] for d, r in rank.items()},
                         {"Dragapult Dusknoir": True, "Dragapult": False, "Basic Box": False, "Slowking": False})
        self.assertEqual(rank["Dragapult Dusknoir"]["display_name"], "Dragapult")
        self.assertEqual(rank["Dragapult Dusknoir"]["position"], rank["Dragapult"]["position"])

    def test_version_page_labels_the_familys_choices(self):
        with patch.multiple(deck_choices, MIN_SIDE=5, LIFT_MIN_GAMES_VS=5, LIFT_MIN_SIDE_GAMES=1):
            deck_choices.compute_for_deck("Dragapult", "masters", "current")
        row = {"card_name": "Dreepy", "split_kind": "A", "delta_wr": -6.0, "with_wr": 45.0,
               "without_wr": 51.0, "with_players": 200, "without_players": 200, "total_lists": 400,
               "clear": True}
        with patch.object(deck_choices, "read_version_choices", return_value=[row]):
            family = self.get("/api/decks/Dragapult?division=masters")
            version = self.get("/api/decks/Dragapult Dusknoir?division=masters")
            only = self.get("/api/decks/Basic Box?division=masters")
        self.assertIsNone(family["choices_scope"])
        self.assertIsNone(only["choices_scope"])  # one version: the family is this deck
        self.assertIn("Dreepy", family["headlines"]["build"])
        self.assertEqual(version["choices_scope"], {"archetype": "Dragapult", "display_name": "Dragapult"})
        self.assertEqual(version["version_choices"], family["version_choices"])
        self.assertNotIn("Dreepy", version["headlines"]["build"])
        self.assertIsNone(version["headlines"]["version"])
        self.assertTrue(any(t["version_label"] for t in family["featured_lists"]))
        self.assertFalse(any(t["version_label"] for t in version["featured_lists"]))

    def test_expected_rounds_keep_four_places(self):
        from .deck_signals import expected_faces
        self.assertEqual(expected_faces(6.0777, 9), 0.547)
        self.assertEqual(expected_faces(None, 9), 0)

    def test_unknown_is_never_suggested(self):
        self.assertNotIn("Unknown", [d["archetype"] for d in analytics.closest_decks("Unknwn")])

    def test_name_is_escaped(self):
        body = self.client.get("/decks/<script>x</script>").get_data(as_text=True)
        self.assertNotIn("<script>x", body)

    def test_no_players_stored_is_not_a_wrong_name(self):
        with patch.object(analytics, "_archetypes_for_label_all_names", []), \
                patch.object(analytics, "_archetypes_for_label", return_value=["X"]):
            self.assertTrue(analytics.deck_known("X"))


class RoundsTests(Season):
    def test_rounds_per_division(self):
        for div, want in (("masters", {"1": 9, "2": 6}), ("all", {"1": 9, "2": 6}),
                          ("seniors", {"1": 8, "2": 3}), ("juniors", {"1": 8, "2": 2})):
            self.assertEqual(self.get(f"/api/decks/Dragapult?division={div}")["rounds"], want)
            for day in ("1", "2"):
                out = self.get(f"/api/decks/Dragapult/round?division={div}&field={day}")
                self.assertEqual(out["rounds"], want[day])

    def test_unfinished_event_does_not_shorten_day_1(self):
        self.assertEqual(analytics.division_rounds("juniors", [UNFINISHED]), {1: 8, 2: 2})
        self.assertIsNone(rounds_from_records([(1, 0, 6, 50)]))

    def test_live_junior_records(self):
        """Counts read from the live Juniors list on 23 Dec 2026."""
        live = [(11, 0, 8, 19), (11, 1, 11, 61), (11, 1, 12, 4), (13, 0, 3, 1), (13, 0, 6, 3),
                (13, 0, 7, 36), (13, 1, 8, 4), (13, 1, 9, 2), (13, 1, 10, 2),
                (14, 0, 8, 55), (14, 1, 10, 21), (14, 1, 11, 5), (15, 0, 7, 45), (15, 0, 8, 1),
                (15, 1, 9, 12), (16, 0, 8, 54), (16, 1, 10, 23), (23, 0, 5, 89)]
        self.assertEqual(rounds_from_records(live), {1: 8, 2: 2})

    def test_rounds_of_9_key_is_kept(self):
        for r in analytics.deck_matchup_signals("Dragapult", "juniors")["all"]:
            self.assertAlmostEqual(r["rounds_of_9"], r["opp_share"] * 9 / 100, delta=0.06)


class HeadlineTests(unittest.TestCase):
    SUMMARY = {"total_lists": 200, "baseline_card_count": 45, "flex_slots": 15}

    def choice(self, name, with_wr, without_wr, kind="A"):
        return [{"card_name": name, "with_wr": with_wr, "without_wr": without_wr,
                 "delta_wr": round(with_wr - without_wr, 1), "split_kind": kind, "clear": True,
                 "with_players": 90, "without_players": 90}]

    def test_live_cases(self):
        red = self.choice("Special Red Card", 49.5, 54.8)
        self.assertEqual(headline_build(self.SUMMARY, red),
                         "Run these 45 cards; lists with Special Red Card win less.")
        self.assertEqual(headline_version(red),
                         "Special Red Card lists do worse: 49.5% with it, 54.8% without.")
        self.assertEqual(headline_build(self.SUMMARY, self.choice("Lucky Helmet", 54.0, 51.2)),
                         "Run these 45 cards; the slot that matters most is Lucky Helmet.")
        self.assertEqual(headline_version(self.choice("Lucky Helmet", 54.0, 51.2)),
                         "Lucky Helmet: 54.0% with it, 51.2% without.")

    def test_sign_and_length_for_any_card_name(self):
        for size in range(3, 45):
            for a, b in ((49.5, 54.8), (54.8, 49.5)):
                for kind in "AB":
                    pick = self.choice("X" * size, a, b, kind)
                    build, version = headline_build(self.SUMMARY, pick), headline_version(pick)
                    self.assertTrue(build and version)
                    self.assertLessEqual(max(len(build), len(version)), HEADLINE_MAX)
                    if a < b:
                        self.assertNotIn("matters", build + version)


# The three readers as they were before the single pass, kept as the reference.
def _old_viz(rows):
    totals = defaultdict(int)
    by_card, list_ids = {}, set()
    for d in rows:
        ct = (d["card_type"] or "Other").strip().title()
        totals[ct if ct in ("Pokemon", "Trainer", "Energy") else "Other"] += int(d["quantity"] or 0)
        list_ids.add(d["player_id"])
        c = by_card.setdefault(d["card_name"], {"card_type": d["card_type"] or "Other",
                                                "by_player": {}})
        c["by_player"][d["player_id"]] = (c["by_player"].get(d["player_id"], 0)
                                          + int(d["quantity"] or 0))
    n, flex = max(len(list_ids), 1), []
    for name, c in by_card.items():
        qts = [c["by_player"].get(pid, 0) for pid in list_ids]
        present = sum(1 for q in qts if q > 0)
        if present < 2:
            continue
        mean = sum(qts) / len(qts)
        std = (sum((q - mean) ** 2 for q in qts) / len(qts)) ** 0.5
        # Rounded, because float noise used to decide cards at exactly 0.4 (80% of
        # five lists, say) either way. The new code counts in whole numbers.
        if round(std, 9) < 0.4:
            continue
        flex.append({"card_name": name, "card_type": c["card_type"], "mean": round(mean, 2),
                     "std": round(std, 2), "min": min(qts), "max": max(qts),
                     "lists_present": present, "total_lists": n})
    flex.sort(key=lambda r: (r["std"], r["lists_present"]), reverse=True)
    return {"card_type_breakdown": [{"type": t, "quantity": totals[t]} for t in
                                    ("Pokemon", "Trainer", "Energy", "Other") if totals[t] > 0],
            "flex_slot_variance": flex[:8], "total_lists": n}


def _old_delta(rows, day2_ids):
    def freq(profile):
        out = {}
        for r in profile["baseline"] + profile["variations"]:
            out.setdefault((r["card_name"], r["card_type"]), r)
        return out
    everyone = build_consensus(rows)
    day2 = build_consensus([r for r in rows if r["player_id"] in day2_ids])
    return day2_delta(freq(everyone), freq(day2), day2["summary"]["total_lists"],
                      everyone["summary"]["total_lists"])


class OnePassTests(Season):
    def test_same_output_as_three_reads(self):
        for deck in ("Dragapult", "Slowking", "Basic", "Alakazam Powerful", "Crustle"):
            names = analytics._archetypes_for_label(deck)
            marks = ",".join("?" * len(names))
            for div in ("masters", "seniors", "juniors", None):
                where = f"p.deck_archetype IN ({marks})" + (" AND p.division=?" if div else "")
                args = [*names, *([div] if div else [])]
                rows = [dict(r) for r in self.sql(
                    "SELECT d.player_id, d.card_name, d.card_type, d.quantity, d.set_code, "
                    f"d.card_number FROM decklists d JOIN players p ON p.id=d.player_id "
                    f"WHERE {where} ORDER BY d.player_id, d.id", *args)]
                day2_ids = {r[0] for r in self.sql(
                    f"SELECT p.id FROM players p WHERE {where} AND p.day2_flag=1", *args)}
                self.assertEqual(analytics.consensus_profile(deck, div), build_consensus(rows))
                self.assertEqual(analytics.day2_delta(deck, div), _old_delta(rows, day2_ids))
                viz, want = analytics.deck_viz(deck, div), _old_viz(rows)
                self.assertEqual({k: viz[k] for k in want}, want)
                self.assertGreater(len(viz["flex_slot_variance"]), 0)

    def test_lists_are_read_once(self):
        analytics.invalidate_analytics_cache()
        real = analytics._stream_player_lists
        with patch.object(analytics, "_stream_player_lists", side_effect=real) as walk:
            for fn in (analytics.consensus_profile, analytics.day2_delta, analytics.deck_viz,
                       analytics.deck_core):
                fn("Dragapult", "masters")
        self.assertEqual(walk.call_count, 1)

    def test_empty_deck(self):
        self.assertEqual(analytics.deck_viz("Nothing", "masters"), {
            "standings_distribution": [], "card_type_breakdown": [],
            "flex_slot_variance": [], "total_lists": 0, "total_players": 0})
        self.assertEqual(analytics.consensus_profile("Nothing")["summary"]["total_lists"], 0)


class FeaturedTests(Season):
    def divisions(self, div):
        return [f["division"] for f in
                self.get(f"/api/decks/Dragapult?division={div}")["featured_lists"]]

    def test_own_division_leads(self):
        rank = ("masters", "seniors", "juniors")
        for div in rank:
            got = self.divisions(div)
            order = sorted(rank, key=lambda d: d != div)
            self.assertEqual(got, sorted(got, key=order.index))
            self.assertEqual(got[0], div)
            self.assertLessEqual(len(got), 8)

    def test_quota_kept_and_masters_order_unchanged(self):
        pool = [{"name": f"{d}{i}", "division": d, "place_pct": i / 100, "event_size": 100,
                 "tournament_date": "2026-01-01", "tournament_id": i,
                 "counts": Counter({(f"{d}{i}_{j}",): 1 for j in range(10)})}
                for d in ("masters", "seniors", "juniors") for i in range(1, 9)]
        for lead in ("masters", "seniors", "juniors", "all"):
            out = select_featured(pool, FEATURED_QUOTAS, lead=lead)
            self.assertEqual(Counter(c["division"] for c in out),
                             {"masters": 4, "seniors": 2, "juniors": 2})
        plain = [c["name"] for c in select_featured(pool, FEATURED_QUOTAS)]
        for lead in ("masters", "all"):
            self.assertEqual(plain, [c["name"] for c in
                                     select_featured(pool, FEATURED_QUOTAS, lead=lead)])


class CompareTests(Season):
    def test_family_rows_equal_hand_sums(self):
        data = self.get("/api/compare-divisions?merge=family&top_n=60")
        rows = {r["archetype"]: r for r in data["rows"]}
        self.assertIn("Dragapult", rows)
        self.assertNotIn("Dragapult Dusknoir", rows)
        raw = defaultdict(lambda: [0, 0, 0, 0])
        for r in self.sql("SELECT deck_archetype a, division d, record_wins w, record_losses l, "
                          "record_ties t FROM players"):
            for d in (r["d"], "all"):
                x = raw[(analytics._family_of(r["a"]), d)]
                for i, v in enumerate((1, r["w"], r["l"], r["t"])):
                    x[i] += v
        for name, row in rows.items():
            for div, cell in [*row["divisions"].items(), ("all", row["overall"])]:
                n, w, l, t = raw[(name, div)]
                self.assertEqual((cell["players"], cell["player_count"], cell["games"]),
                                 (n, n, w + l + t))
                if n:
                    self.assertAlmostEqual(cell["win_rate"], (w + t / 2) * 100 / (w + l + t),
                                           delta=0.0501)   # one decimal, rounded once
        self.assertEqual(rows["Basic"]["display_name"], "Basic Box")
        self.assertEqual(rows["Dragapult"]["display_name"], "Dragapult")

    def test_default_stays_versions(self):
        rows = [r["archetype"] for r in self.get("/api/compare-divisions?top_n=60")["rows"]]
        self.assertIn("Dragapult Dusknoir", rows)


class MatchesTests(Season):
    def pair(self, a, b):
        fam = analytics._family_of
        return [r["id"] for r in self.sql(
            "SELECT r.id, x.deck_archetype a, y.deck_archetype b FROM rounds r "
            "JOIN players x ON x.id=r.player1_id JOIN players y ON y.id=r.player2_id "
            "WHERE x.division='masters'") if {fam(r["a"]), fam(r["b"])} == {a, b}]

    def test_plain_output_is_the_old_query(self):
        old = [dict(r) for r in self.sql(
            "SELECT r.id, r.round_number, r.table_number, r.result, r.player1_id, r.player2_id, "
            "r.player1_name, r.player2_name, p1.deck_archetype AS deck1, p2.deck_archetype AS deck2, "
            "p1.division AS division, t.id AS tournament_id, t.name AS tournament_name, "
            "t.date AS tournament_date FROM rounds r LEFT JOIN players p1 ON r.player1_id = p1.id "
            "LEFT JOIN players p2 ON r.player2_id = p2.id JOIN tournaments t ON r.tournament_id = t.id "
            "WHERE t.id IN (SELECT id FROM tournaments WHERE is_meta_current = 1 AND scrape_status "
            "IN ('ok', 'success')) AND p1.division = ? ORDER BY t.date DESC, r.round_number DESC "
            "LIMIT 1000", "masters")]
        self.assertEqual(self.get("/api/matches?division=masters"), old)

    def test_opponent_filter_runs_before_the_limit(self):
        want = self.pair("Slowking", "Basic")
        url = "/api/matches?division=masters&merge=family&archetype=Slowking&opponent=Basic"
        got = self.get(url + "&paged=1&limit=5")
        self.assertGreater(len(want), 5)
        self.assertEqual((got["total"], got["limit"], got["offset"], len(got["rows"])),
                         (len(want), 5, 0, 5))
        for r in got["rows"]:
            self.assertEqual({r["deck1"], r["deck2"]}, {"Slowking", "Basic"})
        seen = []
        for offset in range(0, len(want) + 5, 5):
            page = self.get(url + f"&paged=1&limit=5&offset={offset}")
            self.assertEqual(page["total"], len(want))
            seen += [r["id"] for r in page["rows"]]
        self.assertEqual(sorted(seen), sorted(want))
        self.assertEqual(sorted(r["id"] for r in self.get(url)), sorted(want))

    def test_skip_leaves_out_only_those_events(self):
        whole = self.get("/api/matches?division=masters&paged=1&limit=1000")
        event = whole["rows"][0]["tournament_id"]
        rest = self.get(f"/api/matches?division=masters&paged=1&limit=1000&skip={event},junk")
        only = self.get(f"/api/matches?division=masters&paged=1&limit=1000&tournament={event}")
        self.assertEqual(rest["total"] + only["total"], whole["total"])
        self.assertNotIn(event, {r["tournament_id"] for r in rest["rows"]})

    def test_version_pair_and_search_and_tournament(self):
        got = self.get("/api/matches?merge=variant&archetype=Dragapult&opponent=Slowking&paged=1")
        self.assertTrue(got["rows"])
        for r in got["rows"]:
            self.assertEqual({r["deck1"], r["deck2"]}, {"Dragapult", "Slowking"})
        name = self.sql("SELECT name FROM players WHERE id=7")[0][0]
        for q in (name, "crustle"):
            hits = self.get(f"/api/matches?division=masters&paged=1&limit=1000&q={q}")
            hand = self.sql(
                "SELECT COUNT(*) FROM rounds r JOIN players a ON a.id=r.player1_id JOIN players b "
                "ON b.id=r.player2_id WHERE a.division='masters' AND (words_match(a.name, ?) OR words_match(b.name, ?) "
                "OR words_match(a.deck_archetype, ?) OR words_match(b.deck_archetype, ?))", *[q.lower()] * 4)[0][0]
            self.assertEqual(hits["total"], hand)
        self.assertEqual(self.get("/api/matches?paged=1&q=%25")["total"], 0)
        for tid in (1, UNFINISHED):
            got = self.get(f"/api/matches?tournament={tid}&paged=1&limit=1")
            self.assertEqual(got["total"], self.sql(
                "SELECT COUNT(*) FROM rounds WHERE tournament_id=?", tid)[0][0])

    def test_pair_rows_name_the_seat_and_the_version(self):
        url = "/api/matches?division=masters&merge=family&archetype=Slowking&opponent=Dragapult&paged=1&limit=1000"
        fam = self.get(url)
        self.assertGreater(fam["total"], 20)
        self.assertEqual({r["side"] for r in fam["rows"]}, {1, 2})
        for r in fam["rows"]:
            own, opp = (r["deck1_name"], r["deck2_name"]) if r["side"] == 1 else (r["deck2_name"], r["deck1_name"])
            self.assertEqual(own, "Slowking")
            self.assertTrue(opp.startswith("Dragapult"))
        exact = self.get(url + "&opponent_exact=1")
        self.assertLess(exact["total"], fam["total"])
        self.assertEqual({r["deck2_name"] if r["side"] == 1 else r["deck1_name"] for r in exact["rows"]},
                         {"Dragapult"})
        want = next(r["games"] for r in analytics.deck_matchups("Slowking", "masters")
                    if r["opponent"] == "Dragapult")
        self.assertEqual(exact["total"], want)

    def test_bad_numbers_are_ignored(self):
        self.assertEqual(len(self.get("/api/matches?round=x&limit=y&offset=z&tournament=q")), 1000)


class PlayersTests(Season):
    def test_partial_only_on_the_unfinished_event(self):
        rows = self.get("/api/players?division=juniors")
        self.assertEqual({r["tournament_id"] for r in rows if r.get("partial")}, {UNFINISHED})
        self.assertTrue(all(r.get("partial") for r in rows if r["tournament_id"] == UNFINISHED))

    def test_a_list_alone_makes_it_not_partial(self):
        pid = self.sql("SELECT id FROM players WHERE tournament_id=?", UNFINISHED)[0][0]
        self.conn.execute("INSERT INTO decklists (player_id, card_name, card_type, quantity) "
                          "VALUES (?, 'X', 'Trainer', 60)", (pid,))
        try:
            analytics.invalidate_analytics_cache()
            self.assertEqual(analytics.partial_event_ids([1, UNFINISHED]), set())
        finally:
            self.conn.execute("DELETE FROM decklists WHERE player_id=?", (pid,))
            analytics.invalidate_analytics_cache()


class DeckPayloadTests(Season):
    def test_new_keys(self):
        d = self.get("/api/decks/Basic?division=juniors")
        self.assertEqual(d["display_name"], "Basic Box")
        hand = self.sql(
            "SELECT COUNT(*) FROM players p WHERE deck_archetype='Basic Box' AND division='juniors' "
            "AND day2_flag=1 AND (SELECT SUM(quantity) FROM decklists WHERE player_id=p.id)=60")
        self.assertEqual(d["day2_list_count"], hand[0][0])


class QuizTests(Season):
    def test_fit_is_absolute(self):
        vector = {"a": 2, "c": 0, "r": 1, "x": 5}  # exactly Dragapult's profile
        rows = [{"archetype": n, "win_rate": 50} for n in ("Dragapult", "Slowking", "Crustle")]
        full = {r["archetype"]: r["fit"] for r in quiz.recommend_archetypes(vector, rows, 9)}
        self.assertEqual(full["Dragapult"], 100.0)
        alone = quiz.recommend_archetypes(vector, rows[2:], 9)[0]
        self.assertEqual((alone["fit"], alone["fit_score"]), (full["Crustle"],) * 2)

    def test_range_and_order(self):
        rnd = random.Random(5)
        rows = [{"archetype": n, "win_rate": 50} for n in quiz.ARCHETYPE_PROFILES]
        for _ in range(500):
            v = quiz.score_answers([rnd.randrange(4) for _ in range(10)])["vector"]
            out = quiz.recommend_archetypes(v, rows, 99)
            self.assertTrue(all(0 <= r["fit"] <= 100 for r in out))
            best = min(quiz._dist(v, p["v"]) for p in quiz.ARCHETYPE_PROFILES.values())
            top = quiz._dist(v, quiz.ARCHETYPE_PROFILES[out[0]["archetype"]]["v"])
            self.assertAlmostEqual(top, best, delta=0.02)

    def test_result_never_recommends_unknown(self):
        res = self.get("/api/quiz/result/1111111111")
        names = [r["archetype"] for r in [res["primary"], *res["alternatives"]]]
        self.assertEqual(len(names), 4)
        self.assertNotIn("Unknown", names)
        json.dumps(res)


if __name__ == "__main__":
    unittest.main()
