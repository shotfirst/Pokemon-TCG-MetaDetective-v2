"""Scraper for Limitless Labs tournaments (labs.limitlesstcg.com).

The site is a Vue/Nuxt SPA that hydrates each page with JSON payloads
embedded inside `<script>` tags of the form:

    {"status":200,"statusText":"OK","headers":{},"body":"{\"ok\":true,\"message\":...}"}

We extract those islands directly instead of parsing the rendered HTML —
it's faster, less brittle, and gives us clean structured data including
deck IDs, placements, day-2 flags, and full decklists.

Per tournament we fetch:
  - {base}/standings              (Masters)        ← players + standings
  - {base}/SR/standings           (Seniors)
  - {base}/JR/standings           (Juniors)
  - {base}/pairings?round=N       (per round, all divisions or per-division if exposed)
  - {base}/{div}/pairings?round=N (per division, per round; falls back to combined)
  - {base}/player/<id>/decklist   (top finishers per division)
"""
from __future__ import annotations

import concurrent.futures
import hashlib
import json
import logging
import os
import re
import threading
import time
from datetime import datetime
from typing import Any, Iterable, Optional
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup

from . import config, db, scrape_state, set_codes


# ---------- logging ----------
def _build_logger() -> logging.Logger:
    logger = logging.getLogger("metascope.scraper")
    if logger.handlers:
        return logger
    logger.setLevel(getattr(logging, config.LOG_LEVEL.upper(), logging.INFO))
    fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")

    fh = logging.FileHandler(config.SCRAPE_LOG_PATH, encoding="utf-8")
    fh.setFormatter(fmt)
    logger.addHandler(fh)

    sh = logging.StreamHandler()
    sh.setFormatter(fmt)
    logger.addHandler(sh)
    return logger


log = _build_logger()


# ---------- HTTP ----------
def _cache_path(url: str) -> str:
    os.makedirs(config.CACHE_DIR, exist_ok=True)
    h = hashlib.sha1(url.encode("utf-8")).hexdigest()
    return os.path.join(config.CACHE_DIR, f"{h}.html")


def fetch_cache_only(url: str) -> Optional[str]:
    """Return cached HTML for `url`, or None if not cached. Never hits network."""
    cache_file = _cache_path(url)
    if not os.path.exists(cache_file):
        return None
    try:
        with open(cache_file, "r", encoding="utf-8") as f:
            return f.read()
    except OSError:
        return None


def fetch(url: str, force: bool = False) -> Optional[str]:
    """Fetch with retries, exponential backoff, and on-disk caching."""
    cache_file = _cache_path(url)
    if not force and os.path.exists(cache_file):
        log.info("CACHE HIT %s", url)
        try:
            with open(cache_file, "r", encoding="utf-8") as f:
                return f.read()
        except OSError:
            pass

    headers = {"User-Agent": config.USER_AGENT, "Accept-Language": "en-US,en;q=0.9"}
    backoff = 2.0
    for attempt in range(1, config.REQUEST_MAX_RETRIES + 1):
        try:
            log.info("GET %s (attempt %d)", url, attempt)
            r = requests.get(url, headers=headers, timeout=config.REQUEST_TIMEOUT_SECONDS)
            if r.status_code == 200:
                time.sleep(config.REQUEST_DELAY_SECONDS)
                # The server often omits a charset, leaving requests to fall back
                # to ISO-8859-1; force UTF-8 to preserve names like "Łaszkiewicz".
                text = r.content.decode("utf-8", errors="replace")
                try:
                    with open(cache_file, "w", encoding="utf-8") as f:
                        f.write(text)
                except OSError as e:
                    log.warning("Cache write failed: %s", e)
                return text
            if r.status_code == 404:
                log.warning("404 for %s — not retrying", url)
                return None
            log.warning("Status %d for %s", r.status_code, url)
        except requests.RequestException as e:
            log.warning("Request error for %s: %s", url, e)

        if attempt < config.REQUEST_MAX_RETRIES:
            time.sleep(backoff)
            backoff *= 2

    log.error("Failed to fetch %s after %d attempts", url, config.REQUEST_MAX_RETRIES)
    return None


# ---------- date helpers ----------
DATE_FORMATS = [
    "%B %d, %Y", "%b %d, %Y", "%d %B %Y", "%d %b %Y",
    "%Y-%m-%d", "%d.%m.%Y", "%m/%d/%Y",
]


