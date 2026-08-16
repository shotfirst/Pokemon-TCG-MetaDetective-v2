"""MetaScope — Pokémon TCG Meta Dashboard Flask app."""
from __future__ import annotations

import os
import threading
from datetime import datetime
from urllib.parse import urlparse

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

from flask import Flask, jsonify, render_template, request, abort
from flask_compress import Compress as _Compress

from . import analytics, backup as _backup, card_image, config, db, quiz, scraper, scheduler, set_codes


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

# Stamp computed once at process start — changes on every deploy/restart,
# which is exactly when browsers need to fetch fresh JS/CSS.
_STATIC_VERSION = str(int(datetime.utcnow().timestamp()))


@app.context_processor
def inject_static_version():
    return {"static_v": _STATIC_VERSION}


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


def _division() -> str | None:
    div = (request.args.get("division") or "all").lower()
    if div not in ("all", "masters", "seniors", "juniors"):
        return None
    # Normalise "all" → None so analytics cache keys match warmup_cache()
    # which also passes None for the "every division" scope.
    return None if div == "all" else div


def _tournament_ids() -> list[int] | None:
    """Parse the optional ?tournament_ids=1,2,3 filter. Returns None when empty."""
    raw = (request.args.get("tournament_ids") or "").strip()
    if not raw:
        return None
    out: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if part.isdigit():
            out.append(int(part))
    return out or None


def _day() -> int | None:
    """Parse the optional ?day=1|2 filter. Returns None when missing or 'all'."""
    raw = (request.args.get("day") or "").strip()
    if raw in ("1", "2"):
        return int(raw)
    return None


# ---------- HTML routes ----------
@app.route("/")
def home():
    return render_template("index.html", page="dashboard")


@app.route("/decks")
def decks_index():
    return render_template("decks_list.html", page="decks")


@app.route("/decks/<path:archetype>")
def deck_detail(archetype: str):
    return render_template("deck_detail.html", page="decks", archetype=archetype)


@app.route("/players")
def players_index():
    return render_template("players.html", page="players")


@app.route("/players/<int:player_id>")
def player_detail(player_id: int):
    return render_template("player_detail.html", page="players", player_id=player_id)


@app.route("/matches")
def matches_index():
    return render_template("matches.html", page="matches")


@app.route("/compare")
def compare_index():
    return render_template("compare.html", page="compare")


@app.route("/settings")
def settings_index():
    return render_template("settings.html", page="settings")


@app.route("/changelog")
def changelog_index():
    return render_template("changelog.html", page="changelog")


@app.route("/quiz")
def quiz_index():
    return render_template("quiz.html", page="quiz")


@app.route("/quiz/result")
def quiz_result_page():
    token = (request.args.get("a") or "").strip()
    return render_template("quiz_result.html", page="quiz", token=token)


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
    overall_stats = analytics.archetype_stats(division="all", min_players=2)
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
    """Return PTCG Live decklist text. Uses the highest-finish player's list."""
    players = analytics.players_for_archetype(archetype)
    if not players:
        return api_response(error="No players found for this archetype", status=404)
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
        # Fall back to the consensus list (averages — useful even if no
        # individual list was scraped).
        consensus = analytics.consensus_decklist(archetype)
        cards = [
            {"card_name": c["card_name"], "card_type": c["card_type"],
             "quantity": int(round(c.get("avg_copies") or 0))}
            for c in consensus if (c.get("avg_copies") or 0) >= 0.5
        ]
        best_text = quiz.to_ptcg_live_text(cards)
        best_player = {"name": "consensus average", "final_standing": None,
                       "tournament_name": None}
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
    hints = [
        analytics._headline_card_for_archetype(r["archetype"], div, tids)
        for r in stats
    ]
    urls = card_image.resolve_hints_parallel(hints, cache_only=True)
    for row, hint, url in zip(stats, hints, urls):
        row["card_hint"] = hint
        row["card_image_url"] = url
        row["card_category"] = (
            analytics._card_category_for_archetype(row["archetype"], tids, div)
            if hint is None else None
        )
    return stats


@app.route("/api/meta")
def api_meta():
    div = _division()
    tids = _tournament_ids()
    day = _day()
    stats = analytics.archetype_stats(
        division=div, merge_families=_merge_families(),
        tournament_ids=tids, day=day)
    return api_response(_attach_card_fields(stats, div, tids))


@app.route("/api/matchup-matrix")
def api_matrix():
    div = _division()
    return api_response(analytics.matchup_matrix(
        division=div, merge_families=_merge_families(),
        tournament_ids=_tournament_ids(), day=_day()))


