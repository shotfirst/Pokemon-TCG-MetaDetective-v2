"""main.js by page (app/js_parts.py): every page gets every object it calls."""
import re
import subprocess
from pathlib import Path

import pytest

from app import app as web
from app import js_parts, static_squeeze

ROOT = Path(__file__).resolve().parent
JS = ROOT / "static" / "js"
TEMPLATES = ROOT / "templates"
CALL = re.compile(r"\b(?:MetaScope|MS)\.([A-Za-z_$][\w$]*)")
VIEW = re.compile(r"""@app\.route\("([^"]+)"[^)]*\)\n(?:@[^\n]*\n)*def (\w+)\(.*?(?=\n@app\.|\Z)""", re.S)

# Read across parts, but only on a tap or on a wide screen. The reader in
# parts.js fetches them, and the page asks for them itself after it has loaded.
LATER_ON_PURPOSE = {("home", "decks"), ("event_top_page", "deck")}


@pytest.fixture(autouse=True)
def cutting_on(monkeypatch):
    monkeypatch.delenv("MD_CUT_JS", raising=False)


def _made(stamp="t"):
    return js_parts.cut((JS / "main.js").read_text(), (JS / "parts.js").read_text(), stamp)


def _homes(made):
    """{object: the part that makes it}"""
    return {thing: name for name, text in made.items() if name != "shared"
            for thing in re.findall(r"^  (?:MetaScope|MS)\.([\w$]+) = ", text, re.M)}


def _code(text):
    return js_parts._TOKEN.sub(lambda m: "" if m.group(0)[:2] in ("//", "/*") else m.group(0), text)


def _with_family(name, seen=None):
    """A template, what it extends and what it takes in."""
    seen = seen if seen is not None else {}
    if name not in seen:
        seen[name] = (TEMPLATES / name).read_text()
        for other in re.findall(r"""{%-?\s*(?:extends|include|import|from)\s+["']([^"']+)["']""", seen[name]):
            _with_family(other, seen)
    return "\n".join(seen.values())


def _pages():
    """{endpoint: its templates}, read from app.py."""
    source = (ROOT / "app.py").read_text()
    out = {}
    for route, view in ((m.group(1), m) for m in VIEW.finditer(source)):
        names = re.findall(r"""render_template\(\s*["']([^"']+)["']""", view.group(0))
        if names:
            out[view.group(2)] = "\n".join(_with_family(n) for n in names)
    return out


def _needs(html, own, made, homes):
    """The parts a page reaches: its templates, its other scripts, its own parts."""
    text = html + "".join(_code((JS / f).read_text()) for f in re.findall(r"filename='js/([\w-]+\.js)'", html)
                          if f not in ("main.js", "charts.js"))
    reached = {homes[t] for t in CALL.findall(text) if t in homes}
    todo, seen = set(reached) | set(own), set()
    while todo:
        name = todo.pop()
        seen.add(name)
        found = {homes[t] for t in CALL.findall(_code(made[name])) if t in homes}
        todo |= found - seen
    return seen


def test_every_page_is_in_the_table():
    pages = _pages()
    assert {"home", "decks_index", "deck_detail", "event_top_page", "quiz_index"} <= set(pages)
    assert set(pages) - {None} <= set(js_parts.PAGES), "a page without a line in PAGES gets the whole file"


def test_every_page_gets_every_object_it_calls():
    made = _made()
    homes = _homes(made)
    assert homes["deckDetail"] == "deck" and homes["twoDecks"] == "decks"
    for endpoint, html in _pages().items():
        own, later = js_parts.PAGES[endpoint]
        needs = _needs(html, own, made, homes)
        missing = needs - set(own)
        on_purpose = {p for p in missing if (endpoint, p) in LATER_ON_PURPOSE and p in later}
        assert missing == on_purpose, f"{endpoint} calls into {missing - on_purpose} and does not get it"
        assert set(own) <= needs, f"{endpoint} gets {set(own) - needs} for nothing"


def test_an_unlisted_object_is_noticed():
    made = _made()
    html = "<script>MetaScope.deckBuild.open()</script>"
    assert _needs(html, (), made, _homes(made)) == {"deck"}


def test_shared_scripts_reach_parts_only_where_known():
    """What every page has may name a part's object only when it can wait for it."""
    made = _made()
    homes = _homes(made)
    known = {"shared": {"deck", "dashboard"}, "charts.js": {"dashboard"}, "motion.js": set()}
    texts = {"shared": made["shared"], "charts.js": (JS / "charts.js").read_text(), "motion.js": (JS / "motion.js").read_text()}
    for name, text in texts.items():
        assert {homes[t] for t in CALL.findall(_code(text)) if t in homes} <= known[name], name


def test_nothing_is_lost_and_each_part_is_a_script(tmp_path):
    whole, made = (JS / "main.js").read_text(), _made()
    kept = "\n".join(made.values())
    lines = set(kept.split("\n"))
    for line in whole.split("\n"):
        if line.strip() and not line.lstrip().startswith("//") and "@part" not in line and "@end" not in line:
            assert line in lines, line
    for name, text in made.items():
        file = tmp_path / (name + ".js")
        file.write_text(static_squeeze.squeeze_js(text))
        done = subprocess.run(["node", "--check", str(file)], capture_output=True, text=True)
        assert done.returncode == 0, name + done.stderr


@pytest.mark.parametrize("edit", [
    lambda t: t.replace("/* @end */", "", 1),
    lambda t: re.sub(r"  /\* @part compare \*/\n", "", t),
    lambda t: t.replace("  /* @part compare */", "  /* @part compare */\n  let toast = 1;"),
])
def test_a_doubtful_cut_sends_the_whole_file(edit, tmp_path):
    (tmp_path / "main.js").write_text(edit((JS / "main.js").read_text()))
    (tmp_path / "parts.js").write_text((JS / "parts.js").read_text())
    assert js_parts.cuts(tmp_path, "t") is None
    assert js_parts.for_page(tmp_path, "t", "home") is None


def _scripts(path):
    return re.findall(r'src="([^"]+/main\.js[^"]*)"', web.app.test_client().get(path).get_data(as_text=True))


def test_pages_share_one_file_and_the_switch_turns_it_off(monkeypatch):
    client = web.app.test_client()
    first, second = _scripts("/compare"), _scripts("/settings")
    assert first[0] == second[0] and "part=shared" in first[0] and len(first) == 2
    for src in first:
        answer = client.get(src.replace("&amp;", "&"), headers={"Accept-Encoding": "br"})
        assert answer.status_code == 200 and "immutable" in answer.headers["Cache-Control"]
        assert answer.headers["Content-Encoding"] == "br"
    monkeypatch.setenv("MD_CUT_JS", "0")
    whole = _scripts("/compare")
    assert len(whole) == 1 and "part=" not in whole[0]
    # A page that was open before the switch asks for a part: it is told to load again.
    late = client.get(first[1].replace("&amp;", "&"))
    assert "mdPartGone" in late.get_data(as_text=True) and late.headers["Cache-Control"] == "no-store"


def test_a_part_of_another_release_is_never_kept():
    late = web.app.test_client().get("/static/js/main.js?v=old&part=deck")
    assert "mdPartGone" in late.get_data(as_text=True) and late.headers["Cache-Control"] == "no-store"