def parse_date(text: str) -> Optional[str]:
    """Parse a free-form date string. Handles ranges by taking the first date."""
    if not text:
        return None
    text = text.strip()
    text = re.sub(r"(\d+)(st|nd|rd|th)\b", r"\1", text)
    # Normalize dash variants (en-dash, em-dash, minus) to ASCII hyphen.
    text = re.sub(r"[\u2010-\u2015\u2212]", "-", text)
    # For ranges like "April 25-26, 2026" → first day
    range_m = re.match(
        r"^([A-Za-z]+)\s+(\d{1,2})\s*-\s*\d{1,2},?\s+(20\d{2})\s*$", text
    )
    if range_m:
        text = f"{range_m.group(1)} {range_m.group(2)}, {range_m.group(3)}"
    for fmt in DATE_FORMATS:
        try:
            return datetime.strptime(text, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    m = re.search(r"(20\d{2})-(\d{2})-(\d{2})", text)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    m = re.search(r"([A-Za-z]+)\s+(\d{1,2}),?\s+(20\d{2})", text)
    if m:
        for fmt in ["%B %d %Y", "%b %d %Y"]:
            try:
                return datetime.strptime(
                    f"{m.group(1)} {m.group(2)} {m.group(3)}", fmt
                ).strftime("%Y-%m-%d")
            except ValueError:
                continue
    return None


def is_after_cutoff(date_str: Optional[str]) -> bool:
    if not date_str:
        return False
    try:
        d = datetime.strptime(date_str, "%Y-%m-%d").date()
        cutoff = datetime.strptime(config.ROTATION_CUTOFF_DATE, "%Y-%m-%d").date()
        return d >= cutoff
    except ValueError:
        return False


# ---------- name / archetype helpers ----------
_LOWER_WORDS = {"of", "the", "and", "a", "an", "in", "on", "at", "to", "for"}
_KEEP_LOWER_TOKENS = {"ex", "v", "vmax", "vstar", "gx"}


def _titleize_slug(slug: str) -> str:
    """Turn 'cynthia-garchomp-ex' → 'Cynthia Garchomp ex'."""
    if not slug:
        return "Unknown"
    parts = slug.replace("_", "-").split("-")
    out: list[str] = []
    for i, p in enumerate(parts):
        if not p:
            continue
        low = p.lower()
        if low in _KEEP_LOWER_TOKENS:
            out.append(low)
        elif low in _LOWER_WORDS and i != 0:
            out.append(low)
        else:
            out.append(p[0].upper() + p[1:].lower())
    return " ".join(out) or "Unknown"


def _archetype_from(deck_id: Optional[str], deck_name: Optional[str]) -> str:
    """Pick the cleanest archetype label available."""
    if deck_name and deck_name.strip():
        return deck_name.strip()
    if deck_id:
        return _titleize_slug(deck_id)
    return "Unknown"


# ---------- JSON island extraction ----------
def _extract_payloads(html: str) -> list[Any]:
    """Return a list of `message` payloads from the embedded API hydration scripts.

    Each Limitless Labs page hydrates one or more API calls into raw JSON inside
    `<script>` tags. The format is `{"status":200,...,"body":"<escaped JSON>"}`
    where the inner body parses to `{"ok":true,"message":<payload>}`.
    """
    out: list[Any] = []
    if not html:
        return out
    soup = BeautifulSoup(html, "lxml")
    for sc in soup.find_all("script"):
        txt = sc.string
        if not txt or '"body"' not in txt:
            continue
        try:
            outer = json.loads(txt)
        except (ValueError, TypeError):
            continue
        body = outer.get("body") if isinstance(outer, dict) else None
        if not isinstance(body, str):
            continue
        try:
            inner = json.loads(body)
        except (ValueError, TypeError):
            continue
        if isinstance(inner, dict) and inner.get("ok") is True:
            out.append(inner.get("message"))
    return out


def _find_payload(payloads: Iterable[Any], predicate) -> Optional[Any]:
    for p in payloads:
        try:
            if predicate(p):
                return p
        except (TypeError, KeyError, AttributeError):
            continue
    return None


# ---------- public parsers ----------
def parse_tournament_meta(html: str, url: str) -> dict:
    """Extract tournament metadata (name, date, location, format, players)."""
    meta: dict = {
        "url": url, "name": None, "date": None, "location": None,
        "format": None, "division": None, "players_count": None,
    }
    soup = BeautifulSoup(html, "lxml")
    title = soup.find("title")
    if title:
        t = title.get_text(strip=True)
        # "Standings: Regional Championship Prague – Limitless Labs"
        t = re.sub(r"^[A-Za-z ]+:\s*", "", t)
        t = re.sub(r"\s*[–-]\s*Limitless Labs\s*$", "", t)
        if t:
            meta["name"] = t

    payloads = _extract_payloads(html)
    info = _find_payload(payloads, lambda p: isinstance(p, dict) and (
        "city" in p or "country" in p or "round" in p or "rk9_id" in p
    ))
    if info:
        if info.get("date"):
            d = parse_date(info["date"])
            if d:
                meta["date"] = d
        city = info.get("city") or ""
        country = info.get("country") or ""
        loc = ", ".join(x for x in (city.strip(), country.strip()) if x)
        if loc:
            meta["location"] = loc
        if info.get("type"):
            meta["format"] = str(info["type"]).title()
        if info.get("name") and not meta["name"]:
            meta["name"] = info["name"]
        if isinstance(info.get("players"), int):
            meta["players_count"] = info["players"]

    return meta


def parse_standings(html: str, division_internal: str) -> list[dict]:
    """Parse the standings JSON island. Division is set to `division_internal`."""
    payloads = _extract_payloads(html)
    standings = _find_payload(payloads, lambda p: (
        isinstance(p, list) and p and isinstance(p[0], dict)
        and "placement" in p[0] and "name" in p[0]
    ))
    if not standings:
        return []
    out: list[dict] = []
    for row in standings:
        try:
            name = (row.get("name") or "").strip()
            if not name:
                continue
            tp_id = row.get("tp_id") or row.get("player_id")
            decklist_url = None
            if row.get("decklist") and tp_id is not None:
                # tp_id is the per-tournament player id used in URLs like /<tid>/player/<tp_id>/decklist
                # Caller will resolve relative URLs.
                decklist_url = f"player/{tp_id}/decklist"
            country = (row.get("country") or "").strip().upper() or None
            out.append({
                "name": name,
                "division": division_internal,
                "deck_archetype": _archetype_from(row.get("deck_id"), row.get("deck_name")),
                "deck_slug": row.get("deck_id"),
                "final_standing": row.get("placement"),
                "record_wins": int(row.get("wins") or 0),
                "record_losses": int(row.get("losses") or 0),
                "record_ties": int(row.get("ties") or 0),
                "day2_flag": 1 if row.get("day2") else 0,
                "decklist_url": decklist_url,
                "profile_url": f"player/{tp_id}" if tp_id is not None else None,
                "external_player_id": tp_id,
                "country": country,
            })
        except (TypeError, ValueError) as e:
            log.warning("Skipping malformed standings row: %s", e)
    return out


def parse_pairings(html: str, round_number: int) -> list[dict]:
    """Parse a pairings JSON island for one round. `winner` is a player ID."""
    payloads = _extract_payloads(html)
    pairs = _find_payload(payloads, lambda p: (
        isinstance(p, list) and p and isinstance(p[0], dict)
        and "p1_name" in p[0] and "p2_name" in p[0]
    ))
    if not pairs:
        return []
    out: list[dict] = []
    for m in pairs:
        try:
            p1_name = (m.get("p1_name") or "").strip()
            p2_name = (m.get("p2_name") or "").strip()
            if not p1_name and not p2_name:
                continue
            p1_id = m.get("player1") or m.get("p1_id")
            p2_id = m.get("player2") or m.get("p2_id")
            winner = m.get("winner")
            result: Optional[str]
            if not m.get("completed"):
                result = None
            elif winner in (0, None):
                result = "tie"
            elif winner == p1_id:
                result = "win"
            elif winner == p2_id:
                result = "loss"
            else:
                result = None
            out.append({
                "round_number": round_number,
                "table_number": m.get("table"),
                "player1_name": p1_name or None,
                "player2_name": p2_name or None,
                "player1_external_id": p1_id,
                "player2_external_id": p2_id,
                "result": result,
            })
        except (TypeError, ValueError) as e:
            log.warning("Skipping malformed pairing row: %s", e)
    return out


_TYPE_MAP = {"pokemon": "Pokemon", "trainer": "Trainer", "energy": "Energy"}

# ----- Trainer sub-type lookup -----
# Maps canonical card names → "Item" | "Supporter" | "Stadium".
# Covers the cards present in current tournament data; new sets will have
# card_subtype = NULL until they are added here or the column is backfilled
# via another mechanism.
_ITEM_CARDS: frozenset[str] = frozenset({
    "Air Balloon", "Binding Mochi", "Brave Bangle", "Buddy-Buddy Poffin",
    "Bug Catching Set", "Counter Gain", "Crushing Hammer",
    "Energy Retrieval", "Energy Search", "Energy Switch", "Enhanced Hammer",
    "Fighting Gong", "Glass Trumpet", "Handheld Fan", "Hero's Cape",
    "Hop's Bag", "Hop's Choice Band", "Jumbo Ice Cream", "Lucky Helmet",
    "Max Rod", "Maximum Belt", "Mega Signal", "Miracle Headset",
    "N's PP Up", "Night Stretcher", "Poké Pad", "Pokégear 3.0",
    "Powerglass", "Premium Power Pro", "Rare Candy", "Roto-Stick",
    "Sacred Ash", "Sacred Charm", "Scoop Up Cyclone", "Secret Box",
    "Sparkling Crystal", "Super Potion", "Switch", "Tera Orb",
    "Tool Scrapper", "Ultra Ball", "Wondrous Patch",
})

_SUPPORTER_CARDS: frozenset[str] = frozenset({
    "Acerola's Mischief", "Black Belt's Training", "Boss's Orders", "Briar",
    "Brock's Scouting", "Carmine", "Ciphermaniac's Codebreaking",
    "Colress's Tenacity", "Cook", "Crispin", "Cynthia's Power Weight",
    "Cyrano", "Dawn", "Eri", "Harlequin", "Hassel", "Hilda",
    "Janine's Secret Art", "Judge", "Kieran", "Lacey", "Lana's Aid",
    "Larry's Skill", "Lillie's Determination", "Lillie's Pearl",
    "Morty's Conviction", "N's Plan", "Pokémon Center Lady",
    "Rosa's Encouragement", "Salvatore", "Surfer", "Tarragon",
    "Team Rocket's Archer", "Team Rocket's Ariana", "Team Rocket's Giovanni",
    "Team Rocket's Petrel", "Team Rocket's Proton", "Team Rocket's Transceiver",
    "Unfair Stamp", "Wally's Compassion", "Xerosic's Machinations",
})

_STADIUM_CARDS: frozenset[str] = frozenset({
    "Academy at Night", "Area Zero Underdepths", "Battle Cage",
    "Community Center", "Festival Grounds", "Forest of Vitality",
    "Gravity Mountain", "Jamming Tower", "Lively Stadium", "Lumiose City",
    "N's Castle", "Postwick", "Risky Ruins", "Spikemuth Gym",
    "Surfing Beach", "Team Rocket's Factory", "Team Rocket's Watchtower",
})


def _infer_card_subtype(card_name: str) -> Optional[str]:
    """Return 'Item', 'Supporter', or 'Stadium' for a Trainer card name.

    Returns None when the card is not in the lookup table.  Unknown cards
    are logged at DEBUG level so that new-set coverage gaps are visible in
    the scrape log and the lookup sets can be kept up to date.
    """
    if card_name in _ITEM_CARDS:
        return "Item"
    if card_name in _SUPPORTER_CARDS:
        return "Supporter"
    if card_name in _STADIUM_CARDS:
        return "Stadium"
    log.debug("Unknown trainer subtype for card %r — defaulting to None", card_name)
    return None


def parse_decklist(html: str) -> list[dict]:
    """Parse a decklist JSON island into a list of {card_name, quantity, card_type}."""
    payloads = _extract_payloads(html)
    deck = _find_payload(payloads, lambda p: (
        isinstance(p, dict) and any(k in p for k in ("pokemon", "trainer", "energy"))
    ))
    if not deck:
        return []
    cards: list[dict] = []
    for kind, cards_raw in deck.items():
        ctype = _TYPE_MAP.get(str(kind).lower())
        if not ctype or not isinstance(cards_raw, list):
            continue
        for c in cards_raw:
            try:
                qty = int(c.get("count") or 0)
                name = (c.get("name") or "").strip()
                if qty < 1 or not name:
                    continue
                subtype = _infer_card_subtype(name) if ctype == "Trainer" else None
                cards.append({
                    "card_name": name,
                    "quantity": qty,
                    "card_type": ctype,
                    "card_subtype": subtype,
                    "set_code": (c.get("set") or "").strip() or None,
                    "card_number": (c.get("number") or "").strip() or None,
                })
            except (TypeError, ValueError):
                continue
    # Deduplicate by (name, type) — keep the highest quantity entry
    seen: dict[tuple, dict] = {}
    for c in cards:
        key = (c["card_name"].lower(), c["card_type"])
        if key not in seen or c["quantity"] > seen[key]["quantity"]:
            seen[key] = c
    return list(seen.values())


# ---------- DB helpers ----------
def _save_tournament_meta(tournament_id: int, meta: dict) -> None:
    with db.db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE tournaments SET name = COALESCE(?, name), date = COALESCE(?, date), "
            "location = COALESCE(?, location), format = COALESCE(?, format), "
            "division = COALESCE(?, division) WHERE id = ?",
            (meta.get("name"), meta.get("date"), meta.get("location"),
             meta.get("format"), meta.get("division"), tournament_id),
        )


