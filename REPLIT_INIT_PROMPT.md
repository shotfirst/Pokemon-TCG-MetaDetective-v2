# MetaDetective — Replit Project Initialisation Prompt

---

## YOUR TASK

Build **MetaDetective** from scratch in this Replit project, exactly as specified in the blueprint document appended below. The goal is a fully working, deployable Pokémon TCG meta dashboard. By the end, the app must be ready to publish using Replit's deployment feature.

Read the entire blueprint before writing a single line of code. Every architectural decision — file structure, schema, API shape, analytics logic, frontend namespace, chart behaviour, CSS tokens — is already decided. Your job is faithful implementation, not design.

---

## PLATFORM REQUIREMENTS

- **Language runtime:** Python 3.11
- **Entry point:** `main.py` at the project root
- **Run command:** `python main.py`
- **Port binding:** Read `PORT` from the environment (`int(os.environ.get("PORT", "5000"))`). Replit injects `PORT` automatically. Never hardcode a port number.
- **Host binding:** Always bind to `0.0.0.0` so Replit's proxy can reach the server.
- **Debug mode:** `app.run(host=config.HOST, port=config.PORT, debug=False)` — never `debug=True` in the entry point, as it breaks APScheduler and causes double-initialisation.
- **`.replit` file:** Set the run command to `python main.py`. Do not use a workflow or shell script — a plain `python main.py` is the correct run command for this project.

---

## PYTHON DEPENDENCIES

Create a `requirements.txt` at the project root with exactly these packages:

```
flask>=3.0,<4
requests>=2.31
beautifulsoup4>=4.12
lxml>=5.0
apscheduler>=3.10,<4
python-dotenv>=1.0
```

Install them before starting the app. Confirm installation succeeds before proceeding.

---

## IMPLEMENTATION ORDER

Work through this sequence. Complete each phase fully before moving to the next. Do not skip ahead.

### Phase 1 — Project skeleton
Create the directory structure exactly as shown in the blueprint (section 3):
- `main.py`
- `app/__init__.py` (empty)
- `app/config.py`
- `app/db.py`
- `app/scraper.py`
- `app/analytics.py`
- `app/quiz.py`
- `app/scheduler.py`
- `app/app.py`
- `app/templates/` (all 13 HTML files)
- `app/static/css/main.css`
- `app/static/js/main.js`
- `app/static/js/charts.js`

### Phase 2 — Backend core
Implement in this order: `config.py` → `db.py` → `scraper.py` → `analytics.py` → `quiz.py` → `scheduler.py` → `app.py` → `main.py`.

### Phase 3 — Frontend
Implement `main.css` (full design system), then `charts.js`, then `main.js`. Then implement all 13 templates, starting with `base.html`.

### Phase 4 — Verification
Start the app, confirm it loads at the preview URL, confirm the seed tournament scrapes successfully, confirm all pages render without JS errors.

---

## CRITICAL IMPLEMENTATION DETAILS

These are the most common sources of bugs. Implement them exactly as described.

### `main.py`
```python
from app.db import init_db
from app.scheduler import start_scheduler
from app.app import app
from app import config

if __name__ == '__main__':
    init_db()
    start_scheduler()
    # Trigger scrape of any pending tournaments on startup (background thread)
    import threading
    from app import scraper
    threading.Thread(target=scraper.scrape_all, daemon=True).start()
    app.run(host=config.HOST, port=config.PORT, debug=False)
```

### `app/config.py`
All config values must be overridable via environment variables. See blueprint section 4 for the full table. The `PORT` env var override is mandatory for Replit. `SEED_TOURNAMENT_URL` defaults to `https://labs.limitlesstcg.com/0062` (Prague Regional 2026).

