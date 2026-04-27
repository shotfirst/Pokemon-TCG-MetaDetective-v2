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

from . import analytics, config, db, scraper, scheduler


app = Flask(__name__, template_folder="templates", static_folder="static")
app.config["JSON_SORT_KEYS"] = False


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
        return "all"
    return div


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


# ---------- API: meta dashboard ----------
@app.route("/api/meta")
def api_meta():
    div = _division()
    return api_response(analytics.archetype_stats(division=div))


@app.route("/api/matchup-matrix")
def api_matrix():
    div = _division()
    return api_response(analytics.matchup_matrix(division=div))


@app.route("/api/insights")
def api_insights():
    div = _division()
    return api_response(analytics.insights(division=div))


@app.route("/api/compare-divisions")
def api_compare_divisions():
    try:
        top_n = int(request.args.get("top_n", "25"))
    except ValueError:
        top_n = 25
    top_n = max(5, min(top_n, 60))
    return api_response(analytics.compare_divisions(top_n=top_n))


# ---------- API: decks ----------
@app.route("/api/decks")
def api_decks():
    div = _division()
    return api_response(analytics.archetype_stats(division=div))


@app.route("/api/decks/<path:archetype>")
def api_deck_detail(archetype: str):
    div = _division()
    stats = analytics.archetype_stats(division=div)
    summary = next((s for s in stats if s["archetype"] == archetype), None)
    return api_response({
        "summary": summary,
        "matchups": analytics.deck_matchups(archetype, division=div),
        "counters": analytics.top_counters(archetype, division=div, n=3),
        "consensus": analytics.consensus_decklist(archetype),
        "players": analytics.players_for_archetype(archetype),
    })


# ---------- API: players ----------
@app.route("/api/players")
def api_players():
    div = _division()
    archetype = request.args.get("archetype")
    tournament = request.args.get("tournament")
    name_q = request.args.get("name")

    sql = (
        "SELECT p.id, p.name, p.division, p.deck_archetype, p.final_standing, "
        "p.record_wins, p.record_losses, p.record_ties, p.day2_flag, "
        "t.id AS tournament_id, t.name AS tournament_name, t.date AS tournament_date "
        "FROM players p JOIN tournaments t ON p.tournament_id = t.id WHERE 1=1 "
    )
    args: list = []
    if div and div != "all":
        sql += " AND p.division = ? "
        args.append(div)
    if archetype:
        sql += " AND p.deck_archetype = ? "
        args.append(archetype)
    if tournament:
        sql += " AND t.id = ? "
        args.append(int(tournament))
    if name_q:
        sql += " AND p.name LIKE ? "
        args.append(f"%{name_q}%")
    sql += " ORDER BY t.date DESC, p.final_standing ASC LIMIT 1000"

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
    player_q = request.args.get("player")
    round_q = request.args.get("round")
    result_q = request.args.get("result")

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
    if archetype:
        sql += " AND (p1.deck_archetype = ? OR p2.deck_archetype = ?) "
        args.extend([archetype, archetype])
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
    return api_response(rows)


# ---------- API: settings ----------
@app.route("/api/settings/tournaments", methods=["GET"])
def api_tournaments_list():
    return api_response(db.list_tournaments())


@app.route("/api/settings/tournaments", methods=["POST"])
def api_tournaments_add():
    payload = request.get_json(silent=True) or {}
    url = (payload.get("url") or "").strip()
    if not url:
        return api_response(error="url is required", status=400)
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or "limitlesstcg.com" not in (parsed.netloc or ""):
        return api_response(error="URL must be a limitlesstcg.com tournament URL", status=400)
    tid = db.add_tournament(url)
    # Fire scrape in background
    threading.Thread(target=scraper.scrape_tournament, args=(tid,), daemon=True).start()
    return api_response({"id": tid, "url": url, "status": "scrape_started"})


@app.route("/api/settings/tournaments/<int:tid>", methods=["DELETE"])
def api_tournaments_remove(tid: int):
    db.remove_tournament(tid)
    return api_response({"removed": tid})


@app.route("/api/scrape/now", methods=["POST"])
def api_scrape_now():
    threading.Thread(target=scraper.scrape_all, daemon=True).start()
    return api_response({"status": "started"})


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


@app.route("/api/healthz")
def healthz():
    return api_response({"status": "ok"})


# ---------- error handlers ----------
@app.errorhandler(404)
def not_found(e):
    if request.path.startswith("/api/"):
        return api_response(error="not found", status=404)
    return render_template("404.html"), 404


@app.errorhandler(500)
def server_error(e):
    if request.path.startswith("/api/"):
        return api_response(error="internal server error", status=500)
    return render_template("500.html"), 500


# ---------- startup ----------
def initial_scrape_if_pending() -> None:
    """Run scrape for any tournaments that have never been scraped."""
    try:
        scraper.scrape_pending()
    except Exception as e:  # noqa: BLE001
        scraper.log.exception("Initial scrape failed: %s", e)


def create_app() -> Flask:
    db.init_db()
    scheduler.start_scheduler()
    # Kick off initial scrape in background so the server can start serving immediately
    threading.Thread(target=initial_scrape_if_pending, daemon=True).start()
    return app


if __name__ == "__main__":
    create_app()
    app.run(host=config.HOST, port=config.PORT, debug=False, use_reloader=False)