def _mark_status(tournament_id: int, status: str, error: Optional[str] = None) -> None:
    with db.db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE tournaments SET scrape_status = ?, last_scraped_at = ?, error_message = ? WHERE id = ?",
            (status, datetime.utcnow().isoformat(timespec="seconds"), error, tournament_id),
        )


def _clear_existing_data(tournament_id: int) -> None:
    with db.db_cursor(commit=True) as cur:
        cur.execute(
            "DELETE FROM decklists WHERE player_id IN "
            "(SELECT id FROM players WHERE tournament_id = ?)", (tournament_id,))
        cur.execute("DELETE FROM rounds WHERE tournament_id = ?", (tournament_id,))
        cur.execute("DELETE FROM players WHERE tournament_id = ?", (tournament_id,))
        cur.execute(
            "DELETE FROM archetype_day_stats WHERE tournament_id = ?", (tournament_id,))


def _insert_players(tournament_id: int, players: list[dict]) -> dict[tuple, int]:
    """Insert players. Returns ((division, external_player_id) | (division, name)) → row id.

    Idempotent: existing rows for each (tournament_id, division) in the batch are deleted
    before the new rows are inserted.  Decklists cascade-delete automatically.  This means
    repeated scrapes replace rather than accumulate player records.
    """
    keyed: dict[tuple, int] = {}
    with db.db_cursor(commit=True) as cur:
        # Wipe existing players (and their cascade-deleted decklists) for each division
        # present in this batch so re-scraping is always idempotent.
        divisions_in_batch = {p.get("division") for p in players if p.get("division")}
        for div in divisions_in_batch:
            cur.execute(
                "DELETE FROM players WHERE tournament_id = ? AND division = ?",
                (tournament_id, div),
            )
        for p in players:
            cur.execute(
                "INSERT INTO players (tournament_id, name, division, deck_archetype, "
                "final_standing, record_wins, record_losses, record_ties, day2_flag, "
                "decklist_url, profile_url, country) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    tournament_id, p["name"], p.get("division"),
                    p.get("deck_archetype", "Unknown"),
                    p.get("final_standing"), p.get("record_wins", 0),
                    p.get("record_losses", 0), p.get("record_ties", 0),
                    p.get("day2_flag", 0),
                    p.get("decklist_url"), p.get("profile_url"),
                    p.get("country"),
                ),
            )
            pid = cur.lastrowid
            if not pid:
                continue
            div = p.get("division") or ""
            ext = p.get("external_player_id")
            if ext is not None:
                keyed[(div, "id", ext)] = pid
            keyed[(div, "name", p["name"].lower())] = pid
            # Names also keyed division-agnostic as a fallback for cross-division lookup.
            keyed[("", "name", p["name"].lower())] = pid
    return keyed


