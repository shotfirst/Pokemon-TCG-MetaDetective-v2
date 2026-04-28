# MetaDetective — Project Memory

## What this is
MetaDetective (formerly "MetaScope" — internal JS namespace `MetaScope` is preserved for compatibility) is a locally hosted Pokémon TCG meta dashboard. It scrapes tournament results from **labs.limitlesstcg.com** (the new Limitless Labs platform), stores them in SQLite, and surfaces dense visual analytics (matchup matrix, scatter plot, auto-generated insights, deck deep-dives, etc.) for serious players preparing for tournaments. Each tournament is scraped across all three divisions: Masters, Seniors, and Juniors.

The brand mark is a Pokeball + Sherlock-style deerstalker hat ("the meta detective"), defined inline as SVG in `app/templates/base.html`.

## Round-2 redesign highlights
- **Dashboard layout**: Head-to-head matchup matrix is now a full-width row at the top, followed by a 2-up row containing the Usage-vs-Win-Rate insight preview (left) and a Key Meta Insights carousel (right) showing up to 5 auto-surfaced takeaways with prev/next arrows + dot navigation.
- **Deck detail page**: Prev/Next navigation arrows beside the deck title cycle through archetypes by usage% (family-merged); a Table↔Chart segmented toggle on the Matchup Breakdown card swaps the table for a horizontal Plotly bar chart colored by ±50% edge. Position indicator ("#3 of 55 by usage").
- **Top nav rebrand**: New MetaDetective logo + name. The Settings nav link is replaced by a primary-colored "↻ Refresh Now" action button inline in the nav. Settings page is still reachable via the gear icon (⚙) in the top-right; "Deck Quiz" is renamed to "Deck Recommender Quiz".
- **Division pills**: centered in the bar; each pill shows its player count, e.g. "Masters (1,370)". Counts come from `/api/division-counts`.
- **Settings password gate**: View access is open. Editing (Add/Remove tournaments) requires the admin password (`2026`). The UI exposes an "Unlock Edit" button — entering the correct password caches it in `sessionStorage` (`mdSettingsPwd`) for the tab and is auto-attached as `X-Settings-Password` header on POST/DELETE settings/scrape calls. Backend rejects mutations without the matching header.
- **Matches page**: Dual search inputs collapsed into a single keyword field that filters by player name OR deck archetype (client-side over a server-pre-filtered result set).
- **Consistency tooltip**: every "Consistency" `<th>` carries a `title` explaining the 0–100 score (variance of per-player win rates, sample-weighted).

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
  static/js/main.js      # Page modules: dashboard, decksList, deckDetail, players, playerDetail, matches, settings, quiz, quizResult
  static/js/charts.js    # Plotly scatter + custom HTML matchup matrix
  quiz.py                # Deck Quiz domain logic — questions, scoring, personality types, archetype profiles, encode/decode token, PTCG Live export
  templates/             # base + index + decks_list + deck_detail + players + player_detail + matches + settings + quiz + quiz_result + 404 + 500
```

## Important rules / decisions
- **Rotation cutoff:** Only tournaments dated ≥ `2026-04-20` are stored. Earlier ones are rejected with status `rejected_pre_rotation`.
- **No `.env` file.** Config defaults live in `app/config.py` and can still be overridden by real environment variables.
- **Seed tournament:** `https://labs.limitlesstcg.com/0062` (Prague Regional, April 2026) is auto-seeded on first run. Legacy `limitlesstcg.com/tournaments/<id>` rows are auto-purged in `init_db()`.
- **All 3 divisions per tournament:** scraper iterates `[("masters", ""), ("seniors", "SR"), ("juniors", "JR")]` for standings, pairings, and decklists. Division URL prefix lives at `LABS_DIVISIONS` in `config.py`.
- **JSON-island parsing:** the labs site is an SPA that hydrates each page with `<script>{"status":200,...,"body":"<escaped JSON>"}</script>`. `scraper._extract_payloads()` pulls those payloads directly — we never parse the visible HTML tables. Standings JSON gives us `placement`, `wins/losses/ties`, `day2`, `topcut`, `deck_id`, `deck_name`, `tp_id` (the per-tournament player id used in URLs).
- **Per-division decklist cap:** `MAX_DECKLISTS_PER_DIVISION` (default 64) — top finishers only, by placement.
- **UTF-8:** the labs server omits `charset` from `Content-Type`, so `fetch()` always decodes via `r.content.decode('utf-8')` to preserve names like "Mateusz Łaszkiewicz".
- **Initial scrape** runs in a background thread on app startup; the dashboard renders empty states gracefully until data lands.
- **Daily refresh** at midnight UTC via APScheduler (`app/scheduler.py`).
- **API envelope:** every JSON response is `{"data": ..., "error": null|string, "timestamp": ISO-Z}`.
- The two pre-existing artifacts (`api-server`, `mockup-sandbox`) are scaffold defaults that can't be deleted; they run on different ports and are unused by MetaScope.

