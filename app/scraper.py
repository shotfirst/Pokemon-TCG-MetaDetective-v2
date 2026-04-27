"""Scraper for limitlesstcg.com tournaments.

Fetches tournament metadata, standings, pairings, and decklists.
Stores raw HTML in a local cache directory and inserts data into SQLite.
"""
from __future__ import annotations

import hashlib
import logging
import os
import re
import time
from datetime import datetime
from typing import Optional
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup

from . import config, db


# ----- logging -----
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


# ----- HTTP helpers -----
def _cache_path(url: str) -> str:
    os.makedirs(config.CACHE_DIR, exist_ok=True)
    h = hashlib.sha1(url.encode("utf-8")).hexdigest()
    return os.path.join(config.CACHE_DIR, f"{h}.html")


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
                try:
                    with open(cache_file, "w", encoding="utf-8") as f:
                        f.write(r.text)
                except OSError as e:
                    log.warning("Cache write failed: %s", e)
                return r.text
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


# ----- date helpers -----
DATE_FORMATS = [
    "%B %d, %Y", "%b %d, %Y", "%d %B %Y", "%d %b %Y",
    "%Y-%m-%d", "%d.%m.%Y", "%m/%d/%Y",
]


def parse_date(text: str) -> Optional[str]:
    text = text.strip()
    # Strip ordinals like "20th", "1st"
    text = re.sub(r"(\d+)(st|nd|rd|th)\b", r"\1", text)
    for fmt in DATE_FORMATS:
        try:
            return datetime.strptime(text, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    # Try a regex match for YYYY-MM-DD anywhere
    m = re.search(r"(20\d{2})-(\d{2})-(\d{2})", text)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    # Match Month Day Year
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


# ----- parsing -----
def _absolute(url: str, href: str) -> str:
    return urljoin(url, href)


def _normalize_division(text: str) -> Optional[str]:
    if not text:
        return None
    t = text.strip().lower()
    if "master" in t:
        return "masters"
    if "senior" in t:
        return "seniors"
    if "junior" in t:
        return "juniors"
    return None


def _normalize_archetype(text: str) -> str:
    if not text:
        return "Unknown"
    t = text.strip()
    if not t or t == "-" or t.lower() == "unknown":
        return "Unknown"
    return t


def _parse_record(text: str) -> tuple[int, int, int]:
    """Parse a record string like '7-2' or '7-1-1' or '7 / 2 / 0'."""
    if not text:
        return 0, 0, 0
    nums = re.findall(r"\d+", text)
    if not nums:
        return 0, 0, 0
    w = int(nums[0]) if len(nums) > 0 else 0
    l = int(nums[1]) if len(nums) > 1 else 0
    t = int(nums[2]) if len(nums) > 2 else 0
    return w, l, t


def _parse_result_token(text: str) -> Optional[str]:
    if not text:
        return None
    t = text.strip().upper()
    if t in ("W", "WIN"):
        return "win"
    if t in ("L", "LOSS", "LOSE"):
        return "loss"
    if t in ("T", "TIE", "DRAW", "D"):
        return "tie"
    return None


def parse_tournament_meta(html: str, url: str) -> dict:
    """Extract tournament-level metadata from the main tournament page."""
    soup = BeautifulSoup(html, "lxml")
    meta = {"url": url, "name": None, "date": None, "location": None, "format": None, "division": None}

    # Try common patterns: H1 for name
    h1 = soup.find(["h1", "h2"])
    if h1:
        meta["name"] = h1.get_text(strip=True)

    # Look for the info block — Limitless typically renders date / location / format
    text_blob = soup.get_text(" ", strip=True)
    date_str = parse_date(text_blob[:1000])
    if date_str:
        meta["date"] = date_str

    # Look for explicit info tables / lists with labels
    for el in soup.find_all(["dt", "th", "strong", "span", "div"]):
        label = el.get_text(" ", strip=True).lower().rstrip(":")
        if label in ("date", "tournament date") and el.find_next_sibling():
            d = parse_date(el.find_next_sibling().get_text(" ", strip=True))
            if d:
                meta["date"] = d
        elif label in ("location", "venue") and el.find_next_sibling():
            meta["location"] = el.find_next_sibling().get_text(" ", strip=True)
        elif label in ("format",) and el.find_next_sibling():
            meta["format"] = el.find_next_sibling().get_text(" ", strip=True)

    # Heuristic location/format parsing from infobar text
    info_bar = soup.find(class_=re.compile(r"(infobar|info-bar|tournament-info|meta)", re.I))
    if info_bar:
        info_text = info_bar.get_text(" | ", strip=True)
        if not meta["location"]:
            # Look for patterns like "City, Country"
            m = re.search(r"([A-Z][A-Za-z\s.'-]+,\s*[A-Z][A-Za-z\s.'-]+)", info_text)
            if m:
                meta["location"] = m.group(1)

    return meta


def parse_standings(html: str, base_url: str) -> list[dict]:
    """Extract player standings from a standings table."""
    soup = BeautifulSoup(html, "lxml")
    players: list[dict] = []

    # Find the largest table — Limitless standings tables are typically the main table
    tables = soup.find_all("table")
    standings_table = None
    best_score = 0
    for table in tables:
        rows = table.find_all("tr")
        if len(rows) < 3:
            continue
        # Score by presence of header words
        header_text = " ".join(th.get_text(" ", strip=True).lower() for th in rows[0].find_all(["th", "td"]))
        score = 0
        for kw in ("name", "player", "deck", "record", "place"):
            if kw in header_text:
                score += 1
        score += len(rows)  # bigger tables preferred
        if score > best_score:
            best_score = score
            standings_table = table

    if not standings_table:
        return players

    # Build header map
    rows = standings_table.find_all("tr")
    header_cells = rows[0].find_all(["th", "td"])
    headers = [c.get_text(" ", strip=True).lower() for c in header_cells]

    def col_idx(*candidates: str) -> Optional[int]:
        for cand in candidates:
            for i, h in enumerate(headers):
                if cand in h:
                    return i
        return None

    idx_place = col_idx("place", "rank", "#", "pos")
    idx_name = col_idx("player", "name")
    idx_deck = col_idx("deck", "archetype")
    idx_record = col_idx("record", "score")
    idx_division = col_idx("division", "category")
    idx_day2 = col_idx("day 2", "day2")

    if idx_name is None:
        # Fallback: assume name is column 1 if rank-like exists, else column 0
        idx_name = 1 if idx_place is not None else 0

    for tr in rows[1:]:
        cells = tr.find_all(["td", "th"])
        if not cells:
            continue
        try:
            name_cell = cells[idx_name] if idx_name < len(cells) else cells[0]
        except IndexError:
            continue
        name = name_cell.get_text(" ", strip=True)
        if not name:
            continue

        # Pull profile/decklist links from the row
        profile_url = None
        decklist_url = None
        for a in tr.find_all("a"):
            href = a.get("href", "")
            if not href:
                continue
            full = _absolute(base_url, href)
            txt = a.get_text(" ", strip=True).lower()
            if "/decks/" in href or "decklist" in txt or "list" in txt:
                decklist_url = full
            elif "/players/" in href or "/player/" in href or full not in (base_url,):
                if profile_url is None:
                    profile_url = full

        place = None
        if idx_place is not None and idx_place < len(cells):
            m = re.search(r"\d+", cells[idx_place].get_text(" ", strip=True))
            if m:
                place = int(m.group())

        deck = "Unknown"
        if idx_deck is not None and idx_deck < len(cells):
            deck = _normalize_archetype(cells[idx_deck].get_text(" ", strip=True))

        record = ""
        if idx_record is not None and idx_record < len(cells):
            record = cells[idx_record].get_text(" ", strip=True)
        w, l, t = _parse_record(record)

        division = None
        if idx_division is not None and idx_division < len(cells):
            division = _normalize_division(cells[idx_division].get_text(" ", strip=True))

        day2 = 0
        if idx_day2 is not None and idx_day2 < len(cells):
            d2text = cells[idx_day2].get_text(" ", strip=True).lower()
            if d2text in ("yes", "y", "true", "1", "✓"):
                day2 = 1

        players.append({
            "name": name,
            "division": division,
            "deck_archetype": deck,
            "final_standing": place,
            "record_wins": w,
            "record_losses": l,
            "record_ties": t,
            "day2_flag": day2,
            "profile_url": profile_url,
            "decklist_url": decklist_url,
        })
    return players


def parse_pairings(html: str) -> list[dict]:
    """Extract all rounds and pairings from a pairings page."""
    soup = BeautifulSoup(html, "lxml")
    matches: list[dict] = []

    # Try to find round headings (h2/h3 with "Round N") followed by tables
    round_headings = soup.find_all(re.compile(r"^h[1-6]$"))
    rnd_pattern = re.compile(r"round\s*(\d+)", re.I)

    for h in round_headings:
        m = rnd_pattern.search(h.get_text(" ", strip=True))
        if not m:
            continue
        round_number = int(m.group(1))
        # Find next table
        table = h.find_next("table")
        if not table:
            continue
        for tr in table.find_all("tr")[1:]:
            cells = tr.find_all(["td", "th"])
            if len(cells) < 3:
                continue
            texts = [c.get_text(" ", strip=True) for c in cells]
            # Common columns: table#, p1, score, p2 OR p1, result, p2
            table_num = None
            try:
                if texts[0].isdigit():
                    table_num = int(texts[0])
            except (ValueError, IndexError):
                pass

            # Find player names (cells with non-numeric text)
            name_idxs = [i for i, t in enumerate(texts) if t and not re.fullmatch(r"\d+(\s*-\s*\d+)*", t)]
            if len(name_idxs) < 2:
                continue
            p1 = texts[name_idxs[0]] if table_num is None else texts[name_idxs[0]]
            p2 = texts[name_idxs[-1]]
            # Score / result column
            result = None
            for t in texts:
                if re.fullmatch(r"\d+\s*-\s*\d+(\s*-\s*\d+)?", t):
                    a, b, *rest = re.findall(r"\d+", t)
                    a, b = int(a), int(b)
                    if a > b:
                        result = "win"
                    elif b > a:
                        result = "loss"
                    else:
                        result = "tie"
                    break
                tok = _parse_result_token(t)
                if tok:
                    result = tok
                    break

            if p1 and p2 and p1.lower() != "bye" and p2.lower() != "bye":
                matches.append({
                    "round_number": round_number,
                    "table_number": table_num,
                    "player1_name": p1,
                    "player2_name": p2,
                    "result": result,
                })

    # Fallback: tables organized per-round on separate pages
    if not matches:
        for table in soup.find_all("table"):
            rows = table.find_all("tr")
            if len(rows) < 3:
                continue
            for tr in rows[1:]:
                cells = tr.find_all(["td", "th"])
                if len(cells) < 3:
                    continue
                texts = [c.get_text(" ", strip=True) for c in cells]
                # Skip if no player-like names
                names = [t for t in texts if t and len(t) > 2 and not re.fullmatch(r"[\d\s\-/]+", t)]
                if len(names) < 2:
                    continue
                # No round info
                continue

    return matches


def parse_decklist(html: str) -> list[dict]:
    """Parse a decklist page. Returns list of {card_name, quantity, card_type}."""
    soup = BeautifulSoup(html, "lxml")
    cards: list[dict] = []

    current_type = None
    type_pattern = re.compile(r"(pok[eé]mon|trainer|energy)", re.I)

    # Walk DOM in order to track current section
    for el in soup.find_all(["h1", "h2", "h3", "h4", "h5", "p", "li", "tr", "div", "span"]):
        text = el.get_text(" ", strip=True)
        if not text:
            continue

        # Section header detection
        m = type_pattern.search(text)
        if m and len(text) < 50:
            t = m.group(1).lower()
            if t.startswith("pok"):
                current_type = "Pokemon"
            elif "trainer" in t:
                current_type = "Trainer"
            elif "energy" in t:
                current_type = "Energy"
            continue

        # Card line detection: starts with a quantity number
        # Examples: "4 Charizard ex OBF 125", "2x Iono"
        cm = re.match(r"^\s*(\d{1,2})\s*x?\s+([A-Z].{1,80})$", text)
        if cm and current_type:
            qty = int(cm.group(1))
            if qty < 1 or qty > 60:
                continue
            name = re.sub(r"\s{2,}", " ", cm.group(2)).strip()
            # Strip set codes / numbers at end like " OBF 125"
            name = re.sub(r"\s+[A-Z]{2,5}\s+\d+\s*$", "", name).strip()
            cards.append({
                "card_name": name,
                "quantity": qty,
                "card_type": current_type,
            })

    # Deduplicate by (name, type) — keep highest quantity
    seen: dict[tuple, dict] = {}
    for c in cards:
        key = (c["card_name"].lower(), c["card_type"])
        if key not in seen or c["quantity"] > seen[key]["quantity"]:
            seen[key] = c
    return list(seen.values())


# ----- core scrape orchestration -----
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
    """Wipe player/round/decklist data for re-scrape idempotency."""
    with db.db_cursor(commit=True) as cur:
        cur.execute(
            "DELETE FROM decklists WHERE player_id IN "
            "(SELECT id FROM players WHERE tournament_id = ?)",
            (tournament_id,),
        )
        cur.execute("DELETE FROM rounds WHERE tournament_id = ?", (tournament_id,))
        cur.execute("DELETE FROM players WHERE tournament_id = ?", (tournament_id,))


def _insert_players(tournament_id: int, players: list[dict]) -> dict[str, int]:
    """Insert players, return name → id mapping."""
    name_to_id: dict[str, int] = {}
    with db.db_cursor(commit=True) as cur:
        for p in players:
            cur.execute(
                "INSERT INTO players (tournament_id, name, division, deck_archetype, "
                "final_standing, record_wins, record_losses, record_ties, day2_flag, "
                "decklist_url, profile_url) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    tournament_id, p["name"], p.get("division"), p.get("deck_archetype", "Unknown"),
                    p.get("final_standing"), p.get("record_wins", 0),
                    p.get("record_losses", 0), p.get("record_ties", 0),
                    p.get("day2_flag", 0), p.get("decklist_url"), p.get("profile_url"),
                ),
            )
            pid = cur.lastrowid
            if pid:
                name_to_id[p["name"]] = pid
    return name_to_id