def _resolve_player_id(
    keyed: dict[tuple, int],
    division: str,
    external_id: Optional[int],
    name: Optional[str],
) -> Optional[int]:
    if external_id is not None:
        for div_try in (division, ""):
            pid = keyed.get((div_try, "id", external_id))
            if pid:
                return pid
    if name:
        ln = name.lower()
        for div_try in (division, ""):
            pid = keyed.get((div_try, "name", ln))
            if pid:
                return pid
    return None


def _insert_rounds(
    tournament_id: int,
    matches: list[dict],
    keyed: dict[tuple, int],
    division: str,
) -> int:
    inserted = 0
    if not matches:
        return 0
    with db.db_cursor(commit=True) as cur:
        # No DELETE here: _clear_existing_data() already wiped all rounds for
        # this tournament at the start of scrape_tournament().  Deleting here
        # caused sibling division inserts (masters → seniors → juniors all
        # share the same round numbers) to overwrite each other.
        for m in matches:
            p1 = _resolve_player_id(
                keyed, division,
                m.get("player1_external_id"), m.get("player1_name"),
            )
            p2 = _resolve_player_id(
                keyed, division,
                m.get("player2_external_id"), m.get("player2_name"),
            )
            cur.execute(
                "INSERT INTO rounds (tournament_id, round_number, player1_id, player2_id, "
                "player1_name, player2_name, result, table_number) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    tournament_id, m.get("round_number"), p1, p2,
                    m.get("player1_name"), m.get("player2_name"),
                    m.get("result"), m.get("table_number"),
                ),
            )
            inserted += 1
    return inserted


