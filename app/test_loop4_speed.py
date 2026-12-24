"""Package T: saved deck answers, and CSS and JS as they go over the wire."""
import shutil
import subprocess
import threading
from pathlib import Path
from unittest.mock import patch

import pytest

from app import analytics, deck_snapshots, static_squeeze
from app.test_v4_deck import Season

STATIC = Path(__file__).parent / "static"


@pytest.mark.parametrize("path", sorted(STATIC.glob("js/*.js")), ids=lambda p: p.name)
def test_squeezed_script_still_parses_and_is_smaller(path, tmp_path):
    text = path.read_text(encoding="utf-8")
    out = static_squeeze.squeeze_js(text)
    assert len(out) < len(text), "the file was left as it is: see squeeze_js"
    node = shutil.which("node")
    if node:
        copy = tmp_path / path.name
        copy.write_text(out, encoding="utf-8")
        subprocess.run([node, "--check", str(copy)], check=True)


def test_scripts_with_a_template_over_lines_are_left_alone():
    text = "const a = `one\n    two`;\n// note\n"
    assert static_squeeze.squeeze_js(text) == text
    assert static_squeeze.squeeze_js("  // gone\n  x(); // stays\n\n") == "x(); // stays"


def test_css_keeps_comment_marks_inside_strings():
    css = 'a::after {\n  content: "/* not a comment */";  /* a comment */\n}\n'
    assert static_squeeze.squeeze_css(css) == 'a::after {\ncontent: "/* not a comment */";\n}'


class SavedDeckAnswers(Season):
    URL = "/api/decks/Dragapult?division=masters&roster=0"

    @classmethod
    def setUpClass(cls):
        # Threads left by earlier warm-ups would share this test's one connection.
        for thread in threading.enumerate():
            if thread.name in ("deck-choices-warm", "cache-rewarm", "field-stats-first-fill"):
                thread.join(60)
        super().setUpClass()

    def setUp(self):
        analytics.invalidate_analytics_cache()

    def saved(self):
        return deck_snapshots.read("Dragapult", "masters")

    def test_warm_up_saves_what_the_route_answers(self):
        self.get(self.URL)
        self.assertIsNone(self.saved(), "a visit saves nothing: only the warm-up does")
        self.assertGreater(deck_snapshots.warm(), 0)
        analytics._cache_store.clear()  # a restart
        with patch.object(deck_snapshots, "read", return_value=None):
            fresh = self.get(self.URL)
        self.assertEqual(self.saved(), fresh)
        analytics._cache_store.clear()
        self.assertEqual(self.get(self.URL), fresh)
        self.assertEqual(deck_snapshots.warm(), 0)  # nothing is missing

    def test_no_row_for_older_data_or_code(self):
        deck_snapshots.warm()
        self.assertIsNotNone(self.saved())
        with patch.object(deck_snapshots, "RULES_STAMP", "another release"):
            self.assertIsNone(self.saved())
        # The data moves without a scrape, as when an event is removed.
        self.conn.execute("UPDATE players SET record_wins = record_wins + 1 "
                          "WHERE id = (SELECT MAX(id) FROM players)")
        self.conn.commit()
        self.assertIsNone(self.saved())
        analytics.invalidate_analytics_cache()
        deck_snapshots.warm()
        self.assertIsNotNone(self.saved())
        # The version before this one marks every row on a scrape.
        self.conn.execute("UPDATE dashboard_snapshots SET stale_until = 1e12")
        self.conn.commit()
        self.assertIsNone(self.saved())

    def test_a_scrape_drops_every_row(self):
        deck_snapshots.warm()
        analytics.invalidate_analytics_cache()
        self.assertEqual(self.sql("SELECT COUNT(*) FROM dashboard_snapshots "
                                  "WHERE cache_key LIKE ?", "deck-light|%")[0][0], 0)

    def test_only_the_default_light_form_is_served(self):
        deck_snapshots.warm()
        with patch.object(deck_snapshots, "read", side_effect=AssertionError):
            self.get("/api/decks/Dragapult?division=masters")
            self.get(self.URL + "&tournament_ids=2")
            self.get(self.URL + "&scope=last6w")
