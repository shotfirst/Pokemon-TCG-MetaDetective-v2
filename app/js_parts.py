"""main.js by page: a page gets the shared part and its own, cut as it is served.

main.js stays one file. Comments on a line of their own mark what belongs to a
page:   /* @part compare */ ... /* @end */
What stands outside the marks is shared and goes to every page. Marks go between
top level blocks (two spaces in), and one name may be used for several stretches.
`last` holds what must run after the page's own part.

A part is a function that takes the shared names it uses from `kit`; static/js/parts.js
is the small loader in the browser. A part that a page did not get is fetched the
moment somebody reads its object (MetaScope.deckDetail, say).

On any doubt cut() returns None and every page gets the whole file, as before.
MD_CUT_JS=0 does the same by hand."""
from __future__ import annotations

import logging
import os
import re
import threading
from pathlib import Path

from . import static_squeeze

log = logging.getLogger(__name__)

LAST = "last"
# endpoint: (parts the page starts with, parts it fetches once it has loaded).
# app/test_js_parts.py works out what each page needs and compares.
PAGES: dict[str | None, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "home": (("dashboard",), ("decks",)),      # decks: draws the charts on a wide screen
    "decks_index": (("decks",), ()),
    "deck_detail": (("deck",), ()),
    "players_index": (("people",), ()),
    "matches_index": (("people",), ()),
    "player_detail": (("deck", "player"), ()),
    "event_top_page": ((), ("deck",)),         # copy and pictures of a list
    "compare_index": (("compare",), ()),
    "settings_index": (("settings",), ()),
    "quiz_index": (("quiz",), ()),
    "quiz_result_page": (("quiz",), ()),
    "changelog_index": ((), ()),
    "offline_page": ((), ()),
    None: ((), ()),                            # no such page
}
WIDE_ONLY = {"home"}                           # the later parts only from 641 px

_MARK = re.compile(r"^( *)/\* @(?:part ([a-z]+)|(end)) \*/$")
_NAME = r"[A-Za-z_$][\w$]*"
_WORD = re.compile(r"(?:(?<=\.\.\.)|(?<![.\w$]))" + _NAME)
_FUNC = re.compile(r"^  (?:async )?(?:function\*? ?|class )(" + _NAME + ")")
_VAR = re.compile(r"^  (const|let|var) (.*)$", re.S)
_OBJECT = re.compile(r"^  (?:MetaScope|MS)\.(" + _NAME + r") = ", re.M)
_TOKEN = re.compile(r"""//[^\n]*|/\*.*?\*/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`"""
                    r"""|(?<=[(,=:\[!&|?{};]) ?/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])+/[a-z]*""", re.S)


class Doubt(Exception):
    """The file is not cut in a way that is sure to work."""


def _statements(lines):
    """Top level statements: a line two spaces in and what is indented under it."""
    held = []
    for line in lines:
        if line.startswith("  ") and line[2:3] not in (" ", "}", ")", "]", "") and held:
            yield "\n".join(held)
            held = []
        if line.strip():
            held.append(line)
    if held:
        yield "\n".join(held)


def _declared(lines) -> tuple[set[str], set[str]]:
    """(all names declared at the top level, those that can change later)."""
    names, loose = set(), set()
    for text in _statements(lines):
        found = _FUNC.match(text)
        if found:
            names.add(found.group(1))
            continue
        found = _VAR.match(text)
        if not found:
            continue
        kind, rest = found.groups()
        rest = _TOKEN.sub(lambda m: "" if m.group(0)[:2] in ("//", "/*") else "''", rest)
        own, depth, start = set(), 0, 0
        pieces = []
        for i, char in enumerate(rest):
            if char in "([{":
                depth += 1
            elif char in ")]}":
                depth -= 1
            elif depth == 0 and char in ",;":
                pieces.append(rest[start:i])
                start = i + 1
        if depth:
            raise Doubt("cannot read: " + text[:60])
        pieces.append(rest[start:])
        for piece in filter(None, map(str.strip, pieces)):
            head = re.match(r"(?:(?:const|let|var) )?(" + _NAME + ")", piece)
            if not head:
                raise Doubt("cannot read: " + text[:60])
            own.add(head.group(1))
        names |= own
        if kind != "const":
            loose |= own
    return names, loose


def _split(text: str):
    """[(part or None, its lines)], in the order of the file."""
    pieces, name, held = [], None, []
    for line in text.split("\n"):
        mark = _MARK.match(line)
        if not mark:
            if "@part" in line or line.strip() == "/* @end */":
                raise Doubt("a mark that is not on its own line: " + line.strip()[:60])
            if not line.lstrip().startswith("//") or "*/" in line:
                held.append(line)
            continue
        if bool(mark.group(3)) != (name is not None):
            raise Doubt("marks do not pair up near " + line.strip())
        pieces.append((name, len(mark.group(1)), held))
        name, held = mark.group(2), []
    if name is not None:
        raise Doubt("no end for part " + name)
    pieces.append((None, 0, held))
    for name, indent, lines in pieces:
        if name is None:
            continue
        code = [line for line in lines if line.strip()]
        if not code or indent not in (0, 2):
            raise Doubt("empty or badly placed part " + name)
        edge = r" {%d}\S" % indent
        if (not re.match(edge, code[0]) or not re.match(edge, code[-1]) or code[0][indent] in "})]"
                or not code[-1].rstrip().endswith((";", "}"))):
            raise Doubt("part " + name + " cuts through a block")
        if indent == 0 and (code[0] != "(function () {" or code[-1] != "})();"):
            raise Doubt("part " + name + " outside the module is not a module itself")
    return pieces


