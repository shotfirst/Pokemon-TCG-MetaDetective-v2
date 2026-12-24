"""Scraper for Limitless Labs tournaments (labs.limitlesstcg.com).

The site is a Vue/Nuxt SPA that hydrates each page with JSON payloads
embedded inside `<script>` tags of the form:

    {"status":200,"statusText":"OK","headers":{},"body":"{\"ok\":true,\"message\":...}"}

We extract those islands directly instead of parsing the rendered HTML —
it's faster, less brittle, and gives us clean structured data including
deck IDs, placements, day-2 flags, and full decklists.

Per tournament, the core import fetches metadata, standings, and pairings from
Limitless's direct JSON API. Explicitly published card lists are fetched later
from their per-player HTML pages so standings and results are available first.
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
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable, Optional
from urllib.parse import urlencode, urljoin, urlparse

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


_CORE_REQUEST_FAILURE_RE = re.compile(
    r"(?:^Interrupted partial import — )?Core request failed: "
    r"(?P<endpoint>metadata|standings|pairings) "
    r"\((?P<division>Masters|Seniors|Juniors)"
    r"(?:, round (?P<round>[1-9][0-9]*))?\)$"
)


class CoreRequestFailure(RuntimeError):
    """Safe, operator-facing context for a failed core Limitless API request."""

    def __init__(
        self, endpoint: str, division: str, round_number: int | None = None
    ) -> None:
        self.endpoint = endpoint
        self.division = division.title()
        self.round_number = round_number
        context = self.division
        if round_number is not None:
            context += f", round {round_number}"
        super().__init__(f"Core request failed: {endpoint} ({context})")


def core_request_failure_detail(error_message: str | None) -> str | None:
    """Return only known-safe endpoint context from a persisted import error."""
    if not error_message:
        return None
    match = _CORE_REQUEST_FAILURE_RE.fullmatch(error_message)
    if not match:
        return None
    detail = f"{match.group('endpoint').title()} · {match.group('division')}"
    if match.group("round"):
        detail += f" · round {match.group('round')}"
    return detail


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


def _fetch_list(url: str, force: bool = False) -> tuple[Optional[str], list[dict]]:
    """A list page and its cards. A page saved before the list was published
    holds none, so an empty saved copy is asked for once more."""
    saved = not force and os.path.exists(_cache_path(url))
    html = fetch(url, force=force)
    cards = parse_decklist(html) if html else []
    if saved and not cards:
        html = fetch(url, force=True)
        cards = parse_decklist(html) if html else []
    return html, cards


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


def _decode_api_payload(body: str) -> Any:
    """Decode a Limitless JSON endpoint response and unwrap its message."""
    try:
        payload = json.loads(body)
    except (TypeError, ValueError) as exc:
        raise ValueError("Limitless API returned invalid JSON") from exc
    if isinstance(payload, dict) and "ok" in payload:
        if payload.get("ok") is not True:
            raise ValueError(str(payload.get("message") or "Limitless API request failed"))
        return payload.get("message")
    return payload


def fetch_api_json(url: str, force: bool = False) -> Optional[Any]:
    """Fetch and decode a direct Limitless JSON endpoint using the shared cache."""
    body = fetch(url, force=force)
    return _decode_api_payload(body) if body else None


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


def parse_tournament_info(info: dict, url: str) -> dict:
    """Normalize the direct tournament-info endpoint into stored event metadata."""
    city = (info.get("city") or "").strip()
    country = (info.get("country") or "").strip()
    event_type = (info.get("type") or "").strip().lower()
    type_labels = {
        "regional": "Regional Championship",
        "international": "International Championship",
        "worlds": "World Championship",
    }
    event_label = type_labels.get(event_type, str(info.get("type") or "").title())
    event_name = (info.get("name") or "").strip()
    if not event_name and (event_label or city):
        event_name = " ".join(part for part in (event_label, city) if part)
    date = parse_date(str(info.get("date") or ""))
    location = ", ".join(part for part in (city, country) if part)
    return {
        "url": url,
        "name": event_name or None,
        "date": date,
        "location": location or None,
        "format": str(info.get("type") or "").title() or None,
        "division": None,
        "players_count": info.get("players")
        if isinstance(info.get("players"), int) else None,
    }


def parse_api_standings(rows: Any, division_internal: str) -> list[dict]:
    """Normalize direct standings JSON while retaining the player's Limitless IDs."""
    if not isinstance(rows, list):
        return []
    out: list[dict] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        try:
            name = (row.get("name") or "").strip()
            if not name:
                continue
            tp_id = row.get("tp_id")
            player_id = row.get("player_id")
            decklist_url = (
                f"player/{tp_id}/decklist"
                if row.get("decklist") and tp_id is not None else None
            )
            country = (row.get("country") or "").strip().upper() or None
            out.append({
                "name": name,
                "division": division_internal,
                "deck_archetype": _archetype_from(
                    row.get("deck_id"), row.get("deck_name")
                ),
                "deck_slug": row.get("deck_id"),
                "final_standing": row.get("placement"),
                "record_wins": int(row.get("wins") or 0),
                "record_losses": int(row.get("losses") or 0),
                "record_ties": int(row.get("ties") or 0),
                "day2_flag": 1 if row.get("day2") else 0,
                "decklist_url": decklist_url,
                "profile_url": f"player/{tp_id}" if tp_id is not None else None,
                # Pairings' p1_id/p2_id values match this API player_id.  The
                # tournament-specific tp_id remains in profile/decklist URLs.
                "external_player_id": (
                    player_id if player_id is not None else tp_id
                ),
                "country": country,
            })
        except (TypeError, ValueError) as exc:
            log.warning("Skipping malformed API standings row: %s", exc)
    return out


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


def parse_api_pairings(rows: Any, round_number: int) -> list[dict]:
    """Normalize direct pairing JSON; API player IDs are distinct from round-side IDs."""
    if not isinstance(rows, list):
        return []
    out: list[dict] = []
    for match in rows:
        if not isinstance(match, dict):
            continue
        try:
            p1_name = (match.get("p1_name") or "").strip()
            p2_name = (match.get("p2_name") or "").strip()
            if not p1_name and not p2_name:
                continue
            p1_id = match.get("p1_id")
            p2_id = match.get("p2_id")
            if p1_id is None:
                p1_id = match.get("player1")
            if p2_id is None:
                p2_id = match.get("player2")
            winner = match.get("winner")
            winner_p1 = winner == match.get("player1") or winner == p1_id
            winner_p2 = winner == match.get("player2") or winner == p2_id
            if not match.get("completed"):
                result = None
            elif winner in (0, None):
                result = "tie"
            elif winner_p1:
                result = "win"
            elif winner_p2:
                result = "loss"
            else:
                result = None
            out.append({
                "round_number": round_number,
                "table_number": match.get("table"),
                "player1_name": p1_name or None,
                "player2_name": p2_name or None,
                "player1_external_id": p1_id,
                "player2_external_id": p2_id,
                "result": result,
            })
        except (TypeError, ValueError) as exc:
            log.warning("Skipping malformed API pairing row: %s", exc)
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


def _fetch_parse_pairings_round(
    base: str,
    division_segment: str,
    round_number: int,
    force: bool = False,
    tournament_id: Optional[int] = None,
) -> list[dict]:
    """Fetch and parse one direct-API pairing round in a worker thread."""
    limitless_id = tournament_id or _labs_tournament_id(base)
    if limitless_id is None:
        raise ValueError(f"Could not determine Limitless tournament id from {base}")
    division_code = _DIVISION_API_CODES.get(division_segment)
    if division_code is None:
        raise ValueError(f"Unknown Limitless division segment: {division_segment}")
    url = _limitless_data_url(
        "pairings",
        tournamentId=limitless_id,
        division=division_code,
        round=round_number,
    )
    division = next(
        (name for name, segment in config.LABS_DIVISIONS if segment == division_segment),
        division_segment,
    )
    try:
        rows = fetch_api_json(url, force=force)
        if rows is None:
            raise CoreRequestFailure("pairings", division, round_number)
        return parse_api_pairings(rows, round_number)
    except CoreRequestFailure:
        raise
    except Exception as exc:  # noqa: BLE001
        raise CoreRequestFailure("pairings", division, round_number) from exc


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
    return _settle_prints(cards)


DECK_SIZE = 60


def _list_total(cards: Iterable[dict]) -> int:
    return sum(c["quantity"] for c in cards)


def _settle_prints(cards: list[dict]) -> list[dict]:
    """One row per print, with repeated entries read the way that adds to 60.

    A player may run 2 copies from one set and 1 from another: both count. The
    page may also state one entry twice, and that must not count twice. The page
    does not say which of the two it means, so the size of a deck decides:
      1. prints apart, an exact repeat of a print counted once;
      2. prints apart, repeats of a print added up;
      3. one entry per card name, the larger (the rule before v4.1).
    When none of them gives 60, prints stay apart unless that makes the list
    larger than a deck, so a list the source publishes short stays short.
    """
    apart: dict[tuple, dict] = {}
    summed: dict[tuple, dict] = {}
    by_name: dict[tuple, dict] = {}
    spelling: dict[tuple, str] = {}
    for c in cards:
        name = (c["card_name"].lower(), c["card_type"])
        # Every reader adds a card's prints up by its exact name.
        c = {**c, "card_name": spelling.setdefault(name, c["card_name"])}
        key = name + (c.get("set_code"), c.get("card_number"))
        if key in summed:
            summed[key]["quantity"] += c["quantity"]
        else:
            summed[key] = dict(c)
        if key not in apart or c["quantity"] > apart[key]["quantity"]:
            apart[key] = c
        if name not in by_name or c["quantity"] > by_name[name]["quantity"]:
            by_name[name] = c
    readings = [list(r.values()) for r in (apart, summed, by_name)]
    for reading in readings:
        if _list_total(reading) == DECK_SIZE:
            return reading
    return readings[0] if _list_total(readings[0]) <= DECK_SIZE else readings[2]


# ---------- DB helpers ----------
def _save_tournament_meta(tournament_id: int, meta: dict) -> None:
    season_group, is_meta_current = db.tournament_meta_scope(
        meta.get("date"), meta.get("url")
    )
    with db.db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE tournaments SET name = COALESCE(?, name), date = COALESCE(?, date), "
            "location = COALESCE(?, location), format = COALESCE(?, format), "
            "division = COALESCE(?, division), season_group = ?, "
            "is_meta_current = ? WHERE id = ?",
            (meta.get("name"), meta.get("date"), meta.get("location"),
             meta.get("format"), meta.get("division"), season_group,
             is_meta_current, tournament_id),
        )


def _mark_status(tournament_id: int, status: str, error: Optional[str] = None) -> None:
    from .import_stops import STOP_MESSAGES

    # Cooperative abort checkpoints can report a generic failure after the
    # watchdog has already saved its precise cause. Keep that cause until a
    # new attempt begins (in_progress). Publishing core results is not full
    # completion: 'ok' can still have interrupted decklist enrichment.
    with db.db_cursor(commit=True) as cur:
        cur.execute(
            "UPDATE tournaments SET scrape_status = ?, last_scraped_at = ?, "
            "error_message = CASE WHEN ? IN ('failed', 'ok') AND error_message IN (?, ?, ?) "
            "THEN error_message ELSE ? END WHERE id = ?",
            (status, datetime.utcnow().isoformat(timespec="seconds"), status,
             STOP_MESSAGES["stalled"], STOP_MESSAGES["runtime_budget"],
             STOP_MESSAGES["process_restart"],
             error, tournament_id),
        )


def _clear_existing_data(tournament_id: int) -> None:
    with db.db_cursor(commit=True) as cur:
        cur.execute(
            "DELETE FROM pairing_round_progress WHERE tournament_id = ?",
            (tournament_id,),
        )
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
                "decklist_url, profile_url, country, external_player_id) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
                (
                    tournament_id, p["name"], p.get("division"),
                    p.get("deck_archetype", "Unknown"),
                    p.get("final_standing"), p.get("record_wins", 0),
                    p.get("record_losses", 0), p.get("record_ties", 0),
                    p.get("day2_flag", 0),
                    p.get("decklist_url"), p.get("profile_url"),
                    p.get("country"),
                    (
                        str(p["external_player_id"])
                        if p.get("external_player_id") is not None else None
                    ),
                ),
            )
            pid = cur.lastrowid
            # PostgreSQL gets lastrowid via RETURNING; drain the returned row
            # as SQLite requires before the surrounding transaction commits.
            cur.fetchone()
            if not pid:
                continue
            div = p.get("division") or ""
            ext = p.get("external_player_id")
            if ext is not None:
                keyed[(div, "id", str(ext))] = pid
                keyed[(div, "id", ext)] = pid
            keyed[(div, "name", p["name"].lower())] = pid
            # Names also keyed division-agnostic as a fallback for cross-division lookup.
            keyed[("", "name", p["name"].lower())] = pid
    return keyed


