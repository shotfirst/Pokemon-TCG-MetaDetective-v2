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
# Active production corpus boundary. Tournaments before this date remain
# stored for historical inspection but are excluded from default analytics.
ACTIVE_TOURNAMENT_CUTOFF_DATE = os.environ.get(
    "ACTIVE_TOURNAMENT_CUTOFF_DATE", "2026-05-29"
)
# Worlds 2026 starts the current competitive season.  The next rotation
# boundary is explicit so the season label and default meta scope can change
# without another data reset.
WORLDS_2026_TOURNAMENT_URL = os.environ.get(
    "WORLDS_2026_TOURNAMENT_URL",
    "https://labs.limitlesstcg.com/0071/standings",
)
META_SEASON_START_DATE = os.environ.get("META_SEASON_START_DATE", "2026-08-28")
# Exclusive boundary: dates from April 1 through April 7 remain in the
# Worlds-era grouping.
META_ROTATION_DATE = os.environ.get("META_ROTATION_DATE", "2027-04-08")
META_CURRENT_SEASON_LABEL = os.environ.get(
    "META_CURRENT_SEASON_LABEL", "2027 season"
)
META_PREVIOUS_SEASON_LABEL = os.environ.get(
    "META_PREVIOUS_SEASON_LABEL", "2026 season"
)
META_NEXT_SEASON_LABEL = os.environ.get(
    "META_NEXT_SEASON_LABEL", "2028 season"
)

# Tournament auto-discovery: labs.limitlesstcg.com exposes a full tournament
# index (id, type, city, date, started) that scrape_all/scrape_pending never
# look at — those only ever re-scrape rows already in our `tournaments`
# table. Checking this index catches a brand-new regional/international/
# Worlds event the moment it goes live upstream, instead of relying on a
# human noticing it's missing and pasting the URL into Settings.
TOURNAMENT_INDEX_URL = os.environ.get(
    "TOURNAMENT_INDEX_URL",
    "https://mew.limitlesstcg.com/labs/data/tcg/tournaments",
)
# Only these tournament types are auto-registered. This mirrors the manual
# curation already applied to the tournaments table today — e.g. "special"
# side events (Lima, Turin) were never added even though standard regionals
# from the same window were — so discovery must not silently start pulling
# in event types nobody has vetted for the corpus.
TOURNAMENT_DISCOVERY_TYPES = frozenset(
    t.strip() for t in os.environ.get(
        "TOURNAMENT_DISCOVERY_TYPES", "regional,international,worlds"
    ).split(",") if t.strip()
)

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
# A claimed player is eligible for recovery after this lease expires.  The
# window is longer than the HTTP timeout plus all request retries.
DECKLIST_JOB_LEASE_SECONDS = int(os.environ.get("DECKLIST_JOB_LEASE_SECONDS", "300"))
DECKLIST_RECOVERY_LEASE_SECONDS = int(
    os.environ.get("DECKLIST_RECOVERY_LEASE_SECONDS", "7200")
)
SCRAPE_PROCESS_LEASE_SECONDS = int(
    os.environ.get("SCRAPE_PROCESS_LEASE_SECONDS", "180")
)
# Targeted recovery leases survive a process restart and are reclaimed by
# the recurring recovery pass after this interval.
DECKLIST_IMPORT_LEASE_SECONDS = int(
    os.environ.get("DECKLIST_IMPORT_LEASE_SECONDS", "900")
)
DECKLIST_IMPORT_MAX_RETRIES = int(
    os.environ.get("DECKLIST_IMPORT_MAX_RETRIES", "3")
)
DECKLIST_IMPORT_RECOVERY_INTERVAL_SECONDS = int(
    os.environ.get(
        "DECKLIST_IMPORT_RECOVERY_INTERVAL_SECONDS",
        str(max(1, min(60, DECKLIST_IMPORT_LEASE_SECONDS // 2))),
    )
)
# A backfill pass that holds the in-process lock this long with no committed
# progress (no player completed/failed) is treated as stuck — an HTTP fetch
# hung, or the worker thread died without releasing the lock — and is
# force-released so every other caller stops silently skipping. Mirrors the
# scrape watchdog's stale-lock override in scrape_state.py.
BACKFILL_STUCK_SECONDS = int(os.environ.get("BACKFILL_STUCK_SECONDS", "1200"))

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

# ── Field base ───────────────────────────────────────────────────────────────
# An event counts in shares, the cut index and trends once this share of its
# players in a division has a named deck. Below it, the event is reported as
# missing instead of filling the field with "Unknown".
FIELD_NAMED_MIN_SHARE: float = float(os.environ.get("FIELD_NAMED_MIN_SHARE", "0.5"))

# ── Late lists ───────────────────────────────────────────────────────────────
# Finished events whose lists or Day 2 results were missing are looked at again
# until they are this old, at most once per interval and one event at a time.
LATE_EVENT_MAX_AGE_DAYS = int(os.environ.get("LATE_EVENT_MAX_AGE_DAYS", "60"))
LATE_EVENT_RECHECK_HOURS = float(os.environ.get("LATE_EVENT_RECHECK_HOURS", "12"))
# Lists that used up their attempts get one more try per interval, this many
# players per recovery pass.
FAILED_LIST_RETRY_HOURS = float(os.environ.get("FAILED_LIST_RETRY_HOURS", "24"))
FAILED_LIST_RETRY_BATCH = int(os.environ.get("FAILED_LIST_RETRY_BATCH", "150"))

# ── Lists saved short ────────────────────────────────────────────────────────
# Lists that do not add to 60 cards are read again in the background: this many
# looked at and this many pages asked for per run, one run per interval.
LIST_HEAL_INTERVAL_SECONDS = int(os.environ.get("LIST_HEAL_INTERVAL_SECONDS", "120"))
LIST_HEAL_BATCH = int(os.environ.get("LIST_HEAL_BATCH", "40"))
LIST_HEAL_FETCHES = int(os.environ.get("LIST_HEAL_FETCHES", "15"))
LIST_HEAL_BATCH_SECONDS = int(os.environ.get("LIST_HEAL_BATCH_SECONDS", "60"))
# Longer than one page with every retry, so a slow page never loses the lease.
LIST_HEAL_LEASE_SECONDS = int(os.environ.get("LIST_HEAL_LEASE_SECONDS", "300"))
LIST_HEAL_PAUSE_SECONDS = int(os.environ.get("LIST_HEAL_PAUSE_SECONDS", "1800"))
LIST_HEAL_REPEAT_DAYS = float(os.environ.get("LIST_HEAL_REPEAT_DAYS", "7"))

# ── Release 2 feature flags ──────────────────────────────────────────────────
# A flag set to False hides its UI block and skips its compute; the API returns
# the key as null and lists the flag under "disabled". field_stats must stay on.
FEATURE_FLAGS: dict[str, bool] = {
    "field_stats": True,
    "signal_cards": True,
    "matrix_mobile_list": True,
    "round_by_round": True,
    "version_choices": True,
    "card_trend": True,
    "card_lift": True,
}
