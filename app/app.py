"""MetaScope — Pokémon TCG Meta Dashboard Flask app."""
from __future__ import annotations

import functools
import hashlib
import os
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from urllib.parse import urlencode, urlparse

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

from flask import Flask, jsonify, redirect, render_template, request, abort, url_for
from markupsafe import Markup
from flask_compress import Compress as _Compress

from . import analytics, backup as _backup, card_image, config, db, pressure_recovery, quiz, scraper, scheduler, set_codes
from . import card_faces, deck_art, deck_best, deck_snapshots, event_top, js_parts, offline, page_answers, static_squeeze


pressure_recovery.limit_heap_arenas()
app = Flask(__name__, template_folder="templates", static_folder="static")
app.config["JSON_SORT_KEYS"] = False
app.config["TEMPLATES_AUTO_RELOAD"] = True

# ── Tier 1: gzip/brotli compression on all text responses ────────────────────
# Compresses JSON, HTML, JS, CSS automatically.  Typical savings:
#   /api/meta        29 KB → 4 KB  (87% smaller)
#   main.js         234 KB → ~70 KB (70% smaller)
#   main.css        121 KB → ~28 KB (77% smaller)
app.config["COMPRESS_REGISTER"] = True
app.config["COMPRESS_LEVEL"] = 6          # level 6 — good ratio, low CPU cost
app.config["COMPRESS_MIN_SIZE"] = 512     # don't bother compressing tiny responses
app.config["COMPRESS_MIMETYPES"] = [
    "application/json",
    "text/html",
    "text/css",
    "text/javascript",
    "application/javascript",
]
_Compress(app)

def _static_stamp() -> str:
    """A stamp of the CSS and JS files themselves. A restarted worker keeps it,
    so browsers fetch the files again only when one of them changed."""
    digest = hashlib.sha1()
    root = Path(app.static_folder)
    for path in sorted(p for d in ("css", "js") for p in (root / d).rglob("*") if p.is_file()):
        digest.update(path.relative_to(root).as_posix().encode() + b"\0")
        digest.update(path.read_bytes() + b"\0")
    # What cuts and packs them counts too.
    for module in (js_parts, static_squeeze):
        digest.update(Path(module.__file__).read_bytes() + b"\0")
    return digest.hexdigest()[:10]


_STATIC_VERSION = _static_stamp()


@app.context_processor
def inject_static_version():
    def main_js():
        """How this page loads main.js: its parts, or None for the whole file."""
        if app.debug:
            return None
        endpoint = request.endpoint if request else None
        return js_parts.for_page(Path(app.static_folder) / "js", _STATIC_VERSION, endpoint)
    return {"static_v": _STATIC_VERSION, "main_js": main_js, "one_css": _one_css, "offline_on": offline.on(),
            "page_art": lambda: deck_art.for_page(request.endpoint if request else None),
            "card_faces": card_faces.SCRIPT, "face_style": card_faces.style, "top_decks": _top_decks}


_TOP_DECKS: dict = {"at": 0.0, "names": {}}


def _top_decks() -> dict:
    """{division: the most played deck}: whose art a page without a deck of its own wears (Settings, a wrong address, Compare).
    Kept five minutes; a failed read leaves the name out and the head keeps the world's colour."""
    import time
    if time.time() - _TOP_DECKS["at"] > 300:
        names = {}
        for division in ("masters", "seniors", "juniors"):
            try:
                rows = analytics.archetype_stats(division=division, merge_families=True)
                names[division] = next((r["archetype"] for r in rows if not r.get("is_unknown")), "")
            except Exception:  # noqa: BLE001  the page works without the picture
                names[division] = ""
        _TOP_DECKS.update(at=time.time(), names=names)
    return _TOP_DECKS["names"]


_SHEET = re.compile(r'<link rel="stylesheet" href="/static/css/((?:pages/)?[\w-]+)\.css\?v=(\w+)" />')


def _one_css(links):
    """The style sheets of a page as one address, in the same order. Anything it
    does not know in between: the links stay as they are."""
    names = [m.group(1) for m in _SHEET.finditer(links)]
    if app.debug or not names or _SHEET.sub("", links).strip():
        return links
    static_squeeze.expect(Path(app.static_folder) / "css", tuple(names))
    return Markup(f'<link rel="stylesheet" href="/static/css/page.css?v={_STATIC_VERSION}&amp;files={".".join(names)}" />')


@app.before_request
def _packed_static():
    """A stamped CSS or JS file, squeezed. Anything else falls through to Flask."""
    parts = request.path.split("/")
    part = request.args.get("part") if request.path == "/static/js/main.js" else None
    if part and part != "shared" and (
            app.debug or request.args.get("v") != _STATIC_VERSION
            or js_parts.packed(Path(app.static_folder) / "js", _STATIC_VERSION, part) is None):
        # A page of another release, or the cutting is off since: that page
        # loads again. A page that got the whole file needs nothing.
        response = app.response_class("window.mdPartGone && mdPartGone();", content_type="text/javascript; charset=utf-8")
        response.headers["Cache-Control"] = "no-store"
        return response
    if request.path == "/static/css/page.css":
        held = static_squeeze.joined(Path(app.static_folder) / "css", tuple(request.args.get("files", "").split(".")))
        if held is None:
            abort(404)
        response = _send_packed(held)
        if request.args.get("v") != _STATIC_VERSION:   # a page of another release
            response.headers["Cache-Control"] = "no-store"
        return response
    if (request.method != "GET" or request.args.get("v") != _STATIC_VERSION or len(parts) != 4
            or parts[1] != "static" or parts[2] not in ("css", "js")):
        return None
    path = Path(app.static_folder) / parts[2] / parts[3]
    if path.suffix != "." + parts[2] or not path.is_file():
        return None
    held = js_parts.packed(path.parent, _STATIC_VERSION, part) if part and not app.debug else None
    held = held or static_squeeze.packed(path)
    return None if held is None else _send_packed(held)


def _send_packed(held: dict):
    coding = request.accept_encodings.best_match([c for c in ("br", "gzip") if c in held])
    response = app.response_class(held[coding or ""], content_type=held["type"])
    if coding:
        response.headers["Content-Encoding"] = coding
    response.headers["Vary"] = "Accept-Encoding"
    return response


# ---------- scrape single-flight guard ----------
# Lock + thread spawning live in `app.scrape_state` so the scheduler and
# startup paths can share the same single-flight protection as the HTTP
# routes (otherwise a cron / startup scrape could overlap with a user-
# triggered one). See app/scrape_state.py.
from . import scrape_state  # noqa: E402


# ---------- helpers ----------
def api_response(data=None, error=None, status: int = 200):
    return (
        jsonify(
            {
                "data": data,
                "error": error,
                "timestamp": datetime.utcnow().isoformat(timespec="seconds") + "Z",
            }
        ),
        status,
    )


def _come_back(message: str, seconds: int = 3):
    """503 that says when to ask again. The page waits that long and retries."""
    response, status = api_response(error=message, status=503)
    response.headers["Retry-After"] = str(seconds)
    return response, status


# One computation for everybody who asks for the same answer at the same time.
_answers_lock = threading.Lock()
_answers: dict[str, dict] = {}


def shared_answer(view):
    """The first visitor computes; the others wait and get the same bytes.

    Nothing is kept once the answer is out. If the first one fails, the next
    in line takes over. After analytics.SHARED_WAIT_S the ones who wait are
    told to come back, so a slow answer never piles up threads."""
    @functools.wraps(view)
    def wrapper(*args, **kwargs):
        key = request.path + "?" + "&".join(
            f"{k}={v}" for k, v in sorted(request.args.items(multi=True)))
        give_up = time.monotonic() + analytics.SHARED_WAIT_S
        while True:
            with _answers_lock:
                slot = _answers.get(key)
                first = slot is None
                if first:
                    slot = _answers[key] = {"done": threading.Event(), "copy": None}
            if first:
                try:
                    response = app.make_response(view(*args, **kwargs))
                    if response.status_code == 200:
                        slot["copy"] = (response.get_data(), response.mimetype)
                    return response
                finally:
                    with _answers_lock:
                        _answers.pop(key, None)
                    slot["done"].set()
            if not slot["done"].wait(max(0.0, give_up - time.monotonic())):
                return _come_back("Still working on this one.")
            if slot["copy"]:
                return app.response_class(slot["copy"][0], mimetype=slot["copy"][1])
    return wrapper


@app.before_request
def _cutover_write_gate():
    from .postgres_backend import cutover_read_only
    if cutover_read_only() and request.method not in ("GET", "HEAD", "OPTIONS"):
        response, status = api_response(
            error="Production data verification is in progress. Writes are paused.",
            status=503,
        )
        response.headers["Retry-After"] = "60"
        return response, status


def _division() -> str | None:
    div = (request.args.get("division") or "all").lower()
    if div not in ("all", "masters", "seniors", "juniors"):
        return None
    # Normalise "all" → None so analytics cache keys match warmup_cache()
    # which also passes None for the "every division" scope.
    return None if div == "all" else div


def _tournament_ids() -> list[int] | None:
    """Return requested IDs from the scraped corpus.

    No explicit selection stays ``None`` so analytics warmup keys match the
    default dashboard requests.  The SQL layer applies the current-meta scope
    for defaults, while an explicit selection can inspect historical data.
    """
    scraped = set(db.scraped_tournament_ids())
    raw = (request.args.get("tournament_ids") or "").strip()
    if not raw:
        return None
    out: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if part.isdigit():
            tid = int(part)
            if tid in scraped:
                out.append(tid)
    return out or [-1]


def _scope() -> str | None:
    """Optional ?scope=last6w marker for table reads (ids come in tournament_ids)."""
    return "last6w" if (request.args.get("scope") or "").strip() == "last6w" else None


def _day() -> int | None:
    """Parse the optional ?day=1|2 filter. Returns None when missing or 'all'."""
    raw = (request.args.get("day") or "").strip()
    if raw in ("1", "2"):
        return int(raw)
    return None


# ---------- HTML routes ----------
@app.route("/")
def home():
    return render_template("index.html", page="dashboard", supports_day=True)


@app.route("/decks")
def decks_index():
    return render_template("decks_list.html", page="decks", supports_day=False)


# From about this many players on a deck has a matchup that is clear, so its page keeps the
# room of "Beats, Loses to" from the first frame. Only the room: the numbers decide what stands there.
_CALLS_FROM = 75


def _has_calls(archetype: str) -> bool:
    if archetype == "Unknown":
        return False
    try:
        names = analytics._archetypes_for_label(archetype)
        with db.db_cursor() as cur:
            cur.execute(f"SELECT 1 AS one FROM players WHERE deck_archetype IN ({','.join('?' * len(names))}) "
                        "LIMIT 1 OFFSET ?", (*names, _CALLS_FROM - 1))
            return cur.fetchone() is not None
    except Exception:  # noqa: BLE001  the page stands without the kept room
        app.logger.exception("deck size check failed")
        return False


@app.route("/decks/<path:archetype>")
def deck_detail(archetype: str):
    try:
        known = analytics.deck_known(archetype)
        # /decks/dragapult is a right name in the wrong case.
        real = analytics.real_deck_name(archetype)
        if real and real != archetype and (not known or real == "Unknown"):
            query = request.query_string.decode("utf-8", "replace")
            return redirect(url_for("deck_detail", archetype=real) + (f"?{query}" if query else ""))
    except Exception:  # noqa: BLE001  a busy database is not a wrong name
        app.logger.exception("deck name check failed")
        known = True
    if not known:
        closest, popular = analytics.closest_decks(archetype), []
        if not closest:
            try:
                popular = analytics.most_played_decks()
            except Exception:  # noqa: BLE001  the page still has its find box
                app.logger.exception("most played decks failed")
        return render_template("404.html", deck_query=archetype, closest=closest,
                               popular=popular), 404
    try:
        shown, versions = analytics.deck_display_name(archetype), analytics.deck_has_versions(archetype)
    except Exception:  # noqa: BLE001  the page corrects the name itself
        app.logger.exception("deck display name failed")
        shown, versions = archetype, False
    # The scene's picture stands in the first bytes of the page: the browser asks for it
    # before any script runs. Read from the cache only, so the page never waits for it.
    scene_art = None
    try:
        if archetype != "Unknown":
            scene_art = card_image.resolve_hint(
                analytics._headline_card_for_archetype(archetype, None, None), cache_only=True)
    except Exception:  # noqa: BLE001  the page loads the picture itself, as before
        app.logger.exception("deck scene picture failed")
    return render_template("deck_detail.html", page="decks", archetype=archetype, has_versions=versions,
                           display_name=shown, supports_day=False, scene_art=scene_art,
                           has_calls=_has_calls(archetype))


@app.route("/players")
def players_index():
    # Matches has its own address. An older link is sent there before a page is
    # drawn: in the browser both pages would ask for their decks and events.
    if request.args.get("view") == "matches":
        rest = urlencode([(k, v) for k, v in request.args.items(multi=True) if k != "view"])
        return redirect(url_for("matches_index") + (f"?{rest}" if rest else ""))
    return render_template("players.html", page="players", supports_day=False)


@app.route("/top")
def event_top_page():
    """The best lists of one deck at one event (prototype)."""
    return render_template("event_top.html", page="top", supports_day=False)


