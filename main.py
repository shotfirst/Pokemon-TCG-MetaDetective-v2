"""MetaScope entry point. Run with `python main.py`."""
from app.app import app, create_app
from app import config

if __name__ == "__main__":
    create_app()
    app.run(host=config.HOST, port=config.PORT, debug=False, use_reloader=False, threaded=True)
