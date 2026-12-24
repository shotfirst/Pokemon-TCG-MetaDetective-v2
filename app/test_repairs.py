"""The repairs of December 2026, each proved on data made here."""
import json
import os
import random
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from . import analytics, config, db, deck_choices, scheduler, scraper
from .chance import bar_for, beats_chance, chance_of_at_least, rate_gap, share_gap
from .deck_consensus import build_consensus


def page(pokemon, trainer=(), energy=()):
    """A decklist page as Limitless sends it. Entries: (name, set, number, count)."""
    def rows(part):
        return [{"name": n, "set": s, "number": x, "count": q} for n, s, x, q in part]
    body = json.dumps({"ok": True, "message": {
        "pokemon": rows(pokemon), "trainer": rows(trainer), "energy": rows(energy)}})
    return ("<html><script>" + json.dumps({"status": 200, "statusText": "OK", "headers": {},
                                           "body": body}) + "</script></html>")


REST = [("Ultra Ball", "SVI", "196", 4), ("Boss's Orders", "PAL", "172", 2)]
FILL = [("Fire Energy", "SVE", "2", 48)]


def total(cards):
    return sum(c["quantity"] for c in cards)


class SplitPrintTests(unittest.TestCase):
    def test_two_prints_of_one_card_both_count(self):
        cards = scraper.parse_decklist(page(
            [("Dreepy", "TWM", "128", 3), ("Dreepy", "PRE", "71", 1), ("Budew", "PRE", "4", 2)],
            REST, FILL))
        self.assertEqual(total(cards), 60)
        self.assertEqual(sorted((c["set_code"], c["quantity"]) for c in cards
                                if c["card_name"] == "Dreepy"), [("PRE", 1), ("TWM", 3)])

    def test_an_entry_stated_twice_counts_once(self):
        pokemon = [("Dreepy", "TWM", "128", 4), ("Budew", "PRE", "4", 2)]
        cards = scraper.parse_decklist(page(pokemon + pokemon[:1], REST, FILL))
        self.assertEqual((total(cards), len(cards)), (60, 5))
        whole = scraper.parse_decklist(page(pokemon * 2, REST * 2, FILL * 2))
        self.assertEqual((total(whole), len(whole)), (60, 5))

    def test_one_print_listed_in_two_parts_adds_up(self):
        cards = scraper.parse_decklist(page(
            [("Dreepy", "TWM", "128", 3), ("Dreepy", "TWM", "128", 1), ("Budew", "PRE", "4", 2)],
            REST, FILL))
        self.assertEqual((total(cards), len(cards)), (60, 5))
        self.assertEqual(max(c["quantity"] for c in cards if c["card_name"] == "Dreepy"), 4)

    def test_a_repeat_under_another_print_does_not_make_61(self):
        cards = scraper.parse_decklist(page(
            [("Dreepy", "TWM", "128", 4), ("Dreepy", "", "", 4), ("Budew", "PRE", "4", 2)],
            REST, FILL))
        self.assertEqual((total(cards), len(cards)), (60, 5))

    def test_a_short_page_stays_short_and_an_overfull_one_is_not_grown(self):
        short = scraper.parse_decklist(page([("Dreepy", "TWM", "128", 3),
                                             ("Dreepy", "PRE", "71", 1)], REST))
        self.assertEqual(total(short), 10)
        over = scraper.parse_decklist(page([("Dreepy", "TWM", "128", 4), ("Dreepy", "PRE", "71", 4),
                                            ("Budew", "PRE", "4", 1)], REST, FILL))
        self.assertEqual(total(over), 59)

    def test_other_spelling_of_the_same_card_is_one_card(self):
        cards = scraper.parse_decklist(page(
            [("Dreepy", "TWM", "128", 3), ("DREEPY", "PRE", "71", 1), ("Budew", "PRE", "4", 2)],
            REST, FILL))
        self.assertEqual({c["card_name"] for c in cards if c["card_name"].lower() == "dreepy"},
                         {"Dreepy"})

    def test_core_cards_add_split_prints_up(self):
        split = [("Dreepy", "TWM", "128", 3), ("Dreepy", "PRE", "71", 1), ("Budew", "PRE", "4", 2)]
        rows = []
        for pid in range(10):
            cards = scraper.parse_decklist(page(
                split if pid % 2 else [("Dreepy", "TWM", "128", 4), ("Budew", "PRE", "4", 2)],
                REST, FILL))
            rows += [{**c, "player_id": pid} for c in cards]
        core = build_consensus(rows)
        self.assertEqual(core["summary"]["excluded_incomplete_lists"], 0)
        self.assertEqual(core["summary"]["baseline_card_count"], 60)
        self.assertEqual({c["card_name"]: c["quantity"] for c in core["baseline"]}["Dreepy"], 4)