@app.route("/players/<int:player_id>")
def player_detail(player_id: int):
    # The name and the number of rounds are one small read: with them the first
    # frame has its title and its final height.
    known = {"name": None, "event": None, "rounds": 9, "cards": 1}
    try:
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT p.name AS name, t.name AS event, "
                "(SELECT COUNT(*) FROM rounds r WHERE r.player1_id = p.id OR r.player2_id = p.id) AS rounds, "
                "(SELECT COUNT(*) FROM (SELECT 1 FROM decklists d WHERE d.player_id = p.id LIMIT 1) one) AS cards "
                "FROM players p JOIN tournaments t ON p.tournament_id = t.id "
                "WHERE p.id = ? AND t.scrape_status IN ('ok', 'success')", (player_id,))
            row = cur.fetchone()
            if row:
                known = dict(row)
    except Exception:  # noqa: BLE001  the page still works without it
        scraper.log.exception("Player page: could not read the name")
    return render_template("player_detail.html", page="players", player_id=player_id,
                           known=known, supports_day=False)


@app.route("/matches")
def matches_index():
    # The newest event without lists gets a note above the matches: keep its
    # place from the first frame.
    note = False
    try:
        rows = [t for t in db.list_tournaments() if t.get("scrape_status") in ("ok", "success")]
        newest = max(rows, key=lambda t: str(t.get("date") or ""), default=None)
        held = analytics.event_contents().get(str(newest["id"])) if newest else None
        note = bool(held) and held["lists"] == "none"
    except Exception:  # noqa: BLE001  the page still works, the note moves it once
        app.logger.exception("matches page: event contents failed")
    return render_template("matches.html", page="matches", note=note, supports_day=False)


@app.route("/compare")
def compare_index():
    return render_template("compare.html", page="compare", supports_day=False)


@app.route("/settings")
def settings_index():
    return render_template("settings.html", page="settings", supports_day=False)


@app.route("/changelog")
def changelog_index():
    return render_template("changelog.html", page="changelog", supports_day=False)


@app.route("/quiz")
def quiz_index():
    return render_template("quiz.html", page="quiz", personalities=quiz.PERSONALITY_TYPES)


@app.route("/quiz/result")
def quiz_result_page():
    token = (request.args.get("a") or "").strip()
    return render_template("quiz_result.html", page="quiz", token=token)


# ---------- a copy for weak networks (app/offline.py) ----------
@app.route("/sw.js")
def service_worker():
    response = app.response_class(offline.worker(app.static_folder, _STATIC_VERSION),
                                  content_type="text/javascript; charset=utf-8")
    response.headers["Cache-Control"] = "no-cache"
    response.headers["Service-Worker-Allowed"] = "/"
    return response


@app.route("/offline")
def offline_page():
    """What the worker shows for a page it has no copy of."""
    return render_template("offline.html", page="offline", scope_off=True, supports_day=False)


# ---------- API: quiz ----------
@app.route("/api/quiz/questions")
def api_quiz_questions():
    return api_response({
        "questions": quiz.QUESTIONS,
        "personality_types": quiz.PERSONALITY_TYPES,
        "num_questions": quiz.NUM_QUESTIONS,
    })


def _build_quiz_result(answers: list[int]) -> dict:
    scored = quiz.score_answers(answers)
    vector = scored["vector"]
    personality = quiz.match_personality(vector)
    # Pull all archetype stats (across all divisions) and rank.
    overall_stats = [
        r for r in analytics.archetype_stats(division=None, min_players=2)
        if r["archetype"].strip().lower() not in ("unknown", "other")]  # never a deck to play
    recs = quiz.recommend_archetypes(vector, overall_stats, top_k=4)
    # For each recommendation, also fetch per-division stats so we can show
    # the deck's performance breakdown across Masters/Seniors/Juniors.
    by_div: dict[str, dict] = {}
    for div in ("masters", "seniors", "juniors"):
        rows = analytics.archetype_stats(division=div, min_players=1)
        by_div[div] = {r["archetype"]: r for r in rows}
    for rec in recs:
        rec["divisions"] = {
            d: {
                "usage_share": by_div[d].get(rec["archetype"], {}).get("usage_share", 0.0),
                "win_rate": by_div[d].get(rec["archetype"], {}).get("win_rate"),
                "player_count": by_div[d].get(rec["archetype"], {}).get("player_count", 0),
                "day2_conversion": by_div[d].get(rec["archetype"], {}).get("day2_conversion"),
            }
            for d in ("masters", "seniors", "juniors")
        }
    return {
        "token": quiz.encode_answers(answers),
        "vector": vector,
        "personality": personality,
        "answers": quiz.collect_answer_summary(answers),
        "primary": recs[0] if recs else None,
        "alternatives": recs[1:4] if len(recs) > 1 else [],
    }


@app.route("/api/quiz/submit", methods=["POST"])
def api_quiz_submit():
    payload = request.get_json(silent=True) or {}
    answers = payload.get("answers")
    if not isinstance(answers, list) or len(answers) != quiz.NUM_QUESTIONS:
        return api_response(error=f"Expected {quiz.NUM_QUESTIONS} answers", status=400)
    try:
        answers = [int(a) for a in answers]
    except (TypeError, ValueError):
        return api_response(error="Answers must be integers", status=400)
    # Strictly validate each answer index against its question's option count, so
    # the token we encode and the result we score are guaranteed to agree (the
    # quiz is stateless — the URL token alone must reproduce the result).
    for i, a in enumerate(answers):
        n_opts = len(quiz.QUESTIONS[i]["options"])
        if a < 0 or a >= n_opts:
            return api_response(
                error=f"Answer {i + 1} out of range (got {a}, expected 0..{n_opts - 1})",
                status=400,
            )
    return api_response(_build_quiz_result(answers))


@app.route("/api/quiz/result/<token>")
def api_quiz_result(token: str):
    answers = quiz.decode_answers(token)
    if answers is None:
        return api_response(error="Invalid or expired result token", status=404)
    return api_response(_build_quiz_result(answers))


@app.route("/api/decks/<path:archetype>/export")
def api_deck_export(archetype: str):
    """Return TCG Live decklist text. Uses the highest-finish player's list."""
    players = analytics.players_for_archetype(
        archetype, division=_division(), tournament_ids=_tournament_ids(),
    )
    if not players:
        return api_response(
            error="No complete Day Two decklists are available for this archetype.",
            status=404,
        )
    # Pick the highest-finishing player who actually has a decklist on file.
    best_text = None
    best_player = None
    for p in players:
        cards = analytics.player_decklist(p["id"])
        if cards:
            best_text = quiz.to_ptcg_live_text(cards)
            best_player = p
            break
    if not best_text:
        return api_response(error="The selected saved decklist is unavailable.", status=404)
    return api_response({
        "archetype": archetype,
        "source_player": best_player,
        "text": best_text,
    })


# ---------- API: meta dashboard ----------
def _merge_families() -> bool:
    """Read ?merge=family|variant. Default = family (merged)."""
    val = (request.args.get("merge") or "family").strip().lower()
    return val != "variant"


def _attach_card_fields(stats: list[dict], div: str | None,
                        tids: list[int] | None) -> list[dict]:
    """Resolve card hints and attach card_hint / card_image_url / card_category
    to each row in *stats* in-place. Returns the mutated list for chaining."""
    stored = analytics.read_card_hints([r["archetype"] for r in stats], div, tids)
    missing = [r["archetype"] for r in stats if r["archetype"] not in stored]
    if missing:  # not warmed for this scope yet: one grouped query, no per-row SQL
        stored = dict(stored)
        stored.update(analytics.compute_card_hints_bulk(missing, div, tids))
    hints = []
    categories = []
    for r in stats:
        hint, category = stored[r["archetype"]]
        hints.append(hint)
        categories.append(category)
    urls = card_image.resolve_hints_parallel(hints, cache_only=True)
    for row, hint, url, category in zip(stats, hints, urls, categories):
        row["card_hint"] = hint
        row["card_image_url"] = url
        row["card_category"] = category
    return stats


def _deck_pictures(names, div: str | None, tids: list[int] | None) -> dict:
    """{deck: picture address} for the decks a deck page names in its tiles and rows,
    so the page needs no second request for them. Reads the stored hints and the
    picture cache only, as the deck list does; a deck without a picture is left out."""
    names = sorted({n for n in names if n})
    if not names:
        return {}
    try:
        stored = dict(analytics.read_card_hints(names, div, tids))
        missing = [n for n in names if n not in stored]
        if missing:
            stored.update(analytics.compute_card_hints_bulk(missing, div, tids))
        hints = [(stored.get(n) or (None, None))[0] for n in names]
        urls = card_image.resolve_hints_parallel(hints, cache_only=True)
        return {n: u for n, u in zip(names, urls) if u}
    except Exception:  # noqa: BLE001  rows then show the deck's colour and name
        app.logger.exception("deck pictures failed")
        return {}


@app.route("/api/meta")
@shared_answer
def api_meta():
    div = _division()
    tids = _tournament_ids()
    day = _day()
    stats = analytics.archetype_stats(
        division=div, merge_families=_merge_families(),
        tournament_ids=tids, day=day)
    stats = analytics.attach_field_keys(
        stats, div, tids, "family" if _merge_families() else "variant", _scope(), day)
    return api_response(_attach_card_fields(stats, div, tids))


@app.route("/api/matchup-matrix")
@shared_answer
def api_matrix():
    div = _division()
    found = analytics.matchup_matrix(
        division=div, merge_families=_merge_families(),
        tournament_ids=_tournament_ids(), day=_day())
    return api_response({k: v for k, v in found.items() if k != "costs"})


@app.route("/api/matchup-costs")
@shared_answer
def api_matchup_costs():
    """{deck: the matchup that costs it most, or null}, for every deck on every day.

    It is part of the board's answer, so it costs nothing once the board is held."""
    found = analytics.matchup_matrix(
        division=_division(), merge_families=_merge_families(), tournament_ids=_tournament_ids())
    costs = found.get("costs")
    if costs is None:   # a board saved before it held them: the decks it shows
        costs = {a["name"]: ({k: a["calls"]["losses"][0][k] for k in ("name", "display_name", "rate", "games")}
                             if (a.get("calls") or {}).get("losses") else None)
                 for a in found.get("archetypes", []) if "calls" in a}
    return api_response(costs)


@app.route("/api/insights")
@shared_answer
def api_insights():
    div = _division()
    return api_response(analytics.insights(
        division=div, merge_families=_merge_families(),
        tournament_ids=_tournament_ids(), day=_day()))


@app.route("/api/signal-cards")
@shared_answer
def api_signal_cards():
    """Rule cards for the dashboard (the insights list keeps its list shape)."""
    return api_response(analytics.signal_cards(
        _division(), _tournament_ids(),
        "family" if _merge_families() else "variant", _scope(), _day()))


@app.route("/api/anti-meta")
@shared_answer
def api_anti_meta():
    """Lillie's Clefairy EX anti-meta module data."""
    return api_response(analytics.anti_meta_stats(
        division=_division(),
        tournament_ids=_tournament_ids(),
        day=_day(),
    ))


@app.route("/api/compare-divisions")
@shared_answer
def api_compare_divisions():
    try:
        top_n = int(request.args.get("top_n", "25"))
    except ValueError:
        top_n = 25
    top_n = max(5, min(top_n, 200))
    return api_response(analytics.compare_divisions(
        top_n=top_n, tournament_ids=_tournament_ids(),
        merge_families=request.args.get("merge") == "family"))


# ---------- API: decks ----------
@app.route("/api/decks")
@shared_answer
def api_decks():
    div = _division()
    tids = _tournament_ids()
    stats = analytics.archetype_stats(
        division=div, merge_families=_merge_families(),
        tournament_ids=tids)
    stats = analytics.attach_field_keys(
        stats, div, tids, "family" if _merge_families() else "variant", _scope())
    return api_response(_attach_card_fields(stats, div, tids))


@app.route("/api/field-summary")
@shared_answer
def api_field_summary():
    return api_response(analytics.field_summary(
        _division(), _tournament_ids(),
        "family" if _merge_families() else "variant", _scope(), _day()))


@app.route("/api/decks/<path:archetype>/neighbors")
@shared_answer
def api_deck_neighbors(archetype: str):
    """Return prev/next archetype names by usage_share (family-merged), so the
    deck-detail page can offer Prev/Next navigation through the meta."""
    div = _division()
    tids = _tournament_ids()
    fam_stats = analytics.archetype_stats(
        division=div, merge_families=True, tournament_ids=tids)
    # Unknown is not a deck to page to.
    fam_sorted = sorted((r for r in fam_stats if not r.get("is_unknown")),
                        key=lambda r: r.get("usage_share") or 0, reverse=True)
    names = [s["archetype"] for s in fam_sorted]
    shown = {s["archetype"]: s.get("display_name") or s["archetype"] for s in fam_sorted}
    target = archetype
    if target not in names:
        # Variant slug: collapse to its family.
        target = analytics._family_of(archetype)
    idx = names.index(target) if target in names else -1
    prev_name = names[idx - 1] if idx > 0 else None
    next_name = names[idx + 1] if 0 <= idx < len(names) - 1 else None
    def neighbor_card(name):
        if not name:
            return None, None
        hint = analytics._headline_card_for_archetype(
            name, division=div, tournament_ids=tids
        )
        return hint, card_image.resolve_hint(hint, cache_only=True)
    prev_hint, prev_url = neighbor_card(prev_name)
    next_hint, next_url = neighbor_card(next_name)
    return api_response({
        "prev": prev_name,
        "next": next_name,
        "display_name": shown.get(target) or analytics.deck_display_name(archetype),
        "prev_display_name": shown.get(prev_name),
        "next_display_name": shown.get(next_name),
        "prev_card_hint": prev_hint,
        "prev_card_image_url": prev_url,
        "next_card_hint": next_hint,
        "next_card_image_url": next_url,
        # A version page is ranked by its family: `display_name` names it.
        "is_family_rank": idx >= 0 and target != archetype
                          and len(analytics._archetypes_for_label(target)) > 1,
        "position": (idx + 1) if idx >= 0 else None,
        "total": len(names),
        # The family and its versions, side by side.
        **analytics.deck_siblings(archetype, div, tids, _scope()),
    })


