"""Process-wide single-flight lock for scrape jobs.

All scrape entry points — HTTP routes, the APScheduler daily job, and the
startup `initial_scrape_if_pending` — must go through `spawn_guarded()`
so only one scrape runs at a time across the whole process. Without
this, the scheduler or startup code could overlap with a user-triggered
scrape, multiplying SQLite write contention and HTTP load on the
upstream tournament site.
"""
import logging
import os
import threading
import time
import uuid
from datetime import datetime, timezone
from functools import wraps
from typing import Callable, Optional

log = logging.getLogger("metascope.scrape_lock")

_lock = threading.RLock()
_worker = threading.local()
_recycling = False
_state: dict[str, object] = {
    "running": False,
    "kind": None,
    "tid": None,
    "started_at": None,
    "phase": None,           # "standings" | "pairings" | "decklists"
    "tournament_name": None, # human-readable name of current tournament
    "pairings_done": 0,      # pairing-rounds fetched so far
    "pairings_total": 0,     # total pairing-rounds expected (divs × max_round)
    "decklists_fetched": 0,
    "decklists_total": 0,
    "lease_owner": None,
    "started_monotonic": None,
    "last_progress_monotonic": None,
}

# ---------------------------------------------------------------------------
# Abort signal — set by the watchdog when it force-releases a stale lock.
# The running scrape thread should poll this flag between major phases and
# exit early when set, so it stops writing to the DB after losing the lock.
# ---------------------------------------------------------------------------
_abort_event = threading.Event()


def request_abort() -> None:
    """Signal the current scrape thread to stop at its next checkpoint."""
    getattr(_worker, "abort_event", _abort_event).set()
    log.warning("Scrape abort signal sent — running thread should stop at next checkpoint.")


def is_abort_requested() -> bool:
    """Return True if the watchdog has requested the current scrape to abort."""
    return getattr(_worker, "abort_event", _abort_event).is_set()


def clear_abort() -> None:
    """Clear this thread's signal; new runs receive a separate event."""
    getattr(_worker, "abort_event", _abort_event).clear()


def fence_import_writes(target: Callable) -> Callable:
    """Keep every durable tournament write tied to the originating run."""
    @wraps(target)
    def fenced(*args, **kwargs):
        from . import db
        owner = getattr(_worker, "owner", None)
        event = getattr(_worker, "abort_event", _abort_event)
        try:
            with db.import_write_fence(owner, event):
                if event.is_set():
                    return False
                return target(*args, **kwargs)
        except db.ImportWriteCancelled:
            # In particular, never mark the replacement's tournament failed.
            log.info("Discarded late import work after cancellation/lease loss")
            return False
    return fenced


# Multi-tournament batches can legitimately exceed two hours. Bound idle time
# separately from total runtime; use monotonic time so clock changes are safe.
_STALL_MAX_SECONDS = 30 * 60
_RUN_MAX_SECONDS = 24 * 60 * 60


def _timeout_reason(now: float) -> Optional[str]:
    if now - float(_state["started_monotonic"]) >= _RUN_MAX_SECONDS:
        return "maximum runtime"
    if now - float(_state["last_progress_monotonic"]) >= _STALL_MAX_SECONDS:
        return "no progress"
    return None


def abort_if_stale(owner: str) -> bool:
    """Atomically recheck progress and expire only the observed run.

    Never act on a scheduler snapshot alone: the worker may have progressed
    or a replacement may have acquired the slot since that snapshot.
    """
    with _lock:
        if not _state["running"] or _state["lease_owner"] != owner:
            return False
        now = time.monotonic()
        reason = _timeout_reason(now)
        if reason is None:
            return False
        log.error(
            "Scrape watchdog: %s (kind=%s, owner=%s, age=%.0fs, idle=%.0fs)",
            reason, _state["kind"], owner,
            now - float(_state["started_monotonic"]),
            now - float(_state["last_progress_monotonic"]),
        )
        # Keep the old thread's event set even after a replacement starts.
        _abort_event.set()
        tournament_id = _state["tid"]
        end(owner)
        # Preserve durable phase/round checkpoints. The DB helper resets only
        # interrupted statuses/claims and skips work owned by another process.
        from . import db
        db.reset_stale_in_progress(
            stop_reason="runtime_budget" if reason == "maximum runtime" else "stalled",
            tournament_id=tournament_id,
        )
        return True


def status() -> dict:
    with _lock:
        return dict(_state)


def is_running() -> bool:
    with _lock:
        return bool(_state["running"])


def try_begin(kind: str, tid: Optional[int] = None) -> bool:
    """Acquire the single-flight slot. Returns False if a scrape is running.

    Reclaims only runs which violate the same progress policy as the watchdog.
    """
    global _abort_event
    with _lock:
        if _recycling:
            return False
        if _state["running"]:
            if not abort_if_stale(str(_state["lease_owner"])):
                return False
        owner = f"scrape:{os.getpid()}:{threading.get_ident()}:{uuid.uuid4().hex}"
        try:
            from . import config, db
            if not db.acquire_process_lease(
                "scrape-runner", owner, config.SCRAPE_PROCESS_LEASE_SECONDS
            ):
                return False
        except Exception:
            log.exception("Could not acquire the cross-process scrape lease")
            return False
        _state["running"] = True
        _state["kind"] = kind
        _state["tid"] = tid
        _state["started_at"] = (
            datetime.now(timezone.utc).isoformat(timespec="seconds")
        )
        _state["lease_owner"] = owner
        now = time.monotonic()
        _state["started_monotonic"] = now
        _state["last_progress_monotonic"] = now
        _abort_event = threading.Event()
        return True