@app.route("/api/insights")
def api_insights():
    div = _division()
    return api_response(analytics.insights(
        division=div, merge_families=_merge_families(),
        tournament_ids=_tournament_ids(), day=_day()))


@app.route("/api/anti-meta")
def api_anti_meta():
    """Lillie's Clefairy EX anti-meta module data."""
    return api_response(analytics.anti_meta_stats(
        division=_division(),
        tournament_ids=_tournament_ids(),
        day=_day(),
    ))


@app.route("/api/compare-divisions")
def api_compare_divisions():
    try:
        top_n = int(request.args.get("top_n", "25"))
    except ValueError:
        top_n = 25
    top_n = max(5, min(top_n, 60))
    return api_response(analytics.compare_divisions(
        top_n=top_n, tournament_ids=_tournament_ids()))


# ---------- API: decks ----------
@app.route("/api/decks")
def api_decks():
    div = _division()
    tids = _tournament_ids()
    stats = analytics.archetype_stats(
        division=div, merge_families=_merge_families(),
        tournament_ids=tids)
    return api_response(_attach_card_fields(stats, div, tids))


@app.route("/api/decks/<path:archetype>/neighbors")
def api_deck_neighbors(archetype: str):
    """Return prev/next archetype names by usage_share (family-merged), so the
    deck-detail page can offer Prev/Next navigation through the meta."""
    div = _division()
    tids = _tournament_ids()
    fam_stats = analytics.archetype_stats(
        division=div, merge_families=True, tournament_ids=tids)
    fam_sorted = sorted(fam_stats, key=lambda r: r.get("usage_share") or 0, reverse=True)
    names = [s["archetype"] for s in fam_sorted]
    target = archetype
    if target not in names:
        # Variant slug: collapse to its family.
        target = analytics._family_of(archetype)
    idx = names.index(target) if target in names else -1
    prev_name = names[idx - 1] if idx > 0 else None
    next_name = names[idx + 1] if 0 <= idx < len(names) - 1 else None
    return api_response({
        "prev": prev_name,
        "next": next_name,
        "position": (idx + 1) if idx >= 0 else None,
        "total": len(names),
    })


@app.route("/api/decks/<path:archetype>")
def api_deck_detail(archetype: str):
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
    hint = analytics._headline_card_for_archetype(archetype, division=div, tournament_ids=tids)
    card_cat = analytics._card_category_for_archetype(archetype, tids, div) if hint is None else None
    return api_response({
        "archetype": archetype,
        "summary": summary,
        "card_hint": hint,
        "card_image_url": card_image.resolve_hint(hint, cache_only=True),
        "card_category": card_cat,
        "matchups": analytics.deck_matchups(archetype, division=div, tournament_ids=tids),
        "counters_d1": analytics.top_counters(archetype, division=div, n=5, tournament_ids=tids, day=1),
        "counters_d2": analytics.top_counters(archetype, division=div, n=5, tournament_ids=tids, day=2),
        "consensus": analytics.consensus_decklist(archetype, division=div, tournament_ids=tids),
        "players": analytics.players_for_archetype(archetype, division=div, tournament_ids=tids),
    })


@app.route("/api/decks/<path:archetype>/viz")
def api_deck_viz(archetype: str):
    div = _division()
    return api_response(analytics.deck_viz(
        archetype, division=div, tournament_ids=_tournament_ids()))


# ---------- API: players ----------
@app.route("/api/players")
def api_players():
    div = _division()
    archetype = request.args.get("archetype")
    tournament = request.args.get("tournament")
    tids = _tournament_ids()
    name_q = request.args.get("name")
    country = (request.args.get("country") or "").strip().upper()

    sql = (
        "SELECT p.id, p.name, p.division, p.deck_archetype, p.final_standing, "
        "p.record_wins, p.record_losses, p.record_ties, p.day2_flag, p.country, "
        "t.id AS tournament_id, t.name AS tournament_name, t.date AS tournament_date "
        "FROM players p JOIN tournaments t ON p.tournament_id = t.id WHERE 1=1 "
    )
    args: list = []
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
    if tids:
        ph = ",".join("?" * len(tids))
        sql += f" AND p.tournament_id IN ({ph}) "
        args.extend(tids)
    if name_q:
        sql += " AND p.name LIKE ? "
        args.append(f"%{name_q}%")
    if country:
        sql += " AND p.country = ? "
        args.append(country)
    # Default sort: place ASC, NULL standings (drops, no-shows) at the end.
    sql += (" ORDER BY CASE WHEN p.final_standing IS NULL THEN 1 ELSE 0 END, "
            " p.final_standing ASC, t.date DESC LIMIT 1000")

    with db.db_cursor() as cur:
        cur.execute(sql, args)
        rows = [dict(r) for r in cur.fetchall()]
    return api_response(rows)