@app.route("/api/decks/<path:archetype>")
@shared_answer
def api_deck_detail(archetype: str):
    # What the deck page asks on arrival: the light form over the default events.
    if (request.args.get("roster") == "0" and not _scope()
            and not (request.args.get("tournament_ids") or "").strip()):
        saved = deck_snapshots.read(archetype, _division())
        if saved is not None:
            return api_response(saved)
    return _deck_detail(archetype)


def _build_light_deck(archetype: str, division: str) -> dict | None:
    """The deck answer as the warm-up saves it; None when a part of it is missing."""
    with app.test_request_context("/", query_string={"division": division, "roster": "0"}):
        response, status = _deck_detail(archetype)
        if status != 200 or request.environ.get("metascope.unfinished"):
            return None
        return response.get_json()["data"]


deck_snapshots.set_builder(_build_light_deck)


def _deck_detail(archetype: str):
    div = _division()
    tids = _tournament_ids()
    # Look up the summary in family-merged stats first (so a family slug like
    # "Dragapult" resolves), then fall back to variant-mode for exact-variant
    # slugs.
    fam_stats = analytics.archetype_stats(
        division=div, merge_families=True, tournament_ids=tids)
    summary = next((s for s in fam_stats if s["archetype"] == archetype), None)
    if summary is None:
        var_stats = analytics.archetype_stats(
            division=div, merge_families=False, tournament_ids=tids)
        summary = next((s for s in var_stats if s["archetype"] == archetype), None)
    if summary is not None and "field_rate" not in summary:
        # The list pages add these to the shared rows; do not depend on whether
        # somebody has opened one.
        grain = "family" if any(s["archetype"] == archetype for s in fam_stats) else "variant"
        summary = _attach_card_fields(analytics.attach_field_keys(
            [dict(summary)], div, tids, grain, _scope()), div, tids)[0]
    hint = analytics._headline_card_for_archetype(archetype, division=div, tournament_ids=tids)
    card_cat = analytics._card_category_for_archetype(archetype, tids, div) if hint is None else None
    consensus = analytics.consensus_profile(archetype, division=div, tournament_ids=tids)
    from . import deck_choices
    flags = config.FEATURE_FLAGS
    sup = deck_choices.supported(div, tids, _scope())
    fam = analytics._family_of(archetype)
    disabled = [k for k in ("version_choices", "card_trend", "card_lift") if not flags.get(k, True)]
    choices = trend = None
    lift_ok = False
    if sup:
        if flags.get("version_choices", True):
            choices = deck_choices.read_version_choices(fam, *sup)
        if flags.get("card_trend", True):
            trend = deck_choices.read_card_trend(fam, *sup)
        if flags.get("card_lift", True):
            lift_ok = deck_choices.card_lift_available(fam, *sup)
    elif not disabled or len(disabled) < 3:
        choices = [] if flags.get("version_choices", True) else None
        trend = {} if flags.get("card_trend", True) else None
    from . import deck_signals
    signals = analytics.deck_matchup_signals(archetype, division=div, tournament_ids=tids)
    families = analytics.deck_family_signals(archetype, division=div, tournament_ids=tids)
    featured = analytics.featured_lists(archetype, division=div, tournament_ids=tids)
    day2 = analytics.day2_delta(archetype, division=div, tournament_ids=tids)
    # Choices, trends and card effects are worked out for the whole family. On a
    # version page they are facts about other lists too: say so, advise nothing.
    borrowed = fam != archetype and len(analytics._archetypes_for_label(fam)) > 1
    own_choices = [] if borrowed else choices
    top_version = (own_choices or [None])[0]
    for tile in featured:
        tile["version_label"] = None
        if top_version and abs(top_version.get("delta_wr") or 0) >= deck_signals.HEADLINE_MIN_DELTA:
            need = 2 if top_version["split_kind"] == "B" else 1
            qty = sum(c["quantity"] for c in tile["decklist"]
                      if c["card_name"] == top_version["card_name"])
            if qty >= need:
                tile["version_label"] = ("2+ " if need == 2 else "") + top_version["card_name"]
    try:
        projection = analytics.deck_round_projection(
            archetype, division=div, tournament_ids=tids, field=1, event="avg", scope=_scope())
    except Exception:
        app.logger.exception("headline projection failed")
        projection = None
        request.environ["metascope.unfinished"] = True
    divisions = []
    by_family = analytics.is_family_label(archetype)
    for dv in ("masters", "seniors", "juniors"):
        row = None
        if dv == (div or "all"):
            row = summary
        else:
            # A version (Dragapult Dusknoir, Basic Box) is not a row of the family table.
            dstats = analytics.archetype_stats(division=dv, merge_families=by_family, tournament_ids=tids)
            row = next((x for x in dstats if x["archetype"] == archetype), None)
        divisions.append({
            "division": dv,
            "win_rate": row.get("win_rate") if row else None,
            "usage_share": row.get("usage_share") if row else None,
            "games": int(row.get("games") or 0) if row else 0,
            "players": int(row.get("player_count") or 0) if row else 0,
            **{k: int(row.get(k) or 0) if row else 0 for k in ("wins", "losses", "ties")},
        })
    headlines = {
        # Families, like the round bar and the rows the page opens with.
        "matchups": deck_signals.headline_matchups(families),
        "matchups_versions": deck_signals.headline_matchups(signals),
        "matchups_sub": deck_signals.headline_matchups_sub(projection),
        "build": deck_signals.headline_build(consensus["summary"], own_choices),
        "version": deck_signals.headline_version(own_choices),
        "lists": deck_signals.headline_lists(featured, day2),
    }
    rounds = analytics.division_rounds(div, tids)
    # Roster spans every division; the page filters by division chip. It is most
    # of this answer, so ?roster=0 leaves it to /roster.
    roster = analytics.players_for_archetype(archetype, division=None, tournament_ids=tids)
    out = {
        "headlines": headlines,
        "display_name": ((summary or {}).get("display_name")
                         or analytics.deck_display_name(archetype)),
        # Usual rounds per day in this division.
        "rounds": {"1": rounds[1], "2": rounds[2]},
        # Complete Day 2 lists in this division.
        "day2_list_count": day2["day2_lists"],
        "divisions": divisions,
        "version_choices": choices,
        # Set when choices, card_trend and card effects cover more than this deck.
        "choices_scope": {"archetype": fam, "display_name": analytics.deck_display_name(fam)}
                         if borrowed else None,
        "card_trend": trend,
        "card_lift_available": lift_ok if flags.get("card_lift", True) else None,
        "choices_computed": bool(sup),
        "disabled": disabled,
        "archetype": archetype,
        "summary": summary,
        "card_hint": hint,
        "card_image_url": card_image.resolve_hint(hint, cache_only=True),
        "card_category": card_cat,
        "schema_version": 2,
        "matchups": analytics.deck_matchups(archetype, division=div, tournament_ids=tids),
        # counters_d1 / counters_d2 were removed in Release 2 (see changelog).
        "verdict": analytics.deck_verdict(archetype, division=div, tournament_ids=tids),
        "signals": signals,
        # The same block with one row per family: the page's default view.
        "signals_family": families,
        # The picture of every deck these rows name, by name.
        "pictures": _deck_pictures(
            [r.get("opponent") for b in (signals, families) for r in ((b or {}).get("all") or [])], div, tids),
        "projection": {k: projection[k] for k in
                       ("expected_wins", "low", "high", "rounds", "coverage", "dist",
                        "likely_low", "likely_high", "likely_share")} if projection else None,
        "core": analytics.deck_core(archetype, division=div, tournament_ids=tids),
        "featured_lists": featured,
        "day2_delta": day2,
        "consensus": consensus["baseline"],
        "consensus_summary": consensus["summary"],
        "consensus_variations": consensus["variations"],
        "players": roster,
    }
    if request.args.get("roster") == "0":
        # The light form: the list's size in place of the list, and without the
        # two blocks that are held twice (`matchups` is in signals.all,
        # `consensus_variations` is core.flex).
        for key in ("players", "matchups", "consensus_variations"):
            del out[key]
        out["roster_count"] = len(roster)
    return api_response(out)


@app.route("/api/decks/<path:archetype>/roster")
@shared_answer
def api_deck_roster(archetype: str):
    """The `players` of the deck answer, on their own."""
    return api_response(analytics.players_for_archetype(
        archetype, division=None, tournament_ids=_tournament_ids()))


@app.route("/api/decks/<path:archetype>/history")
@shared_answer
def api_deck_history(archetype: str):
    return api_response(page_answers.deck_history(archetype, _division(), _tournament_ids()))


@app.route("/api/decks/<path:archetype>/by-round")
@shared_answer
def api_deck_by_round(archetype: str):
    event = (request.args.get("event") or "").strip()
    tids = _tournament_ids()
    if event.isdigit():  # one named event, whatever the page's filter says
        tids = [int(event)] if int(event) in db.scraped_tournament_ids() else [-1]
    return api_response(page_answers.deck_by_round(archetype, _division(), tids))


@app.route("/api/decks/<path:archetype>/core")
@shared_answer
def api_deck_core_list(archetype: str):
    """`consensus` and `consensus_summary` of the deck answer, on their own."""
    profile = analytics.consensus_profile(
        archetype, division=_division(), tournament_ids=_tournament_ids())
    return api_response({"consensus": profile["baseline"],
                         "consensus_summary": profile["summary"]})


@app.route("/api/decks/<path:archetype>/usual")
@shared_answer
def api_deck_usual(archetype: str):
    """Win rate and games against each named deck, for the rounds of one player.
    The same counts as the matchups of the deck page."""
    if analytics._is_unknown(archetype):
        return api_response({"usual": {}})
    rows = analytics.deck_matchups(archetype, division=_division(), tournament_ids=_tournament_ids())
    return api_response({"usual": {r["opponent"]: [r["win_rate"], r["games"]] for r in rows
                                   if r["opponent"] != archetype and not analytics._is_unknown(r["opponent"])}})


@app.route("/api/event-top")
@shared_answer
def api_event_top():
    def num(name, default=None):
        raw = (request.args.get(name) or "").strip()
        return int(raw) if raw.isdigit() else default
    deck = (request.args.get("deck") or "").strip()
    out = event_top.answer(num("t"), _division() or "masters", num("cut"), deck, num("n", 5),
                           first=request.args.get("first") == "1")
    deck = out.get("first") or deck
    if deck and out.get("event") and out.get("has_lists"):
        # The same answer as the deck page: one table, two ways in.
        out["best"] = deck_best.best_lists(deck, out["division"], out["event"]["id"],
                                           num("n", 5), cut=out["cut"],
                                           mode=(request.args.get("mode") or "").strip())
    # The picture of a deck is the card of the Pokemon that names it, the same one scenes and rows show.
    rows = [d for d in out.get("decks", []) + out.get("podium", []) + ([out["picked"]] if out.get("picked") else [])
            if d.get("archetype") and d["archetype"] != "Unknown"]
    try:
        analytics._fill_card_fields(rows, "archetype", out.get("division"), None)
    except Exception:  # a picture is an extra: the places stand without it
        app.logger.exception("event-top: card fields")
    return api_response(out)


@app.route("/api/decks/<path:archetype>/best")
@shared_answer
def api_deck_best(archetype: str):
    """The best lists of the deck at one event, in one division."""
    def num(name, default=None):
        raw = (request.args.get(name) or "").strip()
        return int(raw) if raw.isdigit() else default
    return api_response(deck_best.best_lists(
        archetype, division=(request.args.get("division") or "").lower() or None,
        event=num("t") or num("event"), size=num("size", 5), cut=num("cut"),
        mode=(request.args.get("mode") or "").strip()))


@app.route("/api/winners")
@shared_answer
def api_winners():
    return api_response(page_answers.winners(_division(), _tournament_ids()))


@app.route("/api/players/<int:player_id>/events")
@shared_answer
def api_player_events(player_id: int):
    found = page_answers.player_events(player_id, _tournament_ids())
    if found is None:
        return api_response(error="Player not found", status=404)
    return api_response(found)


def _player_pictures(rows: list[dict]) -> None:
    """One picture per deck name: a player shows the card of their deck, as every
    other row of that deck does. Only a list without a known deck shows its own card."""
    named = [r for r in rows if not analytics._is_unknown(r.get("deck_archetype"))]
    try:
        analytics._fill_card_fields(named, "deck_archetype", None, None)
    except Exception:  # a picture is an extra: the rows stand without it
        app.logger.exception("players: card fields")
    own = [r for r in rows if not r.get("card_hint")]
    hints = analytics.player_headline_cards([r["id"] for r in own]) if own else {}
    urls = card_image.resolve_hints_parallel([hints.get(r["id"]) for r in own], cache_only=True) if own else []
    for r, url in zip(own, urls):
        r["card_hint"], r["card_image_url"] = hints.get(r["id"]), url


def _players_grouped():
    """/api/players?group=1: the same filters as the list, one entry per name."""
    div = _division()
    tids = _tournament_ids()
    scope_sql, args = db.tournament_scope_sql(tids, "t.id")
    sql, args = f" AND {scope_sql} ", list(args)
    if div and div != "all":
        sql += " AND p.division = ? "
        args.append(div)
    archetype = request.args.get("archetype")
    if archetype:
        names = analytics._archetypes_for_label(archetype)
        sql += f" AND p.deck_archetype IN ({','.join('?' * len(names))}) "
        args.extend(names)
    tournament = request.args.get("tournament")
    if tournament:
        sql += " AND t.id = ? "
        args.append(int(tournament))
    if request.args.get("name"):
        match_sql, match_args = db.name_match_sql("p.name", request.args["name"])
        sql += f" AND ({match_sql}) "
        args.extend(match_args)
    country = (request.args.get("country") or "").strip().upper()
    if country:
        sql += " AND p.country = ? "
        args.append(country)
    groups = page_answers.grouped_players(sql, args)
    rows = [row for group in groups for row in group["rows"]]
    _player_pictures(rows)
    return api_response(groups)