def reserve_idle_recycle() -> bool:
    """Block new scrapes only when no scrape currently owns this worker."""
    global _recycling
    with _lock:
        if _recycling or _state["running"]:
            return False
        _recycling = True
        return True


def cancel_idle_recycle() -> None:
    """Allow scrapes again if signaling the worker failed."""
    global _recycling
    with _lock:
        _recycling = False


def set_phase(phase: str, tournament_name: Optional[str] = None) -> None:
    """Update the current scrape phase label shown to the user."""
    with _lock:
        if not _owns_current_run():
            return
        changed = (
            _state["phase"] != phase
            or (tournament_name is not None
                and _state["tournament_name"] != tournament_name)
        )
        _state["phase"] = phase
        if tournament_name is not None:
            _state["tournament_name"] = tournament_name
        if changed:
            _record_progress()


def set_active_tournament(tournament_id: int) -> None:
    """Identify the current event even when running a multi-tournament batch."""
    with _lock:
        if _owns_current_run():
            _state["tid"] = tournament_id


def begin_pairings(total_rounds: int, tournament_name: Optional[str] = None) -> None:
    """Signal that the pairings-fetch phase is starting."""
    with _lock:
        if not _owns_current_run():
            return
        _state["phase"] = "pairings"
        _state["pairings_done"] = 0
        _state["pairings_total"] = total_rounds
        if tournament_name is not None:
            _state["tournament_name"] = tournament_name
        _record_progress()


def increment_pairings_done() -> None:
    """Increment count of pairing-rounds successfully processed."""
    with _lock:
        if not _owns_current_run():
            return
        _state["pairings_done"] = int(_state.get("pairings_done") or 0) + 1
        _record_progress()


def begin_decklists(total: int, tournament_name: Optional[str] = None) -> None:
    """Signal that the decklist-fetch phase is starting with `total` items."""
    with _lock:
        if not _owns_current_run():
            return
        _state["phase"] = "decklists"
        _state["decklists_total"] = total
        _state["decklists_fetched"] = 0
        if tournament_name is not None:
            _state["tournament_name"] = tournament_name
        _record_progress()


def increment_decklists_fetched() -> None:
    """Increment the count of decklists successfully inserted."""
    with _lock:
        if not _owns_current_run():
            return
        _state["decklists_fetched"] = int(_state.get("decklists_fetched") or 0) + 1
        _record_progress()


def renew_lease() -> None:
    """Record a completed batch even when none of its decklists parsed.

    This is a work-completion checkpoint, not a timer heartbeat.
    """
    with _lock:
        if _owns_current_run():
            _record_progress()


def _owns_current_run() -> bool:
    return bool(_state["running"]) and not is_abort_requested() and (
        getattr(_worker, "owner", _state["lease_owner"]) == _state["lease_owner"]
    )


def _record_progress() -> None:
    _state["last_progress_monotonic"] = time.monotonic()
    _renew_process_lease()


def _renew_process_lease() -> None:
    owner = _state.get("lease_owner")
    if not owner:
        return
    try:
        from . import config, db
        renewed = db.renew_process_lease(
            "scrape-runner", str(owner), config.SCRAPE_PROCESS_LEASE_SECONDS
        )
        if not renewed:
            # A different process reclaimed the expired lease. Do not let this
            # worker keep writing as if it still owns the import.
            request_abort()
    except Exception:
        log.exception("Could not renew the cross-process scrape lease")


def end(owner: Optional[str] = None) -> None:
    from . import db
    with _lock:
        expected_owner = owner or getattr(_worker, "owner", None)
        if expected_owner is not None and _state["lease_owner"] != expected_owner:
            return
        owner = _state.get("lease_owner")
        if owner:
            db.release_process_lease("scrape-runner", str(owner))
        _state["running"] = False
        _state["kind"] = None
        _state["tid"] = None
        _state["started_at"] = None
        _state["phase"] = None
        _state["tournament_name"] = None
        _state["pairings_done"] = 0
        _state["pairings_total"] = 0
        _state["decklists_fetched"] = 0
        _state["decklists_total"] = 0
        _state["lease_owner"] = None
        _state["started_monotonic"] = None
        _state["last_progress_monotonic"] = None


def _runner(target: Callable, args: tuple, owner: str, abort_event: threading.Event) -> None:
    _worker.owner = owner
    _worker.abort_event = abort_event
    try:
        if abort_event.is_set():
            return
        target(*args)
    except Exception:
        log.exception("scrape worker crashed")
    finally:
        try:
            end(owner)
        finally:
            del _worker.owner
            del _worker.abort_event


def spawn_guarded(kind: str, target: Callable, *args, tid: Optional[int] = None) -> bool:
    """Acquire the lock and spawn `target` in a daemon thread.

    Returns False (without spawning) if a scrape is already running.
    Releases the lock if `Thread.start()` itself raises (resource
    exhaustion etc.) so the lock can never get stuck in `running=True`.
    """
    with _lock:
        if not try_begin(kind, tid):
            return False
        owner = str(_state["lease_owner"])
        abort_event = _abort_event
    try:
        threading.Thread(
            target=_runner, args=(target, args, owner, abort_event), daemon=True,
            name=f"scrape-{kind}",
        ).start()
    except Exception:
        log.exception("Failed to start scrape thread for kind=%s", kind)
        end(owner)
        raise
    return True
