"""The first calls of a page and its one style sheet (base.html, static_squeeze.py)."""
import re
import subprocess

from app import app as web
from app import static_squeeze

client = web.app.test_client()
LINK = re.compile(r'<link rel="stylesheet" href="(/static/css/[^"]+)"')


def _head(path):
    html = client.get(path).get_data(as_text=True)
    return html[:html.index("</head>")]


def test_first_calls_stand_above_every_style_sheet():
    for path in ("/", "/decks", "/compare", "/players"):
        head = _head(path)
        assert 0 < head.index("window.mdFirst") < head.index("stylesheet"), path
    for path in ("/matches", "/settings", "/quiz", "/changelog", "/no-such-page"):
        assert "window.mdFirst" not in _head(path), path


def test_first_calls_parse():
    code = re.search(r"<script>\s*(\(function \(page, deck.*?)</script>", _head("/"), re.S).group(1)
    subprocess.run(["node", "--check", "-"], input=code.encode(), check=True)


def test_a_page_has_one_style_sheet_with_all_files_in_order():
    for path, own in (("/", ["page-dashboard", "page-dashboard-2"]), ("/decks", ["page-decks"]), ("/quiz", ["pages/quiz"])):
        links = LINK.findall(_head(path))
        assert len(links) == 1, path
        files = links[0].split("files=")[1].split(".")
        # the shared ground, the page's own, then the kit and the parts; what stands around every page comes last
        assert files[:5] == ["main", "ui", "motion", "finder", "system"] and files[-1] == "pages/shell", path
        assert [f for f in files if f in own] == own and files.index(own[-1]) < files.index("ui-kit"), path
        answer = client.get(links[0].replace("&amp;", "&"), headers={"Accept-Encoding": "br"})
        assert answer.status_code == 200 and answer.headers["Content-Encoding"] == "br"
        assert "immutable" in answer.headers["Cache-Control"]
        assert answer.content_type.startswith("text/css")


def test_joined_file_is_the_files_one_after_another():
    folder = web.Path(web.app.static_folder) / "css"
    names = ("main", "ui", "loading")
    both = static_squeeze.joined(folder, names)[""].decode()
    assert both == "\n".join(static_squeeze.squeeze_css((folder / f"{n}.css").read_text()) for n in names)


def test_every_sheet_closes_what_it_opens():
    """One open bracket would swallow the files after it."""
    for path in (web.Path(web.app.static_folder) / "css").rglob("*.css"):
        text = re.sub(r"\"[^\"\n]*\"|'[^'\n]*'", "", static_squeeze.squeeze_css(path.read_text()))
        assert text.count("{") == text.count("}"), path.name
        assert "@import" not in text and "@charset" not in text, path.name


def test_odd_addresses():
    assert client.get("/static/css/page.css").status_code == 404
    assert client.get("/static/css/page.css?files=main.../../app").status_code == 404
    assert client.get("/static/css/page.css?files=main.main").status_code == 404
    kept = len(static_squeeze._joins)
    old = client.get("/static/css/page.css?v=old&files=ui.main")
    assert old.status_code == 200 and old.headers["Cache-Control"] == "no-store"
    assert len(static_squeeze._joins) == kept


def test_an_older_matches_link_goes_to_its_own_page_before_anything_is_asked():
    answer = client.get("/players?division=juniors&view=matches&archetype=N%27s+Zoroark")
    assert answer.status_code == 302 and answer.headers["Location"] == "/matches?division=juniors&archetype=N%27s+Zoroark"
    assert client.get("/players?view=matches").headers["Location"] == "/matches"