def _matches_by_version():
    """/api/matches?by_version=1: one matchup per version of the asked deck."""
    archetype = request.args.get("archetype")
    opponent = request.args.get("opponent")
    if not archetype or not opponent:
        return api_response(error="by_version needs archetype and opponent", status=400)
    tournament = (request.args.get("tournament") or "").strip()
    round_q = (request.args.get("round") or "").strip()
    return api_response(page_answers.matchup_by_version(
        archetype, opponent, _division(), _tournament_ids(),
        tournament=int(tournament) if tournament.isdigit() else None,
        round_number=int(round_q) if round_q.isdigit() else None,
        skip=tuple(sorted(int(x) for x in (request.args.get("skip") or "").split(",")
                          if x.strip().isdigit()))[:20],
        opponent_exact=request.args.get("opponent_exact") == "1"))


@app.route("/api/decks/<path:archetype>/round")
@shared_answer
def api_deck_round(archetype: str):
    field = 2 if (request.args.get("field") or "1").strip() == "2" else 1
    event = (request.args.get("event") or "avg").strip()
    return api_response(analytics.deck_round_projection(
        archetype, division=_division(), tournament_ids=_tournament_ids(),
        field=field, event=event, scope=_scope()))


@app.route("/api/decks/<path:archetype>/card-lift")
@shared_answer
def api_deck_card_lift(archetype: str):
    from . import deck_choices
    if not config.FEATURE_FLAGS.get("card_lift", True):
        return api_response({"card": None, "answers": [], "hurts": [], "no_effect_count": 0,
                             "rows": [], "disabled": ["card_lift"]})
    sup = deck_choices.supported(_division(), _tournament_ids(), _scope())
    if not sup:
        return api_response({"card": None, "answers": [], "hurts": [], "no_effect_count": 0,
                             "rows": [], "computed": False})
    card = (request.args.get("card") or "").strip() or None
    opponent = (request.args.get("opponent") or "").strip() or None
    pool = None
    if request.args.get("merge") == "family":
        # Effects are stored per opponent version: pool them per family.
        pool = analytics._family_of
    data = deck_choices.read_card_lift(analytics._family_of(archetype), *sup, card=card,
                                       opponent=opponent, family_of=pool)
    for row in {id(r): r for k in ("rows", "answers", "hurts") for r in data[k]}.values():
        row["display_name"] = analytics.deck_display_name(row["opponent"]) if pool else row["opponent"]
    data["computed"] = True
    return api_response(data)


@app.route("/api/decks/<path:archetype>/version-players")
def api_deck_version_players(archetype: str):
    """Day 2 players whose complete list runs a card (kind A) or 2+ copies (kind B)."""
    card = (request.args.get("card") or "").strip()
    kind = "B" if (request.args.get("kind") or "A") == "B" else "A"
    if "|" not in card:
        return api_response({"player_ids": []})
    name = card.rsplit("|", 1)[0]
    need = 2 if kind == "B" else 1
    ids = analytics.version_player_ids(archetype, name, need, division=_division(),
                                       tournament_ids=_tournament_ids())
    return api_response({"player_ids": ids})


@app.route("/api/decks/<path:archetype>/viz")
@shared_answer
def api_deck_viz(archetype: str):
    div = _division()
    return api_response(analytics.deck_viz(
        archetype, division=div, tournament_ids=_tournament_ids()))


# ---------- API: players ----------
@app.route("/api/players")
@shared_answer
def api_players():
    if request.args.get("group") == "1":
        return _players_grouped()
    div = _division()
    archetype = request.args.get("archetype")
    tournament = request.args.get("tournament")
    tids = _tournament_ids()
    name_q = request.args.get("name")
    country = (request.args.get("country") or "").strip().upper()
    from_place = _int_arg("from", 0, 0, 10**6)

    scope_sql, scope_args = db.tournament_scope_sql(tids, "t.id")
    sql = (
        "SELECT p.id, p.name, p.division, p.deck_archetype, p.final_standing, "
        "p.record_wins, p.record_losses, p.record_ties, p.day2_flag, p.country, "
        "t.id AS tournament_id, t.name AS tournament_name, t.date AS tournament_date "
        "FROM players p JOIN tournaments t ON p.tournament_id = t.id "
        f"WHERE {scope_sql} "
    )
    args: list = list(scope_args)
    if div and div != "all":
        sql += " AND p.division = ? "
        args.append(div)
    if archetype:
        names = analytics._archetypes_for_label(archetype)
        sql += f" AND p.deck_archetype IN ({','.join('?' * len(names))}) "
        args.extend(names)
    if tournament:
        sql += " AND t.id = ? "
        args.append(int(tournament))
    if tids is not None:
        ph = ",".join("?" * len(tids))
        sql += f" AND p.tournament_id IN ({ph}) "
        args.extend(tids)
    if name_q:
        match_sql, match_args = db.name_match_sql("p.name", name_q)
        sql += f" AND ({match_sql}) "
        args.extend(match_args)
    if country:
        sql += " AND p.country = ? "
        args.append(country)
    # "#500": the places from 500 on, past the first 1,000 rows of the list.
    if from_place > 1:
        sql += " AND p.final_standing >= ? "
        args.append(from_place)
    # Default sort: place ASC, NULL standings (drops, no-shows) at the end.
    sql += (" ORDER BY CASE WHEN p.final_standing IS NULL THEN 1 ELSE 0 END, "
            " p.final_standing ASC, t.date DESC LIMIT 1000")

    with db.db_cursor() as cur:
        cur.execute(sql, args)
        rows = [dict(r) for r in cur.fetchall()]
    _player_pictures(rows)
    partial = analytics.partial_event_ids(row["tournament_id"] for row in rows)
    for row in rows:
        if row["tournament_id"] in partial:
            row["partial"] = True
    return api_response(rows)


@app.route("/api/players/countries")
@shared_answer
def api_player_countries():
    """Distinct list of countries with player counts, for the filter dropdown.

    Honors both the active division pill and the tournament multi-select so
    the dropdown options always match the rows currently displayed.
    """
    div = _division()
    tids = _tournament_ids()
    scope_sql, scope_args = db.tournament_scope_sql(tids, "tournament_id")
    sql = (
        "SELECT country, COUNT(*) AS player_count FROM players "
        "WHERE country IS NOT NULL AND country != '' "
        f"AND {scope_sql} "
    )
    args: list = list(scope_args)
    if div and div != "all":
        sql += " AND division = ? "
        args.append(div)
    if tids is not None:
        ph = ",".join("?" * len(tids))
        sql += f" AND tournament_id IN ({ph}) "
        args.extend(tids)
    sql += " GROUP BY country ORDER BY player_count DESC, country ASC"
    with db.db_cursor() as cur:
        cur.execute(sql, args)
        rows = [dict(r) for r in cur.fetchall()]
    return api_response(rows)


@app.route("/api/players/<int:player_id>")
def api_player_detail(player_id: int):
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT p.*, t.name AS tournament_name, t.date AS tournament_date "
            "FROM players p JOIN tournaments t ON p.tournament_id = t.id "
            "WHERE p.id = ? AND t.scrape_status IN ('ok', 'success')",
            (player_id,),
        )
        row = cur.fetchone()
        if not row:
            return api_response(error="Player not found", status=404)
        player = dict(row)
        # Results still coming in: the place is a place so far, not a finish.
        player["partial"] = player["tournament_id"] in analytics.partial_event_ids([player["tournament_id"]])
        # "23rd" says little without the players it is out of: same event, same division.
        cur.execute("SELECT COUNT(*) AS n FROM players WHERE tournament_id = ? AND division = ?",
                    (player["tournament_id"], player["division"]))
        player["field_size"] = cur.fetchone()["n"]

        cur.execute(
            """
            SELECT r.round_number, r.table_number, r.result, r.player1_id, r.player2_id,
                   r.player1_name, r.player2_name,
                   p1.deck_archetype AS deck1, p2.deck_archetype AS deck2
            FROM rounds r
            LEFT JOIN players p1 ON r.player1_id = p1.id
            LEFT JOIN players p2 ON r.player2_id = p2.id
            WHERE r.player1_id = ? OR r.player2_id = ?
            ORDER BY r.round_number ASC
            """,
            (player_id, player_id),
        )
        rounds = []
        for r in cur.fetchall():
            row = dict(r)
            if row["player1_id"] == player_id:
                opp_id = row["player2_id"]
                opp_name = row["player2_name"]
                opp_deck = row["deck2"]
                result = row["result"]
            else:
                opp_id = row["player1_id"]
                opp_name = row["player1_name"]
                opp_deck = row["deck1"]
                # invert result
                inv = {"win": "loss", "loss": "win", "tie": "tie"}
                result = inv.get(row["result"]) if row["result"] else None
            rounds.append({
                "round_number": row["round_number"],
                "table_number": row["table_number"],
                "opponent_id": opp_id,
                "opponent_name": opp_name,
                "opponent_deck": opp_deck,
                "result": result,
            })

    day1_last = analytics._day1_last_rounds([player["tournament_id"]]).get(
        (player["tournament_id"], player["division"]))
    for r in rounds:
        r["day"] = None if day1_last is None or r["round_number"] is None else (
            1 if r["round_number"] <= day1_last else 2)

    decklist = analytics.player_decklist(player_id)
    face = {"id": player_id, "deck_archetype": player.get("deck_archetype")}
    _player_pictures([face])
    return api_response({
        "player": player,
        "rounds": rounds,
        # Last round of Day 1 at this event, in this division.
        "day1_rounds": day1_last,
        "decklist": decklist,
        "card_hint": face.get("card_hint"),
        "card_image_url": face.get("card_image_url"),
    })


# ---------- API: matches ----------
MATCHES_MAX = 1000


def _int_arg(name: str, default: int, low: int, high: int) -> int:
    try:
        return max(low, min(high, int(request.args.get(name, default))))
    except ValueError:
        return default


