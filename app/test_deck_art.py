"""The picture of every deck: one query gives what the query per deck gave, and
the answer is ready, checked by its tag and never worked out twice."""
import random
import sqlite3
import threading
import unittest
from contextlib import contextmanager
from unittest.mock import patch

from app import analytics as A
from app import app as web_app
from app import db, deck_art

P, T = "Pokemon", "Trainer"
# (event, deck, [(card, copies, type, set, number)])
LISTS = [
    (1, "Dragapult Dusknoir", [("Dragapult ex", 3, P, "TWM", "130"), ("Dusknoir", 1, P, "PRE", "37"), ("Dreepy", 4, P, "TWM", "128")]),
    (1, "Dragapult", [("Dragapult ex", 2, P, "TWM", "130"), ("Dragapult ex", 1, P, "PRE", "73")]),
    # Two prints as often in lists and copies: the order of the set decides.
    (1, "Gholdengo", [("Gholdengo ex", 2, P, "SSP", "164"), ("Gholdengo ex", 2, P, "PAR", "139")]),
    # The name stands inside the card's name only, in another case.
    (1, "lucario Box", [("Riolu", 4, P, "MEG", "76")]),
    (1, "Lucario", [("Mega Lucario ex", 2, P, "MEG", "77"), ("Riolu", 4, P, "MEG", "76")]),
    # No card of that name: the most copies, then the most lists, then the name.
    (1, "Basic Box", [("Ogerpon ex", 2, P, "TWM", "25"), ("Fezandipiti ex", 1, P, "SFA", "38")]),
    (2, "Basic Box", [("Ogerpon ex", 1, P, "TWM", "25"), ("budew", 3, P, "PRE", "4")]),
    # Only a list without a set, and one of an event outside the season: found among all lists.
    (1, "Mew", [("Mew ex", 2, P, None, None)]),
    (3, "Old Mew", [("Mew ex", 1, P, "MEW", "151"), ("Mew ex", 1, P, "PAF", "232"), ("Froslass", 2, P, "TWM", "53")]),
    (1, "Froslass", [("Arven", 4, T, "SVI", "166")]),
    (1, "Nobody", []),
    (1, "Charizard ex / Pidgeot ex", [("Pidgeot ex", 2, P, "OBF", "164"), ("Charizard ex", 2, P, "OBF", "125")]),
    (1, "Stall", [("Arven", 4, T, "SVI", "166")]),
    (1, "50% Off_Deck", [("50 or so Off Deck", 1, P, "ABC", "1")]),
    (1, "Unknown", []),
    (1, "Farigiraf", [("FARIGIRAF ex", 1, P, "TEF", "108"), ("Farigiraf ex", 1, P, "TEF", "108")]),
]


