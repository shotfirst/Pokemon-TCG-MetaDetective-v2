# MetaScope — Pokémon TCG Meta Dashboard

A locally hosted, interactive web dashboard for competitive Pokémon TCG players. MetaScope scrapes tournament results from limitlesstcg.com, stores everything in a single SQLite file, and surfaces rich data visualizations and insights to help you understand the meta, choose decks, and prep for tournaments.

The UI is data-dense for serious players but approachable enough for kids and teens competing in Juniors and Seniors divisions.

## Overview

- **Meta Overview** — sortable archetype table, head-to-head matchup matrix, usage-vs-win-rate scatter plot
- **Auto-Surfaced Insights** — short, plain-language insight cards generated from the data (most played, sleeper picks, Day 2 converters, etc.)
- **Deck Deep-Dive** — every deck's matchup spread, consensus decklist (with "core card" badges), and individual lists
- **Player Explorer** — searchable list of every player and round-by-round results
- **Match Browser** — full match log with deck, player, round, and result filters
- **Settings/Admin** — register tournament URLs, trigger refreshes, view the live scrape log

## Prerequisites

- Python 3.10+ (3.11 recommended)
- pip
- ~50 MB of disk space for the SQLite database and HTML cache

Optional: `playwright install chromium` if you later extend the scraper for JS-rendered pages. The default scraper uses `requests` + `BeautifulSoup4`.

## Installation

```bash
# 1. Get the project
git clone <repo-url>
cd <project-directory>

# 2. Install dependencies
pip install -r requirements.txt

# 3. Run the app
python main.py
```

Open `http://localhost:5000` in your browser.

## First Run

On the very first launch, MetaScope:

1. Creates `data.db` and the SQLite schema
2. Seeds the database with the initial tournament URL
   (`https://limitlesstcg.com/tournaments/539` — Prague Regional, the first post-rotation legal event)
3. Starts an immediate background scrape — the dashboard will populate as data arrives
4. Schedules a daily auto-refresh at midnight UTC

The very first scrape may take a few minutes depending on how many decklists are linked. You can watch progress live in **Settings → Scrape Log**.

> **Rotation cutoff:** MetaScope only stores tournaments dated **2026-04-20 or later**. Earlier events use pre-rotation card sets and are rejected automatically.

## Adding Tournaments

1. Navigate to **Settings**
2. Paste a Limitless tournament URL (e.g. `https://limitlesstcg.com/tournaments/<id>`)
3. Click **Add & Scrape** — the scrape kicks off in the background

You can also trigger a re-scrape of every registered tournament with the **Refresh Now** button (top-right) or the **Refresh All Now** button on the Settings page.

## Scheduled Refresh

A background scheduler (APScheduler) re-scrapes every registered tournament once every 24 hours at midnight UTC. The schedule starts automatically when the app starts; no extra processes are required.

To change the schedule, edit `app/scheduler.py` (the `CronTrigger` arguments).

## Folder Structure

```
.
├── main.py                 # Entry point — `python main.py`
├── requirements.txt
├── data.db                 # SQLite database (created on first run)
├── scrape.log              # Verbose scrape log (created on first run)
├── cache/                  # Raw HTML cache from scraper (created on first run)
└── app/
    ├── app.py              # Flask app + JSON API routes
    ├── analytics.py        # Archetype stats, matchup matrix, insight generator
    ├── config.py           # Configuration constants (env-overridable)
    ├── db.py               # SQLite schema + helpers
    ├── scraper.py          # All scraping logic (requests + BeautifulSoup4)
    ├── scheduler.py        # APScheduler setup
    ├── static/
    │   ├── css/main.css
    │   └── js/{main.js, charts.js}
    └── templates/
        ├── base.html
        ├── index.html        # Dashboard
        ├── decks_list.html
        ├── deck_detail.html
        ├── players.html
        ├── player_detail.html
        ├── matches.html
        └── settings.html
```

## Configuration

Configuration lives in `app/config.py` and can be overridden via environment variables. Common knobs:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `5000` | Port the Flask app binds to |
| `DATABASE_PATH` | `data.db` | SQLite file location |
| `CACHE_DIR` | `cache` | Where raw HTML responses are stored |
| `SCRAPE_LOG_PATH` | `scrape.log` | Scraper log file |
| `SCRAPE_INTERVAL_HOURS` | `24` | Reserved for future use |
| `SEED_TOURNAMENT_URL` | Prague Regional URL | Auto-seeded on first run |
| `ROTATION_CUTOFF_DATE` | `2026-04-20` | Rejects tournaments before this date |
| `REQUEST_DELAY_SECONDS` | `1.5` | Polite delay between scrape requests |

## Extending the App

- **Authentication / multi-user:** add Flask-Login or Replit Auth, then scope tournaments by user ID
- **Hosted deployment:** wrap the Flask app behind `gunicorn`, persist `data.db` to a managed volume, and consider Postgres for concurrent writes
- **Additional data sources:** add a sibling module to `app/scraper.py` for other tournament aggregators
- **JS-rendered pages:** swap `requests` for `playwright` inside `scraper.fetch()` if Limitless ever moves to client-side rendering

## API Reference (JSON)

All responses are wrapped in `{ "data": ..., "error": null, "timestamp": "..." }`.

```
GET    /api/meta?division=all|masters|seniors|juniors
GET    /api/matchup-matrix?division=...
GET    /api/insights?division=...
GET    /api/decks
GET    /api/decks/<archetype>
GET    /api/players?division=...&archetype=...&tournament=...&name=...
GET    /api/players/<player_id>
GET    /api/matches?division=...&archetype=...&player=...&round=...&result=...
GET    /api/settings/tournaments
POST   /api/settings/tournaments        body: { "url": "..." }
DELETE /api/settings/tournaments/<id>
POST   /api/scrape/now
GET    /api/scrape/log
GET    /api/summary
```

## License

MIT — for personal/local use. No official Pokémon trademarks, logos, or character names are bundled with this app.
