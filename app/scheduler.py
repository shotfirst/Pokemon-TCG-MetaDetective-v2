"""APScheduler setup for daily auto-refresh and proactive cache re-warming."""
import logging
import threading
from datetime import datetime, timezone

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger

from . import analytics, config, scrape_state, scraper

log = logging.getLogger("metascope.scheduler")

# Hard ceiling on how long a single warmup run may occupy its scheduler slot.
# With the reduced warmup scope (all-tournaments only, ~80 calls) this should
# complete in <60 s even on production's large DB.  120 s gives a 2× margin.
_WARMUP_TIMEOUT_S = 120

# Thread-reference guard: track the daemon thread by object so we can check
# whether it is still alive at the START of the next tick.  This is the
# correct fix for thread accumulation:
#
#   trylock.release() in a `finally` block releases the lock after the
#   timeout even though the old thread is still running, allowing a new
#   thread to start.  After N ticks we have N threads all hitting the DB
#   simultaneously → escalating contention → gunicorn deadlock → crash.
#
#   Instead: store the thread reference.  If it's still alive at the next
#   tick, skip entirely.  The thread will finish on its own and the tick
#   after that will start a fresh one.
_warmup_thread: threading.Thread | None = None


def _guarded_daily_scrape() -> None:
    """Cron entrypoint: respects the process-wide single-flight lock so a
    daily auto-refresh can never overlap with a user-triggered scrape."""
    if not scrape_state.spawn_guarded("daily", scraper.scrape_all):
        log.info("Daily scrape skipped — another scrape is already running")


def _check_stale_scrape() -> None:
    """Watchdog: force-release the scrape lock if it has been held for more
    than 30 minutes. This handles cases where the scrape thread was killed
    (e.g. Gunicorn worker recycled) but the in-process lock was not released.
    """
    state = scrape_state.status()
    if not state.get("running") or not state.get("started_at"):
        return
    try:
        started = datetime.fromisoformat(
            str(state["started_at"]).rstrip("Z")
        ).replace(tzinfo=timezone.utc)
        age_s = (datetime.now(timezone.utc) - started).total_seconds()
        if age_s > 1800:
            log.error(
                "Scrape watchdog: lock held for %.0f s (>30 min, kind=%s) "
                "— force-releasing to unblock new scrapes.",
                age_s, state.get("kind"),
            )
            scrape_state.end()
            from . import db as _db
            _db.reset_stale_in_progress()
    except Exception:
        log.exception("Scrape watchdog check failed (non-fatal)")


def _rewarm_and_watchdog() -> None:
    """Combined 8-minute job: watchdog check + cache re-warm.

    The warmup runs in a daemon thread.  We track the thread by reference so
    that if the previous run is still alive we skip this tick entirely — no
    new thread is spawned, no lock is needed.  This is the correct guard
    against thread accumulation: a trylock that releases in `finally` still
    allows a new thread to start while the old one is running.
    """
    global _warmup_thread
    _check_stale_scrape()

    if _warmup_thread is not None and _warmup_thread.is_alive():
        log.info(
            "cache re-warm skipped — previous warmup thread still running "
            "(started as '%s')", _warmup_thread.name,
        )
        return

    _warmup_thread = threading.Thread(
        target=analytics.warmup_cache,
        kwargs={"logger": log},
        daemon=True,
        name="cache-rewarm",
    )
    _warmup_thread.start()
    _warmup_thread.join(timeout=_WARMUP_TIMEOUT_S)
    if _warmup_thread.is_alive():
        log.warning(
            "warmup_cache() did not finish within %d s — scheduler slot "
            "released.  Next tick will skip if thread is still alive.",
            _WARMUP_TIMEOUT_S,
        )


_scheduler: BackgroundScheduler | None = None


def get_scheduler() -> BackgroundScheduler:
    global _scheduler
    if _scheduler is None:
        _scheduler = BackgroundScheduler(daemon=True, timezone="UTC")
    return _scheduler


def start_scheduler() -> None:
    sched = get_scheduler()
    if sched.running:
        return
    # Daily at midnight UTC — full scrape of all tournaments.
    sched.add_job(
        _guarded_daily_scrape,
        trigger=CronTrigger(hour=0, minute=0),
        id="daily_scrape",
        replace_existing=True,
        misfire_grace_time=3600,
    )
    # Proactive cache re-warm every 8 minutes — before the 10-minute TTL
    # expires — so users never hit a cold-cache thundering herd mid-session.
    # Also runs the scrape watchdog to prevent stale locks.
    sched.add_job(
        _rewarm_and_watchdog,
        trigger=IntervalTrigger(minutes=8),
        id="cache_rewarm",
        replace_existing=True,
        max_instances=1,
    )
    sched.start()
    log.info(
        "Scheduler started — daily scrape at 00:00 UTC, "
        "cache re-warm + watchdog every 8 min"
    )