def _load_saved_players(tournament_id: int) -> tuple[list[dict], dict[tuple, int]]:
    """Load the committed standings snapshot used by an interrupted import."""
    with db.db_cursor() as cur:
        cur.execute(
            """
            SELECT id, name, division, deck_archetype, final_standing,
                   record_wins, record_losses, record_ties, day2_flag,
                   decklist_url, profile_url, country, external_player_id
            FROM players
            WHERE tournament_id = ?
            ORDER BY division, final_standing, id
            """,
            (tournament_id,),
        )
        rows = [dict(row) for row in cur.fetchall()]
    keyed: dict[tuple, int] = {}
    players_by_division_and_name: dict[tuple[str, str], list[dict]] = {}
    players_by_name: dict[str, list[dict]] = {}
    for player in rows:
        division = player.get("division") or ""
        name = (player.get("name") or "").lower()
        external_id = player.get("external_player_id")
        if external_id is None and player.get("profile_url"):
            match = re.search(
                r"/player/([^/?#]+)",
                urlparse(str(player["profile_url"])).path,
            )
            if match:
                external_id = match.group(1)
                player["external_player_id"] = external_id
        if external_id is not None:
            keyed[(division, "id", str(external_id))] = player["id"]
        players_by_division_and_name.setdefault((division, name), []).append(player)
        players_by_name.setdefault(name, []).append(player)
    # Name fallback is safe only when it identifies exactly one saved player.
    # Duplicate names must be resolved through their persisted external IDs.
    for (division, name), candidates in players_by_division_and_name.items():
        if len(candidates) == 1:
            keyed[(division, "name", name)] = candidates[0]["id"]
    for name, candidates in players_by_name.items():
        if len(candidates) == 1:
            keyed[("", "name", name)] = candidates[0]["id"]
    return rows, keyed


def _resolve_player_id(
    keyed: dict[tuple, int],
    division: str,
    external_id: Optional[int],
    name: Optional[str],
) -> Optional[int]:
    if external_id is not None:
        for div_try in (division, ""):
            for id_key in (external_id, str(external_id)):
                pid = keyed.get((div_try, "id", id_key))
                if pid:
                    return pid
    if name:
        ln = name.lower()
        for div_try in (division, ""):
            pid = keyed.get((div_try, "name", ln))
            if pid:
                return pid
    return None


def _decklist_work_items(
    players: list[dict],
    keyed: dict[tuple, int],
    division: str,
) -> list[tuple[int, str]]:
    """Return placement-capped, URL-bearing player IDs for one division."""
    div_players = [p for p in players if p.get("division") == division]
    div_players.sort(key=lambda p: p.get("final_standing") or 9999)
    limit = (
        config.MAX_DECKLISTS_MASTERS
        if division == "masters"
        else config.MAX_DECKLISTS_PER_DIVISION
    )
    items: list[tuple[int, str]] = []
    for player in div_players[:limit]:
        if not player.get("decklist_url") and not player.get("profile_url"):
            continue
        pid = player.get("id") or _resolve_player_id(
            keyed, division, player.get("external_player_id"), player.get("name")
        )
        if not pid:
            continue
        url = player.get("decklist_url") or urljoin(
            player.get("profile_url", "") + "/", "decklist"
        )
        items.append((pid, url))
    return items


def _job_owner(prefix: str) -> str:
    return f"{prefix}:{os.getpid()}:{threading.get_ident()}:{uuid.uuid4().hex}"


def _insert_rounds(
    tournament_id: int,
    matches: list[dict],
    keyed: dict[tuple, int],
    division: str,
    round_number: Optional[int] = None,
) -> int:
    if not matches and round_number is None:
        return 0
    round_rows = []
    for match in matches:
        p1 = _resolve_player_id(
            keyed, division,
            match.get("player1_external_id"), match.get("player1_name"),
        )
        p2 = _resolve_player_id(
            keyed, division,
            match.get("player2_external_id"), match.get("player2_name"),
        )
        round_rows.append(
            (
                tournament_id, match.get("round_number"), p1, p2,
                match.get("player1_name"), match.get("player2_name"),
                match.get("result"), match.get("table_number"),
            )
        )
    if round_number is not None:
        return db.save_pairing_round(
            tournament_id, division, round_number, round_rows
        )
    with db.db_cursor(commit=True) as cur:
        # No DELETE here: the standings reset clears rounds once at the start
        # of a fresh import. Division siblings share round numbers.
        for round_row in round_rows:
            cur.execute(
                "INSERT INTO rounds (tournament_id, round_number, player1_id, player2_id, "
                "player1_name, player2_name, result, table_number) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                round_row,
            )
    return len(round_rows)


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


def _mark_partial_decklist_scrape_failed(
    tournament_id: int,
    division: str,
    inserted: int,
    total: int,
) -> None:
    """Keep core results ready when decklist enrichment is interrupted."""
    reason = (
        f"Aborted by watchdog during {division} decklist fetch "
        f"({inserted}/{total} committed)"
    )
    log.warning("scrape_tournament(%s): %s", tournament_id, reason)
    # Core standings and pairings were already published.  Keep them queryable;
    # the durable per-player queue and coverage endpoint own enrichment status.
    _mark_status(tournament_id, "ok")


@scrape_state.fence_import_writes
def backfill_set_codes(
    max_players: int = 250,
    active_only: bool = False,
    card_type: Optional[str] = None,
) -> dict:
    """Re-parse cached decklist HTML to populate set_code/card_number on existing rows.

    Only processes a bounded number of players with incomplete identity. A
    scraped card is trusted only when it supplies both fields; partial source
    data is left untouched so the renderer can never construct a guessed URL.
    A persisted player-id cursor advances past unavailable or malformed cached
    decklists, so one bad early record cannot starve later recoverable cards.
    Returns a summary dict for logging/QA.
    """
    max_players = max(1, min(int(max_players), 1000))
    scope_name = "active_pokemon" if active_only and card_type == "Pokemon" else (
        "active" if active_only else "all"
    )
    cursor_key = f"card_identity_backfill_cursor:{scope_name}"
    try:
        cursor = max(0, int(db.get_setting(cursor_key, "0") or 0))
    except (TypeError, ValueError):
        cursor = 0
    joins = ""
    predicates = [
        "p.decklist_url IS NOT NULL",
        "("
        "d.set_code IS NULL OR TRIM(d.set_code) = '' "
        "OR d.card_number IS NULL OR TRIM(d.card_number) = ''"
        ")",
        "p.id > ?",
    ]
    query_args: list[object] = [cursor]
    if active_only:
        joins = (
            "JOIN tournaments t ON p.tournament_id = t.id "
        )
        predicates.extend([
            "t.is_active = 1",
            "t.scrape_status IN ('ok', 'success')",
        ])
    if card_type:
        predicates.append("d.card_type = ?")
        query_args.append(card_type)
    query_args.append(max_players)
    with db.db_cursor() as cur:
        cur.execute(
            f"""SELECT DISTINCT p.id AS player_id, p.decklist_url
               FROM players p
               JOIN decklists d ON d.player_id = p.id
               {joins}
               WHERE {" AND ".join(predicates)}
               ORDER BY p.id
               LIMIT ?""",
            query_args,
        )
        rows = cur.fetchall()

    # Reaching the end starts a fresh bounded pass on the next invocation.
    # Do not reset before processing an empty result, otherwise a single run
    # could select the same failed prefix twice.
    if not rows:
        db.set_setting(cursor_key, "0")
        result = {
            "players_considered": 0,
            "players_processed": 0,
            "cards_updated": 0,
            "cards_considered": 0,
            "cards_missing_set": 0,
            "cards_missing_number": 0,
            "cards_still_missing_identity": 0,
            "cards_still_missing_set": 0,
            "players_no_cache": 0,
            "parse_failures": 0,
            "max_players": max_players,
            "cursor": cursor,
            "next_cursor": 0,
            "scope": scope_name,
        }
        log.info("backfill_set_codes: %s", result)
        return result

    updated_players = 0
    updated_cards = 0
    missing_cache = 0
    parse_failures = 0
    cards_considered = 0
    cards_missing_set = 0
    cards_missing_number = 0
    cards_still_missing_identity = 0

    for row in rows:
        pid = row["player_id"]
        url = row["decklist_url"]
        html = fetch_cache_only(url)
        if not html:
            missing_cache += 1
            continue
        cards = parse_decklist(html)
        if not cards:
            parse_failures += 1
            continue
        # Build lookup only from complete scraped identities. Never use a
        # name-only or partial source record to fill a deterministic route.
        lookup = {}
        for c in cards:
            set_code = (c.get("set_code") or "").strip()
            card_number = (c.get("card_number") or "").strip()
            if not set_code or not card_number:
                continue
            key = (c["card_name"].lower(), (c.get("card_type") or "").lower())
            # A card in several prints: the row without a print is the larger one.
            copies = c.get("quantity") or 0
            if key not in lookup or copies > lookup[key][2]:
                lookup[key] = (set_code, card_number, copies)

        with db.db_cursor(commit=True) as cur:
            cur.execute(
                "SELECT id, card_name, card_type, set_code, card_number "
                "FROM decklists WHERE player_id = ?"
                + (" AND card_type = ?" if card_type else ""),
                (pid, card_type) if card_type else (pid,),
            )
            dl_rows = cur.fetchall()
            for dr in dl_rows:
                existing_set = (dr["set_code"] or "").strip()
                existing_number = (dr["card_number"] or "").strip()
                if existing_set and existing_number:
                    continue
                cards_considered += 1
                if not existing_set:
                    cards_missing_set += 1
                if not existing_number:
                    cards_missing_number += 1
                key = (dr["card_name"].lower(), (dr["card_type"] or "").lower())
                identity = lookup.get(key)
                if identity:
                    sc, cn = identity[:2]
                    cur.execute(
                        "UPDATE decklists SET set_code = ?, card_number = ? WHERE id = ?",
                        (sc, cn, dr["id"])
                    )
                    updated_cards += 1
                else:
                    cards_still_missing_identity += 1
        updated_players += 1

    next_cursor = rows[-1]["player_id"]
    db.set_setting(cursor_key, str(next_cursor))
    result = {
        "players_considered": len(rows),
        "players_processed": updated_players,
        "cards_updated": updated_cards,
        "cards_considered": cards_considered,
        "cards_missing_set": cards_missing_set,
        "cards_missing_number": cards_missing_number,
        "cards_still_missing_identity": cards_still_missing_identity,
        # Kept for callers that consumed the original QA field.
        "cards_still_missing_set": cards_still_missing_identity,
        "players_no_cache": missing_cache,
        "parse_failures": parse_failures,
        "max_players": max_players,
        "cursor": cursor,
        "next_cursor": next_cursor,
        "scope": scope_name,
    }
    log.info("backfill_set_codes: %s", result)
    return result


def repair_card_images(
    max_cards: int = 250,
    target_sets: Optional[set[str]] = None,
) -> dict:
    """Retry a bounded set of active-corpus card image lookups.

    Negative cache rows are cleared first so earlier failed lookups do not
    suppress the repair. Network work is explicitly bounded and only uses
    cards present in active tournament decklists.
    """
    from . import card_image

    max_cards = max(1, min(int(max_cards), 1000))
    identity_repair = backfill_set_codes(
        max_players=max_cards,
        active_only=True,
        card_type="Pokemon",
    )
    cleared_negative = db.clear_negative_card_image_cache()
    identity_stats = db.get_card_identity_gap_stats(active_only=True)
    set_filter = ""
    args: list = []
    if target_sets:
        normalized = sorted({s.upper() for s in target_sets})
        placeholders = ",".join("?" * len(normalized))
        set_filter = f" AND d.set_code IN ({placeholders}) "
        args.extend(normalized)
    args.append(max_cards)
    with db.db_cursor() as cur:
        cur.execute(
            f"""
            SELECT DISTINCT d.card_name, d.set_code, d.card_number
            FROM decklists d
            JOIN players p ON d.player_id = p.id
            JOIN tournaments t ON p.tournament_id = t.id
            LEFT JOIN card_image_cache c
              ON c.cache_key = d.card_name || '|' || d.set_code || '|' || d.card_number
            WHERE t.is_active = 1
              AND t.scrape_status IN ('ok', 'success')
              AND d.card_type = 'Pokemon'
              AND d.card_name IS NOT NULL
              AND d.set_code IS NOT NULL
              AND TRIM(d.set_code) != ''
              AND d.card_number IS NOT NULL
              AND TRIM(d.card_number) != ''
              AND (c.cache_key IS NULL OR c.image_url IS NULL)
              {set_filter}
            ORDER BY d.set_code, d.card_number, d.card_name
            LIMIT ?
            """,
            args,
        )
        rows = [dict(r) for r in cur.fetchall()]

    hints = [
        {
            "card_name": r["card_name"],
            "card_set": r["set_code"],
            "card_number": r["card_number"],
        }
        for r in rows
    ]
    urls = card_image.resolve_hints_parallel(
        hints, max_workers=6, cache_only=False
    )
    resolved = sum(1 for url in urls if url)
    result = {
        "requested": len(hints),
        "resolved": resolved,
        "unresolved": len(hints) - resolved,
        "image_failures": len(hints) - resolved,
        "identity_missing": identity_stats["missing_identity"],
        "missing_set": identity_stats["missing_set"],
        "missing_number": identity_stats["missing_number"],
        "exact_identity": identity_stats["exact_identity"],
        "identity_repair": identity_repair,
        "cleared_negative_cache": cleared_negative,
        "target_sets": sorted(target_sets) if target_sets else None,
    }
    log.info("repair_card_images: %s", result)
    return result


