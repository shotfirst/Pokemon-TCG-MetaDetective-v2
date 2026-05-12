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
}

# Auto-override a lock that has been held for more than this many seconds.
# A full scrape (all divisions, all pairings, all decklists) should complete
# well under 20 minutes. 30 minutes = clearly stuck / orphaned.
_STALE_LOCK_MAX_SECONDS = 1800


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


def end() -> None:
    with _lock:
        _state["running"] = False
        _state["kind"] = None
        _state["tid"] = None
        _state["started_at"] = None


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
