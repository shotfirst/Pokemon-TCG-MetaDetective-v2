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
# Normal warmup completes in <15 s; 120 s gives a 8× safety margin while
# ensuring a stuck run (hung network call, slow SQL) never permanently blocks
# all future re-warm attempts.
_WARMUP_TIMEOUT_S = 120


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

    The warmup is run in a daemon thread with a hard timeout so that a stuck
    network call or slow SQL query can never permanently occupy this scheduler
    slot and block all future re-warm attempts.  If the thread is still alive
    after _WARMUP_TIMEOUT_S seconds we log a warning and return — the daemon
    thread will either finish on its own or be cleaned up when the process
    exits.  max_instances=2 on this job means a subsequent 8-minute tick can
    start a fresh warmup even while the previous (possibly stuck) thread is
    still running in the background.
    """
    _check_stale_scrape()
    t = threading.Thread(
        target=analytics.warmup_cache,
        kwargs={"logger": log},
        daemon=True,
        name="cache-rewarm",
    )
    t.start()
    t.join(timeout=_WARMUP_TIMEOUT_S)
    if t.is_alive():
        log.warning(
            "warmup_cache() did not finish within %d s — releasing scheduler "
            "slot. A stuck network call or SQL query may be blocking the "
            "warmup thread in the background.",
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
        max_instances=2,
    )
    sched.start()
    log.info(
        "Scheduler started — daily scrape at 00:00 UTC, "
        "cache re-warm + watchdog every 8 min"
    )