## Endpoints (all under `/api`)
- `GET /api/meta?division=...&merge=family|variant` — archetype stats. **Default `merge=family`** collapses variants of the same lead Pokémon (e.g., `Dragapult Blaziken`, `Dragapult Dusknoir` → `Dragapult`). `merge=variant` returns raw archetype names. Family rule: keep first 2 words for trainer-prefix (`Cynthia's …`), `Mega …`, and known multi-word leads (Iron, Roaring, Walking, Brute, Sandy, Scream, Slither, Flutter, Great, Raging, Gouging, Tapu, Type:); else first word. Family rows include `variant_count`.
- `GET /api/matchup-matrix?division=...&merge=family|variant` — matrix collapses arch1/arch2 by family before bucketing.
- `GET /api/insights?division=...&merge=family|variant` — insight cards respect merge mode.
- `GET /api/decks?merge=family|variant` / `GET /api/decks/<archetype>` — list + detail (matchups, consensus, players)

## Dashboard density redesign (Apr 2026)
The dashboard now favors progressive disclosure over dense panels:
- **Insight preview card** (replaces the inline scatter): auto-picks one of three headlines — overrepresented underperformer → hidden gem → top dog — with an "Open chart" button that launches a 95vw/95vh full-screen Plotly scatter modal. The modal supports a `Families | Variants` segmented toggle and a search input that highlights matching points (and reveals their labels).
- **Top-10 archetype preview** (replaces the full table): a "View all archetypes" button opens a full-screen modal containing the full sortable table, an inline search input, the Families|Variants toggle, and an 80/20 long-tail `<details>` ("Show long tail (N archetypes — X.X% of meta)") containing all archetypes beyond the cumulative-80%-usage cutoff.
- `/decks` gains the same toolbar (Families|Variants toggle + search) and 80/20 long-tail disclosure.
- `/matches` gains an inline `#filter-keyword` client-side search that filters by player names and deck archetypes.
- New CSS: `.modal-fullscreen .modal-panel-fs`, `.seg-toggle`/`.seg-btn`, `.meta-insight*`, `.longtail-disclosure`, `body.modal-open`. New JS helpers: `openModal/closeModal`, `splitByUsageThreshold`, `renderArchetypeRow`, `initSegToggle`, `pickHeadlineInsight`, plus extended `MetaScopeCharts.scatter(divId, stats, {fullscreen, highlight, labelTopN})`.
- `GET /api/players` — filterable player list (`?division=&archetype=&tournament=&name=&country=` — country is ISO-2 uppercase, e.g. `PL`)
- `GET /api/players/countries` — distinct country list with player counts (`?division=` optional), used to populate the Players-page country dropdown
- `GET /api/players/<id>` — player detail (rounds + decklist)

Schema note: `players.country TEXT` (ISO-2 uppercase, nullable). Idempotent migration in `db.init_db()` adds the column + `idx_players_country` for older DBs. `scraper.parse_standings` extracts it from the standings JSON payload; `scraper.backfill_player_countries()` re-parses cached HTML on startup (cache-only via `fetch_cache_only`, no network) to fill historical NULL rows.
- `GET /api/matches` — filterable match log
- `GET /api/settings/tournaments` / `POST` add / `DELETE /<id>`
- `POST /api/scrape/now` — kick off background re-scrape of all
- `GET /api/scrape/log` — tail of `scrape.log`
- `GET /api/summary` — counts for Settings page
- `GET /api/quiz/questions` — quiz questions + personality types
- `POST /api/quiz/submit` — `{answers:[int…]}` → `{token, ...result}`; token is a 10-digit string of the chosen option indices
- `GET /api/quiz/result/<token>` — re-derive the full result from a shareable token (no DB write — quiz is stateless)
- `GET /api/decks/<archetype>/export` — PTCG Live decklist text (top-finishing player's submitted list, falling back to consensus). No set codes — the scraper doesn't capture them, so the importer prompts for printings.

## Pages
- `/` Dashboard (sortable archetype table, scatter, matchup matrix, insight cards)
- `/decks` and `/decks/<archetype>`
- `/players` and `/players/<id>`
- `/matches`
- `/compare`
- `/quiz` Beginner-friendly Deck Quiz (oversized intro card → 10 questions → loading) — gradient gamified UI; both quiz pages hide the global division bar via `{% if page not in ('quiz', 'quiz_result') %}` in `base.html`
- `/quiz/result?a=<token>` Result page — personality header (with axis meters), hero deck card, division-by-division performance, 3 alternatives, collapsible answers panel, share + retake buttons, decklist modal with copy/download
- `/settings`

## Things to know if extending
- All filters use the shared `division` query string + `MetaScope.utils.getDivision()` helper.
- The matchup matrix is plain HTML/CSS grid (not Plotly) for click events and crisp small text.
- Consensus decklist groups by `card_type` ('Pokemon' / 'Trainer' / 'Energy') and shows a `core` badge for cards appearing in ≥80% of submitted lists.
- Adding a new analytics card: extend `app/analytics.py::insights()` and add a CSS class `.insight-card.t-<type>` for the accent color.
- If Limitless changes its hydration shape, `app/scraper.py` parsers (`parse_tournament_meta`, `parse_standings`, `parse_pairings`, `parse_decklist`) and the helper `_extract_payloads()` are the only places to update.
- To add a new tournament: POST `{ "url": "https://labs.limitlesstcg.com/<slug>" }` to `/api/settings/tournaments`. The slug is the path segment after the host (e.g. `0062`); the scraper builds `/<slug>/standings`, `/<slug>/SR/standings`, etc.