_backfill_decklists_lock = threading.Lock()   # only one backfill runs at a time

# ---------------------------------------------------------------------------
# Backfill watchdog state — mirrors the scrape_state.py pattern so a stuck
# backfill (hung HTTP fetch, dead worker thread) can be detected and
# force-released instead of silently starving every future retry forever.
#
# Every begin() bumps `generation`. Progress touches, end(), and the lock
# release in each caller's `finally` block are all scoped to the generation
# they were handed when they began. If a watchdog force-releases a stuck run
# and a new run starts, the stale run's generation no longer matches, so its
# eventual (late) cleanup becomes a no-op instead of clearing the new run's
# state or releasing the new run's lock out from under it.
# ---------------------------------------------------------------------------
_backfill_state_lock = threading.Lock()
_backfill_state: dict[str, object] = {
    "running": False,
    "generation": 0,
    "tournament_id": None,
    "owner": None,
    "started_at": None,       # when the lock was acquired
    "last_progress_at": None, # last time a player was completed/failed
}


def _backfill_begin(tournament_id: int | None, owner: str) -> int:
    """Start tracking a new backfill run. Returns its generation token —
    callers must pass this to `_backfill_touch_progress`/`_backfill_end` so
    a stale run can never mutate a successor's state."""
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with _backfill_state_lock:
        generation = int(_backfill_state["generation"]) + 1
        _backfill_state["running"] = True
        _backfill_state["generation"] = generation
        _backfill_state["tournament_id"] = tournament_id
        _backfill_state["owner"] = owner
        _backfill_state["started_at"] = now
        _backfill_state["last_progress_at"] = now
        return generation


def _backfill_touch_progress(generation: int) -> None:
    """Record that a player was just completed or failed. Called from the
    worker loop so 'no committed progress' can be measured precisely,
    independent of how long the whole pass has been running. A no-op if
    `generation` no longer owns the state (its run was force-released)."""
    with _backfill_state_lock:
        if _backfill_state["running"] and _backfill_state["generation"] == generation:
            _backfill_state["last_progress_at"] = (
                datetime.now(timezone.utc).isoformat(timespec="seconds")
            )


@contextmanager
def _backfill_write_fence(generation: int, owner: str):
    """Keep watchdog replacement out until this run's writes have committed.

    The process fence also locks the durable owner in every write transaction;
    the local state lock alone cannot exclude a different process.
    """
    with _backfill_state_lock:
        if (not _backfill_state["running"]
                or _backfill_state["generation"] != generation
                or _backfill_state["owner"] != owner):
            raise db.ImportWriteCancelled("Backfill run was stopped or replaced")
        with db.import_write_fence(owner, threading.Event()):
            yield


def _finish_backfill_player(
    generation: int, owner: str, player_id: int, token: str,
    *, cards: list[dict] | None = None, error: str | None = None,
) -> None:
    """Fence card rows and their completion/failure marker in one transaction."""
    with _backfill_write_fence(generation, owner):
        with db.db_cursor(commit=True) as cur:
            db.lock_decklist_import(cur, player_id, token)
            if error is not None:
                changed = db.fail_decklist_import(player_id, token, error, cur=cur)
            else:
                if cards is not None:
                    _insert_decklist(player_id, cards, cur=cur)
                changed = db.complete_decklist_import(player_id, token, cur=cur)
            if not changed:
                raise db.ImportWriteCancelled("Backfill player lease changed before commit")


def _backfill_end(generation: int) -> bool:
    """Clear backfill state if `generation` still owns it. Returns True if
    this call actually cleared the state (so the caller may also release the
    lock); returns False when a watchdog already force-released this
    generation and a successor may now own the lock and state instead — in
    that case the caller must NOT touch either."""
    with _backfill_state_lock:
        if _backfill_state["generation"] != generation:
            return False
        _backfill_state["running"] = False
        _backfill_state["tournament_id"] = None
        _backfill_state["owner"] = None
        _backfill_state["started_at"] = None
        _backfill_state["last_progress_at"] = None
        return True


def _backfill_stall_seconds() -> Optional[float]:
    """Seconds since the last committed progress, or None if not running."""
    with _backfill_state_lock:
        if not _backfill_state["running"]:
            return None
        last = _backfill_state.get("last_progress_at") or _backfill_state.get("started_at")
    try:
        ts = datetime.fromisoformat(str(last).rstrip("Z")).replace(tzinfo=timezone.utc)
        return (datetime.now(timezone.utc) - ts).total_seconds()
    except Exception:
        return None


def backfill_status() -> dict:
    """Read-only backfill lock status for the admin endpoints: 'idle' (lock
    free), 'running' (actively making progress), or 'stuck' (held past
    config.BACKFILL_STUCK_SECONDS with no committed progress)."""
    with _backfill_state_lock:
        state = dict(_backfill_state)
    if not state["running"]:
        return {"state": "idle"}
    stall = _backfill_stall_seconds()
    stuck = stall is not None and stall > config.BACKFILL_STUCK_SECONDS
    return {
        "state": "stuck" if stuck else "running",
        "tournament_id": state.get("tournament_id"),
        "owner": state.get("owner"),
        "started_at": state.get("started_at"),
        "last_progress_at": state.get("last_progress_at"),
        "stall_seconds": round(stall, 1) if stall is not None else None,
    }


def _force_release_stuck_backfill() -> bool:
    """If the backfill lock is held past the stuck threshold with no
    committed progress, force-release it and log a clear, visible failure
    so the next caller (scheduler, admin endpoint, startup) can actually
    retry instead of silently returning skipped=True forever.

    Fences the clear behind a re-check of `generation` while holding
    `_backfill_state_lock`, so this can never race a legitimate run that
    just posted progress or a concurrent watchdog tick.
    """
    stall = _backfill_stall_seconds()
    if stall is None or stall <= config.BACKFILL_STUCK_SECONDS:
        return False
    with _backfill_state_lock:
        if not _backfill_state["running"]:
            return False
        # Re-check under the lock: another thread may have already cleared
        # or renewed this run between the unlocked stall check above and now.
        last = _backfill_state.get("last_progress_at") or _backfill_state.get("started_at")
        try:
            ts = datetime.fromisoformat(str(last).rstrip("Z")).replace(tzinfo=timezone.utc)
            fresh_stall = (datetime.now(timezone.utc) - ts).total_seconds()
        except Exception:
            fresh_stall = None
        if fresh_stall is None or fresh_stall <= config.BACKFILL_STUCK_SECONDS:
            return False
        owner = _backfill_state.get("owner")
        tournament_id = _backfill_state.get("tournament_id")
        _backfill_state["running"] = False
        _backfill_state["tournament_id"] = None
        _backfill_state["owner"] = None
        _backfill_state["started_at"] = None
        _backfill_state["last_progress_at"] = None
    log.error(
        "backfill_missing_decklists: STUCK — lock held %.0f s with no "
        "committed progress (threshold=%.0f s, tournament=%s, owner=%s). "
        "Force-releasing the lock so future retries are not blocked.",
        fresh_stall, config.BACKFILL_STUCK_SECONDS, tournament_id or "all", owner,
    )
    try:
        if owner:
            db.release_process_lease("scrape-runner", str(owner))
    except Exception:
        log.exception("Failed to release the stale backfill process lease")
    try:
        if _backfill_decklists_lock.locked():
            _backfill_decklists_lock.release()
    except RuntimeError:
        pass
    return True


def check_stale_backfill() -> None:
    """Watchdog entry point: force-release the backfill lock if it has made
    no committed progress past config.BACKFILL_STUCK_SECONDS. Called from the
    scheduler's periodic watchdog (mirrors scheduler._check_stale_scrape) so a
    stuck backfill is caught even between recovery-pass invocations, not only
    when the next caller happens to retry."""
    try:
        _force_release_stuck_backfill()
    except Exception:
        log.exception("Backfill watchdog check failed (non-fatal)")


def _legacy_backfill_missing_decklists(tournament_id: int | None = None) -> dict:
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

    If ``tournament_id`` is provided, only that tournament is processed.

    Single-flight: if a backfill is already running this call returns
    immediately so startup thread + API trigger never race.
    Safe to call repeatedly — per-player re-check skips already-done rows.
    """
    if not _backfill_decklists_lock.acquire(blocking=False):
        log.info("backfill_missing_decklists: already running — skipping duplicate call")
        return {"skipped": True}
    owner = _job_owner("backfill")
    lease_acquired = db.acquire_process_lease(
        "scrape-runner", owner, config.SCRAPE_PROCESS_LEASE_SECONDS
    )
    if not lease_acquired:
        _backfill_decklists_lock.release()
        log.info("backfill_missing_decklists: another process owns the recovery lease")
        return {"skipped": True, "reason": "lease_held"}
    try:
        db.reset_claimed_decklist_jobs()
        masters_limit = config.MAX_DECKLISTS_MASTERS
        default_limit = config.MAX_DECKLISTS_PER_DIVISION
        tournament_filter = ""
        query_params: list[object] = []
        if tournament_id is not None:
            tournament_filter = "AND p.tournament_id = ?"
            query_params.append(tournament_id)
        query_params.extend((masters_limit, default_limit))

        with db.db_cursor() as cur:
            cur.execute(
                f"""
                SELECT p.id, p.tournament_id,
                       COALESCE(p.decklist_url, p.profile_url || '/decklist') AS effective_url,
                       p.division, p.final_standing
                FROM players p
                WHERE (p.decklist_url IS NOT NULL OR p.profile_url IS NOT NULL)
                  {tournament_filter}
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
                tuple(query_params),
            )
            rows = cur.fetchall()

        rows_by_tournament: dict[int, list[int]] = {}
        for row in rows:
            rows_by_tournament.setdefault(int(row["tournament_id"]), []).append(row["id"])
        for tid, player_ids in rows_by_tournament.items():
            db.initialize_decklist_jobs(tid, player_ids)
            db.requeue_retryable_decklist_jobs(tid)
        claimed_rows = db.claim_decklist_jobs(
            tournament_id=tournament_id,
            owner=owner,
            limit=len(rows),
            lease_seconds=config.DECKLIST_JOB_LEASE_SECONDS,
        )

        log.info(
            "backfill_missing_decklists: %d players to process "
            "(tournament=%s, masters≤%d, others≤%d)",
            len(claimed_rows), tournament_id or "all", masters_limit, default_limit,
        )

        fetched = 0
        inserted = 0
        skipped_no_html = 0
        skipped_parse_fail = 0
        skipped_already_done = 0
        skipped_worker_error = 0
        skipped_insert_error = 0
        skipped_claimed = len(rows) - len(claimed_rows)
        processed = 0

        # Parallel fetch+parse; inserts serialised on this thread.
        def _backfill_worker(row):
            pid = row["player_id"]
            url = row["effective_url"]
            try:
                # Re-check: initial query snapshot may be stale.
                with db.db_cursor() as chk:
                    chk.execute(
                        "SELECT 1 FROM decklists WHERE player_id = ? LIMIT 1", (pid,)
                    )
                    if chk.fetchone():
                        return pid, None, "already_done"
                html, cards = _fetch_list(url)
                if not html:
                    return pid, None, "no_html"
                if not cards:
                    return pid, None, "parse_fail"
                return pid, cards, "ok"
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "backfill_missing_decklists: worker failed for player %s: %s",
                    pid, exc,
                )
                return pid, None, "worker_error"

        with concurrent.futures.ThreadPoolExecutor(
            max_workers=config.DECKLIST_FETCH_WORKERS,
            thread_name_prefix="backfill-dl",
        ) as ex:
            future_map = {
                ex.submit(_backfill_worker, row): row for row in claimed_rows
            }
            for fut in concurrent.futures.as_completed(future_map):
                processed += 1
                if processed % 50 == 0:
                    db.renew_process_lease(
                        "scrape-runner",
                        owner,
                        config.SCRAPE_PROCESS_LEASE_SECONDS,
                    )
                try:
                    pid, cards, status = fut.result()
                except Exception as exc:  # noqa: BLE001
                    row = future_map[fut]
                    skipped_worker_error += 1
                    db.release_decklist_job(
                        row["player_id"], owner, f"worker_error: {exc}"
                    )
                    log.exception(
                        "backfill_missing_decklists: unhandled worker failure "
                        "for player %s: %s",
                        row["player_id"], exc,
                    )
                    continue
                if status == "already_done":
                    skipped_already_done += 1
                    db.complete_decklist_job(pid, owner)
                elif status == "no_html":
                    db.release_decklist_job(pid, owner, "no_html")
                    skipped_no_html += 1
                elif status == "parse_fail":
                    db.release_decklist_job(pid, owner, "parse_fail")
                    fetched += 1
                    skipped_parse_fail += 1
                elif status == "worker_error":
                    db.release_decklist_job(pid, owner, "worker_error")
                    skipped_worker_error += 1
                else:  # "ok"
                    fetched += 1
                    # Commit each player individually — progress visible immediately
                    # and a restart doesn't discard all prior work.
                    if not db.decklist_job_owned(pid, owner):
                        skipped_claimed += 1
                        log.warning(
                            "backfill_missing_decklists: lease expired for player %s",
                            pid,
                        )
                        continue
                    try:
                        with db.import_write_fence(owner, threading.Event()):
                            with db.db_cursor(commit=True) as cur:
                                db.lock_decklist_job(cur, pid, owner)
                                _insert_decklist(pid, cards, cur=cur)
                                if not db.complete_decklist_job(pid, owner, cur=cur):
                                    raise db.ImportWriteCancelled("Decklist job replaced")
                    except db.ImportWriteCancelled:
                        skipped_claimed += 1
                        continue
                    except Exception as exc:  # noqa: BLE001
                        skipped_insert_error += 1
                        log.exception(
                            "backfill_missing_decklists: insert failed "
                            "for player %s: %s",
                            pid, exc,
                        )
                        db.release_decklist_job(pid, owner, f"insert_error: {exc}")
                        continue
                    inserted += 1
                    if inserted % 20 == 0:
                        log.info(
                            "backfill_missing_decklists: %d/%d inserted so far",
                            inserted, len(rows),
                        )

        result = {
            "tournament_id": tournament_id,
            "candidates": len(rows),
            "fetched": fetched,
            "inserted": inserted,
            "skipped_claimed": skipped_claimed,
            "skipped_already_done": skipped_already_done,
            "skipped_no_html": skipped_no_html,
            "skipped_parse_fail": skipped_parse_fail,
            "skipped_worker_error": skipped_worker_error,
            "skipped_insert_error": skipped_insert_error,
        }
        log.info("backfill_missing_decklists complete: %s", result)
        return result
    finally:
        db.release_process_lease("scrape-runner", owner)
        _backfill_decklists_lock.release()


