"""CSS and JS as they go over the wire: comments and indentation left out and
packed hard, once per file and server life. The files themselves stay as they
are, and no library is added (brotli comes with flask-compress).

The rules are careful rather than thorough: whole lines go, never a part of a
line of script."""
from __future__ import annotations

import gzip
import logging
import re
import threading
from pathlib import Path

import brotli

log = logging.getLogger(__name__)

_TYPES = {".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8"}
# A string or a comment, whichever starts first: comment marks in a string stay.
_CSS_PART = re.compile(r"""("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|/\*.*?\*/""", re.S)
_CLASS = re.compile(r"\[(?:\\.|[^\]\\])*\]")

_held: dict[Path, dict] = {}
_lock = threading.Lock()


def _trimmed(lines) -> str:
    return "\n".join(line for line in (raw.strip() for raw in lines) if line)


def squeeze_js(text: str) -> str:
    lines = text.split("\n")
    for line in lines:
        # A template literal over several lines: its spaces are content. A
        # backtick inside a pattern's [class] does not count.
        if _CLASS.sub("", line).count("`") % 2 or line.rstrip().endswith("\\"):
            return text
    return _trimmed(line for line in lines
                    if not (line.lstrip().startswith("//") and "*/" not in line))


def squeeze_css(text: str) -> str:
    return _trimmed(_CSS_PART.sub(lambda m: m.group(1) or " ", text).split("\n"))


def pack(text: str, suffix: str) -> dict:
    """{"": text bytes, "br": ..., "gzip": ..., "type": ...}"""
    body = (squeeze_js if suffix == ".js" else squeeze_css)(text).encode("utf-8")
    return {"": body, "br": brotli.compress(body, quality=10),
            "gzip": gzip.compress(body, 9, mtime=0), "type": _TYPES[suffix]}


def packed(path: Path) -> dict | None:
    """The file as pack() makes it; None to serve the file as it is."""
    held = _held.get(path)
    if held is None:
        with _lock:
            held = _held.get(path)
            if held is None:
                try:
                    held = pack(path.read_text(encoding="utf-8"), path.suffix)
                except (OSError, UnicodeError, KeyError, brotli.error):
                    log.exception("Could not pack %s", path)
                    return None
                _held[path] = held
    return held


# ---------- the style sheets of one page as one file ----------
_joins: dict[tuple, dict | None] = {}     # the sets of files our own pages ask for


def _join(folder: Path, names: tuple[str, ...]) -> str | None:
    if not names or len(set(names)) != len(names):
        return None
    known = {p.relative_to(folder).with_suffix("").as_posix(): p for p in (*folder.glob("*.css"), *folder.glob("pages/*.css"))}
    if not set(names) <= set(known):
        return None
    return "\n".join(known[name].read_text(encoding="utf-8") for name in names)


def expect(folder: Path, names: tuple[str, ...]) -> None:
    """A page with these files is on its way: pack them beside it, once."""
    key = (folder, names)
    if key not in _joins:
        _joins[key] = None
        threading.Thread(target=joined, args=(folder, names), daemon=True).start()


def joined(folder: Path, names: tuple[str, ...]) -> dict | None:
    """The files in this order as pack() makes them; None if there is no such file.
    Only sets a page named are packed hard and kept: an address made up by
    somebody costs neither memory nor much time."""
    key = (folder, names)
    if key not in _joins:
        text = _join(folder, names)
        return None if text is None else {"": squeeze_css(text).encode("utf-8"), "type": _TYPES[".css"]}
    with _lock:
        if _joins[key] is None:
            text = _join(folder, names)
            _joins[key] = None if text is None else pack(text, ".css")
    return _joins[key]
