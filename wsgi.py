"""WSGI entry point — Gunicorn imports this module, calls create_app(), and
serves the resulting Flask app through a bounded gthread worker pool."""
import sys
import traceback

from app.app import app, create_app

try:
    create_app()
except BaseException:
    # A production worker that dies during create_app() has, in practice,
    # been crash-looped by the platform before the normal gunicorn/Python
    # traceback fully reaches the log collector. Print it ourselves, flush
    # immediately, and only then let it propagate so gunicorn still reports
    # the failure the normal way.
    print("=== create_app() FAILED — full traceback below ===", flush=True)
    traceback.print_exc(file=sys.stdout)
    sys.stdout.flush()
    sys.stderr.flush()
    raise

app.config["GUNICORN_WORKER"] = True