def backfill_missing_decklists(tournament_id: int | None = None) -> dict:
    """Recover URL-bearing decklists with durable per-player leases."""
    from . import backup as _backup_mod
    if _backup_mod.skip_if_verifying():
        return {"skipped": True, "reason": "verify_running"}
    if not _backfill_decklists_lock.acquire(blocking=False):
        if _force_release_stuck_backfill() and _backfill_decklists_lock.acquire(blocking=False):
            log.warning(
                "backfill_missing_decklists: recovered a stuck lock — proceeding"
            )
        else:
            log.info("backfill_missing_decklists: already running — skipping duplicate call")
            return {"skipped": True, "status": backfill_status()}
    owner = _job_owner("backfill")
    generation = _backfill_begin(tournament_id, owner)
    lease_acquired = False
    try:
        lease_acquired = db.acquire_process_lease(
            "scrape-runner", owner, config.SCRAPE_PROCESS_LEASE_SECONDS
        )
        if not lease_acquired:
            return {"skipped": True, "reason": "lease_held"}
        masters_limit = config.MAX_DECKLISTS_MASTERS
        default_limit = config.MAX_DECKLISTS_PER_DIVISION
        filter_sql = ""
        params: list[object] = []
        if tournament_id is not None:
            filter_sql = "AND p.tournament_id = ?"
            params.append(tournament_id)
        params.extend((masters_limit, default_limit))
        with db.db_cursor() as cur:
            cur.execute(
                f"""
                SELECT p.id, p.tournament_id,
                       COALESCE(p.decklist_url, p.profile_url || '/decklist') AS effective_url,
                       p.division, p.final_standing
                FROM players p
                WHERE (p.decklist_url IS NOT NULL OR p.profile_url IS NOT NULL)
                  {filter_sql}
                  AND (
                      (p.division = 'masters' AND
                       (p.final_standing IS NULL OR p.final_standing <= ?))
                      OR (p.division != 'masters' AND
                       (p.final_standing IS NULL OR p.final_standing <= ?))
                  )
                ORDER BY p.division, p.final_standing
                """,
                tuple(params),
            )
            rows = [dict(row) for row in cur.fetchall()]

        by_id = {row["id"]: row for row in rows}
        tids = ([tournament_id] if tournament_id is not None
                else sorted({row["tournament_id"] for row in rows}))
        for tid in tids:
            ids = [row["id"] for row in rows if row["tournament_id"] == tid]
            with _backfill_write_fence(generation, owner):
                db.prepare_decklist_imports(tid, ids)
                db.requeue_expired_decklist_imports(
                    tid, max_retries=config.DECKLIST_IMPORT_MAX_RETRIES
                )

        def worker() -> dict[str, int]:
            result = {
                "claimed": 0, "fetched": 0, "inserted": 0, "failed": 0,
                "skipped_already_done": 0, "skipped_no_html": 0,
                "skipped_parse_fail": 0, "skipped_worker_error": 0,
            }
            while True:
                token = uuid.uuid4().hex
                expiry = (
                    datetime.now(timezone.utc)
                    + timedelta(seconds=config.DECKLIST_IMPORT_LEASE_SECONDS)
                ).isoformat()
                try:
                    with _backfill_write_fence(generation, owner):
                        if not db.renew_process_lease(
                            "scrape-runner", owner, config.SCRAPE_PROCESS_LEASE_SECONDS
                        ):
                            return result
                        lease = db.claim_decklist_import(
                            tournament_id,
                            max_retries=config.DECKLIST_IMPORT_MAX_RETRIES,
                            lease_token=token,
                            lease_expires_at=expiry,
                        )
                except db.ImportWriteCancelled:
                    return result
                if not lease:
                    return result
                result["claimed"] += 1
                pid = lease["player_id"]
                try:
                    row = by_id.get(pid)
                    if row is None:
                        raise RuntimeError("player is no longer in the recovery candidate set")
                    with db.db_cursor() as cur:
                        cur.execute(
                            "SELECT 1 FROM decklists WHERE player_id = ? LIMIT 1",
                            (pid,),
                        )
                        already_done = cur.fetchone() is not None
                    if already_done:
                        _finish_backfill_player(generation, owner, pid, token)
                        result["skipped_already_done"] += 1
                        _backfill_touch_progress(generation)
                        continue
                    # A page saved before the list was published would fail the
                    # same way every time, so later attempts skip the cache.
                    html = fetch(row["effective_url"],
                                 force=int(lease.get("attempts") or 0) > 1)
                    if not html:
                        _finish_backfill_player(
                            generation, owner, pid, token,
                            error="decklist fetch returned no HTML",
                        )
                        result["failed"] += 1
                        result["skipped_no_html"] += 1
                        _backfill_touch_progress(generation)
                        continue
                    cards = parse_decklist(html)
                    result["fetched"] += 1
                    if not cards:
                        _finish_backfill_player(
                            generation, owner, pid, token,
                            error="decklist page had no parseable cards",
                        )
                        result["failed"] += 1
                        result["skipped_parse_fail"] += 1
                        _backfill_touch_progress(generation)
                        continue
                    _finish_backfill_player(generation, owner, pid, token, cards=cards)
                    result["inserted"] += 1
                    _backfill_touch_progress(generation)
                except db.ImportWriteCancelled:
                    return result
                except Exception as exc:  # noqa: BLE001
                    try:
                        _finish_backfill_player(
                            generation, owner, pid, token, error=f"worker error: {exc}"
                        )
                    except db.ImportWriteCancelled:
                        return result
                    result["failed"] += 1
                    result["skipped_worker_error"] += 1
                    _backfill_touch_progress(generation)
                    log.exception("backfill_missing_decklists: player %s failed", pid)

        workers = max(1, min(config.DECKLIST_FETCH_WORKERS, max(1, len(rows))))
        totals = {
            "claimed": 0, "fetched": 0, "inserted": 0, "failed": 0,
            "skipped_already_done": 0, "skipped_no_html": 0,
            "skipped_parse_fail": 0, "skipped_worker_error": 0,
        }
        with concurrent.futures.ThreadPoolExecutor(
            max_workers=workers, thread_name_prefix="backfill-dl"
        ) as pool:
            for future in concurrent.futures.as_completed(
                [pool.submit(worker) for _ in range(workers)]
            ):
                for key, value in future.result().items():
                    totals[key] += value
        result = {"tournament_id": tournament_id, "candidates": len(rows), **totals}
        if tournament_id is not None:
            result["coverage"] = decklist_coverage(tournament_id)
            if (
                result["coverage"]["verified"]
                and db.tournament_import_progress(tournament_id) not in {"standings", "pairings"}
            ):
                db.clear_import_stop(tournament_id)
        log.info("backfill_missing_decklists complete: %s", result)
        return result
    except db.ImportWriteCancelled:
        return {"skipped": True, "reason": "lease_lost"}
    finally:
        try:
            if lease_acquired:
                db.release_process_lease("scrape-runner", owner)
        finally:
            if _backfill_end(generation):
                _backfill_decklists_lock.release()


def recover_interrupted_decklist_imports() -> dict:
    """Resume decklist work left by a crashed or watchdog-stopped import."""
    tournament_ids = db.interrupted_decklist_tournament_ids()
    results = []
    for tid in tournament_ids:
        result = backfill_missing_decklists(tournament_id=tid)
        coverage = decklist_coverage(tid)
        phase = db.tournament_import_progress(tid)
        # A complete decklist queue does not mean a tournament import is done
        # if its standings or pairings phases still need to resume.
        if (
            phase not in {"standings", "pairings"}
            and coverage["verified"]
            and not result.get("skipped")
        ):
            _mark_status(tid, "ok", None)
            db.clear_import_stop(tid)
        results.append({
            "tournament_id": tid,
            "phase": phase,
            "result": result,
            "verified": coverage["verified"],
        })
    if results:
        log.info("recover_interrupted_decklist_imports complete: %s", results)
    return {"tournaments": results}


def _legacy_decklist_coverage(tournament_id: int) -> dict:
    """Return completion evidence for all URL-bearing players in a tournament."""
    masters_limit = config.MAX_DECKLISTS_MASTERS
    default_limit = config.MAX_DECKLISTS_PER_DIVISION
    with db.db_cursor() as cur:
        cur.execute(
            """
            SELECT p.division,
                   COUNT(*) AS players,
                   SUM(
                       CASE WHEN (p.decklist_url IS NOT NULL OR p.profile_url IS NOT NULL)
                              AND (
                                  (p.division = 'masters' AND
                                   (p.final_standing IS NULL OR p.final_standing <= ?))
                                  OR
                                  (p.division != 'masters' AND
                                   (p.final_standing IS NULL OR p.final_standing <= ?))
                              )
                            THEN 1 ELSE 0 END
                   ) AS expected,
                   SUM(
                       CASE WHEN (p.decklist_url IS NOT NULL OR p.profile_url IS NOT NULL)
                              AND (
                                  (p.division = 'masters' AND
                                   (p.final_standing IS NULL OR p.final_standing <= ?))
                                  OR
                                  (p.division != 'masters' AND
                                   (p.final_standing IS NULL OR p.final_standing <= ?))
                              )
                              AND EXISTS (
                                  SELECT 1 FROM decklists d
                                  WHERE d.player_id = p.id
                              )
                            THEN 1 ELSE 0 END
                   ) AS complete
            FROM players p
            WHERE p.tournament_id = ?
            GROUP BY p.division
            """,
            (
                masters_limit, default_limit,
                masters_limit, default_limit,
                tournament_id,
            ),
        )
        by_division = {
            row["division"]: {
                "players": int(row["players"] or 0),
                "expected": int(row["expected"] or 0),
                "complete": int(row["complete"] or 0),
                "missing": int((row["expected"] or 0) - (row["complete"] or 0)),
            }
            for row in cur.fetchall()
        }
        cur.execute(
            "SELECT scrape_status, error_message FROM tournaments WHERE id = ?",
            (tournament_id,),
        )
        tournament = cur.fetchone()

    for division in ("masters", "seniors", "juniors"):
        by_division.setdefault(
            division, {"players": 0, "expected": 0, "complete": 0, "missing": 0}
        )
    has_expected_players = any(
        item["expected"] > 0 for item in by_division.values()
    )
    verified = bool(tournament) and has_expected_players and all(
        item["missing"] == 0
        for item in by_division.values()
        if item["expected"] > 0
    )
    return {
        "tournament_id": tournament_id,
        "scrape_status": tournament["scrape_status"] if tournament else None,
        "error_message": tournament["error_message"] if tournament else None,
        "verified": verified,
        "divisions": by_division,
    }


