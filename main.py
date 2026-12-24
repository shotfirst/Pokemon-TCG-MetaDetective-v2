"""MetaScope entry point.

Run with `python main.py`.  Uses Gunicorn (gthread worker, bounded thread
pool) when available; falls back to Flask's dev server otherwise.
"""
import os
import sys


if __name__ == "__main__":
    try:
        from gunicorn.app.wsgiapp import run as _gunicorn_run  # noqa: F401
        port = os.environ.get("PORT", "5000")
        sys.argv = [
            "gunicorn", "wsgi:app",
            "--worker-class=gthread",
            # workers=1 is intentional: in-process state (analytics cache,
            # APScheduler, scrape single-flight lock) would double if we
            # ran multiple workers.  threads=4 gives enough concurrency
            # for simultaneous dashboard API calls while keeping the peak
            # SQLite page-cache footprint at 4 threads × 4 MB = 16 MB
            # (was 8 × 4 = 32 MB with threads=8).
            # Default dashboard snapshots in SQLite allow a new worker whose
            # baseline RSS is over the cold-query gate to serve known results.
            "--workers=1",
            "--threads=4",
            "--timeout=120",
            "--graceful-timeout=30",
            # Proactive worker recycling: after ~1000 requests the worker
            # is replaced.  This bounds heap growth from Python's allocator
            # never returning freed memory to the OS.  The new worker fully
            # boots before the old is killed so there is no downtime window.
            "--max-requests=1000",
            "--max-requests-jitter=100",
            f"--bind=0.0.0.0:{port}",
            "--log-level=info",
            "--access-logfile=-",
            "--error-logfile=-",
            "--forwarded-allow-ips=*",
            # Allow the new process to bind even if the old one is still in
            # TIME_WAIT — prevents "Address already in use" on crash-restart.
            "--reuse-port",
            # Reduce keep-alive from the default 5 s to 2 s so that
            # idle connections are released faster during post-scrape
            # warmup bursts, lowering the chance of thread exhaustion.
            "--keep-alive=2",
        ]
        _gunicorn_run()
    except ImportError:
        from app.app import app, create_app
        from app import config
        create_app()
        app.run(
            host=config.HOST,
            port=config.PORT,
            debug=False,
            use_reloader=False,
            threaded=True,
        )
