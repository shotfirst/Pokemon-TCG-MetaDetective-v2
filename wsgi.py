"""WSGI entry point — Gunicorn imports this module, calls create_app(), and
serves the resulting Flask app through a bounded gthread worker pool."""
from app.app import app, create_app

create_app()