def decklist_coverage(tournament_id: int) -> dict:
    """Return read-only durable queue state and completion evidence."""
    masters_limit = config.MAX_DECKLISTS_MASTERS
    default_limit = config.MAX_DECKLISTS_PER_DIVISION
    with db.db_cursor() as cur:
        cur.execute(
            """
            SELECT p.division,
                   CASE WHEN p.decklist_url IS NOT NULL
                              AND ((p.division = 'masters' AND
                                    (p.final_standing IS NULL OR p.final_standing <= ?))
                                   OR (p.division != 'masters' AND
                                    (p.final_standing IS NULL OR p.final_standing <= ?)))
                        THEN 1 ELSE 0 END AS expected,
                   CASE WHEN EXISTS (
                              SELECT 1 FROM decklists d WHERE d.player_id = p.id
                        ) THEN 1 ELSE 0 END AS has_decklist,
                   COALESCE(i.status, 'pending') AS import_status,
                   COALESCE(i.attempts, 0) AS attempts,
                   i.last_error,
                   COALESCE(j.status, 'pending') AS job_status
            FROM players p
            LEFT JOIN decklist_imports i ON i.player_id = p.id
            LEFT JOIN decklist_jobs j ON j.player_id = p.id
            WHERE p.tournament_id = ?
            """,
            (masters_limit, default_limit, tournament_id),
        )
        rows = cur.fetchall()
        cur.execute(
            "SELECT scrape_status, error_message FROM tournaments WHERE id = ?",
            (tournament_id,),
        )
        tournament = cur.fetchone()

    def empty() -> dict[str, int]:
        return {
            "players": 0, "expected": 0, "pending": 0, "leased": 0,
            "retryable": 0, "failed": 0, "complete": 0, "missing": 0,
        }

    divisions: dict[str, dict[str, int]] = {}
    for row in rows:
        item = divisions.setdefault(row["division"], empty())
        item["players"] += 1
        if not row["expected"]:
            continue
        item["expected"] += 1
        if row["has_decklist"]:
            item["complete"] += 1
            continue
        status = row["import_status"]
        if status == "leased" or row["job_status"] == "claimed":
            item["leased"] += 1
        elif status == "failed" and row["attempts"] < config.DECKLIST_IMPORT_MAX_RETRIES:
            item["retryable"] += 1
        elif status == "failed":
            item["failed"] += 1
        elif row["job_status"] == "retryable":
            item["retryable"] += 1
        else:
            item["pending"] += 1

    for division in ("masters", "seniors", "juniors"):
        divisions.setdefault(division, empty())
        divisions[division]["missing"] = (
            divisions[division]["expected"] - divisions[division]["complete"]
        )
    counts = empty()
    for item in divisions.values():
        for key in counts:
            counts[key] += item[key]
    has_expected = any(item["expected"] > 0 for item in divisions.values())
    verified = bool(tournament) and has_expected and all(
        item["expected"] == item["complete"]
        for item in divisions.values() if item["expected"] > 0
    )
    if not tournament or (
        tournament["scrape_status"] not in ("ok", "success")
        and counts["players"] == 0
    ):
        status = "waiting"
    elif not has_expected:
        status = "not_published"
    elif verified:
        status = "complete"
    elif counts["leased"]:
        status = "in_progress"
    elif counts["pending"] or counts["retryable"]:
        status = "pending"
    else:
        status = "failed"
    return {
        "tournament_id": tournament_id,
        "scrape_status": tournament["scrape_status"] if tournament else None,
        "error_message": tournament["error_message"] if tournament else None,
        "verified": verified,
        "status": status,
        "counts": counts,
        "divisions": divisions,
    }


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


_LABS_ID_RE = re.compile(r"labs\.limitlesstcg\.com/(\d+)")


def _labs_tournament_id(url: str) -> Optional[int]:
    """Extract the numeric Limitless Labs tournament id from a stored URL."""
    m = _LABS_ID_RE.search(url or "")
    return int(m.group(1)) if m else None


_DIVISION_API_CODES = {"": "MA", "SR": "SR", "JR": "JR"}


def _limitless_data_url(endpoint: str, **params: object) -> str:
    return (
        "https://mew.limitlesstcg.com/labs/data/tcg/"
        f"{endpoint}?{urlencode(params)}"
    )


