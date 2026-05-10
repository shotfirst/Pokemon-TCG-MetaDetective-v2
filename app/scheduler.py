"""APScheduler setup for daily auto-refresh and proactive cache re-warming."""
import logging
from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger

from . import analytics, config, scrape_state, scraper

log = logging.getLogger("metascope.scheduler")


def _guarded_daily_scrape() -> None:
    """Cron entrypoint: respects the process-wide single-flight lock so a
    daily auto-refresh can never overlap with a user-triggered scrape."""
    if not scrape_state.spawn_guarded("daily", scraper.scrape_all):
        log.info("Daily scrape skipped — another scrape is already running")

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
    sched.add_job(
        analytics.warmup_cache,
        trigger=IntervalTrigger(minutes=8),
        id="cache_rewarm",
        replace_existing=True,
        kwargs={"logger": log},
    )
    sched.start()
    log.info("Scheduler started — daily scrape at 00:00 UTC, cache re-warm every 8 min")