def _insert_decklist(player_id: int, cards: list[dict], cur=None) -> None:
    """Insert one player's decklist. If `cur` is provided, reuse that cursor
    (caller is responsible for the transaction). Otherwise open a private
    transaction. The caller-provided-cursor path lets the per-tournament
    scrape loop insert all decklists in a single transaction instead of
    opening ~96 SQLite connections (32 top-finishers × 3 divisions)."""
    if not cards:
        return
    rows = [
        (player_id, c["card_name"], c["quantity"], c.get("card_type"),
         c.get("card_subtype"), c.get("set_code"), c.get("card_number"))
        for c in cards
    ]
    sql = (
        "INSERT INTO decklists (player_id, card_name, quantity, card_type, "
        "card_subtype, set_code, card_number) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    if cur is not None:
        cur.executemany(sql, rows)
        return
    with db.db_cursor(commit=True) as own:
        own.executemany(sql, rows)


def backfill_set_codes() -> dict:
    """Re-parse cached decklist HTML to populate set_code/card_number on existing rows.

    Only processes players whose decklists have NULL set_code — safe to call
    repeatedly. Returns a summary dict for logging/QA.
    """
    with db.db_cursor() as cur:
        cur.execute(
            """SELECT DISTINCT p.id AS player_id, p.decklist_url
               FROM players p
               JOIN decklists d ON d.player_id = p.id
               WHERE p.decklist_url IS NOT NULL AND d.set_code IS NULL"""
        )
        rows = cur.fetchall()

    updated_players = 0
    updated_cards = 0
    missing_cache = 0
    qa_missing = 0

    for row in rows:
        pid = row["player_id"]
        url = row["decklist_url"]
        html = fetch_cache_only(url)
        if not html:
            missing_cache += 1
            continue
        cards = parse_decklist(html)
        if not cards:
            continue
        # Build lookup: (card_name_lower, card_type) → (set_code, card_number)
        lookup = {}
        for c in cards:
            key = (c["card_name"].lower(), (c.get("card_type") or "").lower())
            lookup[key] = (c.get("set_code"), c.get("card_number"))

        with db.db_cursor(commit=True) as cur:
            cur.execute(
                "SELECT id, card_name, card_type FROM decklists WHERE player_id = ?",
                (pid,)
            )
            dl_rows = cur.fetchall()
            for dr in dl_rows:
                key = (dr["card_name"].lower(), (dr["card_type"] or "").lower())
                sc, cn = lookup.get(key, (None, None))
                if sc or cn:
                    cur.execute(
                        "UPDATE decklists SET set_code = ?, card_number = ? WHERE id = ?",
                        (sc, cn, dr["id"])
                    )
                    updated_cards += 1
                else:
                    qa_missing += 1
        updated_players += 1

    result = {
        "players_processed": updated_players,
        "cards_updated": updated_cards,
        "players_no_cache": missing_cache,
        "cards_still_missing_set": qa_missing,
    }
    log.info("backfill_set_codes: %s", result)
    return result


_backfill_decklists_lock = threading.Lock()   # only one backfill runs at a time


def backfill_missing_decklists() -> dict:
    """Fetch and store decklists for players who are missing decklist rows.

    Two candidate sources are combined:
      1. Players with ``decklist_url`` set — the Limitless flag was present
         at scrape time so the URL is stored directly.
      2. Players with ``profile_url`` set but ``decklist_url`` NULL — the
         flag was absent at scrape time (e.g. decklists published later, or
         player was dropped before the flag propagated).  The decklist URL is
         derived as ``profile_url + "/decklist"``; 404 responses are ignored.

    Placement caps still apply:
      - Masters  → top MAX_DECKLISTS_MASTERS  (default 9999 = all)
      - Seniors / Juniors → top MAX_DECKLISTS_PER_DIVISION (default 9999 = all)

    Single-flight: if a backfill is already running this call returns
    immediately so startup thread + API trigger never race.
    Safe to call repeatedly — per-player re-check skips already-done rows.
    """
    if not _backfill_decklists_lock.acquire(blocking=False):
        log.info("backfill_missing_decklists: already running — skipping duplicate call")
        return {"skipped": True}
    try:
        masters_limit = config.MAX_DECKLISTS_MASTERS
        default_limit = config.MAX_DECKLISTS_PER_DIVISION

        with db.db_cursor() as cur:
            cur.execute(
                """
                SELECT p.id,
                       COALESCE(p.decklist_url, p.profile_url || '/decklist') AS effective_url,
                       p.division, p.final_standing
                FROM players p
                WHERE (p.decklist_url IS NOT NULL OR p.profile_url IS NOT NULL)
                  AND NOT EXISTS (
                      SELECT 1 FROM decklists d WHERE d.player_id = p.id
                  )
                  AND (
                      (p.division = 'masters'
                       AND (p.final_standing IS NULL OR p.final_standing <= ?))
                      OR
                      (p.division != 'masters'
                       AND (p.final_standing IS NULL OR p.final_standing <= ?))
                  )
                ORDER BY p.division, p.final_standing
                """,
                (masters_limit, default_limit),
            )
            rows = cur.fetchall()

        log.info(
            "backfill_missing_decklists: %d players to process "
            "(masters≤%d, others≤%d)",
            len(rows), masters_limit, default_limit,
        )

        fetched = 0
        inserted = 0
        skipped_no_html = 0
        skipped_parse_fail = 0
        skipped_already_done = 0

        # Parallel fetch+parse; inserts serialised on this thread.
        def _backfill_worker(row):
            pid = row["id"]
            url = row["effective_url"]
            # Re-check: initial query snapshot may be stale.
            with db.db_cursor() as chk:
                chk.execute(
                    "SELECT 1 FROM decklists WHERE player_id = ? LIMIT 1", (pid,)
                )
                if chk.fetchone():
                    return pid, None, "already_done"
            html = fetch(url)
            if not html:
                return pid, None, "no_html"
            cards = parse_decklist(html)
            if not cards:
                return pid, None, "parse_fail"
            return pid, cards, "ok"

        with concurrent.futures.ThreadPoolExecutor(
            max_workers=config.DECKLIST_FETCH_WORKERS,
            thread_name_prefix="backfill-dl",
        ) as ex:
            future_map = {ex.submit(_backfill_worker, row): row for row in rows}
            for fut in concurrent.futures.as_completed(future_map):
                pid, cards, status = fut.result()
                if status == "already_done":
                    skipped_already_done += 1
                elif status == "no_html":
                    skipped_no_html += 1
                elif status == "parse_fail":
                    fetched += 1
                    skipped_parse_fail += 1
                else:  # "ok"
                    fetched += 1
                    # Commit each player individually — progress visible immediately
                    # and a restart doesn't discard all prior work.
                    _insert_decklist(pid, cards)
                    inserted += 1
                    if inserted % 20 == 0:
                        log.info(
                            "backfill_missing_decklists: %d/%d inserted so far",
                            inserted, len(rows),
                        )

        result = {
            "candidates": len(rows),
            "fetched": fetched,
            "inserted": inserted,
            "skipped_already_done": skipped_already_done,
            "skipped_no_html": skipped_no_html,
            "skipped_parse_fail": skipped_parse_fail,
        }
        log.info("backfill_missing_decklists complete: %s", result)
        return result
    finally:
        _backfill_decklists_lock.release()


# ---------- decks-page parser (day-stat extraction) ----------
def _parse_decks_page(html: str) -> list[dict]:
    """Extract per-archetype day-1 / day-2 win-rate stats from a /decks page.

    The Limitless Labs /decks page embeds JSON islands via the standard
    `{"status":200,...,"body":"..."}` format.  The current API shape is:

        identifier, name, players, day2s, wins, losses, ties,
        records: '{"1":{"wins":N,...},"2":{"wins":N,...}}'

    Older events may use deckId/deckName/count and explicit day2Wins fields.
    Both shapes are handled.  Returns an empty list if nothing useful is found.
    """
    payloads = _extract_payloads(html)
    # The decks payload is a list of deck-aggregate objects.
    deck_list = _find_payload(
        payloads,
        lambda p: (
            isinstance(p, list) and len(p) > 0
            and isinstance(p[0], dict)
            and (
                "deckId" in p[0] or "deckName" in p[0] or "count" in p[0]
                or "identifier" in p[0] or "day2s" in p[0] or "players" in p[0]
            )
        ),
    )
    if not deck_list:
        return []

    rows: list[dict] = []
    for d in deck_list:
        if not isinstance(d, dict):
            continue
        # Support both API shapes.
        deck_id   = d.get("deckId")   or d.get("identifier")
        deck_name = d.get("deckName") or d.get("name")
        archetype = _archetype_from(deck_id, deck_name)
        if not archetype or archetype == "Unknown":
            continue
        count = int(d.get("count") or d.get("players") or 0)
        day2  = int(d.get("day2")  or d.get("day2s")   or 0)

        # Parse the `records` field which may be a JSON string or a dict.
        records = d.get("records", {})
        if isinstance(records, str):
            try:
                records = json.loads(records)
            except (ValueError, TypeError):
                records = {}
        if not isinstance(records, dict):
            records = {}

        r1 = records.get("1") or {}
        r2 = records.get("2") or {}

        if r1 or r2:
            # New shape: per-day breakdown already split in records.
            d1w = int(r1.get("wins")   or 0)
            d1l = int(r1.get("losses") or 0)
            d1t = int(r1.get("ties")   or 0)
            d2w = int(r2.get("wins")   or 0)
            d2l = int(r2.get("losses") or 0)
            d2t = int(r2.get("ties")   or 0)
        else:
            # Old shape: aggregate total with explicit day-2 fields.
            wins   = int(d.get("wins")   or 0)
            losses = int(d.get("losses") or 0)
            ties   = int(d.get("ties")   or 0)
            d2w = int(d.get("day2Wins")   or d.get("day2_wins")   or 0)
            d2l = int(d.get("day2Losses") or d.get("day2_losses") or 0)
            d2t = int(d.get("day2Ties")   or d.get("day2_ties")   or 0)
            d1w = max(wins   - d2w, 0)
            d1l = max(losses - d2l, 0)
            d1t = max(ties   - d2t, 0)

        rows.append({
            "archetype": archetype,
            "players_d1": count,
            "day2s":      day2,
            "d1_wins":    d1w,
            "d1_losses":  d1l,
            "d1_ties":    d1t,
            "d2_wins":    d2w,
            "d2_losses":  d2l,
            "d2_ties":    d2t,
        })
    return rows


# ---------- URL helpers ----------
def _is_labs_url(url: str) -> bool:
    try:
        return "labs.limitlesstcg.com" in urlparse(url).netloc
    except ValueError:
        return False


def _normalize_base(url: str) -> str:
    """Return canonical base URL ending with the slug, no trailing slash."""
    parts = urlparse(url)
    path = parts.path.rstrip("/")
    # Keep only the first segment after host
    seg = path.lstrip("/").split("/", 1)[0]
    if not seg:
        return url.rstrip("/")
    return f"{parts.scheme}://{parts.netloc}/{seg}"


def _div_url(base: str, div_segment: str, suffix: str) -> str:
    """Build {base}/{DIV}/{suffix} (DIV may be empty for Masters)."""
    if div_segment:
        return f"{base}/{div_segment}/{suffix.lstrip('/')}"
    return f"{base}/{suffix.lstrip('/')}"


# ---------- card image warm-up ----------
# Hard ceiling for the card-image warmup thread.  Any single run that exceeds
# this wall-clock limit is aborted early so a slow/congested pokemontcg.io API
# can never hold threads hostage long enough to trigger an OOM kill.
_CARD_IMAGE_WARMUP_TIMEOUT_S: int = 300  # 5 minutes

# Single-flight guard — mirrors the pattern used by analytics.spawn_warmup_if_idle.
# Prevents a new card-image warmup thread from stacking on top of an existing
# one (e.g. if the scheduler re-warms before the previous run finishes).
_card_img_warmup_lock = threading.Lock()
_active_card_img_warmup: "threading.Thread | None" = None


def _warm_card_image_cache() -> None:
    """Queue card image hints for every active archetype across all divisions.

    Uses cache_only=True throughout — cache misses are handed to the
    background executor (_BG_EXECUTOR in card_image.py) which fetches them
    lazily without blocking this thread on outbound network I/O.

    A 5-minute hard deadline guards against the API being completely
    unresponsive: if the deadline fires, the remaining divisions are skipped
    and the thread exits cleanly so it cannot cause resource exhaustion.
    """
    from . import analytics, card_image  # local import to avoid circular deps at module load

    _DIVISIONS = ("all", "masters", "seniors", "juniors")
    total_queued = 0
    deadline = time.monotonic() + _CARD_IMAGE_WARMUP_TIMEOUT_S
    for div in _DIVISIONS:
        if time.monotonic() > deadline:
            log.warning(
                "Card image warm-up: deadline exceeded (%ds) — skipping remaining divisions",
                _CARD_IMAGE_WARMUP_TIMEOUT_S,
            )
            break
        try:
            stats = analytics.archetype_stats(
                division=None if div == "all" else div,
                min_players=1,
                merge_families=False,
            )
            archetypes = [s["archetype"] for s in stats if s.get("archetype")]
            if not archetypes:
                continue
            div_arg = None if div == "all" else div
            hints = [
                analytics._headline_card_for_archetype(arch, division=div_arg)
                for arch in archetypes
            ]
            # De-duplicate by cache key so we never fire duplicate API requests.
            seen: dict[str, None] = {}
            unique_hints = []
            for h in hints:
                key = card_image._cache_key(h) if h else "__none__"
                if key not in seen:
                    seen[key] = None
                    unique_hints.append(h)
            # cache_only is controlled by config.CARD_IMAGE_WARMUP_ALLOW_NETWORK.
            # It MUST be True (network disabled) in production — the 2026-05-15
            # outage was caused by setting it False, which drove up to 24
            # concurrent outbound HTTP threads and saturated the SQLite write
            # lock for 2h40m.  Misses are handed off to card_image._BG_EXECUTOR
            # (4-thread daemon pool) which resolves them lazily.
            _cache_only = not config.CARD_IMAGE_WARMUP_ALLOW_NETWORK
            if not _cache_only:
                log.warning(
                    "Card image warm-up: CARD_IMAGE_WARMUP_ALLOW_NETWORK=true — "
                    "making real outbound HTTP requests. Do NOT use in production."
                )
            card_image.resolve_hints_parallel(unique_hints, cache_only=_cache_only)
            total_queued += len(unique_hints)
            log.info(
                "Card image warm-up [%s]: queued %d hints (%d archetypes) for bg fetch",
                div, len(unique_hints), len(archetypes),
            )
        except Exception:  # noqa: BLE001
            log.exception("Card image warm-up failed for division=%s", div)
    log.info("Card image warm-up complete: %d total hints queued", total_queued)


def _start_warmup_thread() -> None:
    """Fire card-image and analytics warmups in background daemon threads.

    Card-image warmup: single-flight guarded — if a previous run is still
    alive the new request is silently dropped (no thread accumulation).

    Analytics warmup is routed through analytics.spawn_warmup_if_idle() —
    the single coordination point that prevents overlapping warmup threads
    regardless of whether the trigger came from the scheduler or from here.
    """
    global _active_card_img_warmup
    with _card_img_warmup_lock:
        if _active_card_img_warmup is not None and _active_card_img_warmup.is_alive():
            log.info(
                "Card image warm-up already running (%s) — skipped",
                _active_card_img_warmup.name,
            )
        else:
            _active_card_img_warmup = threading.Thread(
                target=_warm_card_image_cache,
                name="card-image-warmup",
                daemon=True,
            )
            _active_card_img_warmup.start()
            log.info("Card image warm-up thread started")

    from . import analytics as _analytics  # local import avoids circular dep at module load
    started = _analytics.spawn_warmup_if_idle(logger=log)
    if not started:
        log.info("Analytics cache warm-up already running — skipped post-scrape re-warm")


# ---------- orchestration ----------
def scrape_tournament(tournament_id: int, force: bool = False, _warmup: bool = True, _run_set_id_check: bool = True) -> bool:
    """Scrape one tournament across all three divisions. Returns True on success."""
    with db.db_cursor() as cur:
        cur.execute("SELECT url FROM tournaments WHERE id = ?", (tournament_id,))
        row = cur.fetchone()
    if not row:
        log.error("Tournament id %s not found", tournament_id)
        return False
    url = row["url"]
    log.info("=== Scraping tournament %s (%s) ===", tournament_id, url)

    if not _is_labs_url(url):
        msg = f"URL {url} is not a labs.limitlesstcg.com URL — only Limitless Labs is supported."
        log.error(msg)
        _mark_status(tournament_id, "failed", msg)
        return False

    base = _normalize_base(url)
    _mark_status(tournament_id, "in_progress")

    try:
        # Fetch the masters standings page first — it has both metadata and standings.
        masters_standings_url = f"{base}/standings"
        masters_html = fetch(masters_standings_url, force=force)
        if not masters_html:
            msg = f"Could not fetch {masters_standings_url}"
            _mark_status(tournament_id, "failed", msg)
            return False

        meta = parse_tournament_meta(masters_html, base)
        log.info("Parsed meta: name=%r date=%r loc=%r players=%s",
                 meta.get("name"), meta.get("date"),
                 meta.get("location"), meta.get("players_count"))

        # Enforce rotation cutoff
        if meta.get("date") and not is_after_cutoff(meta["date"]):
            msg = (f"Tournament date {meta['date']} is before rotation cutoff "
                   f"{config.ROTATION_CUTOFF_DATE}")
            log.warning(msg)
            _save_tournament_meta(tournament_id, meta)
            _mark_status(tournament_id, "rejected_pre_rotation", msg)
            return False

        _save_tournament_meta(tournament_id, meta)

        # ---------- Standings (per division) ----------
        scrape_state.set_phase("standings", tournament_name=meta.get("name"))
        all_players: list[dict] = []
        per_div_html: dict[str, str] = {}
        for div_name, div_seg in config.LABS_DIVISIONS:
            std_url = _div_url(base, div_seg, "standings")
            html = masters_html if div_seg == "" else fetch(std_url, force=force)
            if not html:
                log.warning("No standings page for division %s (%s)", div_name, std_url)
                continue
            per_div_html[div_name] = html
            players = parse_standings(html, division_internal=div_name)
            log.info("  [%s] parsed %d players", div_name, len(players))
            # Resolve relative decklist/profile URLs to absolute
            for p in players:
                if p.get("decklist_url"):
                    p["decklist_url"] = urljoin(base + "/", p["decklist_url"])
                if p.get("profile_url"):
                    p["profile_url"] = urljoin(base + "/", p["profile_url"])
            all_players.extend(players)

        if not all_players:
            _mark_status(tournament_id, "failed",
                         "No players parsed from any division")
            return False

        # Abort checkpoint 1 — after standings fetch, before writes.
        if scrape_state.is_abort_requested():
            log.warning(
                "scrape_tournament(%s): abort signal received after standings — stopping early.",
                tournament_id,
            )
            _mark_status(tournament_id, "failed",
                         "Aborted by watchdog after standings fetch")
            return False

        # Wipe any previous data for this tournament before reinserting.
        _clear_existing_data(tournament_id)
        keyed = _insert_players(tournament_id, all_players)
        log.info("Inserted %d players across all divisions", len(all_players))

        # ---------- Pairings (per division, per round) ----------
        # Discover round count from the metadata payload (`round` field) if available;
        # otherwise probe up to MAX_ROUNDS.
        info_payloads = _extract_payloads(masters_html)
        info_dict = _find_payload(
            info_payloads,
            lambda p: isinstance(p, dict) and "round" in p and "players" in p,
        )
        max_round = config.MAX_ROUNDS
        if info_dict and isinstance(info_dict.get("round"), int):
            max_round = min(config.MAX_ROUNDS, int(info_dict["round"]))

        # Total pairing-round fetches = active divisions × max_round (upper bound).
        _active_divs = sum(1 for dn, _ in config.LABS_DIVISIONS if dn in per_div_html)
        scrape_state.begin_pairings(
            total_rounds=_active_divs * max_round,
            tournament_name=meta.get("name"),
        )
        total_matches = 0
        for div_name, div_seg in config.LABS_DIVISIONS:
            if div_name not in per_div_html:
                continue  # division not present
            for r in range(1, max_round + 1):
                pair_url = _div_url(base, div_seg, f"pairings?round={r}")
                phtml = fetch(pair_url, force=force)
                scrape_state.increment_pairings_done()
                if not phtml:
                    continue
                ms = parse_pairings(phtml, round_number=r)
                if not ms:
                    continue
                inserted = _insert_rounds(tournament_id, ms, keyed, division=div_name)
                total_matches += inserted
            log.info("  [%s] inserted pairings up to round %d", div_name, max_round)
        log.info("Inserted %d total round-rows", total_matches)

        # Abort checkpoint 2 — after pairings, before decklist fetches.
        if scrape_state.is_abort_requested():
            log.warning(
                "scrape_tournament(%s): abort signal received after pairings — stopping early.",
                tournament_id,
            )
            _mark_status(tournament_id, "failed",
                         "Aborted by watchdog after pairings fetch")
            return False

        # ---------- Decklists ----------
        # Fetch decklists per-division and commit each division independently.
        # This ensures that if the process is killed or the watchdog fires
        # mid-way through a division, all previously completed divisions are
        # already durable on disk — partial progress > zero progress.
        #
        # Fetches run in parallel (DECKLIST_FETCH_WORKERS threads); each worker
        # sleeps its own REQUEST_DELAY_SECONDS after every successful fetch so
        # we don't increase per-connection pressure on the target server.
        # DB inserts happen serially on the main thread as futures complete.

        # Pre-count total decklists across all divisions so the progress
        # indicator can show "X / Y" from the start.
        _dl_grand_total = 0
        for _dname, _ in config.LABS_DIVISIONS:
            _dp = [p for p in all_players if p.get("division") == _dname]
            _limit = (
                config.MAX_DECKLISTS_MASTERS
                if _dname == "masters"
                else config.MAX_DECKLISTS_PER_DIVISION
            )
            _dl_grand_total += sum(1 for p in _dp[:_limit] if p.get("decklist_url"))
        scrape_state.begin_decklists(
            _dl_grand_total,
            tournament_name=meta.get("name"),
        )
        log.info(
            "  decklist phase: %d players have a decklist URL across all divisions",
            _dl_grand_total,
        )

        decklists_inserted = 0
        _dl_aborted = False
        for div_name, _ in config.LABS_DIVISIONS:
            if _dl_aborted:
                break
            div_players = [p for p in all_players if p.get("division") == div_name]
            div_players.sort(key=lambda p: p.get("final_standing") or 9999)
            _dl_limit = (
                config.MAX_DECKLISTS_MASTERS
                if div_name == "masters"
                else config.MAX_DECKLISTS_PER_DIVISION
            )

            # Build (pid, url) work list — resolve player IDs first (fast, in-memory).
            work_items: list[tuple[int, str]] = []
            for p in div_players[:_dl_limit]:
                if not p.get("decklist_url"):
                    continue
                pid = _resolve_player_id(
                    keyed, div_name,
                    p.get("external_player_id"), p["name"],
                )
                if pid:
                    work_items.append((pid, p["decklist_url"]))

            def _fetch_parse(item: tuple[int, str], _force: bool = force):
                pid, url = item
                html = fetch(url, force=_force)
                if not html:
                    return None
                cards = parse_decklist(html)
                return (pid, cards) if cards else None

            div_inserted = 0
            with db.db_cursor(commit=True) as deck_cur:
                with concurrent.futures.ThreadPoolExecutor(
                    max_workers=config.DECKLIST_FETCH_WORKERS,
                    thread_name_prefix=f"dl-{div_name}",
                ) as ex:
                    future_map = {ex.submit(_fetch_parse, item): item for item in work_items}
                    for fut in concurrent.futures.as_completed(future_map):
                        # Abort checkpoint 3 — inside decklist loop.
                        if scrape_state.is_abort_requested():
                            log.warning(
                                "scrape_tournament(%s): abort signal received "
                                "mid-decklist [%s] — committing %d/%d decklists "
                                "for this division (%d total so far).",
                                tournament_id, div_name, div_inserted,
                                len(work_items), decklists_inserted,
                            )
                            _dl_aborted = True
                            ex.shutdown(wait=False, cancel_futures=True)
                            break
                        result = fut.result()
                        if result:
                            pid, cards = result
                            _insert_decklist(pid, cards, cur=deck_cur)
                            div_inserted += 1
                            decklists_inserted += 1
                            scrape_state.increment_decklists_fetched()
            log.info(
                "  [%s] decklists committed: %d / %d players",
                div_name, div_inserted, len(div_players),
            )
        log.info("Stored %d decklists total across all divisions", decklists_inserted)

        # ---------- Day stats (NON-FATAL) ----------
        # Try to pull per-archetype day-1/day-2 stats from /decks.
        # If the page is missing or the payload is in an unexpected shape,
        # log and continue — the rest of the scrape is already committed.
        try:
            for div_name, div_seg in config.LABS_DIVISIONS:
                if div_name not in per_div_html:
                    continue
                decks_url = _div_url(base, div_seg, "decks")
                d_html = fetch(decks_url, force=force)
                if not d_html:
                    log.debug("  [%s] no /decks page — skipping day stats", div_name)
                    continue
                day_rows = _parse_decks_page(d_html)
                if day_rows:
                    db.upsert_archetype_day_stats(tournament_id, div_name, day_rows)
                    log.info("  [%s] stored %d day-stat rows", div_name, len(day_rows))
                else:
                    log.debug("  [%s] /decks page had no parseable day stats", div_name)
        except Exception as _day_err:  # noqa: BLE001
            log.warning(
                "Day-stats scrape failed for tournament %s (non-fatal): %s",
                tournament_id, _day_err,
            )

        _mark_status(tournament_id, "ok")
        log.info("=== Done scraping tournament %s ===", tournament_id)
        # Invalidate the in-memory archetype-label cache so the next analytics
        # call sees the freshly scraped archetypes instead of stale entries.
        from . import analytics as _analytics  # local import avoids circular dep
        _analytics.invalidate_analytics_cache()  # clears archetype labels + result cache
        set_codes.warn_unmapped(log)
        # validate_api_set_ids is intentionally NOT auto-run here.  It fires
        # 15+ sequential HTTP requests (10 s timeout each = up to 150 s) to
        # pokemontcg.io at exactly the moment the card-image warmup is also
        # hitting the same API.  The combination caused an OOM kill and the
        # 2h40m outage on 2026-05-15.  Trigger it manually via the admin API
        # endpoint POST /api/admin/run-set-id-check when you need a fresh report.
        # The _run_set_id_check kwarg is kept in the signature for backwards
        # compatibility but is no longer acted upon.
        if _warmup:
            _start_warmup_thread()
        return True

    except Exception as e:  # noqa: BLE001
        log.exception("Scrape failed for %s: %s", url, e)
        _mark_status(tournament_id, "failed", str(e))
        return False


def scrape_all(force: bool = False) -> dict:
    """Scrape every registered tournament."""
    results = {"ok": 0, "failed": 0, "rejected": 0}
    tournaments = db.list_tournaments()
    for t in tournaments:
        # Suppress per-tournament warm-up; a single warm-up fires after all
        # tournaments are done so it sees the complete refreshed dataset.
        ok = scrape_tournament(t["id"], force=force, _warmup=False, _run_set_id_check=False)
        if ok:
            results["ok"] += 1
        else:
            with db.db_cursor() as cur:
                cur.execute("SELECT scrape_status FROM tournaments WHERE id = ?", (t["id"],))
                row = cur.fetchone()
                status = row["scrape_status"] if row else "failed"
            if status == "rejected_pre_rotation":
                results["rejected"] += 1
            else:
                results["failed"] += 1
    log.info("Bulk scrape complete: %s", results)
    if results["ok"] > 0:
        _start_warmup_thread()
    set_codes.warn_unmapped(logger=log)
    # validate_api_set_ids intentionally NOT auto-run here — see the comment
    # in scrape_tournament() for the full rationale.
    return results


def scrape_pending() -> dict:
    """Scrape any tournaments that haven't been scraped yet or previously failed."""
    results = {"ok": 0, "failed": 0, "rejected": 0}
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT id FROM tournaments WHERE last_scraped_at IS NULL "
            "OR scrape_status IN ('pending', 'failed')"
        )
        ids = [r["id"] for r in cur.fetchall()]
    for tid in ids:
        # Suppress per-tournament warm-up; a single warm-up fires after all
        # pending tournaments are done so it sees the complete dataset.
        ok = scrape_tournament(tid, _warmup=False, _run_set_id_check=False)
        if ok:
            results["ok"] += 1
        else:
            with db.db_cursor() as cur:
                cur.execute("SELECT scrape_status FROM tournaments WHERE id = ?", (tid,))
                row = cur.fetchone()
                status = row["scrape_status"] if row else "failed"
            if status == "rejected_pre_rotation":
                results["rejected"] += 1
            else:
                results["failed"] += 1
    if results["ok"] > 0:
        _start_warmup_thread()
    return results