def _fetch_core_event(
    base: str, force: bool = False
) -> tuple[dict, list[dict], dict[str, dict]]:
    """Fetch direct metadata and standings, retaining each division's rounds."""
    tournament_id = _labs_tournament_id(base)
    if tournament_id is None:
        raise ValueError(f"Could not determine Limitless tournament id from {base}")

    meta_by_division: dict[str, dict] = {}
    players: list[dict] = []
    for division, segment in config.LABS_DIVISIONS:
        division_code = _DIVISION_API_CODES[segment]
        info_url = _limitless_data_url(
            "tournament", id=tournament_id, division=division_code
        )
        try:
            info = fetch_api_json(info_url, force=force)
        except Exception as exc:  # noqa: BLE001
            raise CoreRequestFailure("metadata", division) from exc
        if not isinstance(info, dict):
            raise CoreRequestFailure("metadata", division)
        meta_by_division[division] = info

        standings_url = _limitless_data_url(
            "standings", tournamentId=tournament_id, division=division_code
        )
        try:
            rows = fetch_api_json(standings_url, force=force)
        except Exception as exc:  # noqa: BLE001
            raise CoreRequestFailure("standings", division) from exc
        if rows is None:
            raise CoreRequestFailure("standings", division)
        division_players = parse_api_standings(rows, division)
        for player in division_players:
            if player.get("decklist_url"):
                player["decklist_url"] = urljoin(base + "/", player["decklist_url"])
            if player.get("profile_url"):
                player["profile_url"] = urljoin(base + "/", player["profile_url"])
        players.extend(division_players)
        log.info(
            "  [%s] parsed %d players from direct Limitless API",
            division,
            len(division_players),
        )

    meta = parse_tournament_info(meta_by_division["masters"], base)
    # Event metadata may describe only one division; standings are authoritative
    # for the combined player count persisted by this importer.
    meta["players_count"] = len(players)
    return meta, players, meta_by_division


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

    By default cache misses are handed to the background executor in
    card_image.py. A replacement worker can replay this pass: completed
    resolutions are in SQLite, while its predecessor's unfinished queue is not.

    A 5-minute hard deadline guards against the API being completely
    unresponsive: if the deadline fires, the remaining divisions are skipped
    and the thread exits cleanly so it cannot cause resource exhaustion.
    """
    from . import analytics, card_image  # local import to avoid circular deps at module load

    # Do not compete with analytics warmup for DB connections or heap. This
    # lock also protects against an 8-minute scheduler rewarm during this pass.
    with analytics._warmup_work_lock:
        _queue_card_image_hints(analytics, card_image)


def _queue_card_image_hints(analytics, card_image) -> None:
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
            by_deck = analytics.headline_cards(archetypes, div_arg)
            hints = [by_deck[arch] for arch in archetypes]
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
    from . import analytics as _analytics  # local import avoids circular dep at module load
    started = _analytics.spawn_warmup_if_idle(logger=log)
    if not started:
        log.info("Analytics cache warm-up already running — skipped post-scrape re-warm")
    start_card_image_warmup()


def start_card_image_warmup() -> bool:
    """Replay unpersisted image lookups, without starting analytics warmup."""
    global _active_card_img_warmup
    with _card_img_warmup_lock:
        if _active_card_img_warmup is not None and _active_card_img_warmup.is_alive():
            log.info(
                "Card image warm-up already running (%s) — skipped",
                _active_card_img_warmup.name,
            )
            return False
        _active_card_img_warmup = threading.Thread(
            target=_warm_card_image_cache,
            name="card-image-warmup",
            daemon=True,
        )
        _active_card_img_warmup.start()
        log.info("Card image warm-up thread started")
        return True


# ---------- orchestration ----------
@scrape_state.fence_import_writes
def scrape_tournament(
    tournament_id: int,
    force: bool = False,
    _warmup: bool = True,
    _run_set_id_check: bool = True,
    *,
    _core_only: bool = False,
    clean_restart: bool = False,
) -> bool:
    """Import a tournament, optionally stopping at durable standings/pairings.

    A core-only success leaves the decklist checkpoint and jobs unfinished;
    it never reports full decklist verification. ``clean_restart`` explicitly
    discards saved progress and replaces existing rows after fresh standings
    have been fetched; ordinary retries continue to resume from checkpoints.
    """
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT url, is_active, scrape_status FROM tournaments WHERE id = ?",
            (tournament_id,),
        )
        row = cur.fetchone()
    if not row:
        log.error("Tournament id %s not found", tournament_id)
        return False
    if row["is_active"] != 1:
        log.info("Skipping archived tournament %s", tournament_id)
        return False
    url = row["url"]
    scrape_state.set_active_tournament(tournament_id)
    log.info("=== Scraping tournament %s (%s) ===", tournament_id, url)

    progress_phase = db.tournament_import_progress(tournament_id)
    resume_import = not clean_restart and progress_phase in {"pairings", "decklists"}
    if not resume_import:
        # A clean restart intentionally discards checkpoints. Ordinary
        # interrupted imports retain committed standings and round checkpoints.
        db.reset_tournament_import_progress(tournament_id)
        db.set_tournament_import_phase(tournament_id, "standings")
        progress_phase = "standings"

    if not _is_labs_url(url):
        msg = f"URL {url} is not a labs.limitlesstcg.com URL — only Limitless Labs is supported."
        log.error(msg)
        _mark_status(tournament_id, "failed", msg)
        return False

    base = _normalize_base(url)
    core_data_ready = resume_import and progress_phase == "decklists"
    if _core_only and core_data_ready:
        # A restart between batch passes must not refetch or replace saved
        # core results just to put this event back on the enrichment queue.
        _mark_status(tournament_id, "ok")
        return True
    db.clear_import_stop(tournament_id)
    if not core_data_ready:
        _mark_status(tournament_id, "in_progress")

    partial_import_started = resume_import
    try:
        # The direct Limitless JSON API supplies metadata and standings.
        # Per-player pages are reserved for the later card-list enrichment.
        meta, fetched_players, division_info = _fetch_core_event(base, force=force)
        meta["url"] = base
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

        if resume_import:
            scrape_state.set_phase(
                progress_phase or "pairings", tournament_name=meta.get("name")
            )
            all_players, keyed = _load_saved_players(tournament_id)
            if not all_players:
                raise RuntimeError(
                    f"Cannot resume tournament {tournament_id}: saved standings are missing"
                )
            log.info(
                "Resuming tournament %s from %s with %d saved players",
                tournament_id, progress_phase, len(all_players),
            )
        else:
            scrape_state.set_phase("standings", tournament_name=meta.get("name"))
            all_players = fetched_players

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
            _mark_status(
                tournament_id,
                "ok" if core_data_ready else "failed",
                None if core_data_ready else "Aborted by watchdog after standings fetch",
            )
            return False

        if not resume_import:
            # Replace prior data only for a fresh scrape, never while resuming.
            _clear_existing_data(tournament_id)
            keyed = _insert_players(tournament_id, all_players)
            partial_import_started = True
            db.set_tournament_import_phase(tournament_id, "pairings")
            progress_phase = "pairings"
            log.info("Inserted %d players across all divisions", len(all_players))
        decklist_items_by_division = {
            div_name: _decklist_work_items(all_players, keyed, div_name)
            for div_name, _ in config.LABS_DIVISIONS
        }
        db.initialize_decklist_jobs(
            tournament_id,
            [
                pid
                for items in decklist_items_by_division.values()
                for pid, _url in items
            ],
        )
        db.requeue_retryable_decklist_jobs(tournament_id)

        # ---------- Pairings (per division, per round) ----------
        active_divisions = {
            player.get("division") for player in all_players if player.get("division")
        }
        round_counts: dict[str, int] = {}
        for division, _segment in config.LABS_DIVISIONS:
            if division not in active_divisions:
                continue
            round_value = division_info.get(division, {}).get("round")
            round_counts[division] = (
                min(config.MAX_ROUNDS, int(round_value))
                if isinstance(round_value, int) and round_value > 0
                else config.MAX_ROUNDS
            )
        if progress_phase == "pairings":
            scrape_state.begin_pairings(
                total_rounds=sum(round_counts.values()),
                tournament_name=meta.get("name"),
            )
            completed_rounds = db.completed_pairing_rounds(tournament_id)
            total_matches = 0
            limitless_id = _labs_tournament_id(base)
            for div_name, div_seg in config.LABS_DIVISIONS:
                max_round = round_counts.get(div_name, 0)
                if not max_round:
                    continue
                round_workers = max(
                    1, min(config.DECKLIST_FETCH_WORKERS, max_round)
                )
                with concurrent.futures.ThreadPoolExecutor(
                    max_workers=round_workers,
                    thread_name_prefix=f"pairings-{div_name}",
                ) as ex:
                    future_map = {}
                    for round_num in range(1, max_round + 1):
                        if scrape_state.is_abort_requested():
                            break
                        if (div_name, round_num) in completed_rounds:
                            scrape_state.increment_pairings_done()
                            continue
                        future_map[
                            ex.submit(
                                _fetch_parse_pairings_round,
                                base,
                                div_seg,
                                round_num,
                                force,
                                limitless_id,
                            )
                        ] = round_num
                    for fut in concurrent.futures.as_completed(future_map):
                        if scrape_state.is_abort_requested():
                            for pending in future_map:
                                pending.cancel()
                            return False
                        round_num = future_map[fut]
                        matches = fut.result()
                        if scrape_state.is_abort_requested():
                            for pending in future_map:
                                pending.cancel()
                            return False
                        if matches is None:
                            raise RuntimeError(
                                f"Could not fetch pairings for {div_name} round {round_num}"
                            )
                        total_matches += _insert_rounds(
                            tournament_id,
                            matches,
                            keyed,
                            division=div_name,
                            round_number=round_num,
                        )
                        scrape_state.increment_pairings_done()
                log.info(
                    "  [%s] pairing rounds complete through %d",
                    div_name, max_round,
                )
            log.info("Inserted %d total round-rows", total_matches)
            db.set_tournament_import_phase(tournament_id, "decklists")
            progress_phase = "decklists"

        # Publish the committed core snapshot before the slower enrichment.
        newly_ready = not core_data_ready
        _mark_status(tournament_id, "ok")
        core_data_ready = True
        if newly_ready:
            from . import analytics as _analytics
            _analytics.invalidate_analytics_cache()
            if _warmup:
                _start_warmup_thread()

        # Abort checkpoint 2 — after pairings, before decklist fetches.
        if scrape_state.is_abort_requested():
            log.warning(
                "scrape_tournament(%s): abort signal received after pairings — stopping early.",
                tournament_id,
            )
            _mark_status(tournament_id, "ok")
            return False
        if _core_only:
            log.info(
                "Core results ready for tournament %s; decklists deferred until "
                "the remaining tournaments have core results",
                tournament_id,
            )
            return True

        # ---------- Decklists ----------
        # Claim only the next worker-sized group: claiming a whole large
        # division makes later jobs expire before their fetch even starts.
        # Save each completed decklist independently so a restart cannot roll
        # back thousands of results or hold a SQLite write lock over HTTP.

        # Pre-count total decklists across all divisions so the progress
        # indicator can show "X / Y" from the start.
        _dl_grand_total = sum(
            len(items) for items in decklist_items_by_division.values()
        )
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
        decklist_owner = _job_owner(f"scrape-{tournament_id}")
        for div_name, _ in config.LABS_DIVISIONS:
            if _dl_aborted:
                break
            expected_items = decklist_items_by_division.get(div_name, [])

            def _fetch_parse(item: dict, _force: bool = force):
                pid, url = item["player_id"], item["effective_url"]
                _, cards = _fetch_list(url, force=_force)
                return (pid, cards) if cards else None

            div_inserted = 0
            workers = max(1, config.DECKLIST_FETCH_WORKERS)
            with concurrent.futures.ThreadPoolExecutor(
                max_workers=workers,
                thread_name_prefix=f"dl-{div_name}",
            ) as ex:
                while not scrape_state.is_abort_requested():
                    work_items = db.claim_decklist_jobs(
                        tournament_id=tournament_id,
                        owner=decklist_owner,
                        limit=workers,
                        lease_seconds=config.DECKLIST_JOB_LEASE_SECONDS,
                        division=div_name,
                    )
                    if not work_items:
                        break
                    future_map = {
                        ex.submit(_fetch_parse, item): item for item in work_items
                    }
                    for fut in concurrent.futures.as_completed(future_map):
                        item = future_map[fut]
                        pid = item["player_id"]
                        if scrape_state.is_abort_requested():
                            _dl_aborted = True
                            for pending in future_map:
                                pending.cancel()
                            break
                        try:
                            result = fut.result()
                            if result:
                                if not db.decklist_job_owned(pid, decklist_owner):
                                    log.warning(
                                        "scrape_tournament(%s): lease expired for player %s",
                                        tournament_id, pid,
                                    )
                                    continue
                                _insert_decklist(pid, result[1])
                                db.complete_decklist_job(pid, decklist_owner)
                                div_inserted += 1
                                decklists_inserted += 1
                                scrape_state.increment_decklists_fetched()
                            else:
                                db.release_decklist_job(
                                    pid, decklist_owner, "no_html_or_parse_fail"
                                )
                        except db.ImportWriteCancelled:
                            raise
                        except Exception as exc:  # noqa: BLE001
                            db.release_decklist_job(
                                pid, decklist_owner, f"worker_or_insert_error: {exc}"
                            )
                            log.exception(
                                "scrape_tournament(%s): decklist failed for player %s",
                                tournament_id, pid,
                            )
                    if _dl_aborted:
                        break
                    # Keep the process-wide lease alive even if this batch
                    # contained only failed decklists.
                    scrape_state.renew_lease()
            if scrape_state.is_abort_requested():
                _dl_aborted = True
            log.info(
                "  [%s] decklists committed: %d / %d players",
                div_name, div_inserted, len(expected_items),
            )
            if _dl_aborted:
                _mark_partial_decklist_scrape_failed(
                    tournament_id, div_name, div_inserted, len(expected_items)
                )
                return False
        log.info("Stored %d decklists total across all divisions", decklists_inserted)

        # A profile link alone does not establish that a decklist was published.
        # Published decklist links must all be present before reporting success.
        coverage = decklist_coverage(tournament_id)
        if coverage["counts"]["expected"] and not coverage["verified"]:
            log.warning(
                "Core data is ready for tournament %s; decklist enrichment remains "
                "incomplete (%d published decklists missing)",
                tournament_id,
                coverage["counts"]["missing"],
            )
            return False

        # ---------- Day stats (NON-FATAL) ----------
        # Try to pull per-archetype day-1/day-2 stats from /decks.
        # If the page is missing or the payload is in an unexpected shape,
        # log and continue — the rest of the scrape is already committed.
        try:
            for div_name, div_seg in config.LABS_DIVISIONS:
                if div_name not in active_divisions:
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
        except db.ImportWriteCancelled:
            raise
        except Exception as _day_err:  # noqa: BLE001
            log.warning(
                "Day-stats scrape failed for tournament %s (non-fatal): %s",
                tournament_id, _day_err,
            )

        _mark_status(tournament_id, "ok")
        db.set_tournament_import_phase(tournament_id, "complete")
        db.clear_import_stop(tournament_id)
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

    except db.ImportWriteCancelled:
        raise
    except Exception as e:  # noqa: BLE001
        log.exception("Scrape failed for %s: %s", url, e)
        error_message = str(e)
        if core_data_ready:
            # Preserve usable standings and pairings; enrichment state is
            # exposed separately by decklist_coverage().
            _mark_status(tournament_id, "ok", None)
        else:
            if partial_import_started:
                error_message = f"Interrupted partial import — {error_message}"
            _mark_status(tournament_id, "failed", error_message)
        return False


def _scrape_core_first(tournament_ids: list[int], force: bool = False) -> dict:
    """Finish every event's core results before fetching any card-list pages."""
    results = {"ok": 0, "failed": 0, "rejected": 0}
    ready = []

    def record_failure(tid: int) -> None:
        with db.db_cursor() as cur:
            row = cur.execute(
                "SELECT scrape_status FROM tournaments WHERE id = ?", (tid,)
            ).fetchone()
        key = "rejected" if row and row["scrape_status"] == "rejected_pre_rotation" else "failed"
        results[key] += 1

    for tid in tournament_ids:
        if scrape_state.is_abort_requested():
            break
        if scrape_tournament(
            tid, force=force, _warmup=False, _run_set_id_check=False,
            _core_only=True,
        ):
            ready.append(tid)
        else:
            record_failure(tid)

    if ready and not scrape_state.is_abort_requested():
        # Make all newly available results eligible for dashboard warmup now,
        # not after the last per-player decklist has finished.
        _start_warmup_thread()
    for tid in ready:
        if scrape_state.is_abort_requested():
            break
        if scrape_tournament(
            tid, force=force, _warmup=False, _run_set_id_check=False,
        ):
            results["ok"] += 1
        else:
            record_failure(tid)
    if results["ok"] > 0:
        _start_warmup_thread()
    return results


def scrape_all(force: bool = False) -> dict:
    """Import all active tournaments, results first and decklists second."""
    results = _scrape_core_first([
        t["id"] for t in db.list_tournaments() if t.get("is_active") == 1
    ], force=force)
    log.info("Bulk scrape complete: %s", results)
    set_codes.warn_unmapped(logger=log)
    # validate_api_set_ids intentionally NOT auto-run here — see the comment
    # in scrape_tournament() for the full rationale.
    return results


def scrape_pending() -> dict:
    """Import pending core results first, then resume unfinished decklists."""
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT id FROM tournaments WHERE is_active = 1 AND "
            "(last_scraped_at IS NULL OR scrape_status IN ('pending', 'failed') "
            " OR EXISTS (SELECT 1 FROM tournament_import_progress ip "
            "            WHERE ip.tournament_id = tournaments.id "
            "              AND ip.phase = 'decklists')) "
            "AND NOT ("
            "  scrape_status = 'failed' "
            "  AND (error_message LIKE 'Interrupted by process restart%' "
            "       OR error_message LIKE 'Aborted by watchdog%' "
            "       OR error_message LIKE 'Interrupted partial import%') "
            "  AND EXISTS ("
            "      SELECT 1 FROM players p "
            "      WHERE p.tournament_id = tournaments.id "
            "        AND (p.decklist_url IS NOT NULL OR p.profile_url IS NOT NULL)"
            "  ) "
            "  AND NOT EXISTS ("
            "      SELECT 1 FROM tournament_import_progress ip "
            "      WHERE ip.tournament_id = tournaments.id "
            "        AND ip.phase IN ('standings', 'pairings', 'decklists')"
            "  )"
            ")"
        )
        ids = [r["id"] for r in cur.fetchall()]
    return _scrape_core_first(ids)


# ---------- lists and results that come out late ----------
_LATE_EVENT_MIN_AGE_DAYS = 3  # a weekend event is over by then
_LATE_CHECK_SETTING = "late_event_check:{}"


def _late_check(tournament_id: int) -> dict:
    try:
        return json.loads(db.get_setting(
            _LATE_CHECK_SETTING.format(tournament_id)) or "{}")
    except (TypeError, ValueError):
        return {}


def _record_late_check(tournament_id: int, outcome: str) -> None:
    db.set_setting(
        _LATE_CHECK_SETTING.format(tournament_id),
        json.dumps({"checked_at": time.time(), "outcome": outcome}))


def _event_progress(rows: Iterable[dict]) -> dict[str, dict[str, int]]:
    """Per division: how much of the event these player rows hold."""
    out: dict[str, dict[str, int]] = {}
    for p in rows:
        d = out.setdefault(p.get("division") or "", {
            "players": 0, "named": 0, "lists": 0, "day2": 0, "games": 0})
        name = (p.get("deck_archetype") or "").strip().lower()
        d["players"] += 1
        d["named"] += name not in ("", "unknown", "n/a")
        d["lists"] += bool(p.get("decklist_url"))
        d["day2"] += bool(p.get("day2_flag"))
        d["games"] += sum(int(p.get(k) or 0) for k in (
            "record_wins", "record_losses", "record_ties"))
    return out


