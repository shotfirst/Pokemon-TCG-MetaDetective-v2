"""APScheduler setup for daily auto-refresh and proactive cache re-warming."""
import logging
import threading as _threading
import time as _time

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger

from . import analytics, backup as _backup, config, db, pressure_recovery, scrape_state, scraper

log = logging.getLogger("metascope.scheduler")


def _guarded_daily_backup() -> None:
    """Cron entrypoint: run a DB backup and verify it."""
    from .postgres_backend import backend_name
    if backend_name() == "postgres":
        log.info("Managed PostgreSQL: skipping legacy SQLite daily backup")
        return
    try:
        result = _backup.run_backup()
        log.info("Daily backup complete: %s", result)
        verify = _backup.verify_latest_backup(result["blob_name"])
        log.info("Daily backup verify: verified=%s counts=%s", verify["verified"], verify["backup_counts"])
    except Exception:
        log.exception("Daily backup failed")


def _discover_then_scrape_pending() -> dict:
    """Check Limitless Labs for tournaments we don't know about yet, then run
    the normal pending-scrape pass so anything newly discovered gets scraped
    in the same cycle instead of waiting for tomorrow's run."""
    try:
        discovery = scraper.discover_new_tournaments()
        if discovery.get("added"):
            log.info("Daily discovery added %d new tournament(s)", len(discovery["added"]))
        elif not discovery.get("ok"):
            log.warning("Daily discovery failed: %s", discovery.get("error"))
    except Exception:
        log.exception("Daily tournament discovery failed")
    return scraper.scrape_pending()


def _guarded_daily_scrape() -> None:
    """Cron entrypoint: checks Limitless Labs for newly-published tournaments
    (see scraper.discover_new_tournaments), then scrapes anything pending or
    failed — never re-scrapes already-ok tournaments. This keeps the daily job
    fast and avoids unnecessary upstream work.
    Use the Settings page to manually force a full re-scrape
    of any tournament."""
    if not scrape_state.spawn_guarded("daily", _discover_then_scrape_pending):
        log.info("Daily scrape skipped — another scrape is already running")


def _guarded_decklist_recovery() -> None:
    """Retry missing decklists, including leases left by a prior process.

    This runs periodically instead of only during startup.  A restart can
    happen before a prior lease expires, and an active scrape can temporarily
    defer recovery; the next interval handles both cases without requiring a
    second restart or manual API call.
    """
    if scrape_state.is_running():
        log.info("Decklist recovery skipped — another scrape is running")
        return
    try:
        db.reset_stale_in_progress()
        # Repair unfinished results before generic card fetching takes the
        # shared import lease. A failed core import must not wait for midnight.
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT t.id FROM tournaments t "
                "LEFT JOIN tournament_import_progress ip ON ip.tournament_id = t.id "
                "WHERE t.is_active = 1 AND "
                "(ip.phase IN ('standings', 'pairings') OR "
                "(t.scrape_status IN ('pending', 'failed') AND ip.phase IS NULL "
                "AND NOT EXISTS (SELECT 1 FROM players p "
                "WHERE p.tournament_id = t.id))) LIMIT 1"
            )
            core_pending = cur.fetchone() is not None
        if core_pending:
            scrape_state.spawn_guarded("core-recovery", scraper.scrape_pending)
            return
        # A generic backfill fills the cards, but does not advance failed
        # interrupted tournaments to ok once published decks are complete.
        scraper.recover_interrupted_decklist_imports()
        # Lists that used up their attempts get one more try a day.
        scraper.retry_failed_decklists()
        result = scraper.backfill_missing_decklists()
        log.info("Decklist recovery pass complete: %s", result)
        # Lists and Day 2 results can come out after the first import.
        scraper.spawn_late_event_recheck()
    except Exception:
        log.exception("Decklist recovery pass failed")


def _heal_short_lists() -> None:
    """Read a few lists again that were saved with fewer than 60 cards."""
    try:
        scraper.heal_short_lists()
    except Exception:
        log.exception("Short list pass failed; it goes on at the next run")


def _check_stale_scrape() -> None:
    """Expire stalled or over-budget runs, never a healthy two-hour batch."""
    state = scrape_state.status()
    if not state.get("running") or not state.get("lease_owner"):
        return
    try:
        scrape_state.abort_if_stale(str(state["lease_owner"]))
    except Exception:
        log.exception("Scrape watchdog check failed (non-fatal)")


def _do_watchdog_and_rewarm() -> None:
    """Actual watchdog + rewarm logic.  Runs in its own daemon thread so it
    can never block APScheduler's thread pool."""
    _check_stale_scrape()
    scraper.check_stale_backfill()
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
    # Invalidation under sustained pressure makes warmup impossible. Replace
    # an idle worker even if nobody is currently requesting the dashboard.
    pressure_recovery.request_recycle(
        rss_mb, gunicorn=_running_under_gunicorn()
    )
    analytics.spawn_warmup_if_idle(logger=log)


def _running_under_gunicorn() -> bool:
    from .app import app
    return bool(app.config.get("GUNICORN_WORKER", False))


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
    # Recovery must continue after a restart and after leases expire.  The
    # startup pass still runs sooner (see app.create_app), while this interval
    # handles valid-but-stale leases and temporary scrape contention.
    sched.add_job(
        _guarded_decklist_recovery,
        trigger=IntervalTrigger(
            seconds=config.DECKLIST_IMPORT_RECOVERY_INTERVAL_SECONDS
        ),
        id="decklist_recovery",
        replace_existing=True,
        max_instances=1,
        coalesce=True,
    )
    sched.add_job(
        _heal_short_lists,
        trigger=IntervalTrigger(seconds=config.LIST_HEAL_INTERVAL_SECONDS),
        id="short_list_heal",
        replace_existing=True,
        max_instances=1,
        coalesce=True,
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
