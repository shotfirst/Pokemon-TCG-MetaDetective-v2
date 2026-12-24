"""Single source of truth for Limitless set code → Pokémon TCG API set.id mappings.

To look up the correct set.id for a new code:
  https://api.pokemontcg.io/v2/sets?q=ptcgoCode:XXX&select=id,name,ptcgoCode
The right-hand value must be the TCG API set.id (used in card queries as set.id:VALUE).

Only codes that differ from simple lowercasing need an explicit entry here;
codes whose Limitless code lower-cases to a valid TCG API set.id are handled
automatically by the JS fallback (`key.toLowerCase()`).
"""
from __future__ import annotations

import logging
import time

import requests

from . import db

log = logging.getLogger(__name__)

TCG_API_BASE = "https://api.pokemontcg.io/v2/sets"
_REQUEST_TIMEOUT = 10
_RATE_LIMIT_DELAY = 0.25

# Limitless code (uppercase) → TCG API set.id
SET_CODE_MAP: dict[str, str] = {
    # XY / Mega-Evolution era (special promo sets)
    "MEG": "me1",       # XY: Mega Evolution
    "MEP": "mep",       # Mega Evolution Promos
    "ASC": "me2pt5",    # Ascended Heroes
    "POR": "me3",       # Perfect Order

    # Scarlet & Violet series (codes where Limitless code ≠ TCG API set.id)
    "SVI": "sv1",       # Scarlet & Violet base set
    "PAF": "sv4pt5",    # Paldean Fates — TCG API set.id is "sv4pt5"
    "PFL": "me2",       # Phantasmal Flames — TCG API set.id is "me2"
    "TEF": "sv5",       # Temporal Forces
    "TWM": "sv6",       # Twilight Masquerade
    "SFA": "sv6pt5",    # Shrouded Fable
    "SCR": "sv7",       # Stellar Crown
    "SSP": "sv8",       # Surging Sparks
    "PRE": "sv8pt5",    # Prismatic Evolutions
    "JTG": "sv9",       # Journey Together
    "DRI": "sv10",      # Destined Rivals

    # Special / tournament sets
    "BLK": "zsv10pt5",  # Black Bolt
    "WHT": "rsv10pt5",  # White Flare

    # Mega Evolution sets released after Worlds 2026 data was added
    "CRI": "me4",       # Chaos Rising
    "PBL": "me5",       # Pitch Black
    "30C": "me55",      # 30th Celebration (classic reprints are me55c)
}

# Codes intentionally absent from the TCG API — the lowercase fallback is fine
# and these should NOT be reported as unmapped gaps.
KNOWN_UNMAPPABLE: frozenset[str] = frozenset({
    "MEE",   # Basic-energy promo set — not present in TCG API
    "SVP",   # SV Black Star Promos — not indexed by this code in pokemontcg.io
})


def unmapped_set_codes() -> list[str]:
    """Return distinct set_codes in the decklists table that are not covered
    by SET_CODE_MAP and not whitelisted in KNOWN_UNMAPPABLE.

    An unmapped code means the JS will silently fall back to
    ``code.toLowerCase()``, which may not match a real TCG API set.id,
    causing card images to fail to load.

    Returns a sorted list of uppercase codes that may need an explicit entry
    added to SET_CODE_MAP.
    """
    try:
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT DISTINCT set_code FROM decklists "
                "WHERE set_code IS NOT NULL AND set_code != '' "
                "ORDER BY set_code"
            )
            rows = cur.fetchall()
    except Exception:  # noqa: BLE001
        log.exception("unmapped_set_codes: DB query failed")
        return []

    known = set(SET_CODE_MAP.keys()) | KNOWN_UNMAPPABLE
    result = []
    for row in rows:
        code = (row["set_code"] or "").strip().upper()
        if code and code not in known:
            result.append(code)
    return sorted(result)


def warn_unmapped(logger: logging.Logger | None = None) -> None:
    """Log a WARNING for every set code in the DB not covered by SET_CODE_MAP.

    Called at startup so gaps are visible in the scrape log immediately.
    Pass an explicit *logger* to route messages through a different handler
    (e.g. the scraper's file-backed logger so warnings land in scrape.log).
    """
    dest = logger or log
    gaps = unmapped_set_codes()
    if gaps:
        dest.warning(
            "SET CODE GAPS — card images may fail for %d code(s): %s  "
            "Add them to app/set_codes.py SET_CODE_MAP.",
            len(gaps),
            ", ".join(gaps),
        )
    else:
        dest.info("set_codes: all DB set codes are mapped — no gaps detected")


def validate_api_set_ids(
    api_key: str | None = None,
    logger: logging.Logger | None = None,
) -> bool:
    """Validate every set.id in SET_CODE_MAP against the live Pokémon TCG API.

    Makes one GET request per mapped entry (rate-limited to 4 req/s).
    Logs a WARNING for every 404 or network error, and an INFO summary at the
    end.  Pass an explicit *logger* to route messages into a specific handler
    (e.g. the scraper's file-backed logger so entries land in scrape.log).

    Returns True if all set.ids resolved successfully, False otherwise.
    """
    dest = logger or log
    headers: dict[str, str] = {}
    if api_key:
        headers["X-Api-Key"] = api_key

    failures: list[tuple[str, str, str]] = []

    for lim_code, tcg_id in sorted(SET_CODE_MAP.items()):
        url = f"{TCG_API_BASE}/{tcg_id}"
        try:
            resp = requests.get(url, headers=headers, timeout=_REQUEST_TIMEOUT)
        except requests.RequestException as exc:
            reason = f"network error: {exc}"
            failures.append((lim_code, tcg_id, reason))
            dest.warning(
                "SET ID CHECK — %s → %s FAILED (%s). "
                "Fix: update SET_CODE_MAP in app/set_codes.py.",
                lim_code, tcg_id, reason,
            )
            time.sleep(_RATE_LIMIT_DELAY)
            continue

        if resp.status_code == 200:
            try:
                name = resp.json().get("data", {}).get("name", "?")
            except Exception:
                name = "?"
            dest.info("SET ID CHECK — %s → %s OK (%s)", lim_code, tcg_id, name)
        else:
            reason = f"HTTP {resp.status_code}"
            failures.append((lim_code, tcg_id, reason))
            dest.warning(
                "SET ID CHECK — %s → %s FAILED (%s). "
                "Fix: update SET_CODE_MAP in app/set_codes.py. "
                "Lookup: %s?q=name:<set-name>&select=id,name,ptcgoCode",
                lim_code, tcg_id, reason, TCG_API_BASE,
            )

        time.sleep(_RATE_LIMIT_DELAY)

    total = len(SET_CODE_MAP)
    passed = total - len(failures)
    if failures:
        dest.warning(
            "SET ID CHECK complete — %d/%d passed, %d failure(s): %s",
            passed, total, len(failures),
            ", ".join(f"{lc}->{tid}" for lc, tid, _ in failures),
        )
        return False

    dest.info("SET ID CHECK complete — %d/%d passed, all set IDs are valid.", passed, total)
    return True
