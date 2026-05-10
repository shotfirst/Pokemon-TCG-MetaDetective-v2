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
            "--workers=1",
            "--threads=8",
            "--timeout=120",
            f"--bind=0.0.0.0:{port}",
            "--log-level=info",
            "--access-logfile=-",
            "--error-logfile=-",
            "--forwarded-allow-ips=*",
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
