"""APScheduler setup for daily auto-refresh."""
import logging
from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger

from . import config, scraper

log = logging.getLogger("metascope.scheduler")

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
    # Daily at midnight UTC
    sched.add_job(
        scraper.scrape_all,
        trigger=CronTrigger(hour=0, minute=0),
        id="daily_scrape",
        replace_existing=True,
        misfire_grace_time=3600,
    )
    sched.start()
    log.info("Scheduler started — daily scrape at 00:00 UTC")