def _insert_rounds(tournament_id: int, matches: list[dict], name_to_id: dict[str, int]) -> None:
    with db.db_cursor(commit=True) as cur:
        for m in matches:
            p1 = name_to_id.get(m.get("player1_name", ""))
            p2 = name_to_id.get(m.get("player2_name", ""))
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


def _insert_decklist(player_id: int, cards: list[dict]) -> None:
    if not cards:
        return
    with db.db_cursor(commit=True) as cur:
        for c in cards:
            cur.execute(
                "INSERT INTO decklists (player_id, card_name, quantity, card_type) "
                "VALUES (?, ?, ?, ?)",
                (player_id, c["card_name"], c["quantity"], c.get("card_type")),
            )


def _candidate_subpages(base_url: str) -> dict:
    """Generate candidate subpage URLs for standings, pairings, divisions."""
    base = base_url.rstrip("/")
    candidates = {
        "standings_all": [base, f"{base}/standings", f"{base}/standings/masters"],
        "pairings_all": [f"{base}/pairings", f"{base}/pairings/1"],
    }
    return candidates


def scrape_tournament(tournament_id: int, force: bool = False) -> bool:
    """Scrape a tournament end-to-end. Returns True on success."""
    with db.db_cursor() as cur:
        cur.execute("SELECT url FROM tournaments WHERE id = ?", (tournament_id,))
        row = cur.fetchone()
    if not row:
        log.error("Tournament id %s not found", tournament_id)
        return False
    url = row["url"]
    log.info("=== Scraping tournament %s (%s) ===", tournament_id, url)
    _mark_status(tournament_id, "in_progress")

    try:
        main_html = fetch(url, force=force)
        if not main_html:
            _mark_status(tournament_id, "failed", "Could not fetch main page")
            return False

        meta = parse_tournament_meta(main_html, url)
        if not meta.get("date"):
            log.warning("No date found for %s — attempting to find via standings page", url)

        # Enforce rotation cutoff
        if meta.get("date") and not is_after_cutoff(meta["date"]):
            msg = f"Tournament date {meta['date']} is before rotation cutoff {config.ROTATION_CUTOFF_DATE}"
            log.warning(msg)
            _save_tournament_meta(tournament_id, meta)
            _mark_status(tournament_id, "rejected_pre_rotation", msg)
            return False

        _save_tournament_meta(tournament_id, meta)

        # Try to fetch standings — try a few candidate URLs
        standings_html = None
        for candidate in [f"{url.rstrip('/')}/standings", url]:
            standings_html = fetch(candidate, force=force)
            if standings_html and "standings" in standings_html.lower():
                break
        if not standings_html:
            standings_html = main_html

        # Parse standings; if division not present in page, try per-division pages
        all_players: list[dict] = []
        per_div_found = False
        for div in config.DIVISIONS:
            div_url = f"{url.rstrip('/')}/standings/{div}"
            div_html = fetch(div_url, force=force)
            if div_html:
                ps = parse_standings(div_html, base_url=url)
                if ps:
                    per_div_found = True
                    for p in ps:
                        if not p.get("division"):
                            p["division"] = div
                    all_players.extend(ps)

        if not per_div_found:
            ps = parse_standings(standings_html, base_url=url)
            for p in ps:
                if not p.get("division"):
                    p["division"] = "masters"
            all_players.extend(ps)

        log.info("Parsed %d players from %s", len(all_players), url)

        # Clear and re-insert
        _clear_existing_data(tournament_id)
        name_to_id = _insert_players(tournament_id, all_players)

        # Pairings — try a single pairings page; if multiple rounds, try numbered subpages
        pairings_pages = [f"{url.rstrip('/')}/pairings"]
        for r in range(1, 16):
            pairings_pages.append(f"{url.rstrip('/')}/pairings/{r}")

        all_matches: list[dict] = []
        seen_pairings = False
        for purl in pairings_pages:
            phtml = fetch(purl, force=force)
            if not phtml:
                continue
            ms = parse_pairings(phtml)
            if ms:
                seen_pairings = True
                all_matches.extend(ms)
            # Don't keep retrying numbered rounds if first /pairings returned everything
            if purl.endswith("/pairings") and ms:
                break

        # Deduplicate matches
        unique = {}
        for m in all_matches:
            key = (m.get("round_number"), m.get("player1_name"), m.get("player2_name"))
            unique[key] = m
        all_matches = list(unique.values())
        log.info("Parsed %d matches from %s", len(all_matches), url)
        _insert_rounds(tournament_id, all_matches, name_to_id)

        # Decklists — only fetch for top players to keep it bounded; LimitlessTCG decklist links
        decklist_count = 0
        for p in all_players[:64]:  # top 64
            if not p.get("decklist_url"):
                continue
            pid = name_to_id.get(p["name"])
            if not pid:
                continue
            d_html = fetch(p["decklist_url"], force=force)
            if not d_html:
                continue
            cards = parse_decklist(d_html)
            if cards:
                _insert_decklist(pid, cards)
                decklist_count += 1
        log.info("Stored decklists for %d players", decklist_count)

        # Compute Day 2 flag heuristically: top 32 with positive record
        with db.db_cursor(commit=True) as cur:
            cur.execute(
                "UPDATE players SET day2_flag = 1 WHERE tournament_id = ? "
                "AND final_standing IS NOT NULL AND final_standing <= 32 "
                "AND record_wins > record_losses",
                (tournament_id,),
            )

        _mark_status(tournament_id, "ok")
        log.info("=== Done scraping tournament %s ===", tournament_id)
        return True

    except Exception as e:  # noqa: BLE001
        log.exception("Scrape failed for %s: %s", url, e)
        _mark_status(tournament_id, "failed", str(e))
        return False


def scrape_all(force: bool = False) -> dict:
    """Scrape all registered tournaments."""
    results = {"ok": 0, "failed": 0, "rejected": 0}
    tournaments = db.list_tournaments()
    for t in tournaments:
        ok = scrape_tournament(t["id"], force=force)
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
    return results


def scrape_pending() -> dict:
    """Scrape any tournaments that have never been scraped."""
    results = {"ok": 0, "failed": 0, "rejected": 0}
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT id FROM tournaments WHERE last_scraped_at IS NULL OR scrape_status = 'pending'"
        )
        ids = [r["id"] for r in cur.fetchall()]
    for tid in ids:
        ok = scrape_tournament(tid)
        if ok:
            results["ok"] += 1
        else:
            results["failed"] += 1
    return results