class HealShortListTests(unittest.TestCase):
    """Saved lists of 58 or 59 cards are read again, safely."""
    GOOD = page([("Dreepy", "TWM", "128", 3), ("Dreepy", "PRE", "71", 1), ("Budew", "PRE", "4", 2)],
                REST, FILL)
    SHORT = page([("Dreepy", "TWM", "128", 3), ("Budew", "PRE", "4", 2)], REST, FILL)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for name, value in (("DATABASE_PATH", os.path.join(tmp.name, "t.db")),
                            ("CACHE_DIR", os.path.join(tmp.name, "cache")),
                            ("LIST_HEAL_BATCH", 4), ("LIST_HEAL_FETCHES", 3)):
            p = patch.object(config, name, value)
            p.start()
            self.addCleanup(p.stop)
        db.bump_db_epoch()
        self.addCleanup(db.bump_db_epoch)
        db.init_db()
        self.asked, self.pages, self.refreshed = [], {}, []
        for target, name, new in (
                (scraper, "fetch", self._fetch),
                (analytics, "invalidate_analytics_cache", lambda: self.refreshed.append(1)),
                (scraper, "_start_warmup_thread", lambda: None)):
            p = patch.object(target, name, new)
            p.start()
            self.addCleanup(p.stop)
        with db.db_cursor(commit=True) as cur:
            cur.execute("INSERT INTO tournaments (id, url, scrape_status) VALUES (900, 'u', 'ok')")
        for pid in range(1, 11):
            self._player(pid, self.SHORT if pid != 5 else self.GOOD)

    def _fetch(self, url, force=False):
        self.asked.append(url)
        return self.pages.get(url)

    def _player(self, pid, html):
        with db.db_cursor(commit=True) as cur:
            cur.execute("INSERT INTO players (id, tournament_id, name, division, final_standing, "
                        "decklist_url) VALUES (?, 900, ?, 'masters', ?, ?)",
                        (pid, f"P{pid}", pid, f"http://x/{pid}"))
            scraper._insert_decklist(pid, scraper.parse_decklist(html), cur=cur)

    def _cache(self, pid, html):
        with open(scraper._cache_path(f"http://x/{pid}"), "w", encoding="utf-8") as f:
            f.write(html)

    def _sizes(self):
        with db.db_cursor() as cur:
            cur.execute("SELECT player_id, SUM(quantity) AS n FROM decklists GROUP BY player_id")
            return {r["player_id"]: r["n"] for r in cur.fetchall()}

    def _run_all(self, most=20):
        for i in range(most):
            out = scraper.heal_short_lists()
            if out.get("finished"):
                return i + 1
        self.fail("the pass never ended")

    def test_a_pass_heals_from_the_saved_page_and_refreshes_once(self):
        for pid in range(1, 11):
            self._cache(pid, self.GOOD)
        self.assertGreater(self._run_all(), 1)
        self.assertEqual(set(self._sizes().values()), {60})
        self.assertEqual((self.asked, len(self.refreshed)), ([], 1))
        self.assertEqual(scraper.heal_short_lists(), {"skipped": "not due"})

    def test_the_network_is_asked_little_and_a_worse_page_changes_nothing(self):
        before = self._sizes()
        for pid in (10, 9, 8):
            self.pages[f"http://x/{pid}"] = self.SHORT
        self._cache(10, self.SHORT)
        out = scraper.heal_short_lists()
        self.assertEqual((out["fetched"], out["healed"]), (3, 0))
        self.assertEqual(self.asked, ["http://x/10", "http://x/9", "http://x/8"])
        self.assertEqual(self._sizes(), before)

    def test_it_goes_on_after_a_restart_and_refreshes_even_if_that_was_cut_off(self):
        for pid in range(1, 11):
            self._cache(pid, self.GOOD)
        scraper.heal_short_lists()
        self.assertEqual(sorted(p for p, n in self._sizes().items() if n == 60), [5, 7, 8, 9, 10])
        with patch.object(scraper, "_refresh_after_heal", side_effect=RuntimeError("killed")):
            with self.assertRaises(RuntimeError):
                self._run_all()
        self.assertEqual(self.refreshed, [])
        scraper.heal_short_lists()
        scraper.heal_short_lists()
        self.assertEqual(len(self.refreshed), 1)

    def test_three_dead_pages_in_a_row_pause_the_pass(self):
        out = scraper.heal_short_lists()
        self.assertEqual((out["fetched"], out["looked_at"]), (3, 3))
        self.assertEqual(scraper.heal_short_lists(), {"skipped": "not due"})

    def test_never_during_an_import_here_or_in_another_copy(self):
        self._cache(10, self.GOOD)
        self.assertTrue(db.acquire_process_lease("scrape-runner", "other", 60))
        self.assertEqual(scraper.heal_short_lists(), {"skipped": "import running"})
        db.release_process_lease("scrape-runner", "other")

        def import_starts(url):
            db.acquire_process_lease("scrape-runner", "other", 60)
            return self.GOOD
        before = self._sizes()
        with patch.object(scraper, "fetch_cache_only", import_starts):
            out = scraper.heal_short_lists()
        self.assertEqual(out["skipped"], "an import is running")
        self.assertEqual(self._sizes(), before)

    def test_an_import_may_start_while_a_batch_runs(self):
        db.acquire_process_lease(scraper._LIST_HEAL_LEASE, "healer", 60)
        self.assertTrue(db.acquire_process_lease("scrape-runner", "import", 60))
        db.release_process_lease("scrape-runner", "import")
        self.assertEqual(scraper.heal_short_lists(), {"skipped": "another copy is at it"})

    def test_many_copies_at_once_heal_each_list_once(self):
        for pid in range(1, 11):
            self._cache(pid, self.GOOD)
        done = []

        def copy():
            for _ in range(12):
                done.append(scraper.heal_short_lists().get("healed", 0))
                time.sleep(0.01)
        threads = [threading.Thread(target=copy) for _ in range(4)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual((sum(done), set(self._sizes().values())), (9, {60}))
        with db.db_cursor() as cur:
            cur.execute("SELECT COUNT(*) AS n FROM decklists")
            self.assertEqual(cur.fetchone()["n"], 9 * 6 + 6)

    def test_a_lost_lease_or_a_crash_keeps_the_saved_list(self):
        self._cache(10, self.GOOD)
        before = self._sizes()
        with patch.object(scraper, "_insert_decklist", side_effect=RuntimeError("crash")):
            with self.assertRaises(RuntimeError):
                scraper.heal_short_lists()
        self.assertEqual(self._sizes(), before)
        with self.assertRaises(scraper._HealStopped):
            scraper._replace_short_list(10, scraper.parse_decklist(self.GOOD), "nobody", {})
        self.assertEqual(self._sizes(), before)

    def test_the_scheduler_runs_it_and_survives_an_error(self):
        with patch.object(scraper, "heal_short_lists", side_effect=RuntimeError("x")):
            scheduler._heal_short_lists()


def field_row(recent, recent_total, earlier, earlier_total, events=8):
    return {"recent_players": recent, "recent_total": recent_total,
            "players": recent + earlier, "total_players": recent_total + earlier_total,
            "recent_events": min(3, events), "events": events}


class ChanceTests(unittest.TestCase):
    def test_bars(self):
        self.assertAlmostEqual(bar_for(1), 1.96, places=2)
        self.assertAlmostEqual(bar_for(20), 3.02, places=2)
        self.assertFalse(beats_chance(50, 0))
        self.assertFalse(beats_chance(None, 1))
        self.assertFalse(beats_chance(2.9, 0.1, minimum=3))
        self.assertTrue(beats_chance(-6, 2, minimum=3))

    def test_binomial_tail(self):
        self.assertAlmostEqual(chance_of_at_least(3, 5, 0.5), 0.5, places=9)
        self.assertAlmostEqual(chance_of_at_least(1, 32, 0.01), 1 - 0.99 ** 32, places=9)
        self.assertAlmostEqual(chance_of_at_least(5, 5, 0.1) / 1e-5, 1, places=6)
        self.assertEqual((chance_of_at_least(0, 5, 0.1), chance_of_at_least(1, 5, 0)), (1, 0))

    def test_a_sweep_is_not_certain_and_one_player_is_one_draw(self):
        gap, se = rate_gap([(3, 0, 0)] * 2, [(0, 3, 0)] * 2)
        self.assertEqual(gap, 100)
        self.assertGreater(se, 20)
        many = rate_gap([(1, 0, 0), (0, 1, 0)] * 90, [(1, 0, 0), (0, 1, 0)] * 90)[1]
        few = rate_gap([(9, 0, 0), (0, 9, 0)] * 10, [(9, 0, 0), (0, 9, 0)] * 10)[1]
        self.assertGreater(few, 2.5 * many)

    def test_rate_gap_is_calibrated_when_players_differ_in_skill(self):
        rng = random.Random(3)

        def side(n):
            out = []
            for _ in range(n):
                p = min(0.9, max(0.1, rng.gauss(0.5, 0.12)))
                wins = sum(rng.random() < p for _ in range(8))
                out.append((wins, 8 - wins, 0))
            return out
        z = []
        for _ in range(1500):
            gap, se = rate_gap(side(40), side(60))
            z.append(gap / se)
        self.assertLess(sum(abs(x) > 1.96 for x in z) / len(z), 0.075)
        self.assertGreater(sum(abs(x) > 1.96 for x in z) / len(z), 0.02)


class TrendTests(unittest.TestCase):
    def test_last_events_are_not_on_both_sides(self):
        t = analytics.trend_block(field_row(300, 3000, 150, 3000))
        self.assertEqual((t["recent_share"], t["baseline_share"], t["delta"], t["direction"]),
                         (10.0, 5.0, 5.0, "up"))  # the old rule printed +2.5

    def test_absent_on_one_side_counts_as_zero(self):
        new = analytics.trend_block(field_row(90, 3000, 0, 6000))
        gone = analytics.trend_block(field_row(0, 3000, 180, 6000))
        self.assertEqual((new["baseline_share"], new["delta"], new["direction"]), (0.0, 3.0, "up"))
        self.assertEqual((gone["recent_share"], gone["delta"], gone["direction"]), (0.0, -3.0, "down"))

    def test_no_earlier_events_is_said_and_is_not_flat(self):
        t = analytics.trend_block(field_row(90, 3000, 0, 0, events=3))
        self.assertEqual((t["direction"], t["delta"], t["baseline_share"]), ("none", None, None))
        self.assertEqual(t["note"], "No earlier events to compare with.")

    def test_a_small_division_needs_more_than_a_point(self):
        juniors = analytics.trend_block(field_row(21, 300, 45, 900))
        masters = analytics.trend_block(field_row(420, 6000, 900, 18000))
        self.assertEqual((juniors["delta"], juniors["direction"]), (2.0, "flat"))
        self.assertEqual((masters["delta"], masters["direction"]), (2.0, "up"))

    def test_under_a_point_is_never_an_arrow(self):
        t = analytics.trend_block(field_row(3540, 60000, 5000, 100000))
        self.assertEqual((t["delta"], t["direction"]), (0.9, "flat"))

    def test_chance_alone_draws_few_arrows(self):
        rng = random.Random(5)
        shares = [0.16, 0.1, 0.08, 0.07, 0.06, 0.05, 0.05, 0.04, 0.04, 0.03] + [0.32 / 32] * 32
        old = new = pages = 0
        for _ in range(60):  # Juniors: 3 events of 220 players after 6 earlier ones
            pages += 1
            a = [0] * len(shares)
            b = [0] * len(shares)
            for i in rng.choices(range(len(shares)), shares, k=660):
                a[i] += 1
            for i in rng.choices(range(len(shares)), shares, k=1320):
                b[i] += 1
            for x, y in zip(a, b):
                new += analytics.trend_block(field_row(x, 660, y, 1320, 9))["direction"] != "flat"
                old += abs(round(x / 6.6 - (x + y) / 19.8, 1)) >= 1
        self.assertGreater(old / pages, 1)
        self.assertLess(new / pages, 0.2)


class OldRowsTests(unittest.TestCase):
    """Rows an older version stored never reach a page, and it can still write them."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        p = patch.object(config, "DATABASE_PATH", os.path.join(tmp.name, "t.db"))
        p.start()
        self.addCleanup(p.stop)
        db.bump_db_epoch()
        self.addCleanup(db.bump_db_epoch)
        db.init_db()

    def test_a_field_row_from_an_older_version_is_computed_again(self):
        with db.db_cursor(commit=True) as cur:
            cur.execute("INSERT INTO archetype_field_stats (archetype, division, scope_key, merge, "
                        "players, usage_share, recent_share, recent_events, trend, total_players, "
                        "events) VALUES ('Old', 'masters', 'current', 'family', 9, 50, 60, 3, 'up', 18, 5)")
        self.assertFalse(analytics._field_stats_stored("masters", "current", "family"))
        self.assertEqual(analytics.read_field_stats("masters", None), [])
        with db.db_cursor() as cur:
            cur.execute("SELECT COUNT(*) AS n FROM archetype_field_stats")
            self.assertEqual(cur.fetchone()["n"], 0)

    def test_choices_and_effects_of_an_older_version_are_not_shown(self):
        with db.db_cursor(commit=True) as cur:
            for rank in (0, 1):
                cur.execute("INSERT INTO deck_version_choices (archetype, division, scope_key, "
                            "card_key, card_name, split_kind, delta_wr, rank, adoption) VALUES "
                            "('D', 'masters', 'current', 'J|Trainer', 'J', 'A', 9, ?, 50)", (rank,))
            for key, opp in (("", ""), ("J|Trainer", "X")):
                cur.execute("INSERT INTO deck_card_lift (archetype, division, scope_key, card_key, "
                            "opponent, games_with, games_without, rate_with, rate_without, lift) "
                            "VALUES ('D', 'masters', 'current', ?, ?, 99, 99, 60, 50, 10)", (key, opp))
        where = ("D", "masters", "current")
        self.assertEqual(deck_choices.read_version_choices(*where), [])
        self.assertFalse(deck_choices.card_lift_available(*where))
        self.assertEqual(deck_choices.read_card_lift(*where, opponent="X")["message"],
                         "No single card clearly changes this matchup.")
        with db.db_cursor() as cur:
            for table in ("deck_version_choices", "deck_card_lift"):
                self.assertFalse(deck_choices._marker_present(cur, table, *where))

    def test_an_older_database_gets_the_new_columns_and_keeps_its_rows(self):
        with db.db_cursor(commit=True) as cur:
            for table, column in db.ADDED_COLUMNS:
                cur.execute(f"ALTER TABLE {table} DROP COLUMN {column.split()[0]}")
            cur.execute("INSERT INTO archetype_field_stats (archetype, division, scope_key, merge) "
                        "VALUES ('Old', 'masters', 'current', 'family')")
        db.init_db()
        db.init_db()
        with db.db_cursor() as cur:
            for table, column in db.ADDED_COLUMNS:
                cur.execute(f"SELECT {column.split()[0]} FROM {table}")
            cur.execute("SELECT COUNT(*) AS n FROM archetype_field_stats")
            self.assertEqual(cur.fetchone()["n"], 1)


def simulated_deck(rng, players=700, cards=20, opponents=20, effects=(), luck=0.0):
    """One deck's lists and its games against each opponent, made from known rules.

    Players differ in skill, some opponents are easier, and one card in two is
    run more often by good players. effects: {(card, opponent): points}. `luck`
    is a general effect of card 0 against everybody. Returns lift_rows' input."""
    odds = [rng.uniform(0.15, 0.85) for _ in range(cards)]
    lists, per = {}, {f"O{o}": {} for o in range(opponents)}
    weights = [1 / (o + 2) for o in range(opponents)]
    easy = [rng.gauss(0, 0.07) for _ in range(opponents)]
    effects = dict(effects)
    for pid in range(players):
        skill = rng.gauss(0, 0.07)
        held = {c for c in range(cards)
                if rng.random() < odds[c] + (1.5 * skill if c % 2 else 0)}
        lists[pid] = {f"C{c}": 1 for c in held}
        for o in rng.choices(range(opponents), weights, k=9):
            p = 0.5 + skill + easy[o] + (luck if 0 in held else 0)
            p += sum(effects.get((c, o), 0) for c in held) / 100
            row = per[f"O{o}"].setdefault(pid, [0, 0, 0])
            row[2 if rng.random() < 0.06 else 0 if rng.random() < p else 1] += 1
    flex = {f"C{c}": sum(f"C{c}" in x for x in lists.values()) * 100 / players for c in range(cards)}
    return lists, flex, per, {f"O{o}": 5.0 for o in range(opponents)}


def lift_verdicts(deck):
    """{(card, opponent): (shown by the old rule, shown by the new rule, lift)}"""
    out = {}
    for r in deck_choices.lift_rows(*deck):
        own = deck_choices.own_effect(r)
        out[r["card"], r["opponent"]] = (abs(r["lift"]) >= 3, own["clear"], own["lift"])
    return out


class CardEffectTests(unittest.TestCase):
    def test_a_card_with_no_effect_is_hardly_ever_shown(self):
        rng = random.Random(11)
        old = new = tested = 0
        for _ in range(12):
            got = lift_verdicts(simulated_deck(rng))
            tested += len(got)
            old += sum(v[0] for v in got.values())
            new += sum(v[1] for v in got.values())
        self.assertGreater(tested, 2000)
        self.assertGreater(old / tested, 0.4)
        self.assertLess(new / tested, 0.006)

    def test_a_card_that_is_good_against_everybody_answers_nobody(self):
        rng = random.Random(12)
        shown = [v for _ in range(12) for (c, _o), v in
                 lift_verdicts(simulated_deck(rng, luck=0.08)).items() if c == "C0"]
        self.assertGreater(sum(v[0] for v in shown) / len(shown), 0.6)
        self.assertLess(sum(v[1] for v in shown) / len(shown), 0.02)
        self.assertLess(abs(sum(v[2] for v in shown) / len(shown)), 1.5)

    def test_a_real_answer_is_still_found(self):
        rng = random.Random(13)
        got = [lift_verdicts(simulated_deck(rng, players=2500, effects={(4, 0): 15}))["C4", "O0"]
               for _ in range(8)]
        self.assertGreaterEqual(sum(v[1] for v in got), 7)
        self.assertAlmostEqual(sum(v[2] for v in got) / 8, 15, delta=3)

    def test_errors_and_effect_match_a_plain_count(self):
        rng = random.Random(14)
        lists, flex, per, share = simulated_deck(rng, players=300, cards=6, opponents=6)
        family = lambda name: name if name != "O1" else "O0"
        for r in deck_choices.lift_rows(lists, flex, per, share, family):
            sides = [[p for pid, p in per[r["opponent"]].items() if (r["card"] in lists[pid]) == w]
                     for w in (True, False)]
            gap, se = rate_gap(*sides)
            self.assertAlmostEqual(r["lift"], gap, delta=0.051)
            self.assertAlmostEqual((r["se_with"] ** 2 + r["se_without"] ** 2) ** 0.5, se, places=6)
            means = []
            for w in (True, False):
                off = games = 0
                for opp, by in per.items():
                    if family(opp) == family(r["opponent"]):
                        continue
                    tot = [sum(x[i] for x in by.values()) for i in range(3)]
                    p = (tot[0] + tot[2] / 2) / sum(tot)
                    for pid, x in by.items():
                        if (r["card"] in lists[pid]) == w:
                            off += x[0] + x[2] / 2 - p * sum(x)
                            games += sum(x)
                means.append(off / games * 100)
            self.assertAlmostEqual(r["general"], means[0] - means[1], places=6)

    def test_nothing_to_compare_with_means_no_claim(self):
        deck = simulated_deck(random.Random(15), players=300, cards=4, opponents=1)
        rows = deck_choices.lift_rows(*deck)
        self.assertTrue(rows)
        self.assertFalse(any(deck_choices.own_effect(r)["clear"] for r in rows))


def simulated_versions(rng, players, cards=40, effect=0.0):
    """Masks and records for choose_versions; card 0 is worth `effect` points."""
    odds = [0.5] + [rng.uniform(0.2, 0.8) for _ in range(cards - 1)]
    masks = {f"C{c}|Trainer": 0 for c in range(cards)}
    rows = []
    for i in range(players):
        held = [c for c in range(cards) if rng.random() < odds[c]]
        for c in held:
            masks[f"C{c}|Trainer"] |= 1 << i
        p = 0.5 + rng.gauss(0, 0.07) + (effect / 100 if 0 in held else 0)
        w = sum(rng.random() < p for _ in range(9))
        rows.append((w, 9 - w, 0, 0, i + 1))
    return masks, rows


class VersionChoiceTests(unittest.TestCase):
    def choices(self, rng, players, **kw):
        masks, rows = simulated_versions(rng, players, **kw)
        return deck_choices.choose_versions(masks, {}, players, rows)

    def test_no_real_difference_names_no_winner_but_keeps_the_choices(self):
        rng = random.Random(21)
        old = new = 0
        for _ in range(60):
            got = self.choices(rng, 150)
            self.assertEqual(len(got), 3)
            self.assertTrue(all(c["with"]["wr"] and c["without"]["wr"] for c in got))
            self.assertGreater(got[0]["tested"], 20)
            old += any(abs(c["delta"]) >= 1.5 for c in got)
            new += any(c["clear"] for c in got)
        self.assertGreater(old, 55)
        self.assertLessEqual(new, 7)

    def test_a_real_difference_is_named_and_leads(self):
        rng = random.Random(22)
        hits = 0
        for _ in range(12):
            top = self.choices(rng, 1500, effect=6)[0]
            hits += top["clear"] and top["card"] == "C0|Trainer" and top["delta"] > 0
        self.assertGreaterEqual(hits, 11)

    def test_a_small_deck_can_still_prove_a_large_difference(self):
        rng = random.Random(23)
        hits = sum(self.choices(rng, 80, effect=25)[0]["clear"] for _ in range(12))
        self.assertGreaterEqual(hits, 10)

    def test_the_headline_needs_the_proof(self):
        from .deck_signals import headline_build, headline_version
        row = {"card_name": "Judge", "delta_wr": 6.0, "with_wr": 55.0, "without_wr": 49.0,
               "with_players": 80, "without_players": 90, "split_kind": "A", "clear": False}
        core = {"total_lists": 170, "baseline_card_count": 45, "flex_slots": 15}
        self.assertEqual(headline_build(core, [row]), "Run these 45 cards, then spend 15 slots.")
        self.assertEqual(headline_version([row]),
                         "No clear difference between versions yet; play the one you know.")
        self.assertIn("Judge", headline_version([{**row, "clear": True}]))


class OffMetaTests(unittest.TestCase):
    """Real rows in a real database: players, places, names and countries."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        p = patch.object(config, "DATABASE_PATH", os.path.join(tmp.name, "t.db"))
        p.start()
        self.addCleanup(p.stop)
        db.bump_db_epoch()
        self.addCleanup(db.bump_db_epoch)
        db.init_db()

    def field(self, rng, events=6, size=1000, small=40, gifts=()):
        """Everybody finishes at random. gifts: (event, place, name, country) go
        to the deck "Gift", which otherwise has a 0.8% share."""
        decks = ["Big", "Large"] + [f"Tiny{i}" for i in range(small)] + ["Gift"]
        weights = [30, 100 - 30 - 1.2 * small - 0.8] + [1.2] * small + [0.8]
        with db.db_cursor(commit=True) as cur:
            for t in ("players", "tournaments", "archetype_field_stats"):
                cur.execute(f"DELETE FROM {t}")
            for e in range(1, events + 1):
                cur.execute("INSERT INTO tournaments (id, url, date, scrape_status, is_active, "
                            "is_meta_current) VALUES (?, ?, ?, 'ok', 1, 1)",
                            (e, f"u{e}", f"2026-11-{e:02d}"))
                given = {place: (name, land) for ev, place, name, land in gifts if ev == e}
                rows = []
                for place, deck in enumerate(rng.choices(decks, weights, k=size), 1):
                    name, land = f"P{e}x{place}", "CA"
                    if place in given:
                        deck, (name, land) = "Gift", given[place]
                    elif gifts and deck == "Gift" and place <= 32:
                        deck = "Big"
                    rows.append((e, name, land, deck, place, 5, 4, 0))
                cur.executemany(
                    "INSERT INTO players (tournament_id, name, country, division, deck_archetype, "
                    "final_standing, record_wins, record_losses, record_ties) "
                    "VALUES (?, ?, ?, 'masters', ?, ?, ?, ?, ?)", rows)
        analytics._cache_store.clear()
        analytics._invalidate_archetype_label_cache()

    def pool(self):
        rows = [r for r in analytics.read_field_stats("masters", None) if r["players"] >= 30]
        old = [r["archetype"] for r in rows if r["usage_share"] < 2 and (r["cut_index"] or 0) >= 1.15
               and r["cut_slots"] >= 3 and r["cut_events"] >= 2]
        new = [r["archetype"] for r in
               analytics._off_meta_pool(rows, "masters", None, "family", None, None)]
        return old, new

    def test_random_results_show_no_card(self):
        rng = random.Random(31)
        old = new = 0
        for _ in range(12):
            self.field(rng)
            a, b = self.pool()
            old += bool(a)
            new += bool(b)
        self.assertGreaterEqual(old, 11)
        self.assertLessEqual(new, 1)

    def test_nine_slots_by_nine_players_show_the_deck(self):
        gifts = [(e, place, f"Pilot {e} {place}", "CA") for e in (1, 2, 3) for place in (3, 9, 20)]
        self.field(random.Random(32), gifts=gifts)
        self.assertEqual(self.pool()[1], ["Gift"])
        cards = analytics.signal_cards("masters", None)["signal_cards"]
        self.assertIn(6, [c["rule"] for c in cards] + [
            6 for c in cards for f in c["support"] if f["label"] == "Off meta watch"])

    def test_the_same_slots_by_two_players_do_not(self):
        two = [("Jos\u00e9 P\u00e9rez", "MX"), ("Ana Li", "CA"), ("JOSE PEREZ", None)]
        gifts = [(e, place, *two[i % 3]) for e in (1, 2, 3) for i, place in enumerate((3, 9, 20))]
        self.field(random.Random(33), gifts=gifts)
        old, new = self.pool()
        self.assertIn("Gift", old)
        self.assertEqual(new, [])
        facts = analytics._top_cut_facts("masters", None, "family", None)["Gift"]
        self.assertEqual((facts["slots"], facts["pilots"]), (9, 2))

    def test_same_name_in_two_countries_is_two_pilots(self):
        gifts = [(e, place, "Ana Li", land) for e in (1, 2, 3)
                 for place, land in ((3, "CA"), (9, "MX"), (20, "US"))]
        self.field(random.Random(34), gifts=gifts)
        self.assertEqual(self.pool()[1], ["Gift"])

    def test_expected_slots_follow_each_event(self):
        self.field(random.Random(35), events=2, size=400)
        with db.db_cursor(commit=True) as cur:  # a small event where top 32 is everybody
            cur.execute("INSERT INTO tournaments (id, url, date, scrape_status, is_active, "
                        "is_meta_current) VALUES (9, 'u9', '2026-11-09', 'ok', 1, 1)")
            cur.executemany("INSERT INTO players (tournament_id, name, division, deck_archetype, "
                            "final_standing) VALUES (9, ?, 'juniors', ?, ?)",
                            [(f"J{i}", "Kid" if i <= 8 else "Big", i) for i in range(1, 33)])
        analytics._cache_store.clear()
        kid = analytics._top_cut_facts(None, None, "family", None)["Kid"]
        self.assertEqual((kid["slots"], kid["expected"], kid["draws"]), (8, 8.0, 96))


if __name__ == "__main__":
    unittest.main()