### `app/db.py`
- Use `sqlite3.connect(..., timeout=30, check_same_thread=False)` — multiple threads (web + scraper + scheduler) share the database.
- Set `PRAGMA journal_mode = WAL` on every connection — essential for concurrent reads during scraping.
- Set `PRAGMA foreign_keys = ON`.
- `row_factory = sqlite3.Row`.
- `init_db()` must be idempotent: use `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, and safe `ALTER TABLE` migrations (check existing columns before adding).
- The four idempotent migrations on startup are listed in blueprint section 5.

### `app/scraper.py`
- The site is a Nuxt/Vue SPA. Parse JSON islands from `<script>` tags — do NOT attempt to parse rendered HTML text. See blueprint section 6 for the exact JSON island format.
- Force `r.content.decode("utf-8", errors="replace")` — do not rely on `r.text` which defaults to ISO-8859-1 when the server omits a charset header. This is required to preserve international player names.
- Cache every fetched URL to `cache/<sha1(url)>.html` so repeated scrapes don't re-fetch unchanged pages.
- Apply exponential backoff (×2) between retry attempts.
- Enforce `ROTATION_CUTOFF_DATE`: tournaments before this date are marked `rejected_pre_rotation` and skipped.

### `app/analytics.py` — family merging
The `_family_of()` function is core to the whole analytics system. Implement the exact rules:
1. Trainer-prefixed names (token ends with `'s`): keep first two words.
2. First token in `_TWO_WORD_LEADS` frozenset: keep first two words. The full set is in blueprint section 7.
3. Everything else: keep only the first word.
4. Empty/None → `"Unknown"`.

The `archetype_stats()` function must re-aggregate all raw DB counts from scratch when `merge_families=True` — do not average the per-variant percentages, as that produces wrong usage shares.

### `app/app.py` — API envelope
Every JSON response must use this exact envelope:
```python
def api_response(data=None, error=None, status: int = 200):
    return jsonify({
        "data": data,
        "error": error,
        "timestamp": datetime.utcnow().isoformat(timespec="seconds") + "Z",
    }), status
```

The settings edit password is `"2026"` (hardcoded, sent via `X-Settings-Password` header). Use `<path:archetype>` for deck routes to allow multi-word slugs.

### `app/static/js/main.js` — `MetaScope` namespace
The entire JS file is a single IIFE exposing `window.MetaScope`. Key rules:
- `MetaScope.api(path, opts)` auto-appends `?tournament_ids=...` to every analytics endpoint when the filter is active, and injects `X-Settings-Password` on mutating settings/scrape calls.
- Division state lives in the URL query string (`?division=masters`), written via `history.replaceState` — no page reload on division change.
- Tournament multi-select state persists in `sessionStorage` key `mdTournamentIds` as a JSON array of numbers.
- `initStickyDivisionBar()` must set `--topbar-h` CSS custom property dynamically from `topbar.getBoundingClientRect().height`, and apply/remove `.compact` on `#division-bar` using scroll-position hysteresis (compact at >120px, expand at <60px).

### `app/static/js/charts.js` — scatter chart
The scatter chart X-axis is **rank-based, not linear usage percentage**. Sort archetypes by `usage_share` descending, assign rank 1..N, use ranks as X values. This prevents the chart collapsing when one archetype (e.g. Dragapult at 31%) dominates the scale. Bubble size encodes `usage_share`; bubble color encodes `consistency_score`. See blueprint section 10 for the full specification including compact vs. fullscreen modes.

### `base.html` — sticky bar layering
- `.topbar`: `position: sticky; top: 0; z-index: 50`
- `.filters-bar`: `position: sticky; top: var(--topbar-h, 64px); z-index: 40`
- `.division-bar` (inside `.filters-bar`): `position: static` — not independently sticky.

This prevents the two bars from overlapping or stacking incorrectly at any scroll position.

### `base.html` — topbar layout
```css
.topbar { display: grid; grid-template-columns: auto 1fr auto; }
.topnav { display: flex; gap: 4px; justify-content: center; }
```
This centers the nav links in the middle column between the brand (left) and action buttons (right) regardless of their respective widths.

---

## FRONTEND: COMPLETE DESIGN SYSTEM TOKENS

Implement these CSS custom properties exactly as the root of `main.css`:

