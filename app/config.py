"""Configuration constants for MetaScope."""
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

DATABASE_PATH = os.environ.get("DATABASE_PATH", str(BASE_DIR / "data.db"))
SCRAPE_LOG_PATH = os.environ.get("SCRAPE_LOG_PATH", str(BASE_DIR / "scrape.log"))
CACHE_DIR = os.environ.get("CACHE_DIR", str(BASE_DIR / "cache"))
SCRAPE_INTERVAL_HOURS = int(os.environ.get("SCRAPE_INTERVAL_HOURS", "24"))
LOG_LEVEL = os.environ.get("LOG_LEVEL", "INFO")
SEED_TOURNAMENT_URL = os.environ.get(
    "SEED_TOURNAMENT_URL", "https://labs.limitlesstcg.com/0062"
)
ROTATION_CUTOFF_DATE = os.environ.get("ROTATION_CUTOFF_DATE", "2026-04-20")

# Admin password for settings/scrape endpoints. Override with a strong value
# via the SETTINGS_EDIT_PASSWORD secret in the Replit Secrets panel.
# The fallback "2026" keeps local dev working without requiring the secret.
SETTINGS_EDIT_PASSWORD = os.environ.get("SETTINGS_EDIT_PASSWORD", "2026")
PORT = int(os.environ.get("PORT", "5000"))
HOST = os.environ.get("HOST", "0.0.0.0")

CARD_IMAGE_CACHE_TTL_DAYS = int(os.environ.get("CARD_IMAGE_CACHE_TTL_DAYS", "7"))

REQUEST_DELAY_SECONDS = float(os.environ.get("REQUEST_DELAY_SECONDS", "1.5"))
REQUEST_MAX_RETRIES = int(os.environ.get("REQUEST_MAX_RETRIES", "3"))
REQUEST_TIMEOUT_SECONDS = int(os.environ.get("REQUEST_TIMEOUT_SECONDS", "20"))

USER_AGENT = (
    "MetaScope/1.0 (+https://example.local) "
    "PokemonTCG-MetaDashboard"
)

DIVISIONS = ["masters", "seniors", "juniors"]

# Limitless Labs division URL prefixes: ("internal name", "URL segment")
# Masters lives at the bare base, Seniors at /SR, Juniors at /JR.
LABS_DIVISIONS: list[tuple[str, str]] = [
    ("masters", ""),
    ("seniors", "SR"),
    ("juniors", "JR"),
]

# Decklists are fetched for every player who has a decklist URL — no cap.
# The large sentinel (9999) means "unlimited" in practice; override via env
# if you ever need to restrict it (e.g. during testing).
MAX_DECKLISTS_MASTERS = int(os.environ.get("MAX_DECKLISTS_MASTERS", "9999"))
MAX_DECKLISTS_PER_DIVISION = int(os.environ.get("MAX_DECKLISTS_PER_DIVISION", "9999"))
# Maximum tournament round we'll try to fetch pairings for.
MAX_ROUNDS = int(os.environ.get("MAX_ROUNDS", "20"))
# Parallel workers for decklist HTTP fetches. Each worker sleeps its own
# REQUEST_DELAY_SECONDS after every fetch, so 6 workers ≈ 6× throughput
# without increasing per-connection request rate vs. the target server.
DECKLIST_FETCH_WORKERS = int(os.environ.get("DECKLIST_FETCH_WORKERS", "6"))

# ── [FEATURE: deck-images-players] ───────────────────────────────────────────
# Controls the /api/archetype-images endpoint and the deck thumbnails shown
# in the Players table.  Set env var FEATURE_DECK_IMAGES_IN_PLAYER_LIST=false
# to disable at runtime without a code change.  To roll back entirely, delete
# this block and all code tagged [FEATURE: deck-images-players].
FEATURE_DECK_IMAGES_IN_PLAYER_LIST: bool = (
    os.environ.get("FEATURE_DECK_IMAGES_IN_PLAYER_LIST", "true").lower() != "false"
)
# ── [/FEATURE: deck-images-players] ──────────────────────────────────────────

# ── Tier 1 circuit-breaker: card-image warmup network access ─────────────────
# The 2026-05-15 outage was caused by _warm_card_image_cache() making real
# outbound HTTP requests during startup (cache_only=False).  This flag must
# remain False in production.  Set CARD_IMAGE_WARMUP_ALLOW_NETWORK=true ONLY
# for one-off local backfills — never in a deployed environment.
CARD_IMAGE_WARMUP_ALLOW_NETWORK: bool = (
    os.environ.get("CARD_IMAGE_WARMUP_ALLOW_NETWORK", "false").lower() == "true"
)