def late_event_candidates(now: Optional[float] = None) -> list[int]:
    """Finished events that still miss lists or Day 2 results and are due.

    An event is due once LATE_EVENT_RECHECK_HOURS passed since its last check.
    Longest-waiting first."""
    now = time.time() if now is None else now
    today = datetime.fromtimestamp(now, timezone.utc).date()
    oldest = (today - timedelta(days=config.LATE_EVENT_MAX_AGE_DAYS)).isoformat()
    newest = (today - timedelta(days=_LATE_EVENT_MIN_AGE_DAYS)).isoformat()
    with db.db_cursor() as cur:
        cur.execute(
            """
            SELECT t.id AS id, t.url AS url, p.division AS division, COUNT(*) AS players,
                   SUM(CASE WHEN p.decklist_url IS NOT NULL THEN 1 ELSE 0 END) AS lists,
                   SUM(CASE WHEN p.deck_archetype IS NULL
                             OR LOWER(TRIM(p.deck_archetype)) IN ('', 'unknown', 'n/a')
                            THEN 0 ELSE 1 END) AS named,
                   SUM(p.day2_flag) AS day2
            FROM tournaments t JOIN players p ON p.tournament_id = t.id
            WHERE t.is_active = 1 AND t.scrape_status IN ('ok', 'success')
              AND t.date IS NOT NULL AND t.date >= ? AND t.date <= ?
            GROUP BY t.id, t.url, p.division
            """, (oldest, newest))
        events: dict[int, dict] = {}
        for r in cur.fetchall():
            e = events.setdefault(r["id"], {
                "url": r["url"], "lists": 0, "day2": 0, "unnamed": False})
            e["lists"] += r["lists"] or 0
            e["day2"] += r["day2"] or 0
            if (r["named"] or 0) < (r["players"] or 0) * config.FIELD_NAMED_MIN_SHARE:
                e["unnamed"] = True
    due = []
    for tid, e in events.items():
        if not _is_labs_url(e["url"]) or not (
                e["lists"] == 0 or e["day2"] == 0 or e["unnamed"]):
            continue
        last = float(_late_check(tid).get("checked_at") or 0)
        if now - last >= config.LATE_EVENT_RECHECK_HOURS * 3600:
            due.append((last, tid))
    return [tid for _last, tid in sorted(due)]


def spawn_late_event_recheck() -> str:
    """Start a re-check of one due event: "started", "busy" or "none"."""
    from . import backup as _backup_mod
    due = late_event_candidates()
    if not due:
        return "none"
    if scrape_state.is_running() or _backup_mod.skip_if_verifying():
        return "busy"
    started = scrape_state.spawn_guarded(
        "late-recheck", recheck_late_event, due[0], tid=due[0])
    return "started" if started else "busy"


def _apply_event_update(
    tournament_id: int, players: list[dict], matches: dict[str, dict[int, list[dict]]],
) -> None:
    """Bring a saved event up to date in one transaction.

    Player rows are updated in place, so their ids and saved lists stay. A named
    deck, a list link, a Day 2 mark or a longer record is never replaced by less.
    Any error rolls everything back."""
    saved, _ = _load_saved_players(tournament_id)
    by_id = {(p["division"] or "", str(p["external_player_id"])): p for p in saved
             if p.get("external_player_id") is not None}
    names: dict[tuple[str, str], list[dict]] = {}
    for p in saved:
        names.setdefault((p["division"] or "", (p["name"] or "").lower()), []).append(p)
    fields = ("deck_archetype", "final_standing", "record_wins", "record_losses",
              "record_ties", "day2_flag", "decklist_url", "profile_url", "country",
              "external_player_id")

    def games(p: dict) -> int:
        return sum(int(p.get(k) or 0) for k in (
            "record_wins", "record_losses", "record_ties"))

    fresh, matched = [], set()
    for new in players:
        div, ext = new.get("division") or "", new.get("external_player_id")
        old = by_id.get((div, str(ext))) if ext is not None else None
        if old is None:
            same = names.get((div, new["name"].lower()), [])
            old = same[0] if len(same) == 1 and (
                ext is None or same[0].get("external_player_id") is None) else None
        if old is None or old["id"] in matched:
            # The source may give a person a new id, or two people share a name:
            # the same name at the same place is the same person.
            place = new.get("final_standing")
            old = next((p for p in names.get((div, new["name"].lower()), [])
                        if place is not None and p["id"] not in matched
                        and p.get("final_standing") == place), None)
        if old is None:
            fresh.append(new)
            continue
        matched.add(old["id"])
        if (new.get("deck_archetype") or "Unknown") != "Unknown":
            old["deck_archetype"] = new["deck_archetype"]
        if games(new) >= games(old):
            for k in ("record_wins", "record_losses", "record_ties"):
                old[k] = new.get(k) or 0
        old["day2_flag"] = 1 if old.get("day2_flag") or new.get("day2_flag") else 0
        for k in ("final_standing", "decklist_url", "profile_url", "country",
                  "external_player_id"):
            if new.get(k) is not None:
                old[k] = str(new[k]) if k == "external_player_id" else new[k]

    # One place per name and division (idx_players_uniq). What was read just now
    # counts first; a saved row nobody claimed gives its place up, a line that
    # the source lists twice is written once.
    taken = set()

    def claim(p: dict) -> bool:
        key = (p.get("division") or "", p["name"], p.get("final_standing"))
        if key[2] is None:
            return True
        if key in taken:
            return False
        taken.add(key)
        return True

    for p in [p for p in saved if p["id"] in matched]:
        if not claim(p):
            p["final_standing"] = None
    fresh = [p for p in fresh if claim(p)]
    for p in [p for p in saved if p["id"] not in matched]:
        if not claim(p):
            p["final_standing"] = None

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db.db_cursor(commit=True) as cur:
        # Clear standings first: two players trading places must not meet the
        # unique index half way.
        cur.execute("UPDATE players SET final_standing = NULL WHERE tournament_id = ?",
                    (tournament_id,))
        cur.executemany(
            f"UPDATE players SET {', '.join(f + ' = ?' for f in fields)} WHERE id = ?",
            [tuple(p.get(f) for f in fields) + (p["id"],) for p in saved])
        if fresh:
            cur.executemany(
                f"INSERT INTO players (tournament_id, name, division, {', '.join(fields)}) "
                f"VALUES ({','.join('?' * (len(fields) + 3))})",
                [(tournament_id, p["name"], p.get("division"),
                  p.get("deck_archetype") or "Unknown", p.get("final_standing"),
                  p.get("record_wins") or 0, p.get("record_losses") or 0,
                  p.get("record_ties") or 0, p.get("day2_flag") or 0,
                  p.get("decklist_url"), p.get("profile_url"), p.get("country"),
                  None if p.get("external_player_id") is None
                  else str(p["external_player_id"])) for p in fresh])
        cur.execute("SELECT id, name, division, external_player_id FROM players "
                    "WHERE tournament_id = ? ORDER BY id", (tournament_id,))
        keyed: dict[tuple, int] = {}
        for r in cur.fetchall():
            div, name = r["division"] or "", (r["name"] or "").lower()
            if r["external_player_id"] is not None:
                keyed[(div, "id", str(r["external_player_id"]))] = r["id"]
            keyed.setdefault((div, "name", name), r["id"])
        rows, done = [], []
        for div, rounds in matches.items():
            for number, games_played in rounds.items():
                done.append((tournament_id, div, number, now))
                rows += [(
                    tournament_id, number,
                    _resolve_player_id(keyed, div, m.get("player1_external_id"),
                                       m.get("player1_name")),
                    _resolve_player_id(keyed, div, m.get("player2_external_id"),
                                       m.get("player2_name")),
                    m.get("player1_name"), m.get("player2_name"),
                    m.get("result"), m.get("table_number")) for m in games_played]
        cur.execute("DELETE FROM rounds WHERE tournament_id = ?", (tournament_id,))
        cur.executemany(
            "INSERT INTO rounds (tournament_id, round_number, player1_id, player2_id, "
            "player1_name, player2_name, result, table_number) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)", rows)
        cur.executemany(
            "INSERT INTO pairing_round_progress "
            "(tournament_id, division, round_number, completed_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT (tournament_id, division, round_number) DO NOTHING", done)


def _refresh_day_stats(tournament_id: int, base: str) -> None:
    """Replace a division's day stats only with a page that covers as much."""
    for div_name, div_seg in config.LABS_DIVISIONS:
        html = fetch(_div_url(base, div_seg, "decks"), force=True)
        rows = _parse_decks_page(html) if html else []
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT COALESCE(SUM(players_d1), 0) AS n FROM archetype_day_stats "
                "WHERE tournament_id = ? AND division = ?", (tournament_id, div_name))
            held = cur.fetchone()["n"] or 0
        if rows and sum(r["players_d1"] for r in rows) >= held:
            db.upsert_archetype_day_stats(tournament_id, div_name, rows)


@scrape_state.fence_import_writes
def recheck_late_event(tournament_id: int) -> str:
    """Fetch a finished event again and keep the result only if it holds more.

    Everything is fetched before anything is written, and the write is one
    transaction, so a failed re-check leaves the saved event as it was.
    Returns the outcome, which is also saved with the time of the check."""
    # Saved first: a crash must not repeat this at every start.
    _record_late_check(tournament_id, "started")
    with db.db_cursor() as cur:
        cur.execute("SELECT url FROM tournaments WHERE id = ?", (tournament_id,))
        row = cur.fetchone()
    if not row or not _is_labs_url(row["url"]):
        return "skipped"
    base = _normalize_base(row["url"])
    outcome = "failed"
    try:
        outcome = _recheck_late_event(tournament_id, base)
    except db.ImportWriteCancelled:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("Late re-check of tournament %s failed, saved data kept: %s",
                    tournament_id, exc)
    _record_late_check(tournament_id, outcome)
    log.info("Late re-check of tournament %s: %s", tournament_id, outcome)
    if outcome == "lists":
        # Core data is in; the ordinary import resumes at its list phase.
        scrape_tournament(tournament_id, force=True)
    return outcome


def _recheck_late_event(tournament_id: int, base: str) -> str:
    saved_rows, _ = _load_saved_players(tournament_id)
    saved = _event_progress(saved_rows)
    del saved_rows
    meta, players, info = _fetch_core_event(base, force=True)
    scrape_state.renew_lease()
    found = _event_progress(players)
    for div, old in saved.items():
        if found.get(div, {}).get("players", 0) < old["players"] * 0.9:
            return "refused: fewer players than saved"

    def total(side: dict, key: str) -> int:
        return sum(d[key] for d in side.values())

    if not any(total(found, k) > total(saved, k)
               for k in ("named", "lists", "day2", "games")):
        return "unchanged"

    limitless_id = _labs_tournament_id(base)
    matches: dict[str, dict[int, list[dict]]] = {}
    for div_name, div_seg in config.LABS_DIVISIONS:
        if div_name not in found:
            continue
        count = info.get(div_name, {}).get("round")
        last = (min(config.MAX_ROUNDS, count)
                if isinstance(count, int) and count > 0 else config.MAX_ROUNDS)
        with concurrent.futures.ThreadPoolExecutor(
            max_workers=max(1, min(config.DECKLIST_FETCH_WORKERS, last)),
            thread_name_prefix=f"late-{div_name}",
        ) as pool:
            numbers = range(1, last + 1)
            pages = pool.map(lambda n: _fetch_parse_pairings_round(
                base, div_seg, n, True, limitless_id), numbers)
            matches[div_name] = {n: page for n, page in zip(numbers, pages)}
        scrape_state.renew_lease()
        if scrape_state.is_abort_requested():
            return "aborted"
    with db.db_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM rounds WHERE tournament_id = ? "
                    "AND result IS NOT NULL", (tournament_id,))
        held = cur.fetchone()["n"] or 0
    if sum(1 for rounds in matches.values() for page in rounds.values()
           for m in page if m.get("result")) < held:
        return "refused: fewer results than saved"

    _apply_event_update(tournament_id, players, matches)
    if meta.get("date"):  # without a date the event would leave the current meta
        meta["url"] = base
        _save_tournament_meta(tournament_id, meta)
    try:
        _refresh_day_stats(tournament_id, base)
    except db.ImportWriteCancelled:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("Late day stats for tournament %s not refreshed: %s",
                    tournament_id, exc)
    from . import analytics as _analytics
    _analytics.invalidate_analytics_cache()
    _start_warmup_thread()
    if total(found, "lists"):
        db.set_tournament_import_phase(tournament_id, "decklists")
        return "lists"
    return "results"


def retry_failed_decklists() -> int:
    """Put a bounded number of given-up lists back in the queue, once a day each."""
    now = datetime.now(timezone.utc)
    count = db.requeue_failed_decklist_imports(
        max_retries=config.DECKLIST_IMPORT_MAX_RETRIES,
        failed_before=(now - timedelta(hours=config.FAILED_LIST_RETRY_HOURS)).isoformat(),
        event_date_from=(now.date() - timedelta(
            days=config.LATE_EVENT_MAX_AGE_DAYS)).isoformat(),
        limit=config.FAILED_LIST_RETRY_BATCH)
    if count:
        log.info("Retrying %d lists that had used up their attempts", count)
    return count


# ---------- lists saved short ----------
# Until v4.1 the parser kept one print of each card, so a list with two prints
# of one card was saved with 58 or 59 cards and left out of every core count.
_LIST_HEAL_LEASE = "short-list-heal"
_LIST_HEAL_SETTING = "short_list_heal"
_SHORT_LIST_SQL = "SUM(quantity) <> 60 OR MIN(quantity) < 1"


class _HealStopped(RuntimeError):
    """An import started, or another server copy took over."""