class DeckArt(unittest.TestCase):
    def setUp(self):
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(db.SCHEMA)
        have = {r["name"] for r in self.conn.execute("PRAGMA table_info(tournaments)")}
        if "is_meta_current" not in have:
            self.conn.execute("ALTER TABLE tournaments ADD COLUMN is_meta_current INTEGER DEFAULT 1")
        for tid, current in ((1, 1), (2, 1), (3, 0)):
            self.conn.execute("INSERT INTO tournaments (id, url, name, date, scrape_status, is_meta_current) "
                              "VALUES (?, ?, ?, '2026-12-01', 'ok', ?)", (tid, f"u{tid}", f"E{tid}", current))
        for i, (tid, deck, cards) in enumerate(LISTS * 2, 1):
            self.conn.execute("INSERT INTO players (id, tournament_id, name, division, deck_archetype, final_standing, "
                              "record_wins, record_losses) VALUES (?, ?, ?, ?, ?, ?, 1, 1)",
                              (i, tid, f"P{i}", "masters" if i % 3 else "juniors", deck, i))
            for name, copies, kind, code, number in cards:
                self.conn.execute("INSERT INTO decklists (player_id, card_name, quantity, card_type, set_code, card_number) "
                                  "VALUES (?, ?, ?, ?, ?, ?)", (i, name, copies, kind, code, number))
        self.conn.execute("INSERT INTO card_image_cache (cache_key, image_url, cached_at, source, status) VALUES "
                          "('Dragapult ex|TWM|130', ?, ?, 'route_a', 'resolved')",
                          (web_app.card_image._limitless_url("TWM", "130"),
                           web_app.datetime.now(web_app.card_image.timezone.utc).isoformat()))
        self.conn.commit()
        self.lock = threading.RLock()
        self.seen = []

        @contextmanager
        def cursor(commit=False):
            with self.lock:
                cur = self.conn.cursor()
                self.conn.set_trace_callback(self.seen.append)
                try:
                    yield cur
                    if commit:
                        self.conn.commit()
                finally:
                    self.conn.set_trace_callback(None)
                    cur.close()
        for p in (patch.object(db, "db_cursor", cursor),
                  patch.object(web_app.card_image._BG_EXECUTOR, "submit")):
            p.start()
            self.addCleanup(p.stop)
        self.clear()
        self.addCleanup(self.clear)
        self.addCleanup(deck_art.forget)

    def clear(self):
        deck_art.forget()
        with A._cache_lock:
            A._cache_store.clear()
        A._invalidate_archetype_label_cache()

    def settle(self):
        thread = deck_art._thread
        if thread is not None:
            thread.join(10)

    def test_one_query_gives_what_the_query_per_deck_gave(self):
        names = sorted({d for _, d, _ in LISTS} | {"Mega Mew ex", "Other", ""})
        for division in (None, "masters", "juniors"):
            for ids in (None, [1], [2], [1, 2, 3]):
                self.clear()
                bulk = A.headline_cards(names, division, ids)
                self.clear()
                alone = {n: A._headline_card_for_archetype(n, division, ids) for n in names}
                self.assertEqual({n: (bulk[n], alone[n]) for n in names if bulk[n] != alone[n]}, {}, (division, ids))

    def test_equal_counts_fall_the_same_way(self):
        rnd = random.Random(7)
        prints = [("Tie ex", f"S{i}", str(j)) for i in range(3) for j in range(3)] + [("TIE ex", "S1", "1"), ("Big Tie", "S0", "2"), ("tie", "S9", "3")]
        decks = [f"{lead} {i}" for i in range(25) for lead in ("Tie", "Other tie", "big")]
        pid = 1000
        for deck in decks:
            cards = rnd.sample(prints, rnd.randint(2, 6))
            for _ in range(2):
                pid += 1
                self.conn.execute("INSERT INTO players (id, tournament_id, name, division, deck_archetype) VALUES (?, 1, 'x', 'masters', ?)", (pid, deck))
                rnd.shuffle(cards)
                self.conn.executemany("INSERT INTO decklists (player_id, card_name, quantity, card_type, set_code, card_number) "
                                      "VALUES (?, ?, 1, 'Pokemon', ?, ?)", [(pid, *c) for c in cards])
        names = decks + ["Tie", "tie", "big", "Other"]
        self.clear()
        bulk = A.headline_cards(names)
        self.clear()
        self.assertEqual({n: (bulk[n], h) for n in names if (h := A._headline_card_for_archetype(n)) != bulk[n]}, {})

    def test_the_cases_the_rules_are_for(self):
        got = A.headline_cards([d for _, d, _ in LISTS])
        self.assertEqual(got["Gholdengo"]["card_set"], "SSP")
        self.assertEqual(got["Lucario"]["card_name"], "Mega Lucario ex")
        self.assertEqual(got["Froslass"]["card_name"], "Froslass")          # from all lists
        self.assertEqual(got["Mew"]["card_set"], "MEW")
        self.assertEqual(got["Nobody"], {"card_name": "Nobody ex", "card_set": None, "card_number": None})
        self.assertIsNone(got["Unknown"])

    def test_a_version_wears_its_own_pokemon(self):
        """'Dragapult Dusknoir' stood under Dreepy: no card carries both names, so the most copies won."""
        got = A.headline_cards(["Dragapult Dusknoir", "Basic Box"])
        self.assertEqual(got["Dragapult Dusknoir"]["card_name"], "Dragapult ex")
        self.assertEqual(got["Basic Box"]["card_name"], "Ogerpon ex")   # 'Basic' names nobody
        self.assertEqual(A._shorter_namesakes("Seaking Festival Lead"), ["Seaking Festival", "Seaking"])
        self.assertEqual(A._shorter_namesakes("N's Zoroark"), [])
        self.assertEqual(A._shorter_namesakes("Mega Excadrill Metang"), ["Mega Excadrill"])

    def test_the_number_of_queries_does_not_grow_with_the_decks(self):
        self.seen.clear()
        A.headline_cards(["Dragapult", "Lucario", "Gholdengo", "Basic Box", "Mew", "Froslass", "Stall"])
        self.assertLessEqual(len(self.seen), 3)   # names, cards, cards of all lists

    def test_the_answer_is_made_once_and_then_only_read(self):
        client = web_app.app.test_client()
        first = client.get("/api/archetype-images")
        self.assertEqual(first.status_code, 200)
        data = first.get_json()["data"]
        self.assertIn("TWM_130", data["Dragapult"]["card_image_url"])
        self.assertNotIn("Unknown", data)
        self.settle()
        self.seen.clear()
        again = client.get("/api/archetype-images")
        self.assertEqual(again.data, first.data)
        same = client.get("/api/archetype-images", headers={"If-None-Match": first.headers["ETag"]})
        self.assertEqual((same.status_code, same.data), (304, b""))
        self.assertEqual(self.seen, [])

    def test_a_new_process_reads_the_saved_row(self):
        client = web_app.app.test_client()
        first = client.get("/api/archetype-images")
        self.settle()
        self.clear()
        with patch.object(deck_art, "_hints", side_effect=AssertionError("worked out again")):
            second = client.get("/api/archetype-images")
        self.assertEqual(second.headers["ETag"], first.headers["ETag"])
        self.assertIn("max-age=60", second.headers["Cache-Control"])

    def test_after_a_scrape_the_older_answer_serves_until_the_new_one_is_there(self):
        client = web_app.app.test_client()
        client.get("/api/archetype-images")
        self.settle()
        self.conn.execute("INSERT INTO players (id, tournament_id, name, division, deck_archetype) "
                          "VALUES (900, 1, 'New', 'masters', 'Raging Bolt')")
        A.invalidate_analytics_cache()
        gate, real = threading.Event(), deck_art._hints
        with patch.object(deck_art, "_hints", side_effect=lambda: (gate.wait(5), real())[1]):
            old = client.get("/api/archetype-images")
            self.assertEqual(old.status_code, 200)
            self.assertNotIn("Raging Bolt", old.get_json()["data"])
            self.assertEqual(old.headers["Cache-Control"], "no-cache")
            gate.set()
            self.settle()
        self.assertIn("Raging Bolt", client.get("/api/archetype-images").get_json()["data"])

    def test_nothing_in_hand_and_no_memory_to_spare_says_when_to_come_back(self):
        with patch.object(A, "_proc_rss_mb", return_value=A.COLD_QUERY_RSS_LIMIT_MB + 1):
            answer = web_app.app.test_client().get("/api/archetype-images")
        self.assertEqual(answer.status_code, 503)
        self.assertIn("Retry-After", answer.headers)

    def test_an_address_that_is_checked_again_stays(self):
        client = web_app.app.test_client()
        client.get("/api/archetype-images")
        self.settle()
        self.conn.execute("UPDATE card_image_cache SET cached_at = '2020-01-01T00:00:00+00:00'")
        deck_art.refresh()
        self.assertIn("TWM_130", client.get("/api/archetype-images").get_json()["data"]["Dragapult"]["card_image_url"])

    def test_a_page_brings_the_pictures_without_work(self):
        client = web_app.app.test_client()
        with patch.object(deck_art, "_hints", side_effect=AssertionError("work for a page")):
            page = client.get("/decks").get_data(as_text=True)
        self.assertIsNone(deck_art._thread)
        self.assertIn("mdArtUrl", page)          # the rule for sizes is always there
        self.assertNotIn("window.mdArt = {}", page)
        deck_art.refresh()
        page = client.get("/decks").get_data(as_text=True)
        self.assertIn('"Dragapult":["TWM/TWM_130","Dragapult ex"]', page)
        self.assertIn('"masters":[["TWM/TWM_130","row"]', page)
        self.assertNotIn("Nobody", page.split("window.mdArt = {}")[0])

    def test_text_in_a_page_cannot_end_the_script(self):
        self.assertNotIn("<", deck_art._script({"</script>": 1}))
        self.assertEqual(deck_art._short(web_app.card_image._limitless_url("TWM", "130")), "TWM/TWM_130")
        self.assertEqual(deck_art._short("https://images.scrydex.com/pokemon/me1-3/large"),
                         "https://images.scrydex.com/pokemon/me1-3/large")


if __name__ == "__main__":
    unittest.main()