@app.route("/api/players/countries")
def api_player_countries():
    """Distinct list of countries with player counts, for the filter dropdown.

    Honors both the active division pill and the tournament multi-select so
    the dropdown options always match the rows currently displayed.
    """
    div = _division()
    tids = _tournament_ids()
    sql = (
        "SELECT country, COUNT(*) AS player_count FROM players "
        "WHERE country IS NOT NULL AND country != '' "
    )
    args: list = []
    if div and div != "all":
        sql += " AND division = ? "
        args.append(div)
    if tids:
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
            "WHERE p.id = ?",
            (player_id,),
        )
        row = cur.fetchone()
        if not row:
            return api_response(error="Player not found", status=404)
        player = dict(row)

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

    return api_response({
        "player": player,
        "rounds": rounds,
        "decklist": analytics.player_decklist(player_id),
    })


# ---------- API: matches ----------
@app.route("/api/matches")
def api_matches():
    div = _division()
    archetype = request.args.get("archetype")
    merge    = request.args.get("merge", "exact")
    player_q = request.args.get("player")
    round_q  = request.args.get("round")
    result_q = request.args.get("result")

    tids = _tournament_ids()
    sql = (
        "SELECT r.id, r.round_number, r.table_number, r.result, "
        "r.player1_id, r.player2_id, r.player1_name, r.player2_name, "
        "p1.deck_archetype AS deck1, p2.deck_archetype AS deck2, "
        "p1.division AS division, "
        "t.id AS tournament_id, t.name AS tournament_name, t.date AS tournament_date "
        "FROM rounds r "
        "LEFT JOIN players p1 ON r.player1_id = p1.id "
        "LEFT JOIN players p2 ON r.player2_id = p2.id "
        "JOIN tournaments t ON r.tournament_id = t.id WHERE 1=1 "
    )
    args: list = []
    if div and div != "all":
        sql += " AND p1.division = ? "
        args.append(div)
    if tids:
        ph = ",".join("?" * len(tids))
        sql += f" AND r.tournament_id IN ({ph}) "
        args.extend(tids)
    if archetype:
        names = analytics._archetypes_for_label(archetype)
        ph = ",".join("?" * len(names))
        sql += f" AND (p1.deck_archetype IN ({ph}) OR p2.deck_archetype IN ({ph})) "
        args.extend(names)
        args.extend(names)
    if player_q:
        sql += " AND (r.player1_name LIKE ? OR r.player2_name LIKE ?) "
        args.extend([f"%{player_q}%", f"%{player_q}%"])
    if round_q:
        try:
            sql += " AND r.round_number = ? "
            args.append(int(round_q))
        except ValueError:
            pass
    if result_q in ("win", "loss", "tie"):
        sql += " AND r.result = ? "
        args.append(result_q)
    sql += " ORDER BY t.date DESC, r.round_number DESC LIMIT 1000"

    with db.db_cursor() as cur:
        cur.execute(sql, args)
        rows = [dict(r) for r in cur.fetchall()]

    if merge == "family":
        for row in rows:
            if row.get("deck1"):
                row["deck1"] = analytics._family_of(row["deck1"])
            if row.get("deck2"):
                row["deck2"] = analytics._family_of(row["deck2"])

    return api_response(rows)


# ---------- API: settings ----------
# Password is read from config, which reads SETTINGS_EDIT_PASSWORD env secret.
def _settings_unlocked() -> bool:
    """Settings mutations require X-Settings-Password header. Read-only is open."""
    pwd = (request.headers.get("X-Settings-Password") or "").strip()
    return pwd == config.SETTINGS_EDIT_PASSWORD