```css
:root {
  --bg: #F8F9FB;
  --surface: #FFFFFF;
  --border: #E5E7EB;
  --primary: #3B82F6;
  --primary-dark: #2563EB;
  --secondary: #F97316;
  --success: #22C55E;
  --warning: #EAB308;
  --danger: #EF4444;
  --text: #111827;
  --text-muted: #6B7280;
  --shadow: 0 1px 4px rgba(0,0,0,0.08);
  --shadow-lg: 0 8px 24px rgba(0,0,0,0.12);
  --radius: 12px;
  --radius-sm: 8px;
  --mono: 'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, monospace;
  --sans: 'Inter', system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
}
```

Load Inter (wght 400–800) and JetBrains Mono (wght 400–500) from Google Fonts in `base.html`.

---

## BRAND LOGO

The brand logo is an inline SVG combining three layers:

1. **Pokeball** — white circle body (`cx=22 cy=26 r=13`), red top half, horizontal divider line, white centre disc (`r=3.4`), black inner dot (`r=1.4`).
2. **Deerstalker hat** — blue gradient crown (`#3B82F6` → `#1E3A8A`), elliptical brim, two earflap ellipses, gold button at top.
3. **Tilted magnifying glass** — light-blue translucent lens (`cx=36 cy=32 r=6.2`), gold accent ring, black handle line to `(46,42)`.

Full SVG is `viewBox="0 0 48 44" width="40" height="36"`. See blueprint section 11 for exact coordinates. Place this inline in `base.html`; do not use an external image file.

The brand wordmark "MetaDetective" uses a blue-to-orange gradient text clip: `background: linear-gradient(90deg, #3B82F6, #F97316); -webkit-background-clip: text; color: transparent; font-weight: 800`.

---

## ALL PAGES — REQUIRED FEATURES

Implement every page and feature listed in blueprint sections 8 and 9. Do not stub or omit any page. The minimum feature set per page:

| Page | Must include |
|---|---|
| **Dashboard** (`/`) | Insights carousel (9 cards, looping), H2H matchup matrix, scatter chart + 3 callout cards, archetype table (top-10 + "View all" full-screen modal with long-tail disclosure), all modals wired |
| **Decks** (`/decks`) | Sortable table, Families/Variants toggle, live search |
| **Deck detail** (`/decks/<archetype>`) | Stats row, counters badges, prev/next nav, standings bar chart, card-type donut, flex-slot table, consensus decklist with "Copy PTCG Live" button, matchup table + chart toggle |
| **Players** (`/players`) | Division filter, country dropdown, archetype filter, name search, tournament filter, trophies for top 3, sortable |
| **Player detail** (`/players/<id>`) | Stats, record, round-by-round table, decklist if available |
| **Matches** (`/matches`) | Division, archetype, player, round, result filters |
| **Compare** (`/compare`) | Division lift table with color-coded badges, field-size row |
| **Quiz** (`/quiz`) | One question at a time, animated progress bar, 10 questions |
| **Quiz result** (`/quiz/result`) | Personality type card, primary recommendation, 3 alternatives, per-division breakdown, shareable URL |
| **Settings** (`/settings`) | Password unlock, tournament list with status badges, add URL form, remove with confirmation, refresh-all button, scrape log tail |

---

## QUIZ — FULL PERSONALITY SYSTEM

The quiz system (`app/quiz.py`) must implement all of the following exactly as specified in blueprint section 12:
- 10 questions with 4 options each, all ACRX deltas as listed
- 7 personality types with their anchor points and weighted Euclidean distance matching (weights: A×1.0, C×1.0, R×0.7, X×0.4)
- 17 curated archetype profiles with their ACRX vectors
- `score_answers()` with axis clamping (A/C/R ∈ [−6,6], X ∈ [0,10])
- `encode_answers()` / `decode_answers()` using a 10-digit numeric token
- `recommend_archetypes()` with 0–100 fit score relative to range
- `to_ptcg_live_text()` for PTCG Live clipboard export

