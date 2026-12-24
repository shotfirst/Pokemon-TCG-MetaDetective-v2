"""Where the face is on each card a deck shows, so no crop ever cuts it off.

card_faces.json: "SET_number": [x, y] or [x, y, top], in percent of the whole card. x, y is the
middle of the face; top is where the picture starts when a label or a rule text covers the
usual top (11.5). Marked by eye on the real scans, 24 Dec 2026, for every card the decks use.
A card that is not in the list is never cropped tightly: art.css then shows the whole picture window.
"""
import json
import re
from pathlib import Path

FACES: dict[str, list] = json.loads((Path(__file__).parent / "card_faces.json").read_text(encoding="utf-8"))
SCRIPT = json.dumps(FACES, separators=(",", ":"))
_KEY = re.compile(r"/([^/]+)_0*(\d+)_R_")


def key(url: str | None) -> str | None:
    m = _KEY.search(url or "")
    return f"{m.group(1)}_{int(m.group(2)):03d}" if m else None


def style(url: str | None) -> str:
    """The face as custom properties for an <img> the server writes; '' if it is not known."""
    f = FACES.get(key(url) or "")
    if not f:
        return ""
    return f"--fx:{f[0] / 100:g};--fy:{f[1] / 100:g}" + (f";--ft:{f[2] / 100:g}" if len(f) > 2 else "")


def missing(urls) -> list[str]:
    """Cards in use without a marked face (Settings shows the count)."""
    return sorted({k for k in map(key, urls) if k and k not in FACES})
