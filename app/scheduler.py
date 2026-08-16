"""APScheduler setup for daily auto-refresh and proactive cache re-warming."""
import logging
import threading as _threading
import time as _time
from datetime import datetime, timezone

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger

from . import analytics, backup as _backup, config, scrape_state, scraper

log = logging.getLogger("metascope.scheduler")


def _guarded_daily_backup() -> None:
    """Cron entrypoint: run a DB backup and verify it."""
    try:
        result = _backup.run_backup()
        log.info("Daily backup complete: %s", result)
        verify = _backup.verify_latest_backup()
        log.info("Daily backup verify: verified=%s counts=%s", verify["verified"], verify["backup_counts"])
    except Exception:
        log.exception("Daily backup failed")


def _guarded_daily_scrape() -> None:
    """Cron entrypoint: only scrapes tournaments that are pending or failed —
    never re-scrapes already-ok tournaments. This keeps the daily job fast
    and prevents the 2-hour watchdog from killing a legitimate in-progress run.
    Use the Settings page to manually force a full re-scrape of any tournament."""
    if not scrape_state.spawn_guarded("daily", scraper.scrape_pending):
        log.info("Daily scrape skipped — another scrape is already running")


def _check_stale_scrape() -> None:
    """Watchdog: force-release the scrape lock if it has been held for more
    than 2 hours. This handles cases where the scrape thread was killed
    (e.g. Gunicorn worker recycled) but the in-process lock was not released.
    Large regional tournaments with 2 000+ decklists can legitimately take
    60+ minutes, so 2 hours (7 200 s) is the safe threshold.
    """
    state = scrape_state.status()
    if not state.get("running") or not state.get("started_at"):
        return
    try:
        started = datetime.fromisoformat(
            str(state["started_at"]).rstrip("Z")
        ).replace(tzinfo=timezone.utc)
        age_s = (datetime.now(timezone.utc) - started).total_seconds()
        if age_s > 7200:
            log.error(
                "Scrape watchdog: lock held for %.0f s (>2 h, kind=%s) "
                "— force-releasing lock and sending abort signal.",
                age_s, state.get("kind"),
            )
            scrape_state.end()
            # Signal the orphaned scrape thread to stop at its next checkpoint
            # so it stops making DB writes after losing the lock.
            scrape_state.request_abort()
            from . import db as _db
            _db.reset_stale_in_progress()
    except Exception:
        log.exception("Scrape watchdog check failed (non-fatal)")


def _do_watchdog_and_rewarm() -> None:
    """Actual watchdog + rewarm logic.  Runs in its own daemon thread so it
    can never block APScheduler's thread pool."""
    _check_stale_scrape()
    # Emit RSS + cache size every 8 minutes so memory growth is visible in
    # deployment logs without needing SSH or prod DB access.
    try:
        with open("/proc/self/status") as _f:
            rss_mb = next(
                (round(int(l.split()[1]) / 1024, 1) for l in _f if l.startswith("VmRSS:")),
                None,
            )
    except Exception:
        rss_mb = None
    log.info(
        "Watchdog: RSS=%.0f MB  analytics_cache=%d entries",
        rss_mb or 0,
        len(analytics._cache_store),
    )
    analytics.spawn_warmup_if_idle(logger=log)


def _rewarm_and_watchdog() -> None:
    """APScheduler entry-point for the 8-minute combined watchdog + re-warm job.

    This function returns IMMEDIATELY after spawning a daemon thread.
    APScheduler therefore always sees the job as completed within milliseconds,
    so max_instances=1 never causes subsequent ticks to be skipped — even when
    the actual watchdog or re-warm work takes tens of seconds.

    Previous behaviour (inline execution) caused: a stuck scrape →
    _check_stale_scrape() waits up to 30 s on the SQLite busy timeout →
    APScheduler job function hangs → max_instances=1 skips ALL future ticks →
    watchdog permanently disabled → deadlock.
    """
    _threading.Thread(
        target=_do_watchdog_and_rewarm,
        daemon=True,
        name=f"watchdog-rewarm-{int(_time.time())}",
    ).start()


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
    # Daily database backup at 02:00 UTC (after midnight scrape finishes).
    sched.add_job(
        _guarded_daily_backup,
        trigger=CronTrigger(hour=2, minute=0),
        id="daily_backup",
        replace_existing=True,
        misfire_grace_time=3600,
    )
    sched.start()
    log.info(
        "Scheduler started — daily scrape at 00:00 UTC, "
        "daily backup at 02:00 UTC, "
        "cache re-warm + watchdog every 8 min"
    )
