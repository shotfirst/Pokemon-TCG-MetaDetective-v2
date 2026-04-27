# MetaScope — Project Memory

## What this is
MetaScope is a locally hosted Pokémon TCG meta dashboard. It scrapes tournament results from limitlesstcg.com, stores them in SQLite, and surfaces dense visual analytics (matchup matrix, scatter plot, auto-generated insights, deck deep-dives, etc.) for serious players preparing for tournaments.

## Tech stack
- Python 3.11 + Flask (server-rendered HTML + JSON API)
- SQLite (single file: `data.db`)
- Plotly.js via CDN for charts
- Vanilla JS modules for page logic (`MetaScope` namespace) — no SPA framework
- APScheduler for the daily 00:00 UTC auto-refresh
- requests + BeautifulSoup4 for scraping

## How to run
```bash
pip install -r requirements.txt
python main.py
```
Then open `http://localhost:5000`. The "Start application" workflow runs `python main.py`.

## Folder layout
```
main.py                  # Entry point — bootstraps DB, starts background scrape, runs Flask
requirements.txt
README.md
data.db                  # Created on first run
scrape.log               # Created on first run
cache/                   # Raw HTML cache (created on first run)
app/
  app.py                 # Flask routes + JSON API + startup
  config.py              # Config (env-overridable; .env is intentionally NOT used)
  db.py                  # SQLite schema + helpers + auto-seed
  scraper.py             # Polite scraper with cache + retry + rotation cutoff
  analytics.py           # Archetype stats, matchup matrix, consensus decklist, insights
  scheduler.py           # APScheduler daily job
  static/css/main.css    # Full design system
  static/js/main.js      # Page modules: dashboard, decksList, deckDetail, players, playerDetail, matches, settings
  static/js/charts.js    # Plotly scatter + custom HTML matchup matrix
  templates/             # base + index + decks_list + deck_detail + players + player_detail + matches + settings + 404 + 500
```

## Important rules / decisions
- **Rotation cutoff:** Only tournaments dated ≥ `2026-04-20` are stored. Earlier ones are rejected with status `rejected_pre_rotation`.
- **No `.env` file.** Config defaults live in `app/config.py` and can still be overridden by real environment variables.
- **Seed tournament:** Tournament 539 (Prague Regional) is auto-seeded on first run.
- **Initial scrape** runs in a background thread on app startup; the dashboard renders empty states gracefully until data lands.
- **Daily refresh** at midnight UTC via APScheduler (`app/scheduler.py`).
- **API envelope:** every JSON response is `{"data": ..., "error": null|string, "timestamp": ISO-Z}`.
- The two pre-existing artifacts (`api-server`, `mockup-sandbox`) are scaffold defaults that can't be deleted; they run on different ports and are unused by MetaScope.

## Endpoints (all under `/api`)
- `GET /api/meta?division=...` — archetype stats
- `GET /api/matchup-matrix?division=...` — matrix payload
- `GET /api/insights?division=...` — generated insight cards
- `GET /api/decks` / `GET /api/decks/<archetype>` — list + detail (matchups, consensus, players)
- `GET /api/players` — filterable player list
- `GET /api/players/<id>` — player detail (rounds + decklist)
- `GET /api/matches` — filterable match log
- `GET /api/settings/tournaments` / `POST` add / `DELETE /<id>`
- `POST /api/scrape/now` — kick off background re-scrape of all
- `GET /api/scrape/log` — tail of `scrape.log`
- `GET /api/summary` — counts for Settings page

## Pages
- `/` Dashboard (sortable archetype table, scatter, matchup matrix, insight cards)
- `/decks` and `/decks/<archetype>`
- `/players` and `/players/<id>`
- `/matches`
- `/settings`

## Things to know if extending
- All filters use the shared `division` query string + `MetaScope.utils.getDivision()` helper.
- The matchup matrix is plain HTML/CSS grid (not Plotly) for click events and crisp small text.
- Consensus decklist groups by `card_type` ('Pokemon' / 'Trainer' / 'Energy') and shows a `core` badge for cards appearing in ≥80% of submitted lists.
- Adding a new analytics card: extend `app/analytics.py::insights()` and add a CSS class `.insight-card.t-<type>` for the accent color.
- If Limitless changes its HTML, `app/scraper.py` parsers (`parse_tournament_meta`, `parse_standings`, `parse_pairings`, `parse_decklist`) are the only places to update.
