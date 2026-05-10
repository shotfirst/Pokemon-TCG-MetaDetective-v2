"""Unit tests for card-category inference (Task #47).

Tests the `_infer_card_subtype` lookup and the category resolution logic
in `_card_category_for_archetype` using in-memory SQLite so no production
DB is required.
"""
from __future__ import annotations

import sqlite3
import unittest
from contextlib import contextmanager
from typing import Iterator
from unittest.mock import patch

from .scraper import _infer_card_subtype


# ---------- Subtype inference (pure function, no DB) ----------

class TestInferCardSubtype(unittest.TestCase):
    def test_known_item_cards(self):
        self.assertEqual(_infer_card_subtype("Ultra Ball"), "Item")
        self.assertEqual(_infer_card_subtype("Rare Candy"), "Item")
        self.assertEqual(_infer_card_subtype("Night Stretcher"), "Item")
        self.assertEqual(_infer_card_subtype("Scoop Up Cyclone"), "Item")

    def test_known_supporter_cards(self):
        self.assertEqual(_infer_card_subtype("Boss's Orders"), "Supporter")
        self.assertEqual(_infer_card_subtype("Judge"), "Supporter")
        self.assertEqual(_infer_card_subtype("Crispin"), "Supporter")
        self.assertEqual(_infer_card_subtype("Kieran"), "Supporter")

    def test_known_stadium_cards(self):
        self.assertEqual(_infer_card_subtype("Area Zero Underdepths"), "Stadium")
        self.assertEqual(_infer_card_subtype("Lively Stadium"), "Stadium")
        self.assertEqual(_infer_card_subtype("Postwick"), "Stadium")

    def test_unknown_trainer_returns_none(self):
        self.assertIsNone(_infer_card_subtype("Future New Item Card"))
        self.assertIsNone(_infer_card_subtype("Brand New Supporter"))
        self.assertIsNone(_infer_card_subtype(""))


# ---------- Category resolution (_card_category_for_archetype) ----------

def _make_in_memory_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript("""
        CREATE TABLE players (
            id INTEGER PRIMARY KEY,
            deck_archetype TEXT
        );
        CREATE TABLE decklists (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            player_id INTEGER,
            card_name TEXT,
            card_type TEXT,
            card_subtype TEXT,
            quantity INTEGER
        );
    """)
    return conn


def _seed(conn: sqlite3.Connection, archetype: str, cards: list[tuple]) -> None:
    """Insert one player for the archetype and their decklist cards.

    `cards` is a list of (card_type, card_subtype_or_None, quantity).
    """
    cur = conn.cursor()
    cur.execute("INSERT INTO players (id, deck_archetype) VALUES (1, ?)", (archetype,))
    for ct, cst, qty in cards:
        cur.execute(
            "INSERT INTO decklists (player_id, card_name, card_type, card_subtype, quantity) "
            "VALUES (1, ?, ?, ?, ?)",
            ("dummy_card", ct, cst, qty),
        )
    conn.commit()


@contextmanager
def _patch_db(conn: sqlite3.Connection) -> Iterator[None]:
    """Redirect db.db_cursor() to an in-memory connection."""
    from contextlib import contextmanager as cm

    @cm
    def _fake_cursor(**_kw):  # noqa: ANN001
        cur = conn.cursor()
        yield cur

    with patch("app.analytics.db.db_cursor", _fake_cursor):
        yield


class TestCardCategoryResolution(unittest.TestCase):
    def _resolve(self, archetype: str, cards: list[tuple]) -> str | None:
        conn = _make_in_memory_db()
        _seed(conn, archetype, cards)
        with _patch_db(conn):
            from app.analytics import _card_category_for_archetype
            return _card_category_for_archetype(archetype)

    def test_returns_none_when_pokemon_present(self):
        cards = [
            ("Pokemon", None, 10),
            ("Trainer", "Item", 20),
        ]
        self.assertIsNone(self._resolve("PokemonDeck", cards))

    def test_energy_dominant(self):
        cards = [
            ("Energy", None, 20),
            ("Trainer", "Item", 5),
        ]
        self.assertEqual(self._resolve("EnergyDeck", cards), "Energy")

    def test_trainer_item_dominant(self):
        cards = [
            ("Trainer", "Item", 30),
            ("Trainer", "Supporter", 10),
            ("Energy", None, 5),
        ]
        self.assertEqual(self._resolve("ItemDeck", cards), "Item")

    def test_trainer_supporter_dominant(self):
        cards = [
            ("Trainer", "Supporter", 20),
            ("Trainer", "Item", 5),
        ]
        self.assertEqual(self._resolve("TrainerDeck", cards), "Trainer")

    def test_returns_none_when_no_decklist_data(self):
        conn = _make_in_memory_db()
        conn.execute("INSERT INTO players (id, deck_archetype) VALUES (1, 'Empty')")
        conn.commit()
        with _patch_db(conn):
            from app.analytics import _card_category_for_archetype
            result = _card_category_for_archetype("Empty")
        self.assertIsNone(result)

    def test_trainer_with_unknown_subtypes_falls_back_to_trainer(self):
        cards = [
            ("Trainer", None, 30),
        ]
        self.assertEqual(self._resolve("UnknownSubtypeDeck", cards), "Trainer")


if __name__ == "__main__":
    unittest.main()