def _heal_state(cur=None) -> dict:
    """{"before": next player id to look under, "healed": lists so far, "missed":
    unreachable pages, "next_at": when to go on, "refresh": the pass is over and
    the numbers still have to follow}."""
    try:
        if cur is None:
            raw = db.get_setting(_LIST_HEAL_SETTING)
        else:
            cur.execute("SELECT value FROM settings WHERE key = ?", (_LIST_HEAL_SETTING,))
            row = cur.fetchone()
            raw = row["value"] if row else None
        state = json.loads(raw or "{}")
        return state if isinstance(state, dict) else {}
    except (TypeError, ValueError):
        return {}


def _save_heal_state(cur, state: dict) -> None:
    cur.execute(
        "INSERT INTO settings(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (_LIST_HEAL_SETTING, json.dumps(state)))


def _hold_heal_lease(cur, owner: str) -> None:
    """Take the write lock, then check this copy still owns the pass and that no
    import owns the data. Both hold until the caller's transaction ends."""
    cur.execute(
        "UPDATE process_leases SET expires_at = ? "
        "WHERE name = ? AND owner = ? AND expires_at > ?",
        (time.time() + config.LIST_HEAL_LEASE_SECONDS, _LIST_HEAL_LEASE, owner,
         time.time()))
    if cur.rowcount != 1:
        raise _HealStopped("another server copy owns the pass")
    cur.execute("SELECT 1 FROM process_leases WHERE name = 'scrape-runner' "
                "AND expires_at > ?", (time.time(),))
    if cur.fetchone() is not None:
        raise _HealStopped("an import is running")


def _short_lists(before: Optional[int], limit: int) -> list[dict]:
    """The next short lists with a page to read, newest players first."""
    with db.db_cursor() as cur:
        cur.execute(
            f"SELECT player_id FROM decklists {'WHERE player_id < ?' if before else ''} "
            f"GROUP BY player_id HAVING {_SHORT_LIST_SQL} "
            f"ORDER BY player_id DESC LIMIT ?", ((before, limit) if before else (limit,)))
        ids = [r["player_id"] for r in cur.fetchall()]
        if not ids:
            return []
        cur.execute(
            "SELECT id, COALESCE(decklist_url, profile_url || '/decklist') AS url "
            f"FROM players WHERE id IN ({','.join('?' * len(ids))})", ids)
        urls = {r["id"]: r["url"] for r in cur.fetchall()}
    return [{"id": i, "url": urls.get(i)} for i in ids]


def _is_full_list(cards: Optional[list[dict]]) -> bool:
    return bool(cards) and _list_total(cards) == DECK_SIZE


def _replace_short_list(player_id: int, cards: list[dict], owner: str, state: dict) -> bool:
    """Swap one saved list and move the marker on, in one transaction."""
    with db.db_cursor(commit=True) as cur:
        _hold_heal_lease(cur, owner)
        cur.execute(
            f"SELECT player_id FROM decklists WHERE player_id = ? "
            f"GROUP BY player_id HAVING {_SHORT_LIST_SQL}", (player_id,))
        if cur.fetchone() is None:  # an import replaced it since it was picked
            return False
        cur.execute("DELETE FROM decklists WHERE player_id = ?", (player_id,))
        _insert_decklist(player_id, cards, cur=cur)
        state.update(before=player_id, healed=int(state.get("healed") or 0) + 1)
        _save_heal_state(cur, state)
    return True


def _refresh_after_heal() -> None:
    """Every number once, as after an import. The mark goes last, so a crash
    before it only means the refresh is done again."""
    from . import analytics as _analytics
    _analytics.invalidate_analytics_cache()
    with db.db_cursor(commit=True) as cur:
        state = _heal_state(cur)
        state.pop("refresh", None)
        _save_heal_state(cur, state)
    _start_warmup_thread()


def heal_short_lists() -> dict:
    """Read a few saved lists again that do not add to 60 cards.

    One small batch per call, from the scheduler. A list is replaced only by one
    that adds to 60; otherwise the saved one stays. The saved page comes first,
    the network after it, one page at a time. The marker is in the database, so
    a restart or another server copy goes on where this one stopped. The numbers
    are refreshed once, when the pass has reached the last list.
    """
    from . import backup as _backup_mod
    if scrape_state.is_running() or db.process_lease_active("scrape-runner"):
        return {"skipped": "import running"}
    if _backup_mod.skip_if_verifying():
        return {"skipped": "verify running"}
    state = _heal_state()
    if state.get("refresh"):  # left behind by a restart
        _refresh_after_heal()
    if time.time() < float(state.get("next_at") or 0):
        return {"skipped": "not due"}
    owner = _job_owner("list-heal")
    if not db.acquire_process_lease(_LIST_HEAL_LEASE, owner, config.LIST_HEAL_LEASE_SECONDS):
        return {"skipped": "another copy is at it"}
    out = {"looked_at": 0, "healed": 0, "kept": 0, "fetched": 0, "finished": False}
    stop_at = time.monotonic() + config.LIST_HEAL_BATCH_SECONDS
    try:
        state = _heal_state()  # again: the copy before us may have moved it
        if time.time() < float(state.get("next_at") or 0):
            return {"skipped": "not due"}
        batch = _short_lists(state.get("before"), config.LIST_HEAL_BATCH)
        pause = misses = 0
        for item in batch:
            if out["fetched"] >= config.LIST_HEAL_FETCHES or time.monotonic() > stop_at:
                break
            cards, url = None, item["url"]
            if url:
                page = fetch_cache_only(url)
                cards = parse_decklist(page) if page else None
                if not _is_full_list(cards):
                    if db.process_lease_active("scrape-runner"):
                        raise _HealStopped("an import is running")
                    out["fetched"] += 1
                    page = fetch(url, force=True)
                    cards = parse_decklist(page) if page else None
                    misses = 0 if page else misses + 1
                    if not page:
                        state["missed"] = int(state.get("missed") or 0) + 1
            out["looked_at"] += 1
            if _is_full_list(cards) and _replace_short_list(item["id"], cards, owner, state):
                out["healed"] += 1
            else:
                out["kept"] += 1
            state["before"] = item["id"]
            if misses >= 3:  # the source is down: leave it alone for a while
                pause = config.LIST_HEAL_PAUSE_SECONDS
                break
        finished = out["looked_at"] == len(batch) < config.LIST_HEAL_BATCH
        with db.db_cursor(commit=True) as cur:
            _hold_heal_lease(cur, owner)
            if finished:
                days = 1 if state.get("missed") else config.LIST_HEAL_REPEAT_DAYS
                state = {"next_at": time.time() + days * 86400,
                         "refresh": bool(state.get("healed"))}
            elif pause:
                state["next_at"] = time.time() + pause
            _save_heal_state(cur, state)
        out["finished"] = finished
    except _HealStopped as exc:
        out["skipped"] = str(exc)
    finally:
        db.release_process_lease(_LIST_HEAL_LEASE, owner)
    if out["finished"] and state["refresh"]:
        _refresh_after_heal()
    if out["looked_at"]:
        log.info("heal_short_lists: %s", out)
    return out


# ---------- tournament discovery ----------
_DISCOVERY_SETTING_KEY = "tournament_discovery"


def fetch_tournament_index() -> Optional[list[dict]]:
    """Fetch Limitless Labs' full tournament index (id, type, city, date, started).

    This is the upstream source of truth for "what tournaments exist" — unlike
    scrape_all()/scrape_pending(), which only ever look at rows already in our
    `tournaments` table. Deliberately never cached on disk (unlike fetch()):
    staleness here would defeat the point of discovery.

    Returns the list of tournament entries, or None if the index could not be
    fetched or was malformed after retries.
    """
    headers = {"User-Agent": config.USER_AGENT, "Accept-Language": "en-US,en;q=0.9"}
    backoff = 2.0
    for attempt in range(1, config.REQUEST_MAX_RETRIES + 1):
        try:
            log.info("GET %s (tournament discovery, attempt %d)",
                      config.TOURNAMENT_INDEX_URL, attempt)
            r = requests.get(
                config.TOURNAMENT_INDEX_URL,
                headers=headers,
                timeout=config.REQUEST_TIMEOUT_SECONDS,
            )
            if r.status_code == 200:
                time.sleep(config.REQUEST_DELAY_SECONDS)
                outer = r.json()
                # The API endpoint itself returns the flat shape directly:
                # {"ok": true, "message": [...]}. When the same payload is
                # embedded in a rendered labs.limitlesstcg.com page instead,
                # SvelteKit wraps it one level deeper as
                # {"status":200,...,"body":"{\"ok\":true,\"message\":[...]}"}.
                # Accept either so this keeps working if the fetch route changes.
                body = outer
                if isinstance(outer, dict) and "ok" not in outer and "body" in outer:
                    raw_body = outer.get("body")
                    body = json.loads(raw_body) if isinstance(raw_body, str) else raw_body
                if not isinstance(body, dict) or not body.get("ok"):
                    log.warning("Tournament index response not ok: %r", outer)
                    return None
                message = body.get("message")
                if isinstance(message, list):
                    return message
                log.warning("Tournament index message was not a list: %r", message)
                return None
            log.warning("Status %d for tournament index", r.status_code)
        except (requests.RequestException, ValueError, TypeError, KeyError) as e:
            log.warning("Tournament index fetch/parse error: %s", e)
        if attempt < config.REQUEST_MAX_RETRIES:
            time.sleep(backoff)
            backoff *= 2
    log.error("Failed to fetch tournament index after %d attempts", config.REQUEST_MAX_RETRIES)
    return None


def discover_new_tournaments() -> dict:
    """Check the Limitless Labs tournament index for events newer than the
    highest tournament id we already track, and auto-register the ones that
    match our curation policy (see TOURNAMENT_DISCOVERY_TYPES).

    This is what closes the gap that let "Regional Championship Baltimore" go
    missing in production: nothing else in this codebase ever asks Limitless
    "what tournaments exist" — scrape_all/scrape_pending only re-scrape rows
    already in our table. Newly-added rows land with scrape_status='pending',
    so the very next scrape_pending run (daily, or via the guarded scheduler
    job that calls this first) picks them up automatically.

    Always records what happened — including failures and "nothing new" — in
    the `settings` table under _DISCOVERY_SETTING_KEY, so the Settings page
    can show an admin the last check outcome even when nothing changed.
    """
    checked_at = datetime.now(timezone.utc).isoformat()
    index = fetch_tournament_index()
    if index is None:
        result = {
            "checked_at": checked_at,
            "ok": False,
            "error": "Could not reach the Limitless Labs tournament index.",
            "added": [],
        }
        db.set_setting(_DISCOVERY_SETTING_KEY, json.dumps(result))
        return result

    with db.db_cursor() as cur:
        cur.execute("SELECT url FROM tournaments")
        known_ids = {
            i for i in (_labs_tournament_id(r["url"]) for r in cur.fetchall())
            if i is not None
        }
    highest_known = max(known_ids) if known_ids else 0

    added = []
    for entry in index:
        if not isinstance(entry, dict):
            continue
        tid = entry.get("id")
        if not isinstance(tid, int) or tid <= highest_known:
            continue
        if entry.get("type") not in config.TOURNAMENT_DISCOVERY_TYPES:
            continue
        if not entry.get("started"):
            # Not live upstream yet — a later discovery run will pick it up
            # once Limitless marks it started.
            continue
        url = f"https://labs.limitlesstcg.com/{tid:04d}"
        db.add_tournament(url)
        label = " ".join(
            part for part in (str(entry.get("type") or "").title(), entry.get("city")) if part
        ) or url
        added.append({"id": tid, "url": url, "label": label, "date": entry.get("date")})
        log.info("Tournament discovery: added new tournament %s (%s)", label, url)

    if added:
        db.clear_card_image_cache()
        log.info("Tournament discovery added %d new tournament(s): %s",
                  len(added), [a["label"] for a in added])
    else:
        log.info("Tournament discovery: no new tournaments found (highest known id=%s)",
                  highest_known)

    result = {
        "checked_at": checked_at,
        "ok": True,
        "error": None,
        "added": added,
    }
    db.set_setting(_DISCOVERY_SETTING_KEY, json.dumps(result))
    return result


def last_discovery_result() -> Optional[dict]:
    """Return the outcome of the most recent discover_new_tournaments() run,
    or None if discovery has never run in this database."""
    raw = db.get_setting(_DISCOVERY_SETTING_KEY)
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return None


# ---------- backfill ----------
@scrape_state.fence_import_writes
def scrape_day_stats_backfill() -> dict:
    """One-shot: scrape /decks pages for all successfully scraped tournaments
    that are missing day-stat rows.  Cache-first: if the HTML is already on
    disk we never hit the network.

    Safe to call repeatedly — uses upsert logic.
    Returns a summary dict for logging.
    """
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT id, url FROM tournaments WHERE is_active = 1 "
            "AND scrape_status = 'ok' "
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


@scrape_state.fence_import_writes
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
            "WHERE is_active = 1 AND scrape_status = 'ok' "
            "AND url LIKE '%limitlesstcg.com%'"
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