---

## DEPLOYMENT PREPARATION

Before considering the project done, ensure the following are all true:

1. **PORT is dynamic.** The app reads `PORT` from `os.environ`. Confirm `config.PORT = int(os.environ.get("PORT", "5000"))`.
2. **No hardcoded localhost.** All API calls in `main.js` use relative paths (e.g. `/api/meta`, never `http://localhost:5000/api/meta`). Relative paths work in both development (Replit proxy) and production (deployed domain).
3. **`debug=False`.** The Flask app runs with `debug=False` in `main.py`. Debug mode causes APScheduler to double-start and breaks the scrape scheduler.
4. **`scrape.log` and `cache/` are created safely.** `cache/` is created with `os.makedirs(config.CACHE_DIR, exist_ok=True)`. `scrape.log` is opened with `encoding="utf-8"` by the logger handler.
5. **`data.db` initialises on first run.** `init_db()` is called before `app.run()` in `main.py`. A fresh project has no `data.db` — it must be created automatically.
6. **Seed tournament auto-scrapes.** On first startup, `scrape_all()` is triggered in a background daemon thread. The Prague Regional (`https://labs.limitlesstcg.com/0062`) is auto-seeded into `tournaments` by `init_db()` with `scrape_status='pending'`, so `scrape_all()` will pick it up immediately.
7. **`/api/healthz` returns 200.** This endpoint has no DB dependency and can serve as a readiness check.
8. **Static files are served.** Confirm `Flask(__name__, static_folder="static")` is set correctly and that `{{ url_for('static', filename='css/main.css') }}` resolves in templates.
9. **All threads are daemon threads.** Background scrape threads and the APScheduler use `daemon=True` so they don't block process shutdown.
10. **No `.env` file required.** The app works with zero environment configuration. All defaults in `config.py` are sensible production values.

---

## VERIFICATION STEPS

After building, run through this checklist before declaring the project ready:

- [ ] `python main.py` starts without errors
- [ ] Preview URL loads the dashboard page
- [ ] `GET /api/healthz` returns `{"data":{"status":"ok"},...}`
- [ ] `GET /api/summary` returns numeric counts (may be zero if scrape is still running)
- [ ] The seed tournament appears in `GET /api/settings/tournaments` with `scrape_status` transitioning from `pending` → `in_progress` → `ok`
- [ ] Once scraped, the dashboard shows archetype data, the scatter chart renders, and the matrix populates
- [ ] Division pills show player counts
- [ ] Navigating to `/decks`, `/players`, `/matches`, `/compare`, `/quiz` all render without errors
- [ ] The quiz completes all 10 questions and shows a result page with a shareable URL
- [ ] Settings page password-gate works (password: `2026`)
- [ ] Browser console has no uncaught JS errors on any page
- [ ] The sticky topbar and filters bar do not overlap each other at any scroll position

Once all checks pass, suggest deployment.

---

## WHAT NOT TO DO

- Do not use Flask debug mode (`debug=True`).
- Do not hardcode port 5000 anywhere outside `config.py`'s default.
- Do not use absolute `http://localhost:...` URLs in JavaScript — use relative paths only.
- Do not use any frontend framework (React, Vue, etc.) — this project uses vanilla JS only.
- Do not use any CSS framework (Bootstrap, Tailwind, etc.) — use the custom design system defined in `main.css`.
- Do not add any CDN libraries other than Plotly.js 2.35.2 (already specified in `base.html`).
- Do not create a separate API artifact or split the project into microservices — it is a single Flask process.
- Do not modify `data.db`, `scrape.log`, or anything in `cache/` directly.
- Do not stub out pages with placeholder content — implement every page fully.
- Do not use `subprocess`, `os.system`, or any shell calls — the scraper uses `requests` only.

---

## APPENDED SPECIFICATION

The full technical blueprint follows below. It is the authoritative reference for every implementation decision. When in doubt, the blueprint takes precedence over any general best practice.

