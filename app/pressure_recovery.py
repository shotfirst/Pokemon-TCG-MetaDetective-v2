"""Replace a memory-constrained Gunicorn worker after scrape cache invalidation."""
import ctypes
import gc
import logging
import os
import signal
import threading
import time

from . import analytics, scrape_state

log = logging.getLogger("metascope.pressure_recovery")
RSS_LIMIT_MB = analytics.COLD_QUERY_RSS_LIMIT_MB
# Above this, pages left by finished work go back after each request.
TIDY_ABOVE_MB = 200


def limit_heap_arenas(count: int = 2) -> None:
    """glibc gives busy threads heaps of their own, and each keeps its freed
    pages. Two heaps are plenty for work that runs a few queries at a time."""
    try:
        ctypes.CDLL(None).mallopt(-8, count)  # M_ARENA_MAX
    except (AttributeError, OSError):
        pass


_last_release = 0.0
_release_lock = threading.Lock()


def release_memory() -> None:
    """Hand freed heap pages back to the system, at most every two seconds.

    Python frees the rows of a finished query but glibc keeps the pages, so
    the process can look full long after the work is done. Nothing in use is
    touched. A no-op where malloc_trim does not exist.
    """
    global _last_release
    if not _release_lock.acquire(blocking=False):
        return
    try:
        if time.monotonic() - _last_release < 2:
            return
        gc.collect()
        try:
            ctypes.CDLL(None).malloc_trim(0)
        except (AttributeError, OSError):
            pass
        _last_release = time.monotonic()
    finally:
        _release_lock.release()


def request_recycle(rss_mb: float | None, *, gunicorn: bool) -> bool:
    """Arrange a single graceful replacement; never terminate an active scrape.

    A new worker starts with a fresh heap and can rebuild analytics below the
    admission threshold. Flask's standalone server has no worker supervisor,
    so it must not receive this signal.
    """
    if (not gunicorn or rss_mb is None or rss_mb <= RSS_LIMIT_MB
            or not analytics.pressure_recovery_pending()):
        return False
    if not scrape_state.reserve_idle_recycle():
        return False

    def _terminate():
        try:
            # Let the 503 response finish before asking Gunicorn to replace us.
            time.sleep(1)
            log.warning("Recycling worker after analytics invalidation at %.1f MB RSS", rss_mb)
            os.kill(os.getpid(), signal.SIGTERM)
        except Exception:
            scrape_state.cancel_idle_recycle()
            log.exception("Could not recycle memory-constrained worker")

    try:
        threading.Thread(target=_terminate, name="pressure-recycle", daemon=True).start()
    except Exception:
        scrape_state.cancel_idle_recycle()
        log.exception("Could not start pressure recovery")
        return False
    return True
