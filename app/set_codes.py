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

from . import db

log = logging.getLogger(__name__)

# Limitless code (uppercase) → TCG API set.id
SET_CODE_MAP: dict[str, str] = {
    # XY / Mega-Evolution era (special promo sets)
    "MEG": "me1",       # XY: Mega Evolution
    "ASC": "me2pt5",    # Ascended Heroes
    "POR": "me3",       # Perfect Order

    # Scarlet & Violet series (codes where Limitless code ≠ TCG API set.id)
    "SVI": "sv1",       # Scarlet & Violet base set
    "PFL": "paf",       # Paldean Fates (sv4.5)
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
}

# Codes intentionally absent from the TCG API — the lowercase fallback is fine
# and these should NOT be reported as unmapped gaps.
KNOWN_UNMAPPABLE: frozenset[str] = frozenset({
    "MEE",   # Basic-energy promo set — not present in TCG API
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
