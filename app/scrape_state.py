"""Process-wide single-flight lock for scrape jobs.

All scrape entry points — HTTP routes, the APScheduler daily job, and the
startup `initial_scrape_if_pending` — must go through `spawn_guarded()`
so only one scrape runs at a time across the whole process. Without
this, the scheduler or startup code could overlap with a user-triggered
scrape, multiplying SQLite write contention and HTTP load on the
upstream tournament site.
"""
import logging
import threading
from datetime import datetime, timezone
from typing import Callable, Optional

log = logging.getLogger("metascope.scrape_lock")

_lock = threading.Lock()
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
}

# ---------------------------------------------------------------------------
# Abort signal — set by the watchdog when it force-releases a stale lock.
# The running scrape thread should poll this flag between major phases and
# exit early when set, so it stops writing to the DB after losing the lock.
# ---------------------------------------------------------------------------
_abort_event = threading.Event()


def request_abort() -> None:
    """Signal the current scrape thread to stop at its next checkpoint."""
    _abort_event.set()
    log.warning("Scrape abort signal sent — running thread should stop at next checkpoint.")


def is_abort_requested() -> bool:
    """Return True if the watchdog has requested the current scrape to abort."""
    return _abort_event.is_set()


def clear_abort() -> None:
    """Clear the abort signal. Called by spawn_guarded before each new scrape."""
    _abort_event.clear()


# Auto-override a lock that has been held for more than this many seconds.
# A large regional tournament can have 2 000+ players with published decklists;
# fetching them at ~1.6 s each takes up to ~60 minutes.  2 hours (7 200 s) is
# a safe upper bound — anything beyond that is clearly stuck or orphaned.
_STALE_LOCK_MAX_SECONDS = 7200


def status() -> dict:
    with _lock:
        return dict(_state)


def is_running() -> bool:
    with _lock:
        return bool(_state["running"])


def try_begin(kind: str, tid: Optional[int] = None) -> bool:
    """Acquire the single-flight slot. Returns False if a scrape is running.

    Auto-overrides a stale lock held for more than _STALE_LOCK_MAX_SECONDS
    so a crashed/stuck scrape can never permanently block new ones.
    """
    with _lock:
        if _state["running"]:
            started_at = _state.get("started_at")
            if started_at:
                try:
                    started = datetime.fromisoformat(
                        str(started_at).rstrip("Z")
                    ).replace(tzinfo=timezone.utc)
                    age_s = (datetime.now(timezone.utc) - started).total_seconds()
                    if age_s > _STALE_LOCK_MAX_SECONDS:
                        log.warning(
                            "try_begin: auto-overriding stale lock "
                            "(age=%.0f s, kind=%s) for new kind=%s",
                            age_s, _state.get("kind"), kind,
                        )
                        # Fall through to acquire below.
                    else:
                        return False
                except Exception:
                    return False
            else:
                return False
        _state["running"] = True
        _state["kind"] = kind
        _state["tid"] = tid
        _state["started_at"] = (
            datetime.now(timezone.utc).isoformat(timespec="seconds")
        )
        return True


def set_phase(phase: str, tournament_name: Optional[str] = None) -> None:
    """Update the current scrape phase label shown to the user."""
    with _lock:
        _state["phase"] = phase
        if tournament_name is not None:
            _state["tournament_name"] = tournament_name


def begin_pairings(total_rounds: int, tournament_name: Optional[str] = None) -> None:
    """Signal that the pairings-fetch phase is starting."""
    with _lock:
        _state["phase"] = "pairings"
        _state["pairings_done"] = 0
        _state["pairings_total"] = total_rounds
        if tournament_name is not None:
            _state["tournament_name"] = tournament_name


def increment_pairings_done() -> None:
    """Increment count of pairing-rounds successfully processed."""
    with _lock:
        _state["pairings_done"] = int(_state.get("pairings_done") or 0) + 1


def begin_decklists(total: int, tournament_name: Optional[str] = None) -> None:
    """Signal that the decklist-fetch phase is starting with `total` items."""
    with _lock:
        _state["phase"] = "decklists"
        _state["decklists_total"] = total
        _state["decklists_fetched"] = 0
        if tournament_name is not None:
            _state["tournament_name"] = tournament_name


def increment_decklists_fetched() -> None:
    """Increment the count of decklists successfully inserted."""
    with _lock:
        _state["decklists_fetched"] = int(_state.get("decklists_fetched") or 0) + 1


def end() -> None:
    with _lock:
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


def _runner(target: Callable, args: tuple) -> None:
    try:
        target(*args)
    except Exception:
        log.exception("scrape worker crashed")
    finally:
        end()


def spawn_guarded(kind: str, target: Callable, *args, tid: Optional[int] = None) -> bool:
    """Acquire the lock and spawn `target` in a daemon thread.

    Returns False (without spawning) if a scrape is already running.
    Releases the lock if `Thread.start()` itself raises (resource
    exhaustion etc.) so the lock can never get stuck in `running=True`.
    """
    if not try_begin(kind, tid):
        return False
    # Clear any leftover abort signal from a previous watchdog force-release
    # so the new scrape starts clean.
    clear_abort()
    try:
        threading.Thread(
            target=_runner, args=(target, args), daemon=True,
            name=f"scrape-{kind}",
        ).start()
    except Exception:
        log.exception("Failed to start scrape thread for kind=%s", kind)
        end()
        raise
    return True
