"""The copy for a weak network (app/offline.py). In a browser: scripts/check_offline.cjs."""
import re
from pathlib import Path

import pytest

from app import app as web

client = web.app.test_client()
SOURCE = (Path(web.app.static_folder) / "js" / "sw.js").read_text()


@pytest.fixture(autouse=True)
def switch_on(monkeypatch):
    monkeypatch.delenv("MD_OFFLINE", raising=False)


def _rule(name):
    return re.compile(re.search(r"const " + name + r" = /(.+)/i?;", SOURCE).group(1).replace(r"\/", "/"))


def test_the_worker_is_asked_for_each_time_and_carries_the_stamp():
    answer = client.get("/sw.js")
    text = answer.get_data(as_text=True)
    assert answer.status_code == 200 and answer.headers["Cache-Control"] == "no-cache"
    assert "javascript" in answer.headers["Content-Type"]
    assert f"'{web._STATIC_VERSION}'" in text and "@STAMP@" not in text


def test_the_switch(monkeypatch):
    assert 'data-offline="1"' in client.get("/decks").get_data(as_text=True)
    monkeypatch.setenv("MD_OFFLINE", "0")
    text = client.get("/sw.js").get_data(as_text=True)
    assert "unregister()" in text and "caches.delete" in text and "'fetch'" not in text
    assert client.get("/sw.js").headers["Cache-Control"] == "no-cache"
    assert "data-offline" not in client.get("/decks").get_data(as_text=True)


def test_nothing_private_or_live_is_ever_kept():
    answers, passes = _rule("ANSWERS"), _rule("PASS_BY")
    pages = _rule("PAGES")
    for rule in web.app.url_map.iter_rules():
        path = re.sub(r"<int:\w+>", "7", re.sub(r"<(path:)?\w+>", "Dragapult", rule.rule))
        kept = (answers.match(path) or pages.match(path)) and not passes.search(path)
        if path.startswith(web._LIVE_PATHS) or re.search("settings|admin|scrape|health|export|quiz|sw.js|offline|static", path):
            assert not kept, path
        elif "GET" in rule.methods and path not in ("/api/card-image", "/api/summary"):
            assert kept, path + ": say in sw.js whether it is kept"


def test_own_page_needs_only_files_with_a_stamp():
    html = client.get("/offline").get_data(as_text=True)
    assert "You are offline" in html   # words of study/copy.json
    files = re.findall(r'(?:src|href)="(/static/[^"]+)"', html)
    assert files and all("?v=" + web._STATIC_VERSION in f for f in files)