@app.route("/api/matches")
@shared_answer
def api_matches():
    """Rounds, newest first. All filters run in SQL, before the limit.

    `opponent` narrows to pairings between that deck and `archetype` (or any
    deck, without it). `q` matches either player or either deck. With `paged=1`
    data is {rows, total, limit, offset}; otherwise it is the plain list.
    `opponent_exact=1` keeps the opponent to that one version when it shares its
    name with a family. Paged rows carry full version names in deck1_name and
    deck2_name and, with `archetype` or `player`, `side`: the seat it sat in.
    `outcome=won|lost|tie` reads the result from that side, and `totals` counts
    {won, lost, tie, mirror} for the same filters without it. A mirror (both
    seats) is counted apart and its rows say `mirror: true`; a bye counts as
    nothing.
    `player` and `q` match word by word, in any order, without accents,
    apostrophes or hyphens; `q` takes a player's name or a deck's.
    """
    if request.args.get("by_version") == "1":
        return _matches_by_version()
    div = _division()
    archetype = request.args.get("archetype")
    opponent = request.args.get("opponent")
    tournament = (request.args.get("tournament") or "").strip()
    merge    = request.args.get("merge", "exact")
    player_q = request.args.get("player")
    q        = (request.args.get("q") or "").strip()
    round_q  = request.args.get("round")
    result_q = request.args.get("result")
    paged    = request.args.get("paged") == "1"
    limit    = _int_arg("limit", MATCHES_MAX, 1, MATCHES_MAX)
    offset   = _int_arg("offset", 0, 0, 10**9)

    tids = _tournament_ids()
    scope_sql, scope_args = db.tournament_scope_sql(tids, "t.id")
    # With a deck the way in is that deck's players, then their rounds. The plus
    # signs keep the planner from walking every player through every event.
    from . import postgres_backend
    by_deck = "+" if paged and (archetype or opponent) and postgres_backend.backend_name() == "sqlite" else ""
    source = (
        "FROM rounds r "
        "LEFT JOIN players p1 ON r.player1_id = p1.id "
        "LEFT JOIN players p2 ON r.player2_id = p2.id "
        f"JOIN tournaments t ON {by_deck}r.tournament_id = t.id "
        f"WHERE {scope_sql} "
    )
    args: list = list(scope_args)
    if div and div != "all":
        source += f" AND {by_deck}p1.division = ? "
        args.append(div)
    if tids is not None:
        ph = ",".join("?" * len(tids))
        source += f" AND {by_deck}r.tournament_id IN ({ph}) "
        args.extend(tids)
    if tournament.isdigit():
        source += f" AND {by_deck}r.tournament_id = ? "
        args.append(int(tournament))
    # Events the page leaves out by default, because their lists are not out.
    skip = [int(x) for x in (request.args.get("skip") or "").split(",") if x.strip().isdigit()][:20]
    if skip:
        source += f" AND {by_deck}r.tournament_id NOT IN ({','.join('?' * len(skip))}) "
        args.extend(skip)

    def deck_names(label):
        # A version pair must not widen to the whole family.
        if opponent and merge == "variant":
            return [label]
        return analytics._archetypes_for_label(label)

    def players_of(names):
        return f"(SELECT id FROM players WHERE deck_archetype IN ({','.join('?' * len(names))}))"

    if archetype and opponent:
        a, b = deck_names(archetype), deck_names(opponent)
        if request.args.get("opponent_exact") == "1":
            b = [opponent]
        in_a, in_b = ",".join("?" * len(a)), ",".join("?" * len(b))
        source += (f" AND ((p1.deck_archetype IN ({in_a}) AND p2.deck_archetype IN ({in_b})) "
                   f"OR (p1.deck_archetype IN ({in_b}) AND p2.deck_archetype IN ({in_a}))) ")
        args.extend([*a, *b, *b, *a])
        source += f" AND (r.player1_id IN {players_of(a)} OR r.player2_id IN {players_of(a)}) "
        args.extend([*a, *a])
    elif archetype or opponent:
        names = deck_names(archetype or opponent)
        source += f" AND (r.player1_id IN {players_of(names)} OR r.player2_id IN {players_of(names)}) "
        args.extend(names)
        args.extend(names)
    # A typed name is looked up among the players first, then their rounds are
    # taken: far fewer names to read than there are seats. A seat without a
    # player row still has its name.
    def seat_named(seat, text):
        in_players, a1 = db.name_match_sql("name", text)
        in_round, a2 = db.name_match_sql(f"r.player{seat}_name", text)
        return (f"(r.player{seat}_id IN (SELECT id FROM players WHERE {in_players}) "
                f"OR (r.player{seat}_id IS NULL AND {in_round}))", [*a1, *a2])

    if player_q:
        (one, a1), (two, a2) = seat_named(1, player_q), seat_named(2, player_q)
        source += f" AND ({one} OR {two}) "
        args.extend([*a1, *a2])
    if q:
        (one, a1), (two, a2) = seat_named(1, q), seat_named(2, q)
        decks = analytics.decks_named(q) or [""]
        ph = ",".join("?" * len(decks))
        source += (f" AND ({one} OR {two} OR p1.deck_archetype IN ({ph}) "
                   f"OR p2.deck_archetype IN ({ph})) ")
        args.extend([*a1, *a2, *decks, *decks])
    if round_q:
        try:
            round_number = int(round_q)
            source += " AND r.round_number = ? "
            args.append(round_number)
        except ValueError:
            pass
    if result_q in ("win", "loss", "tie"):
        source += " AND r.result = ? "
        args.append(result_q)
    # From one side: whose win it was, for the deck asked about, or the player.
    # Both seats the same deck is a mirror, neither won nor lost.
    outcome = request.args.get("outcome")
    seats, seat_args = None, []
    if paged and archetype:
        mine = deck_names(archetype)
        ph = ",".join("?" * len(mine))
        seats = [f"(CASE WHEN p{n}.deck_archetype IN ({ph}) THEN 1 ELSE 0 END)" for n in (1, 2)]
        seat_args = [list(mine), list(mine)]
    elif paged and player_q:
        (one, a1), (two, a2) = seat_named(1, player_q), seat_named(2, player_q)
        seats = [f"(CASE WHEN {x} THEN 1 ELSE 0 END)" for x in (one, two)]
        seat_args = [a1, a2]
    totals = None
    # A bye has nobody in the other seat: a line in the list, not a win.
    played = " AND NOT (r.player2_id IS NULL AND r.player2_name IS NULL) "
    base_source, base_args = source, list(args)
    if seats and outcome in ("won", "lost", "tie"):
        a, b = {"won": ("win", "loss"), "lost": ("loss", "win"), "tie": ("tie", "tie")}[outcome]
        source += (played + f" AND {seats[0]} + {seats[1]} = 1 AND r.result = "
                   f"(CASE WHEN {seats[0]} = 1 THEN ? ELSE ? END) ")
        args.extend([*seat_args[0], *seat_args[1], *seat_args[0], a, b])
    columns = (
        "SELECT r.id, r.round_number, r.table_number, r.result, "
        "r.player1_id, r.player2_id, r.player1_name, r.player2_name, "
        "p1.deck_archetype AS deck1, p2.deck_archetype AS deck2, "
        "p1.division AS division, "
        "t.id AS tournament_id, t.name AS tournament_name, t.date AS tournament_date "
    )
    newest = " ORDER BY t.date DESC, r.round_number DESC"
    if paged or offset:
        # The page is picked by id first, so the sort carries three small columns
        # and not every row of the deck; the page's rows are filled in after it.
        # Pages need a full order, or a row could repeat or go missing.
        sql = (
            columns + f"FROM (SELECT r.id AS id {source}{newest}, r.id LIMIT ? OFFSET ?) k "
            "JOIN rounds r ON r.id = k.id "
            "LEFT JOIN players p1 ON r.player1_id = p1.id "
            "LEFT JOIN players p2 ON r.player2_id = p2.id "
            f"JOIN tournaments t ON r.tournament_id = t.id{newest}, r.id"
        )
    else:
        sql = columns + source + newest + " LIMIT ? OFFSET ?"

    total = None
    with db.db_cursor() as cur:
        cur.execute(sql, [*args, limit, offset])
        rows = [dict(r) for r in cur.fetchall()]
        if seats:
            # One pass counts both the sides and, from them, the whole list.
            bye = "(CASE WHEN r.player2_id IS NULL AND r.player2_name IS NULL THEN 1 ELSE 0 END)"
            cur.execute(
                "SELECT s1, s2, bye, result, COUNT(*) AS n FROM (SELECT "
                f"{seats[0]} AS s1, {seats[1]} AS s2, {bye} AS bye, r.result AS result {base_source}) x "
                "GROUP BY s1, s2, bye, result", [*seat_args[0], *seat_args[1], *base_args])
            totals, total = {"won": 0, "lost": 0, "tie": 0, "mirror": 0}, 0
            for r in cur.fetchall():
                total += r["n"]
                if r["bye"]:
                    continue
                if r["s1"] and r["s2"]:
                    totals["mirror"] += r["n"]
                elif r["result"] == "tie":
                    totals["tie"] += r["n"]
                elif r["result"] in ("win", "loss"):
                    totals["won" if (r["result"] == "win") == bool(r["s1"]) else "lost"] += r["n"]
            if outcome in ("won", "lost", "tie"):
                total = totals[outcome]
        elif paged:
            if rows and len(rows) < limit:
                total = offset + len(rows)
            else:
                cur.execute("SELECT COUNT(*) AS n " + source, args)
                total = cur.fetchone()["n"]

    if paged:
        own = set(deck_names(archetype)) if archetype else None
        for row in rows:
            row["deck1_name"], row["deck2_name"] = row.get("deck1"), row.get("deck2")
            if own is not None:
                mine = [row.get("deck1") in own, row.get("deck2") in own]
            elif player_q:
                words = db.fold_name(player_q)
                mine = [bool(db.words_match(row.get(f"player{n}_name"), words)) for n in (1, 2)]
            else:
                continue
            row["side"] = 1 if mine[0] else 2
            if all(mine):
                row["mirror"] = True

    if merge == "family":
        for row in rows:
            if row.get("deck1"):
                row["deck1"] = analytics._family_of(row["deck1"])
            if row.get("deck2"):
                row["deck2"] = analytics._family_of(row["deck2"])

    if paged:
        return api_response({"rows": rows, "total": total, "limit": limit, "offset": offset,
                             "totals": totals})
    return api_response(rows)


# ---------- API: settings ----------
# Password is read from config, which reads SETTINGS_EDIT_PASSWORD env secret.
def _settings_unlocked() -> bool:
    """Settings mutations require X-Settings-Password header. Read-only is open."""
    pwd = (request.headers.get("X-Settings-Password") or "").strip()
    return pwd == config.SETTINGS_EDIT_PASSWORD


@app.route("/api/settings/tournaments", methods=["GET"])
def api_tournaments_list():
    tournaments = db.list_tournaments()
    from .import_stops import stop_detail

    for tournament in tournaments:
        error_message = tournament.pop("error_message", None)
        tournament["import_stop"] = stop_detail(error_message)
        tournament["core_request_failure"] = scraper.core_request_failure_detail(
            error_message
        )
        coverage = scraper.decklist_coverage(tournament["id"])
        tournament["decklist_enrichment"] = {
            "status": coverage["status"],
            "verified": coverage["verified"],
            "counts": coverage["counts"],
        }
    return api_response(tournaments)


@app.route("/api/settings/tournaments", methods=["POST"])
def api_tournaments_add():
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    payload = request.get_json(silent=True) or {}
    url = (payload.get("url") or "").strip()
    if not url:
        return api_response(error="url is required", status=400)
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or "limitlesstcg.com" not in (parsed.netloc or ""):
        return api_response(error="URL must be a limitlesstcg.com tournament URL", status=400)
    tid = db.add_tournament(url)
    db.clear_card_image_cache()
    if not scrape_state.spawn_guarded("add_tournament", scraper.scrape_tournament, tid, tid=tid):
        return api_response({"id": tid, "url": url, "status": "queued"}, error="Another scrape is already running. The new tournament is added; refresh it from Settings once the current scrape finishes.", status=409)
    return api_response({"id": tid, "url": url, "status": "scrape_started"})


@app.route("/api/settings/tournaments/<int:tid>", methods=["DELETE"])
def api_tournaments_remove(tid: int):
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    db.remove_tournament(tid)
    return api_response({"removed": tid})


# ---------- API: tournament discovery ----------
# Surfaces scraper.discover_new_tournaments() results to Settings so a new
# regional/international/Worlds event upstream is visible within a day
# instead of relying on someone noticing it's missing. Read-only status is
# open (like the tournament list); triggering a check is password-gated
# since it makes an outbound request and can register new rows.

@app.route("/api/settings/tournament-discovery")
def api_tournament_discovery_status():
    return api_response(scraper.last_discovery_result())


@app.route("/api/settings/tournament-discovery/check", methods=["POST"])
def api_tournament_discovery_check():
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    result = scraper.discover_new_tournaments()
    if result.get("added") and not scrape_state.is_running():
        scrape_state.spawn_guarded("discovery_scrape", scraper.scrape_pending)
    return api_response(result)


@app.route("/api/admin/archive-before", methods=["POST"])
def api_archive_before():
    """Archive old tournaments without deleting their child data."""
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    result = db.archive_tournaments_before(config.ACTIVE_TOURNAMENT_CUTOFF_DATE)
    analytics.invalidate_analytics_cache()
    return api_response({
        "cutoff_date": config.ACTIVE_TOURNAMENT_CUTOFF_DATE,
        "archived_count": len(result["archived"]),
        "archived": result["archived"],
    })


@app.route("/api/admin/repair-card-images", methods=["POST"])
def api_repair_card_images():
    """Run a password-gated, bounded card-image repair."""
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    payload = request.get_json(silent=True) or {}
    try:
        max_cards = int(payload.get("max_cards", 250))
    except (TypeError, ValueError):
        return api_response(error="max_cards must be an integer", status=400)
    raw_sets = payload.get("set_codes")
    target_sets = (
        {str(s).strip().upper() for s in raw_sets if str(s).strip()}
        if isinstance(raw_sets, list) else None
    )
    return api_response(scraper.repair_card_images(max_cards, target_sets))


@app.route("/api/admin/backup-copy-to-prod", methods=["POST"])
def api_backup_copy_to_prod():
    """Copy an existing backup blob straight into this environment's
    backups/prod/ prefix as the new latest, without touching the live DB.
    See backup.copy_backup_to_prod_latest for why this exists."""
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    blob_name = (request.args.get("blob_name") or "").strip()
    if not blob_name:
        return api_response(error="blob_name is required", status=400)
    try:
        result = _backup.copy_backup_to_prod_latest(blob_name)
    except Exception as exc:
        scraper.log.exception("copy_backup_to_prod_latest failed: %s", exc)
        return api_response(error=str(exc), status=500)
    return api_response(result)


@app.route("/api/settings/check-password", methods=["POST"])
def api_settings_check_password():
    payload = request.get_json(silent=True) or {}
    pwd = (payload.get("password") or "").strip()
    return api_response({"ok": pwd == config.SETTINGS_EDIT_PASSWORD})


@app.route("/api/settings/set-code-map")
def api_set_code_map():
    """Serve the authoritative Limitless→TCG API set code map as JSON.

    The JS modules load this once on first use so there is a single
    source of truth (app/set_codes.py) instead of two hardcoded copies.
    """
    return api_response({
        "map": set_codes.SET_CODE_MAP,
        "known_unmappable": sorted(set_codes.KNOWN_UNMAPPABLE),
    })


@app.route("/api/settings/unmapped-set-codes")
def api_unmapped_set_codes():
    """Return set codes present in the DB that are not in SET_CODE_MAP.

    Used by the Settings page to surface gaps that may cause card images
    to fail to load for new sets.
    """
    gaps = set_codes.unmapped_set_codes()
    return api_response({"unmapped": gaps, "count": len(gaps)})


@app.route("/api/scrape/<int:tid>", methods=["POST"])
def api_scrape_tournament(tid: int):
    """Scrape a single tournament by ID. Password-gated (the site is publicly deployed).
    Pass ?force=1 to bypass the HTML cache, or ?clean=1 to discard saved import
    progress and rebuild the tournament from fresh source data."""
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    with db.db_cursor() as cur:
        row = cur.execute(
            "SELECT id, is_active FROM tournaments WHERE id = ?", (tid,)
        ).fetchone()
    if not row:
        return api_response(error="Tournament not found", status=404)
    if row["is_active"] != 1:
        return api_response(error="Archived tournaments cannot be scraped", status=409)
    clean_restart = request.args.get("clean", "0") in ("1", "true", "yes")
    force = clean_restart or request.args.get("force", "0") in ("1", "true", "yes")
    # Clear card-image cache inside the background thread — not here — so the
    # HTTP response is immediate even when SQLite holds a write lock (e.g.
    # during a concurrent startup scrape). Calling it here would block the
    # Gunicorn request thread for up to 30 s (SQLite busy timeout).
    def _run_tournament():
        db.clear_card_image_cache()
        scraper.scrape_tournament(tid, force, clean_restart=clean_restart)
    if not scrape_state.spawn_guarded("tournament", _run_tournament, tid=tid):
        return api_response(error="Another scrape is already running. Try again in a moment.", status=409)
    return api_response({
        "id": tid,
        "status": "scrape_started",
        "force": force,
        "clean_restart": clean_restart,
    })


