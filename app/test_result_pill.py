"""Regression tests for result-pill color-coding (Task #93).

Verifies that the CSS defines green/red/neutral styles for win/loss/tie pills
and that the JS rendering sites apply the result value as the CSS class.
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

CSS_PATH = Path(__file__).parent / "static" / "css" / "main.css"
JS_PATH  = Path(__file__).parent / "static" / "js" / "main.js"


class TestResultPillCSS(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.css = CSS_PATH.read_text(encoding="utf-8")

    def test_win_pill_has_green_background(self) -> None:
        match = re.search(r'\.result-pill\.win\s*\{([^}]+)\}', self.css)
        self.assertIsNotNone(match, ".result-pill.win rule not found in main.css")
        rule = match.group(1)
        self.assertIn("#DCFCE7", rule, "Win pill should have green tint background #DCFCE7")
        self.assertIn("#166534", rule, "Win pill should have dark green text #166534")

    def test_loss_pill_has_red_background(self) -> None:
        match = re.search(r'\.result-pill\.loss\s*\{([^}]+)\}', self.css)
        self.assertIsNotNone(match, ".result-pill.loss rule not found in main.css")
        rule = match.group(1)
        self.assertIn("#FEE2E2", rule, "Loss pill should have red tint background #FEE2E2")
        self.assertIn("#991B1B", rule, "Loss pill should have dark red text #991B1B")

    def test_tie_pill_is_neutral(self) -> None:
        match = re.search(r'\.result-pill\.tie\s*\{([^}]+)\}', self.css)
        self.assertIsNotNone(match, ".result-pill.tie rule not found in main.css")
        rule = match.group(1)
        self.assertIn("#F3F4F6", rule, "Tie pill should have neutral gray background #F3F4F6")

    def test_base_pill_rule_exists(self) -> None:
        self.assertRegex(self.css, r'\.result-pill\s*\{', "Base .result-pill rule not found")


class TestResultPillJSRendering(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.js = JS_PATH.read_text(encoding="utf-8")

    def test_result_class_applied_at_all_render_sites(self) -> None:
        pattern = re.compile(
            r'class="result-pill\s*\'\s*\+\s*\([^)]*result[^)]*\)'
        )
        matches = pattern.findall(self.js)
        self.assertGreaterEqual(
            len(matches), 3,
            "Expected result value to be applied as CSS class at all three render sites"
        )

    def test_tie_fallback_present(self) -> None:
        self.assertIn(
            "result || 'tie'",
            self.js,
            "JS should fall back to 'tie' class when result is absent"
        )


if __name__ == "__main__":
    unittest.main()