@app.route("/api/settings/tournaments", methods=["GET"])
def api_tournaments_list():
    return api_response(db.list_tournaments())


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
    Pass ?force=1 to bypass the HTML cache and re-fetch all pages from the source."""
    if not _settings_unlocked():
        return api_response(error="Settings locked. Enter edit password.", status=403)
    with db.db_cursor() as cur:
        row = cur.execute("SELECT id FROM tournaments WHERE id = ?", (tid,)).fetchone()
    if not row:
        return api_response(error="Tournament not found", status=404)
    force = request.args.get("force", "0") in ("1", "true", "yes")
    # Clear card-image cache inside the background thread — not here — so the
    # HTTP response is immediate even when SQLite holds a write lock (e.g.
    # during a concurrent startup scrape). Calling it here would block the
    # Gunicorn request thread for up to 30 s (SQLite busy timeout).
    def _run_tournament():
        db.clear_card_image_cache()
        scraper.scrape_tournament(tid, force)
    if not scrape_state.spawn_guarded("tournament", _run_tournament, tid=tid):
        return api_response(error="Another scrape is already running. Try again in a moment.", status=409)
    return api_response({"id": tid, "status": "scrape_started", "force": force})


@app.route("/api/card-image-cache", methods=["GET"])
def api_card_image_cache_stats():
    """Return stats about the card image cache (entry count, oldest/newest timestamps)."""
    return api_response(db.get_card_image_cache_stats())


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
    """Return {archetype: card_image_url} for every active archetype.

    Used by the Players page to render deck thumbnails beside each player row
    without embedding a repeated URL string inside every one of up to 1 000
    player records.

    Design notes:
    - division=None / tournament_ids=None → covers all archetypes in one call
    - resolve_hints_parallel(..., cache_only=True) → pure SQLite reads, no
      outbound network calls.  The nightly warmup pre-populates all entries.
    - Feature flag: set FEATURE_DECK_IMAGES_IN_PLAYER_LIST=false env var (or
      toggle config.py) to return an empty dict and disable client thumbnails.
    """
    if not config.FEATURE_DECK_IMAGES_IN_PLAYER_LIST:
        return api_response({})
    # merge_families=False so keys match the exact deck_archetype strings stored
    # per player in the DB (e.g. 'Dragapult Dudunsparce', not merged 'Dragapult').
    stats = analytics.archetype_stats(
        division=None, merge_families=False, tournament_ids=None
    )
    archetypes = [r["archetype"] for r in stats if r.get("archetype")]
    hints = [
        analytics._headline_card_for_archetype(arch, None, None)
        for arch in archetypes
    ]
    urls = card_image.resolve_hints_parallel(hints, cache_only=True)
    result = {
        arch: url
        for arch, url in zip(archetypes, urls)
        if url
    }
    return api_response(result)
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

    def _run():
        try:
            result = scraper.backfill_missing_decklists()
            scraper.log.info("backfill_decklists API result: %s", result)
        except Exception as _e:  # noqa: BLE001
            scraper.log.exception("backfill_decklists API error: %s", _e)

    threading.Thread(target=_run, daemon=True).start()
    return api_response({"status": "started"})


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
    return api_response(db.data_summary())


@app.route("/api/division-counts")
def api_division_counts():
    """Player counts per division (and overall) for the division pills."""
    tids = _tournament_ids()
    sql = ("SELECT LOWER(COALESCE(division, '')) AS d, COUNT(*) AS n "
           "FROM players WHERE 1=1 ")
    args: list = []
    if tids:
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
    rss = _rss_mb()
    if rss is not None and rss > 230:
        return api_response({"status": "degraded", "rss_mb": rss}, status=503)
    return api_response({"status": "ok", "rss_mb": rss})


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
# If the process is near its OOM ceiling, return 503 instead of running a
# cold query that could tip it over the edge.  Cached responses (the common
# case post-warmup) are unaffected — they return from the in-memory dict
# before a single SQL row is read.
_ANALYTICS_RSS_LIMIT_MB = 230
_ANALYTICS_PATHS = frozenset({
    "/api/meta", "/api/matchup-matrix", "/api/insights",
    "/api/conversion", "/api/anti-meta",
})


@app.before_request
def _memory_pressure_gate():
    if request.path in _ANALYTICS_PATHS:
        rss = _rss_mb()
        if rss is not None and rss > _ANALYTICS_RSS_LIMIT_MB:
            return api_response(
                error=f"Server under memory pressure ({rss:.0f} MB) — retry shortly.",
                status=503,
            )


@app.route("/api/health")
def api_health():
    """App health + last-scraped timestamp for the refresh-button tooltip."""
    with db.db_cursor() as cur:
        cur.execute("SELECT MAX(last_scraped_at) AS last FROM tournaments")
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
                "SELECT id, url, scrape_status, last_scraped_at FROM tournaments"
            )
            tournaments = [
                {
                    "id": r["id"],
                    "url": r["url"],
                    "scrape_status": r["scrape_status"],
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
        })
    return api_response(out)


@app.route("/api/conversion")
def api_conversion():
    """Per-archetype Day-1 → Day-2 conversion stats."""
    div = _division()
    tids = _tournament_ids()
    return api_response(analytics.archetype_conversion_stats(
        division=div, tournament_ids=tids, merge_families=_merge_families()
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

    result_store: dict = {}

    def _run():
        try:
            result_store["backup"] = _backup.run_backup()
            result_store["verify"] = _backup.verify_latest_backup()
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
                "SELECT cache_key, image_url, cached_at "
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
            if t.get("scrape_status") == "ok"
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
                WHERE t.scrape_status = 'ok'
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
                WHERE t.scrape_status = 'ok'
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
                      AND t.scrape_status = 'ok'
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
                      AND t.scrape_status = 'ok'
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
        response.headers["Cache-Control"] = (
            "public, max-age=60, stale-while-revalidate=300"
        )
    # Versioned static assets (?v=<deploy-timestamp>) can be cached forever —
    # the stamp changes on every restart so stale builds are unreachable.
    elif request.path.startswith("/static/") and request.args.get("v"):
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
            return api_response(error="Database busy — please retry in a moment.", status=503)
        return api_response(error="Server error — please try again.", status=500)
    return render_template("500.html"), 500


@app.errorhandler(Exception)
def handle_unhandled_exception(e):
    """Catch any exception not already handled and return a JSON envelope on API paths."""
    if request.path.startswith("/api/"):
        msg = str(e).lower()
        if "database is locked" in msg or "unable to open" in msg:
            return api_response(error="Database busy — please retry in a moment.", status=503)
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
        scraper.backfill_player_countries()
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Country backfill failed: %s", e)


def _backfill_set_codes_if_needed() -> None:
    try:
        scraper.backfill_set_codes()
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Set-code backfill failed: %s", e)


def _backfill_day_stats_if_needed() -> None:
    """Backfill day stats from cached /decks HTML for existing tournaments."""
    try:
        scraper.scrape_day_stats_backfill()
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Day-stats backfill failed: %s", e)


def _backfill_missing_decklists_if_needed() -> None:
    """Fetch decklists for players within the placement cap who have a URL
    but no decklist rows (e.g. masters placements 65–256).

    Skipped if a scrape is already running — the active scraper will write
    all decklists itself, and running both simultaneously causes unnecessary
    SQLite write contention (busy waits) without any benefit.
    """
    if scrape_state.is_running():
        scraper.log.info(
            "_backfill_missing_decklists: skipped — scrape already in progress"
        )
        return
    try:
        scraper.backfill_missing_decklists()
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Missing-decklists backfill failed: %s", e)


def _startup_backup() -> None:
    """Run a backup + verify at startup so each fresh deploy is immediately protected."""
    try:
        result = _backup.run_backup()
        scraper.log.info("Startup backup complete: %s", result)
        verify = _backup.verify_latest_backup()
        scraper.log.info(
            "Startup backup verify: verified=%s counts=%s",
            verify["verified"], verify["backup_counts"],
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
    db.init_db()
    # Reset any tournament that was left in 'in_progress' by a previous process
    # crash/restart. Must happen before the scheduler or startup scrape runs.
    db.reset_stale_in_progress()
    _log_startup_state()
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

    # Backup at t=3 s — after logging, before heavy backfills, uses _startup_db_sem.
    threading.Thread(target=_delayed_db, args=(_startup_backup, 3), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(initial_scrape_if_pending, 4), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_backfill_country_if_needed, 6), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_backfill_set_codes_if_needed, 8), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_warn_unmapped_set_codes, 10), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_backfill_day_stats_if_needed, 12), daemon=True).start()
    threading.Thread(target=_delayed_db, args=(_backfill_missing_decklists_if_needed, 14), daemon=True).start()
    # Early warmup (2 s): pre-compute analytics from whatever data is already
    # in the DB so users who load the page immediately after a restart never
    # hit a cold cache and hang on a white screen.  If a subsequent scrape
    # brings in new data it will call invalidate_analytics_cache() + warmup_cache()
    # again, so this is safe and purely additive.
    threading.Thread(target=_delayed, args=(_warmup_analytics_cache, 2), daemon=True).start()
    # Full warmup (16 s): re-warm after all backfills (day-stats at 12 s) have
    # had a chance to finish, ensuring day-filtered insight stats are accurate.
    threading.Thread(target=_delayed, args=(_warmup_analytics_cache, 16), daemon=True).start()
    # Freeze all objects currently tracked by the GC into generation 3 so
    # future gc.collect() calls (in warmup finally blocks) only scan objects
    # created after startup — reducing GIL hold time during collections.
    import gc as _gc
    _gc.freeze()
    return app


if __name__ == "__main__":
    create_app()
    app.run(host=config.HOST, port=config.PORT, debug=False, use_reloader=False)