@app.route("/api/card-image-cache", methods=["GET"])
def api_card_image_cache_stats():
    """Return counts and provider outcomes for the card image cache."""
    return api_response(db.get_card_image_cache_stats())


@app.route("/api/card-image", methods=["GET"])
def api_card_image():
    """Return the shared server-side card-image resolution contract.

    Browser callers never query a provider directly.  ``fallback=1`` asks
    Route B to validate its set-pinned candidate after a Route A image fails
    in the browser.
    """
    hint = {
        "card_name": (request.args.get("name") or "").strip(),
        "card_set": (request.args.get("set") or "").strip() or None,
        "card_number": (request.args.get("number") or "").strip() or None,
    }
    if not hint["card_name"]:
        return api_response(error="name is required", status=400)
    if request.args.get("fallback") in ("1", "true", "yes"):
        result = card_image.resolve_fallback(hint)
    else:
        # This endpoint is an explicit image request, so it may resolve a
        # cold cache synchronously. Analytics endpoints remain cache-only.
        result = card_image.resolve_hint_status(hint, cache_only=False)
    return api_response(result)


@app.route("/api/card-image-cache", methods=["DELETE"])
def api_card_image_cache_clear():
    """Clear all cached card image URLs. Password-gated."""
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    db.clear_card_image_cache()
    return api_response({"cleared": True})


# ── [FEATURE: deck-images-players] ───────────────────────────────────────────
# ROLLBACK: delete from this line to the matching [/FEATURE] tag below,
# then remove the two [FEATURE: deck-images-players] blocks in main.js.
@app.route("/api/archetype-images")
def api_archetype_images():
    """Return {archetype: {card_hint, card_image_url}} for every active archetype.

    Used by the Players page to render deck thumbnails beside each player row
    without embedding repeated image metadata inside every one of up to 1 000
    player records.

    Design notes:
    - division=None / tournament_ids=None → covers all archetypes in one call
    - The answer is made in the background and kept ready (deck_art.py), so a
      request reads memory only. The first one ever waits for that work.
    - Feature flag: set FEATURE_DECK_IMAGES_IN_PLAYER_LIST=false env var (or
      toggle config.py) to return an empty dict and disable client thumbnails.
    """
    if not config.FEATURE_DECK_IMAGES_IN_PLAYER_LIST:
        return api_response({})
    held = deck_art.answer()
    if held is None:
        return _come_back("Pictures are still being gathered.")
    response = app.response_class(held["body"], mimetype="application/json")
    response.set_etag(held["etag"], weak=True)
    if not deck_art.is_current(held):   # the new one lands in seconds: ask again next time
        response.headers["Cache-Control"] = "no-cache"
    return response.make_conditional(request)
# ── [/FEATURE: deck-images-players] ──────────────────────────────────────────

@app.route("/api/admin/run-set-id-check", methods=["POST"])
def api_run_set_id_check():
    """Manually trigger validate_api_set_ids() in a background thread.

    Password-gated.  This replaces the old automatic post-scrape call that
    made 15+ sequential HTTP requests during warmup and caused the 2026-05-15
    OOM outage.  Results appear in scrape.log / stdout within ~30 seconds.
    """
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)

    def _run():
        try:
            ok = set_codes.validate_api_set_ids(logger=scraper.log)
            scraper.log.info("Manual set-id-check complete — all_ok=%s", ok)
        except Exception as _e:  # noqa: BLE001
            scraper.log.exception("Manual set-id-check error: %s", _e)

    threading.Thread(target=_run, daemon=True, name="set-id-check-manual").start()
    return api_response({"status": "started", "note": "Results appear in scrape.log within ~30 s"})


@app.route("/api/scrape/backfill-decklists", methods=["POST"])
def api_backfill_decklists():
    """Fetch decklists for players who have a decklist_url but no stored
    decklist (e.g. placements 65–256 for Masters that were previously skipped
    by the old per-division cap of 64).  Password-gated.  Runs in a background
    thread and returns immediately — check scrape.log for progress."""
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)

    tournament_id = request.args.get("tournament_id", type=int)

    lock_status = scraper.backfill_status()
    if lock_status["state"] == "stuck":
        return api_response({
            "status": "stuck",
            "tournament_id": tournament_id,
            "lock": lock_status,
            "note": (
                "A previous backfill has made no progress past the stuck "
                "threshold. It will be force-released and retried "
                "automatically on the next call."
            ),
        })

    def _run():
        try:
            result = scraper.backfill_missing_decklists(tournament_id=tournament_id)
            scraper.log.info("backfill_decklists API result: %s", result)
        except Exception as _e:  # noqa: BLE001
            scraper.log.exception("backfill_decklists API error: %s", _e)

    threading.Thread(target=_run, daemon=True).start()
    status = "started" if lock_status["state"] == "idle" else "already_running"
    return api_response({
        "status": status,
        "tournament_id": tournament_id,
        "lock": lock_status,
    })


@app.route("/api/scrape/backfill-decklists/coverage/<int:tournament_id>")
def api_backfill_decklists_coverage(tournament_id: int):
    """Return read-only decklist completion evidence by division, plus the
    current backfill lock state (idle / running / stuck) so admins can tell
    'quietly working' from 'stuck' without checking scrape.log."""
    coverage = scraper.decklist_coverage(tournament_id)
    coverage["backfill_lock"] = scraper.backfill_status()
    return api_response(coverage)


@app.route("/api/scrape/now", methods=["POST"])
def api_scrape_now():
    """Scrape any tournaments that are pending or failed. Password-gated.
    Single-flight: returns 409 if a scrape is already running.

    Intentionally uses scrape_pending (not scrape_all) — tournament data is
    immutable once scraped, so already-ok tournaments are never re-scraped
    here. Use POST /api/scrape/<tid> with ?force=1 to re-scrape a specific
    tournament that needs a forced refresh."""
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    # Clear cache inside the background thread so the HTTP response is
    # immediate even when a concurrent scrape holds a SQLite write lock.
    def _run_pending():
        db.clear_card_image_cache()
        scraper.scrape_pending()
    if not scrape_state.spawn_guarded("pending", _run_pending):
        return api_response(error="A scrape is already running.", status=409)
    return api_response({"status": "started"})


@app.route("/api/scrape/status")
def api_scrape_status():
    """Return whether a scrape is currently running. Used by the frontend
    to disable the Refresh button while work is in flight."""
    return api_response(scrape_state.status())


@app.route("/api/scrape/log")
def api_scrape_log():
    try:
        with open(config.SCRAPE_LOG_PATH, "r", encoding="utf-8") as f:
            lines = f.readlines()
        return api_response({"lines": [l.rstrip("\n") for l in lines[-50:]]})
    except FileNotFoundError:
        return api_response({"lines": []})


@app.route("/api/summary")
def api_summary():
    return api_response(db.data_summary(meta_only=True))


@app.route("/api/division-counts")
@shared_answer
def api_division_counts():
    """Player counts per division (and overall) for the division pills."""
    tids = _tournament_ids()
    scope_sql, scope_args = db.tournament_scope_sql(tids, "tournament_id")
    sql = (
        "SELECT LOWER(COALESCE(division, '')) AS d, COUNT(*) AS n "
        f"FROM players WHERE {scope_sql} "
    )
    args: list = list(scope_args)
    if tids is not None:
        ph = ",".join("?" * len(tids))
        sql += f" AND tournament_id IN ({ph}) "
        args.extend(tids)
    sql += " GROUP BY d"
    with db.db_cursor() as cur:
        cur.execute(sql, args)
        rows = cur.fetchall()
    counts = {"all": 0, "masters": 0, "seniors": 0, "juniors": 0}
    for r in rows:
        counts["all"] += r["n"]
        d = r["d"]
        if d in counts:
            counts[d] = r["n"]
    return api_response(counts)


@app.route("/api/healthz")
def healthz():
    """200 whenever the server can answer. "degraded" means memory is tight
    after handing back what it could; only a dead database is a 503."""
    from .postgres_backend import cutover_read_only
    rss = _rss_mb()
    if rss is not None and rss > pressure_recovery.RSS_LIMIT_MB:
        pressure_recovery.release_memory()
        rss = _rss_mb()
    tight = rss is not None and rss > pressure_recovery.RSS_LIMIT_MB
    status = {"status": "degraded" if tight else "ok", "rss_mb": rss,
              "cutover_read_only": cutover_read_only()}
    try:
        with db.db_cursor() as cur:
            cur.execute("SELECT id FROM tournaments LIMIT 1")
            cur.fetchone()
    except Exception:  # noqa: BLE001
        scraper.log.exception("Health check: the database does not answer")
        status["status"] = "down"
        return api_response(status, status=503)
    return api_response(status)


def _rss_mb() -> float | None:
    """Return process RSS in MiB from /proc/self/status, or None if unavailable."""
    try:
        with open("/proc/self/status") as _f:
            for _line in _f:
                if _line.startswith("VmRSS:"):
                    return round(int(_line.split()[1]) / 1024, 1)
    except Exception:
        pass
    return None


# Memory-pressure circuit breaker for expensive analytics routes.
# If the process is near its OOM ceiling, reject cold analytics computations.
# A valid cached result costs little memory and must remain available even
# when RSS stays elevated after warmup (Python need not release heap pages).
_ANALYTICS_RSS_LIMIT_MB = pressure_recovery.RSS_LIMIT_MB
_ANALYTICS_PATHS = frozenset({
    "/api/meta", "/api/matchup-matrix", "/api/insights",
    "/api/conversion", "/api/anti-meta", "/api/matchup-costs",
})


def _dashboard_cache_key() -> str:
    """Match each route's analytics cache signature for pressure admission."""
    div, tids = _division(), _tournament_ids()
    path = request.path
    if path == "/api/conversion":
        extra = ("everyone",) if request.args.get("all") == "1" else ()
        return analytics._ck("archetype_conversion_stats", div, tids, _merge_families(), *extra)
    if path == "/api/anti-meta":
        return analytics._ck("anti_meta_stats", div, tids, None)
    if path in ("/api/meta", "/api/signal-cards"):  # one day's cards read its rows
        return analytics._ck("archetype_stats", div, 1, _merge_families(), tids, _day())
    if path == "/api/decks":
        return analytics._ck("archetype_stats", div, 1, _merge_families(), tids, None)
    if path == "/api/matchup-matrix":
        return analytics._ck("matchup_matrix", div, 5, 12, _merge_families(), tids, _day())
    if path == "/api/matchup-costs":
        return analytics._ck("matchup_matrix", div, 5, 12, _merge_families(), tids, None)
    return analytics._ck("insights", div, _merge_families(), tids, _day())


# Routes that may answer from an older default result while it is redone.
_REFRESH_BEHIND_PATHS = _ANALYTICS_PATHS | {"/api/decks"}


@app.before_request
def _memory_pressure_gate():
    analytics.begin_request()
    if request.path in _REFRESH_BEHIND_PATHS:
        rss = _rss_mb()
        if rss is None or rss <= _ANALYTICS_RSS_LIMIT_MB:
            # A visitor never waits for a default result that is already held
            # or saved: they get it now and the warm-up replaces it.
            key = _dashboard_cache_key()
            if not analytics._cget(key)[1]:
                analytics.serve_older_result(key)
            return None
    day_cards = request.path == "/api/signal-cards" and _day() is not None
    if request.path in _ANALYTICS_PATHS or day_cards:
        rss = _rss_mb()
        if rss is not None and rss > _ANALYTICS_RSS_LIMIT_MB:
            _, hit = analytics._cget(_dashboard_cache_key())
            if not hit:
                # A freshly booted worker can start over the gate with an
                # empty heap cache. Restore only previously computed defaults.
                hit = analytics._load_dashboard_snapshot(_dashboard_cache_key())
            if hit:
                return None
            # Finished work may still hold pages: give them back and look again
            # before turning a visitor away.
            pressure_recovery.release_memory()
            rss = _rss_mb()
            if rss is None or rss <= _ANALYTICS_RSS_LIMIT_MB:
                return None
            pressure_recovery.request_recycle(
                rss, gunicorn=app.config.get("GUNICORN_WORKER", False)
            )
            return _come_back("Server under memory pressure, trying again shortly.")


@app.teardown_request
def _after_work(_exc):
    analytics.end_request()
    # Finished work leaves pages behind: hand them back before the gate is near.
    rss = _rss_mb()
    if rss is not None and rss > pressure_recovery.TIDY_ABOVE_MB:
        pressure_recovery.release_memory()


@app.errorhandler(analytics.StillComputing)
def _still_computing(_e):
    return _come_back("Still working on this one.")


@app.after_request
def _mark_stale_dashboard(response):
    if (request.path in _REFRESH_BEHIND_PATHS and response.status_code == 200
            and analytics.dashboard_snapshot_is_stale(_dashboard_cache_key())):
        response.headers["Warning"] = '110 - "Dashboard snapshot predates the latest scrape"'
        response.headers["X-Dashboard-Data-Stale"] = "true"
        # The new numbers land within a minute; do not let browsers keep these.
        response.headers["Cache-Control"] = "no-cache"
    return response
@app.route("/api/health")
def api_health():
    """App health + last-scraped timestamp for the refresh-button tooltip."""
    with db.db_cursor() as cur:
        cur.execute(
            "SELECT MAX(last_scraped_at) AS last FROM tournaments "
            "WHERE is_meta_current = 1"
        )
        row = cur.fetchone()
    last = row["last"] if row else None
    return api_response({
        "status": "ok",
        "last_scraped_at": last,
        "rss_mb": _rss_mb(),
    })