# ---------- backfill ----------
def scrape_day_stats_backfill() -> dict:
    """One-shot: scrape /decks pages for all successfully scraped tournaments
    that are missing day-stat rows.  Cache-first: if the HTML is already on
    disk we never hit the network.

    Safe to call repeatedly — uses upsert logic.
    Returns a summary dict for logging.
    """
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT id, url FROM tournaments WHERE scrape_status = 'ok' "
            "AND url LIKE '%limitlesstcg.com%'"
        )
        tournaments = [dict(r) for r in cur.fetchall()]

    filled = 0
    skipped = 0
    for t in tournaments:
        if not _is_labs_url(t["url"]):
            continue
        tid = t["id"]
        base = _normalize_base(t["url"])
        # Check if day stats already exist.
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT COUNT(*) AS n FROM archetype_day_stats WHERE tournament_id = ?",
                (tid,),
            )
            existing = cur.fetchone()["n"]
        if existing > 0:
            skipped += 1
            continue
        any_rows = False
        for div_name, div_seg in config.LABS_DIVISIONS:
            decks_url = _div_url(base, div_seg, "decks")
            # Try cache first; fall back to live network fetch for missing pages.
            d_html = fetch_cache_only(decks_url) or fetch(decks_url)
            if not d_html:
                continue
            try:
                rows = _parse_decks_page(d_html)
            except Exception as e:  # noqa: BLE001
                log.warning("Backfill parse failed for %s: %s", decks_url, e)
                continue
            if rows:
                db.upsert_archetype_day_stats(tid, div_name, rows)
                any_rows = True
        if any_rows:
            filled += 1
    log.info(
        "Day-stats backfill: filled=%d, already_had_data=%d", filled, skipped
    )
    return {"filled": filled, "already_had_data": skipped}