def cut(text: str, loader: str, stamp: str) -> dict[str, str]:
    """{"shared": script, part: script, ...}. Raises Doubt."""
    pieces = _split(text)
    module = [p for p in pieces if p[0] is None or p[1] == 2]
    if not any(p[0] for p in pieces):
        raise Doubt("no marks")
    shared = [line for name, _, lines in pieces if name is None for line in lines]
    close = [i for i, line in enumerate(shared) if line == "})();"]
    if len(close) != 1 or any(line.strip() for line in shared[close[0] + 1:]):
        raise Doubt("the shared part is not one module")
    names, loose = _declared(shared)

    body: dict[str, list[str]] = {}
    alone = set()
    for name, indent, lines in pieces:
        if name is None:
            continue
        if indent == 0:
            alone.add(name)
        body.setdefault(name, []).extend(lines)
    if alone & {p[0] for p in module}:
        raise Doubt("a part lies inside and outside the module")

    words = {name: set(_WORD.findall("\n".join(lines))) for name, lines in body.items()}
    words[None] = set(_WORD.findall("\n".join(shared)))
    home, uses = {}, {}
    for name, lines in body.items():
        if name in alone:
            own, uses[name] = set(), []
        else:
            own, _ = _declared(lines)
            uses[name] = sorted(words[name] & names)
        if own & names:
            raise Doubt("declared twice: " + ", ".join(sorted(own & names)))
        for other, theirs in words.items():
            if other != name and other not in alone and own & theirs:
                raise Doubt(f"{', '.join(sorted(own & theirs))} belongs to part {name} and is used outside it")
        if name != LAST and set(uses[name]) & loose:
            raise Doubt(f"part {name} uses {', '.join(sorted(set(uses[name]) & loose))}, which can change")
        for thing in _OBJECT.findall("\n".join(lines)):
            if home.setdefault(thing, name) != name:
                raise Doubt(thing + " is made in two parts")
    for line in shared:
        # Runs while the page loads, before any part is there.
        if re.match(r"  [^\s})\]]", line) and not _FUNC.match(line):
            for thing in re.findall(r"\bMetaScope\.(" + _NAME + ")", line):
                if home.get(thing):
                    raise Doubt(f"the shared part uses {thing} while it loads")

    kit = sorted({"toast"} | {word for name in body if name != LAST for word in uses[name]})
    tail = ["  /* what the parts take from here */", "  " + loader.strip(),
            "  mdParts(" + ", ".join([
                repr(stamp), "{" + ", ".join(f"{k}: '{v}'" for k, v in sorted(home.items())) + "}",
                "{ " + ", ".join(kit) + " }", "() => {\n" + "\n".join(body.pop(LAST, [])) + "\n}"]) + ");"]
    out = {"shared": "\n".join(shared[:close[0]] + tail + shared[close[0]:])}
    for name, lines in body.items():
        out[name] = "\n".join(
            [f"window.mdPart && mdPart('{name}', {stamp!r}, function (kit) {{", "  'use strict';"]
            + (["  const { " + ", ".join(uses[name]) + " } = kit;"] if uses[name] else [])
            + lines + ["});"])
    return out


_cuts: dict[tuple, dict[str, str] | None] = {}
_held: dict[tuple, dict | None] = {}
_lock = threading.Lock()


def on() -> bool:
    return os.environ.get("MD_CUT_JS", "1").strip().lower() not in ("0", "off", "false", "no")


def cuts(js: Path, stamp: str) -> dict[str, str] | None:
    """The pieces of main.js, or None: send the whole file."""
    if not on():
        return None
    key = (js, stamp)
    if key not in _cuts:
        with _lock:
            if key not in _cuts:
                try:
                    made = cut((js / "main.js").read_text(encoding="utf-8"),
                               (js / "parts.js").read_text(encoding="utf-8"), stamp)
                    missing = {p for pair in PAGES.values() for group in pair for p in group} - set(made)
                    if missing:
                        raise Doubt("no marks for " + ", ".join(sorted(missing)))
                    _cuts[key] = made
                except Exception as why:  # noqa: BLE001  the whole file always works
                    log.warning("main.js is sent whole: %s", why)
                    _cuts[key] = None
    return _cuts[key]


def for_page(js: Path, stamp: str, endpoint: str | None) -> dict | None:
    """{"own": [...], "later": [...], "wide": bool, "charts": bool}; None for the
    one whole file. `charts`: does this page draw anything from charts.js?"""
    page = PAGES.get(endpoint)
    made = cuts(js, stamp)
    if page is None or made is None:
        return None
    return {"own": page[0], "later": page[1], "wide": endpoint in WIDE_ONLY,
            "charts": any("MetaScopeCharts" in made[name] for name in page[0] + page[1])}


def packed(js: Path, stamp: str, wanted: str) -> dict | None:
    """The bytes of `shared`, one part, or one page's parts joined by a dot."""
    made = cuts(js, stamp)
    names = tuple(wanted.split("."))
    if made is None or not (len(names) == 1 and wanted in made
                            or names in {own for own, _ in PAGES.values()}):
        return None
    key = (js, stamp, wanted)
    if key not in _held:
        text = "\n".join(made[name] for name in names)
        with _lock:
            if key not in _held:
                _held[key] = static_squeeze.pack(text, ".js")
    return _held[key]