@app.route("/api/admin/status")
def api_admin_status():
    """Operational status snapshot — DB stats, scrape state, warmup flags.

    Password-gated (same as other admin endpoints) so it isn't publicly
    accessible.  Returns enough information to diagnose startup/warmup issues
    without needing SSH access.

    This endpoint was added after the 2026-05-15 outage as Tier 3 of the
    multi-tier stability hardening plan.
    """
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    try:
        with db.db_cursor() as cur:
            cur.execute("SELECT COUNT(*) AS n FROM players")
            player_count = cur.fetchone()["n"]
            cur.execute("SELECT COUNT(*) AS n FROM decklists")
            decklist_count = cur.fetchone()["n"]
            cur.execute("SELECT COUNT(*) AS n FROM card_image_cache")
            img_cache_count = cur.fetchone()["n"]
            cur.execute(
                "SELECT COUNT(*) AS n FROM card_image_cache WHERE image_url IS NOT NULL"
            )
            img_cache_hits = cur.fetchone()["n"]
            cur.execute(
                "SELECT id, url, scrape_status, is_active, last_scraped_at "
                "FROM tournaments"
            )
            tournaments = [
                {
                    "id": r["id"],
                    "url": r["url"],
                    "scrape_status": r["scrape_status"],
                    "is_active": r["is_active"],
                    "last_scraped_at": r["last_scraped_at"],
                }
                for r in cur.fetchall()
            ]
    except Exception as exc:  # noqa: BLE001
        return api_response(error=f"DB query failed: {exc}", status=500)

    import threading as _threading
    from . import analytics as _analytics

    warmup_thread = _analytics._active_warmup_thread
    warmup_alive = warmup_thread is not None and warmup_thread.is_alive()

    from . import scraper as _scraper
    img_warmup = _scraper._active_card_img_warmup
    img_warmup_alive = img_warmup is not None and img_warmup.is_alive()

    return api_response({
        "db": {
            "players": player_count,
            "decklists": decklist_count,
            "tournaments": tournaments,
            "card_image_cache_total": img_cache_count,
            "card_image_cache_hits": img_cache_hits,
        },
        "scrape": scrape_state.status(),
        "warmup": {
            "analytics_running": warmup_alive,
            "card_image_running": img_warmup_alive,
        },
        "config": {
            "CARD_IMAGE_WARMUP_ALLOW_NETWORK": config.CARD_IMAGE_WARMUP_ALLOW_NETWORK,
            "FEATURE_DECK_IMAGES_IN_PLAYER_LIST": config.FEATURE_DECK_IMAGES_IN_PLAYER_LIST,
            "REQUEST_TIMEOUT_SECONDS": config.REQUEST_TIMEOUT_SECONDS,
        },
        "threads": {
            "active": _threading.active_count(),
        },
    })


@app.route("/api/settings/tournaments-list")
def api_tournaments_dropdown():
    """Compact tournaments list for the dashboard multi-select dropdown."""
    rows = db.list_tournaments()
    try:
        contents = analytics.event_contents()
    except analytics.StillComputing:
        raise
    except Exception:  # noqa: BLE001  the picker works without the counts
        app.logger.exception("event contents failed")
        contents = {}
    out = []
    for t in rows:
        if t.get("scrape_status") not in ("ok", "success"):
            # Hide tournaments that haven't been scraped yet — they have no data.
            continue
        name = t.get("name") or "Tournament"
        date = t.get("date") or ""
        location = t.get("location") or ""
        label = f"{name} · {date}" if date else name
        out.append({
            "id": t["id"], "name": name, "date": date, "label": label,
            "location": location,
            "last_scraped_at": t.get("last_scraped_at"),
            "scrape_status": t.get("scrape_status"),
            "season_group": t.get("season_group"),
            "is_meta_current": t.get("is_meta_current") == 1,
            "is_active": t.get("is_active") == 1,
            **contents.get(str(t["id"]), {"players": 0, "players_by_division": {}, "named": 0,
                                          "lists_in": 0, "lists": "none"}),
            "last_checked": t.get("last_scraped_at"),
        })
    return api_response(out)


@app.route("/api/conversion")
@shared_answer
def api_conversion():
    """Per-archetype Day-1 → Day-2 conversion stats."""
    div = _division()
    tids = _tournament_ids()
    return api_response(analytics.archetype_conversion_stats(
        division=div, tournament_ids=tids, merge_families=_merge_families(),
        everyone=request.args.get("all") == "1",
    ))


# ---------- API: admin backup ----------

@app.route("/api/admin/backup-status")
def api_backup_status():
    """Return metadata about the latest backup. Password-gated."""
    if not _settings_unlocked():
        return api_response(error="Settings locked.", status=403)
    status = _backup.get_backup_status()
    return api_response(status)


@app.route("/api/admin/backup-now", methods=["POST"])
def api_backup_now():
    """Trigger an immediate backup + verify in a background thread. Password-gated."""
    if not _settings_unlocked():
        return api_response(error="Settings locked.", status=403)
    from .postgres_backend import backend_name
    if backend_name() == "postgres":
        return api_response(
            error="In-app SQLite backups are unavailable with managed PostgreSQL. "
                  "Use the database recovery controls for production backups.",
            status=409,
        )

    result_store: dict = {}

    def _run():
        try:
            result_store["backup"] = _backup.run_backup()
            result_store["verify"] = _backup.verify_latest_backup(
                result_store["backup"]["blob_name"]
            )
        except Exception as exc:
            result_store["error"] = str(exc)

    t = threading.Thread(target=_run, daemon=True, name="backup-now")
    t.start()
    t.join(timeout=120)  # wait up to 2 min (backup + verify is quick)

    if "error" in result_store:
        return api_response(error=result_store["error"], status=500)
    if "backup" not in result_store:
        return api_response(error="Backup timed out", status=504)

    return api_response({
        "backup": result_store["backup"],
        "verify": result_store["verify"],
    })


@app.route("/api/admin/backup-list-all")
def api_backup_list_all():
    """List every backup blob across both environment prefixes and any
    legacy un-namespaced blobs, for recovery/inspection. Password-gated."""
    if not _settings_unlocked():
        return api_response(error="Settings locked.", status=403)
    try:
        return api_response({"blobs": _backup.list_all_backups_any_env()})
    except Exception as exc:
        return api_response(error=str(exc), status=500)


@app.route("/api/admin/restore-backup", methods=["POST"])
def api_restore_backup():
    """Force-restore a named backup blob into the live DB, overwriting
    whatever is currently there. Password-gated. This is the explicit
    admin recovery path — unlike the automatic startup restore, it runs
    on an already-running process and does not check whether the live DB
    already has data, so pass the exact blob_name deliberately."""
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    from .postgres_backend import backend_name
    if backend_name() == "postgres":
        return api_response(
            error="SQLite restore is unavailable with managed PostgreSQL.",
            status=409,
        )
    blob_name = request.args.get("blob_name", type=str)
    if not blob_name:
        return api_response(error="blob_name query parameter is required", status=400)
    try:
        result = _backup.restore_specific_backup(blob_name)
    except Exception as exc:
        scraper.log.exception("restore_specific_backup failed: %s", exc)
        return api_response(error=str(exc), status=500)
    return api_response(result)


# ---------- API: admin exports ----------