def backfill_player_countries() -> dict:
    """One-shot: re-parse cached standings HTML for tournaments scraped before
    the country column existed, and fill in player.country where it's NULL.

    Cheap because it never touches the network — `fetch()` only reads the
    on-disk cache when present and returns None otherwise.
    """
    from . import db

    updated = 0
    skipped = 0
    with db.db_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM players WHERE country IS NULL")
        missing = cur.fetchone()["n"]
        if missing == 0:
            return {"updated": 0, "skipped": 0, "missing": 0}
        cur.execute(
            "SELECT id, url FROM tournaments "
            "WHERE scrape_status = 'ok' AND url LIKE '%limitlesstcg.com%'"
        )
        tournaments = [dict(r) for r in cur.fetchall()]

    for t in tournaments:
        if not _is_labs_url(t["url"]):
            continue
        base = _normalize_base(t["url"])
        for div_seg, div_internal in (("", "masters"), ("SR", "seniors"), ("JR", "juniors")):
            std_url = _div_url(base, div_seg, "standings")
            html = fetch_cache_only(std_url)
            if not html:
                skipped += 1
                continue
            try:
                rows = parse_standings(html, div_internal)
            except Exception as e:  # pragma: no cover — defensive
                log.warning("Backfill parse failed for %s: %s", std_url, e)
                continue
            with db.db_cursor(commit=True) as cur:
                for r in rows:
                    country = r.get("country")
                    if not country:
                        continue
                    cur.execute(
                        "UPDATE players SET country = ? "
                        "WHERE tournament_id = ? AND division = ? "
                        "AND lower(name) = lower(?) AND country IS NULL",
                        (country, t["id"], div_internal, r["name"]),
                    )
                    updated += cur.rowcount
    log.info("Country backfill: updated=%d, skipped=%d (was missing %d)",
             updated, skipped, missing)
    return {"updated": updated, "skipped": skipped, "missing": missing}
