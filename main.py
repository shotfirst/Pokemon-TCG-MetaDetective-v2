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
            # ran multiple workers.  Eight threads, because most of them only
            # wait: cold work runs two at a time (analytics.COLD_SLOTS), and
            # whoever asks for the same answer waits for it. With four, a
            # crowd's waiting calls would keep ready answers and the health
            # check out. Page cache: 8 × 4 MB at most.
            # Default dashboard snapshots in SQLite allow a new worker whose
            # baseline RSS is over the cold-query gate to serve known results.
            "--workers=1",
            "--threads=8",
            "--timeout=120",
            "--graceful-timeout=30",
            # Worker recycling bounds heap growth. The new worker starts only
            # after the old one has ended; requests wait for it (0.3 to 0.8 s
            # measured) and every result that is not a saved dashboard is
            # worked out again, so it happens rarely. Memory is guarded by the
            # RSS limit in app/pressure_recovery.py, not by this count.
            "--max-requests=5000",
            "--max-requests-jitter=500",
            f"--bind=0.0.0.0:{port}",
            "--log-level=info",
            "--access-logfile=-",
            "--error-logfile=-",
            "--forwarded-allow-ips=*",
            # No --reuse-port: with it each worker opens the port itself, so
            # nobody listens while a worker is replaced and calls are refused
            # (measured over 80 restarts: none refused without the flag).
            # The master keeps the port open and calls wait. A port in
            # TIME_WAIT is no problem: gunicorn sets SO_REUSEADDR.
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