@app.route("/api/admin/export/card-images")
def api_export_card_images():
    """Stream card-images.json: set-code map + every cached card image resolution.
    Password-gated.
    """
    if not _settings_unlocked():
        return api_response(error="Settings locked.", status=403)

    import json
    from flask import Response, stream_with_context

    def _generate():
        generated_at = datetime.utcnow().isoformat(timespec="seconds") + "Z"
        yield '{"generated_at":"' + generated_at + '",'

        # 1. Set-code map
        yield '"set_code_map":' + json.dumps(set_codes.SET_CODE_MAP) + ','
        yield '"known_unmappable":' + json.dumps(sorted(set_codes.KNOWN_UNMAPPABLE)) + ','

        # 2. Card image cache rows
        yield '"card_image_cache":['
        first = True
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT cache_key, image_url, cached_at, source, status, last_error "
                "FROM card_image_cache ORDER BY cache_key"
            )
            for row in cur:
                # cache_key = "card_name|card_set|card_number"
                parts = row["cache_key"].split("|", 2)
                rec = {
                    "card_name":   parts[0] if len(parts) > 0 else "",
                    "card_set":    parts[1] if len(parts) > 1 else "",
                    "card_number": parts[2] if len(parts) > 2 else "",
                    "image_url":   row["image_url"],
                    "cached_at":   row["cached_at"],
                    "source":      row["source"],
                    "status":      row["status"],
                    "last_error":  row["last_error"],
                }
                if not first:
                    yield ","
                yield json.dumps(rec)
                first = False
        yield "]}"

    filename = "card-images-" + datetime.utcnow().strftime("%Y%m%d") + ".json"
    return Response(
        stream_with_context(_generate()),
        mimetype="application/json",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.route("/api/admin/export/corpus-lite")
def api_export_corpus_lite():
    """Stream corpus-lite.json: tournaments + standings summaries + archetype consensus.
    Excludes full round-by-round match logs. Password-gated.
    """
    if not _settings_unlocked():
        return api_response(error="Settings locked.", status=403)

    import json
    from flask import Response, stream_with_context

    def _generate():
        generated_at = datetime.utcnow().isoformat(timespec="seconds") + "Z"
        yield '{"generated_at":"' + generated_at + '",'

        # 1. Tournaments list
        tournaments = db.list_tournaments()
        tourney_list = [
            {
                "id": t["id"],
                "name": t["name"],
                "date": t["date"],
                "format": t["format"],
                "location": t["location"],
                "scrape_status": t["scrape_status"],
            }
            for t in tournaments
            if t.get("is_meta_current") == 1 and t.get("scrape_status") == "ok"
        ]
        yield '"tournaments":' + json.dumps(tourney_list) + ','

        # 2. Standings: one record per player across all ok tournaments
        yield '"standings":['
        first = True
        with db.db_cursor() as cur:
            cur.execute(
                """
                SELECT p.name, p.division, p.deck_archetype, p.final_standing,
                       p.record_wins, p.record_losses, p.record_ties,
                       p.day2_flag, p.country,
                       t.id AS tournament_id, t.name AS tournament_name, t.date AS tournament_date
                FROM players p
                JOIN tournaments t ON p.tournament_id = t.id
                WHERE t.is_meta_current = 1 AND t.scrape_status = 'ok'
                ORDER BY t.date DESC, p.division, p.final_standing
                """
            )
            for row in cur:
                rec = {
                    "tournament_id":   row["tournament_id"],
                    "tournament_name": row["tournament_name"],
                    "tournament_date": row["tournament_date"],
                    "name":            row["name"],
                    "division":        row["division"],
                    "deck_archetype":  row["deck_archetype"],
                    "final_standing":  row["final_standing"],
                    "wins":            row["record_wins"],
                    "losses":          row["record_losses"],
                    "ties":            row["record_ties"],
                    "day2":            bool(row["day2_flag"]),
                    "country":         row["country"],
                }
                if not first:
                    yield ","
                yield json.dumps(rec)
                first = False
        yield "],"

        # 3. Archetype consensus: aggregate card frequency across all archetypes
        # Pull distinct archetypes present in the ok tournaments
        yield '"archetype_consensus":['
        with db.db_cursor() as cur:
            cur.execute(
                """
                SELECT DISTINCT p.deck_archetype
                FROM players p
                JOIN tournaments t ON p.tournament_id = t.id
                WHERE t.is_meta_current = 1 AND t.scrape_status = 'ok'
                  AND p.deck_archetype IS NOT NULL
                  AND p.deck_archetype != 'Unknown'
                ORDER BY p.deck_archetype
                """
            )
            archetypes = [r["deck_archetype"] for r in cur.fetchall()]

        first = True
        for arch in archetypes:
            # Per-archetype: list count + card frequency table
            with db.db_cursor() as cur:
                cur.execute(
                    """
                    SELECT d.card_name, d.card_type, d.card_number, d.set_code,
                           COUNT(DISTINCT d.player_id) AS list_count,
                           SUM(d.quantity) AS total_copies,
                           COUNT(DISTINCT d.player_id) AS n_players
                    FROM decklists d
                    JOIN players p ON d.player_id = p.id
                    JOIN tournaments t ON p.tournament_id = t.id
                    WHERE p.deck_archetype = ?
                      AND t.is_meta_current = 1 AND t.scrape_status = 'ok'
                    GROUP BY d.card_name, d.card_type, d.card_number, d.set_code
                    ORDER BY list_count DESC, total_copies DESC
                    """,
                    (arch,),
                )
                cards_raw = cur.fetchall()

                cur.execute(
                    """
                    SELECT COUNT(DISTINCT p.id) AS n
                    FROM players p
                    JOIN tournaments t ON p.tournament_id = t.id
                    WHERE p.deck_archetype = ?
                      AND t.is_meta_current = 1 AND t.scrape_status = 'ok'
                    """,
                    (arch,),
                )
                _tl_row = cur.fetchone()
                total_lists = int(_tl_row["n"]) if _tl_row else 1

            cards = [
                {
                    "card_name":   r["card_name"],
                    "card_type":   r["card_type"],
                    "set_code":    r["set_code"],
                    "card_number": r["card_number"],
                    "list_count":  r["list_count"],
                    "avg_copies":  round(r["total_copies"] / r["list_count"], 2) if r["list_count"] else 0,
                    "frequency_pct": round(r["list_count"] / total_lists * 100, 1),
                }
                for r in cards_raw
            ]

            rec = {
                "archetype":   arch,
                "total_lists": total_lists,
                "cards":       cards,
            }
            if not first:
                yield ","
            yield json.dumps(rec)
            first = False

        yield "]}"

    filename = "corpus-lite-" + datetime.utcnow().strftime("%Y%m%d") + ".json"
    return Response(
        stream_with_context(_generate()),
        mimetype="application/json",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# Answers about the state of the server or its settings: true only now.
_LIVE_PATHS = ("/api/health", "/api/settings", "/api/scrape", "/api/admin", "/api/card-image-cache")


# ---------- security headers ----------
@app.after_request
def add_security_headers(response):
    """Attach security headers to every response."""
    # Prevent MIME-type sniffing
    response.headers["X-Content-Type-Options"] = "nosniff"
    # Deny framing (clickjacking protection); relax to SAMEORIGIN if needed
    response.headers["X-Frame-Options"] = "SAMEORIGIN"
    # Minimal referrer leakage
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    # Permissions policy — disable unused browser features
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    # Hide the exact server stack
    response.headers["Server"] = "MetaDetective"
    # ── Tier 1: browser HTTP caching ─────────────────────────────────────────
    # API responses: 60-second public cache + stale-while-revalidate.
    # Data only changes after a daily scrape; 60 s staleness is imperceptible.
    # Browsers serve cached JSON instantly on repeat visits / tab switches and
    # revalidate in the background — eliminating 7 redundant round-trips per
    # page load on warm sessions.
    if request.path.startswith("/api/"):
        # A kept failure would answer every retry for a minute, and a health
        # check is only worth something fresh.
        if (response.status_code == 200 and request.method == "GET"
                and not request.path.startswith(_LIVE_PATHS)):
            # A route may already have said something stricter (no-cache).
            response.headers.setdefault(
                "Cache-Control", "public, max-age=60, stale-while-revalidate=300")
        else:
            response.headers["Cache-Control"] = "no-store"
    # Versioned static assets (?v=<content stamp>) can be cached forever: the
    # stamp changes with the files, so stale builds are unreachable.
    elif (request.path.startswith("/static/") and request.args.get("v")
          and response.headers.get("Cache-Control") != "no-store"):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return response


# ---------- error handlers ----------
@app.errorhandler(404)
def not_found(e):
    if request.path.startswith("/api/"):
        return api_response(error="not found", status=404)
    return render_template("404.html"), 404


@app.errorhandler(500)
def server_error(e):
    if request.path.startswith("/api/"):
        msg = str(getattr(e, "original_exception", e)).lower()
        if "database is locked" in msg or "unable to open" in msg:
            return _come_back("Database busy, trying again shortly.")
        return api_response(error="Server error — please try again.", status=500)
    return render_template("500.html"), 500


@app.errorhandler(Exception)
def handle_unhandled_exception(e):
    """Catch any exception not already handled and return a JSON envelope on API paths."""
    if request.path.startswith("/api/"):
        msg = str(e).lower()
        if "database is locked" in msg or "unable to open" in msg:
            return _come_back("Database busy, trying again shortly.")
        return api_response(error="Server error — please try again.", status=500)
    return render_template("500.html"), 500


# ---------- startup ----------
def initial_scrape_if_pending() -> None:
    """Run scrape for any tournaments that have never been scraped.

    Goes through the shared single-flight guard so it cannot overlap with
    a user-triggered scrape that arrived during the startup window.
    """
    try:
        if not scrape_state.spawn_guarded("startup", scraper.scrape_pending):
            scraper.log.info("Initial scrape skipped — another scrape is already running")
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Initial scrape failed: %s", e)


def _backfill_country_if_needed() -> None:
    """Cheap one-shot: re-parse cached standings to fill player.country for
    rows scraped before the column existed. Network-free (cache only)."""
    try:
        if not scrape_state.spawn_guarded(
            "country-maintenance", scraper.backfill_player_countries
        ):
            scraper.log.info("Country maintenance deferred while an import is active")
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Country backfill failed: %s", e)


def _backfill_set_codes_if_needed() -> None:
    try:
        if not scrape_state.spawn_guarded(
            "set-code-maintenance", scraper.backfill_set_codes
        ):
            scraper.log.info("Set-code maintenance deferred while an import is active")
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Set-code backfill failed: %s", e)


def _backfill_day_stats_if_needed() -> None:
    """Backfill day stats from cached /decks HTML for existing tournaments."""
    try:
        if not scrape_state.spawn_guarded(
            "day-stats-maintenance", scraper.scrape_day_stats_backfill
        ):
            scraper.log.info("Day-stats maintenance deferred while an import is active")
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Day-stats backfill failed: %s", e)


def _recheck_late_events_if_needed() -> None:
    """Look again at one finished event whose lists or Day 2 came out late.

    The host sleeps between visits, so this start-up pass is the one that
    counts. Other start-up jobs hold the scrape lock for a while; wait for it.
    """
    import time as _time
    for _ in range(40):
        try:
            outcome = scraper.spawn_late_event_recheck()
        except Exception as e:  # noqa: BLE001
            scraper.log.exception("Late event re-check failed to start: %s", e)
            return
        if outcome != "busy":
            return
        _time.sleep(15)
    scraper.log.info("Late event re-check deferred: the scrape lock stayed busy")


def _backfill_missing_decklists_if_needed() -> None:
    """Fetch decklists for players within the placement cap who have a URL
    but no decklist rows (e.g. masters placements 65–256).

    Skipped if a scrape is already running — the active scraper will write
    all decklists itself, and running both simultaneously causes unnecessary
    SQLite write contention (busy waits) without any benefit.
    """
    if _backup.skip_if_verifying():
        return
    try:
        # A prior worker may still have a short-lived scrape lease at the
        # first startup pass. Re-check here so a later retry can convert its
        # orphaned in-progress tournament into a recovery candidate.
        db.reset_stale_in_progress()
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Stale scrape recovery check failed: %s", e)
    if scrape_state.is_running():
        scraper.log.info(
            "_backfill_missing_decklists: skipped — scrape already in progress"
        )
        return
    try:
        recovered = scraper.recover_interrupted_decklist_imports()
        if recovered.get("tournaments"):
            scraper.log.info(
                "_backfill_missing_decklists: interrupted recovery result=%s",
                recovered,
            )
        scraper.retry_failed_decklists()
        scraper.backfill_missing_decklists()
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Missing-decklists backfill failed: %s", e)


def _startup_backup() -> None:
    """Run a backup + verify at startup so each fresh deploy is immediately protected."""
    from .postgres_backend import backend_name
    if backend_name() == "postgres":
        scraper.log.info("Managed PostgreSQL: skipping legacy SQLite startup backup")
        return
    # Let the startup warm-up finish first. Backup + verify raise RSS by tens of
    # MB; the warm-up stops at 200 MB, and a half-warmed cache plus a pressured
    # worker answers dashboard requests with 503.
    analytics.wait_for_warmup(timeout=180)
    try:
        result = _backup.run_backup()
        scraper.log.info("Startup backup complete: %s", result)
        verify = _backup.verify_latest_backup(result["blob_name"])
        scraper.log.info(
            "Startup backup verify: verified=%s counts=%s",
            verify["verified"], verify.get("backup_counts"),
        )
    except Exception as e:  # noqa: BLE001
        scraper.log.warning("Startup backup failed (non-fatal): %s", e)


def _warn_unmapped_set_codes() -> None:
    """Log a warning for any set codes in the DB not covered by SET_CODE_MAP."""
    try:
        set_codes.warn_unmapped()
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Set-code gap check failed: %s", e)


def _warmup_analytics_cache() -> None:
    """Dispatch a warmup run via spawn_warmup_if_idle.

    Using spawn_warmup_if_idle instead of calling warmup_cache() directly
    ensures that the two staggered startup triggers (t=2 s and t=16 s) never
    run concurrently.  The second trigger becomes a no-op if the first warmup
    thread is still alive, eliminating the SQLite contention that caused the
    seniors/juniors matchup-matrix to hang for 20+ seconds.
    """
    analytics.spawn_warmup_if_idle(logger=scraper.log)


def _log_startup_state() -> None:
    """Log DB state at startup so cold-start vs data-loaded is immediately
    visible in the logs — critical for diagnosing fresh-deploy outages."""
    try:
        with db.db_cursor() as cur:
            cur.execute(
                "SELECT COUNT(*) AS n, "
                "SUM(CASE WHEN scrape_status='ok' THEN 1 ELSE 0 END) AS ok, "
                "SUM(CASE WHEN scrape_status='pending' THEN 1 ELSE 0 END) AS pending "
                "FROM tournaments"
            )
            t = cur.fetchone()
            cur.execute("SELECT COUNT(*) AS n FROM players")
            players = cur.fetchone()["n"]
            cur.execute("SELECT COUNT(*) AS n FROM card_image_cache WHERE image_url IS NOT NULL")
            img_hits = cur.fetchone()["n"]
        scraper.log.info(
            "Startup DB state: %d tournament(s) (%d ok, %d pending), "
            "%d players, %d cached card images — "
            "CARD_IMAGE_WARMUP_ALLOW_NETWORK=%s",
            t["n"], t["ok"] or 0, t["pending"] or 0,
            players, img_hits,
            config.CARD_IMAGE_WARMUP_ALLOW_NETWORK,
        )
    except Exception:  # noqa: BLE001
        scraper.log.exception("Startup DB state check failed (non-fatal)")


def create_app() -> Flask:
    from .postgres_backend import cutover_read_only
    read_only = cutover_read_only()
    try:
        restored = _backup.restore_latest_backup_if_empty()
        if restored:
            scraper.log.warning("Startup restore-from-backup: %s", restored)
    except Exception as e:  # noqa: BLE001
        if _backup._is_deployment():
            scraper.log.exception("Production database restore failed; startup stopped.")
            raise
        scraper.log.exception("Startup restore-from-backup check failed (non-fatal): %s", e)
    db.init_db()
    try:
        recovered = _backup.recover_missing_protected_tournaments()
        if recovered:
            scraper.log.warning("Startup protected tournament recovery: %s", recovered)
    except Exception:  # noqa: BLE001
        scraper.log.exception(
            "Startup protected tournament recovery failed; live data was not replaced."
        )
        if _backup._is_deployment():
            # Do not serve an incomplete bundled DB or publish a smaller
            # startup backup when the pinned recovery source cannot be checked.
            raise
    scraper.log.info("Startup RSS after schema initialization: %s MB", _rss_mb())
    if read_only:
        _log_startup_state()
        scraper.log.info("Startup RSS before background work: %s MB", _rss_mb())
        scraper.log.warning(
            "Cutover read-only mode: scheduler, startup writes, and background jobs disabled"
        )
        return app
    try:
        # Rows stored under older share rules must go before the first request.
        analytics.clear_outdated_derived_rows()
    except Exception:  # noqa: BLE001
        scraper.log.exception("Could not clear outdated field stats (non-fatal)")
    # Reset any tournament that was left in 'in_progress' by a previous process
    # crash/restart. Must happen before the scheduler or startup scrape runs.
    db.reset_stale_in_progress()
    _log_startup_state()
    scraper.log.info("Startup RSS before background work: %s MB", _rss_mb())
    scheduler.start_scheduler()
    # Kick off background work with staggered delays so the server finishes
    # binding and can serve API requests before any DB-heavy operations begin.
    # _startup_db_sem limits concurrent DB-touching backfill threads to 3,
    # capping the peak connection count at startup to
    # 3 backfill + 4 Gunicorn = 7 connections × 4 MB = 28 MB page-cache max
    # (was up to 7 backfill + 4 Gunicorn = 11 × 4 MB = 44 MB without the cap).
    _startup_db_sem = threading.Semaphore(3)

    def _delayed(fn, delay):
        import time as _time
        _time.sleep(delay)
        fn()

    def _delayed_db(fn, delay):
        """Like _delayed but acquires _startup_db_sem before touching the DB."""
        import time as _time
        _time.sleep(delay)
        with _startup_db_sem:
            fn()

    # Backup at t=20 s — after the t=16 s warm-up has been dispatched; _startup_backup
    # then waits for it to finish. Uses _startup_db_sem.
    threading.Thread(target=_delayed_db, args=(_startup_backup, 20), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(initial_scrape_if_pending, 4), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_backfill_country_if_needed, 6), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_backfill_set_codes_if_needed, 8), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_warn_unmapped_set_codes, 10), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_backfill_day_stats_if_needed, 12), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_backfill_missing_decklists_if_needed, 14), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_backfill_missing_decklists_if_needed, 240), daemon=True).start()
    # Late lists (13 s): ahead of the general decklist pass, which can take
    # minutes. Not under _startup_db_sem because it waits for the scrape lock.
    threading.Thread(target=_delayed, args=(_recheck_late_events_if_needed, 13), daemon=True).start()
    # Early warmup (2 s): pre-compute analytics from whatever data is already
    # in the DB so users who load the page immediately after a restart never
    # hit a cold cache and hang on a white screen.  If a subsequent scrape
    # brings in new data it will call invalidate_analytics_cache() + warmup_cache()
    # again, so this is safe and purely additive.
    threading.Thread(target=_delayed, args=(_warmup_analytics_cache, 2), daemon=True).start()
    # Full warmup (16 s): re-warm after all backfills (day-stats at 12 s) have
    # had a chance to finish, ensuring day-filtered insight stats are accurate.
    threading.Thread(target=_delayed, args=(_warmup_analytics_cache, 16), daemon=True).start()
    # A recycled worker loses its in-memory card-image fetch queue. Replay the
    # cache-only pass after startup analytics is dispatched; persisted hits are
    # skipped and misses are queued again. The shared warmup lock also handles
    # a slower analytics run or a concurrent scheduler trigger.
    threading.Thread(target=_delayed, args=(scraper.start_card_image_warmup, 17), daemon=True).start()
    # Freeze all objects currently tracked by the GC into generation 3 so
    # future gc.collect() calls (in warmup finally blocks) only scan objects
    # created after startup — reducing GIL hold time during collections.
    import gc as _gc
    _gc.freeze()
    return app


if __name__ == "__main__":
    create_app()
    app.run(host=config.HOST, port=config.PORT, debug=False, use_reloader=False)
