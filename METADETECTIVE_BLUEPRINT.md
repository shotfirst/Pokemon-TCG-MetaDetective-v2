# MetaDetective — Full Project Blueprint

**Purpose of this document:** A self-contained specification that allows full replication of the MetaDetective project from scratch. It captures architecture, database schema, scraping pipeline, analytics logic, API surface, frontend design system, every page and its features, and all enhancements applied during the current development session.

---

## 1. Project Overview

**MetaDetective** is a locally hosted Pokémon TCG meta dashboard for serious competitive players. It scrapes tournament results from `labs.limitlesstcg.com`, stores them in a local SQLite database, and provides dense visual analytics for tournament preparation.

**Target audience:** Masters / Seniors / Juniors division players preparing for tournament play.

**Key capabilities:**
- Head-to-head matchup matrices across top archetypes
- Popularity vs. Win Rate scatter plot with quadrant analysis
- Auto-generated meta insights carousel (sleeper decks, overplayed decks, sweet-spot decks)
- Deep-dive deck archetype pages with card anatomy and matchup breakdowns
- Player standings browser with filtering by division, country, archetype, and tournament
- Deck Recommender Quiz — personality-based archetype suggestion engine
- Division comparison table (Masters vs. Seniors vs. Juniors lift analysis)
- PTCG Live decklist export (formatted text for clipboard/import)
- Admin settings panel for adding/removing tournaments (password-gated)

---

## 2. Technology Stack

| Layer | Technology |
|---|---|
| Language | Python 3.11 |
| Web framework | Flask |
| Database | SQLite (single file: `data.db`) |
| Scraping | `requests` + `BeautifulSoup4` (lxml parser) |
| Scheduling | APScheduler (BackgroundScheduler, daily at 00:00 UTC) |
| Frontend templating | Jinja2 (server-rendered HTML) |
| Frontend JS | Vanilla JS, `MetaScope` namespace, ES5-compatible IIFE |
| Charts | Plotly.js 2.35.2 (CDN, deferred) |
| Fonts | Google Fonts — Inter (400–800), JetBrains Mono (400–500) |

---

## 3. Directory Structure

```
metadetective/
├── main.py                    # Entry point — calls app.run()
├── data.db                    # SQLite database (do not edit directly)
├── scrape.log                 # Scraper output log (do not edit directly)
├── cache/                     # On-disk HTML cache (do not modify)
├── app/
│   ├── __init__.py
│   ├── app.py                 # Flask app + all routes + API endpoints
│   ├── analytics.py           # Archetype stats, matchup matrix, insights
│   ├── config.py              # All configuration constants + env overrides
│   ├── db.py                  # SQLite schema, helpers, auto-migrations
│   ├── quiz.py                # Quiz questions, personality types, scoring, PTCG export
│   ├── scraper.py             # HTTP fetch, JSON island parsing, DB write
│   ├── scheduler.py           # APScheduler daily scrape job
│   ├── templates/
│   │   ├── base.html          # Topbar, filters-bar, division tabs, footer
│   │   ├── index.html         # Dashboard page
│   │   ├── decks_list.html    # All archetypes list
│   │   ├── deck_detail.html   # Single archetype deep-dive
│   │   ├── players.html       # Player standings browser
│   │   ├── player_detail.html # Individual player page
│   │   ├── matches.html       # Round-by-round match browser
│   │   ├── compare.html       # Division comparison table
│   │   ├── quiz.html          # Deck recommender quiz flow
│   │   ├── quiz_result.html   # Quiz result + deck recommendations
│   │   ├── settings.html      # Admin tournament management
│   │   ├── 404.html
│   │   └── 500.html
│   └── static/
│       ├── css/
│       │   └── main.css       # Full design system (~1622 lines)
│       └── js/
│           ├── main.js        # MetaScope namespace + all page modules (~2260 lines)
│           └── charts.js      # Plotly scatter, matrix, donut, standingsBar (~417 lines)
```

---

## 4. Configuration (`app/config.py`)

All values are overridable via environment variables.

| Constant | Default | Env var |
|---|---|---|
| `DATABASE_PATH` | `data.db` (project root) | `DATABASE_PATH` |
| `SCRAPE_LOG_PATH` | `scrape.log` | `SCRAPE_LOG_PATH` |
| `CACHE_DIR` | `cache/` | `CACHE_DIR` |
| `SCRAPE_INTERVAL_HOURS` | `24` | `SCRAPE_INTERVAL_HOURS` |
| `LOG_LEVEL` | `INFO` | `LOG_LEVEL` |
| `SEED_TOURNAMENT_URL` | `https://labs.limitlesstcg.com/0062` (Prague Regional) | `SEED_TOURNAMENT_URL` |
| `ROTATION_CUTOFF_DATE` | `2026-04-20` | `ROTATION_CUTOFF_DATE` |
| `PORT` | `5000` | `PORT` |
| `HOST` | `0.0.0.0` | `HOST` |
| `REQUEST_DELAY_SECONDS` | `1.5` | `REQUEST_DELAY_SECONDS` |
| `REQUEST_MAX_RETRIES` | `3` | `REQUEST_MAX_RETRIES` |
| `REQUEST_TIMEOUT_SECONDS` | `20` | `REQUEST_TIMEOUT_SECONDS` |
| `MAX_DECKLISTS_PER_DIVISION` | `64` (top finishers only) | `MAX_DECKLISTS_PER_DIVISION` |
| `MAX_ROUNDS` | `20` | `MAX_ROUNDS` |
| `USER_AGENT` | `MetaScope/1.0 (+https://example.local) PokemonTCG-MetaDashboard` | — |

**Division URL mapping (Limitless Labs):**
- Masters → bare base URL (`/standings`)
- Seniors → `/SR/standings`
- Juniors → `/JR/standings`

**Settings edit password:** hardcoded `"2026"` in `app/app.py` (`SETTINGS_EDIT_PASSWORD`). Sent as `X-Settings-Password` request header from the frontend. Cached in `sessionStorage` key `mdSettingsPwd`.

---

## 5. Database Schema (`app/db.py`)

SQLite with WAL journal mode, foreign keys ON, `row_factory = sqlite3.Row`.

### `tournaments`
```sql
CREATE TABLE IF NOT EXISTS tournaments (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    url            TEXT NOT NULL UNIQUE,
    name           TEXT,
    date           TEXT,          -- YYYY-MM-DD
    location       TEXT,          -- "City, Country"
    format         TEXT,
    division       TEXT,
    scrape_status  TEXT DEFAULT 'pending',
    -- values: pending | in_progress | ok | failed | rejected_pre_rotation
    last_scraped_at TEXT,         -- ISO datetime
    error_message  TEXT
);
```

### `players`
```sql
CREATE TABLE IF NOT EXISTS players (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id    INTEGER NOT NULL,
    name             TEXT NOT NULL,
    division         TEXT,         -- masters | seniors | juniors
    deck_archetype   TEXT DEFAULT 'Unknown',
    final_standing   INTEGER,
    record_wins      INTEGER DEFAULT 0,
    record_losses    INTEGER DEFAULT 0,
    record_ties      INTEGER DEFAULT 0,
    day2_flag        INTEGER DEFAULT 0,   -- 1 if player advanced to Day 2
    decklist_url     TEXT,
    profile_url      TEXT,
    country          TEXT,         -- ISO 2-letter code (uppercase), added via migration
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
);
-- Indexes: tournament_id, division, deck_archetype, country
```

### `rounds`
```sql
CREATE TABLE IF NOT EXISTS rounds (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id INTEGER NOT NULL,
    round_number  INTEGER NOT NULL,
    player1_id    INTEGER,
    player2_id    INTEGER,
    player1_name  TEXT,
    player2_name  TEXT,
    result        TEXT,       -- win | loss | tie (from player1's perspective)
    table_number  INTEGER,
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
    FOREIGN KEY (player1_id) REFERENCES players(id) ON DELETE SET NULL,
    FOREIGN KEY (player2_id) REFERENCES players(id) ON DELETE SET NULL
);
-- Indexes: tournament_id, player1_id, player2_id
```

### `decklists`
```sql
CREATE TABLE IF NOT EXISTS decklists (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id  INTEGER NOT NULL,
    card_name  TEXT NOT NULL,
    quantity   INTEGER NOT NULL,
    card_type  TEXT,    -- Pokemon | Trainer | Energy
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
);
-- Index: player_id
```

### `settings`
```sql
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
);
```

### Idempotent Migrations (applied on startup)
1. `ALTER TABLE players ADD COLUMN country TEXT` if missing.
2. `CREATE INDEX IF NOT EXISTS idx_players_country ON players(country)`.
3. Delete any legacy `limitlesstcg.com` (non-labs) tournament rows and their cascaded data.
4. Ensure the seed tournament URL row exists (inserts with `scrape_status = 'pending'` if absent).

---

## 6. Scraping Pipeline (`app/scraper.py`)

### How Limitless Labs works
The site is a Nuxt/Vue SPA. Each page embeds one or more hydration payloads as JSON inside `<script>` tags of the form:
```json
{"status":200,"statusText":"OK","headers":{},"body":"{\"ok\":true,\"message\":<payload>}"}
```
The scraper parses these JSON islands directly (not rendered HTML), using `lxml` via BeautifulSoup.

### HTTP layer
- `fetch(url, force=False)` — fetches with exponential-backoff retries (max 3), caches HTML to `cache/<sha1>.html`. Decodes response as UTF-8 explicitly (server omits charset, defaulting to ISO-8859-1 which breaks names like "Łaszkiewicz").
- `fetch_cache_only(url)` — cache read without network access.
- Delay: `REQUEST_DELAY_SECONDS` between requests.

### Per-tournament scrape flow (`scrape_tournament(tournament_id, force=False)`)
1. Validate URL is `labs.limitlesstcg.com`.
2. Fetch `{base}/standings` (Masters page — also carries tournament metadata).
3. Parse metadata: name, date (ISO YYYY-MM-DD), location (city + country), format, player count.
4. Check rotation cutoff: if tournament date < `ROTATION_CUTOFF_DATE`, mark as `rejected_pre_rotation` and abort.
5. For each of the three divisions (`masters`, `seniors`, `juniors`):
   a. Fetch division standings URL.
   b. Parse standings JSON island → list of players with archetype, record, placement, day2 flag, country, decklist URL.
   c. Insert players into DB; track `(division, external_id) → row_id` mapping.
   d. For top `MAX_DECKLISTS_PER_DIVISION` players with a `decklist_url`: fetch and parse the decklist JSON island.
6. For each division, fetch pairings for each round (`?round=N`) up to `MAX_ROUNDS`:
   - Try division-scoped URL first (`{base}/{DIV}/pairings?round=N`), fall back to combined (`{base}/pairings?round=N`).
   - Parse pairings JSON island → resolve player IDs from the keyed mapping → insert rounds.
7. Mark tournament as `ok` with `last_scraped_at`.

### Key parsing functions
- `_extract_payloads(html)` — extracts all JSON island `message` values from `<script>` tags.
- `parse_tournament_meta(html, url)` — returns `{name, date, location, format, division, players_count}`.
- `parse_standings(html, division)` — returns list of player dicts including `country` (ISO 2-letter uppercase).
- `parse_pairings(html, round_number)` — returns list of match dicts with `result` (`win`/`loss`/`tie`/`None`) from player1's perspective.
- `parse_decklist(html)` — returns list of `{card_name, quantity, card_type}` dicts, deduplicating by (name, type).
- `parse_date(text)` — handles 7 date formats, date ranges (takes first date), ordinals (1st, 2nd…), Unicode dashes.
- `_archetype_from(deck_id, deck_name)` — prefers `deck_name` over slug-titleized `deck_id`; `_titleize_slug('cynthia-garchomp-ex')` → `'Cynthia Garchomp ex'`.

### `scrape_all()`
Iterates all `pending` or `failed` tournaments and calls `scrape_tournament()` for each.

---

## 7. Analytics Engine (`app/analytics.py`)

### Family merging (`_family_of(archetype)`)
Collapses variant deck names to a canonical family label for grouped analytics:
- **Trainer-prefixed** (`"Cynthia's Garchomp"`, `"N's Zoroark"`, `"Rocket's Mewtwo"`): keep first two words (trainer + Pokémon).
- **Multi-word lead Pokémon** (`"Iron Hands"`, `"Raging Bolt"`, `"Roaring Moon"`, `"Mega Lucario"`, etc.): keep first two words. Full list in `_TWO_WORD_LEADS` frozenset.
- **All others** (`"Dragapult Blaziken"`, `"Dragapult Dusknoir"`): keep first word only → `"Dragapult"`.
- Unknown/blank → `"Unknown"`.

### `archetype_stats(division, min_players, merge_families, tournament_ids)`
Aggregates per-archetype statistics:
- `usage_share` = `player_count / total_players * 100`
- `win_rate` = `(wins + 0.5 * ties) / total_games * 100`
- `avg_placing` = mean of non-null `final_standing` values
- `day2_conversion` = `day2_count / player_count * 100`
- `consistency_score` (0–100) = `0.4 × win_rate_norm + 0.35 × day2_norm + 0.25 × placing_norm_inverted`
  - Each norm uses min-max scaling across the current result set.
- `underperforming` flag = `usage_share > avg_usage AND win_rate < avg_win_rate`
- `variant_count` = number of raw DB archetypes collapsed into this family

When `merge_families=True`, all raw rows are re-aggregated from scratch under their family keys so percentages remain correct.

### `matchup_matrix(division, min_matches, top_n, merge_families, tournament_ids)`
Builds a symmetric NxN matrix. Cell `[i][j]` = archetype `i`'s win rate against archetype `j`. Cells with fewer than `min_matches=5` show `win_rate=null`. Matrix is always sorted by overall player count (most popular first).

### `insights(division, merge_families, tournament_ids)`
Generates auto-surfaced insight cards (up to 9 per API call) that the dashboard carousel displays. Insight types:
- **Sleeper** — low usage (< median) but high win rate (≥55%), ≥50 games
- **Overplayed** — high usage (> avg) but low win rate (< avg), ≥30 games
- **Sweet spot** — high win rate (≥ 55th pct), good Day-2 rate (≥ 55th pct), below-median usage
- Also surfaces the overall leader (highest player count)

### `compare_divisions(top_n, tournament_ids)`
Builds one row per archetype with per-division breakdown:
- `usage_share`, `win_rate`, `day2_conversion`, `player_count` per division
- `lift` = division's usage_share minus the overall usage_share (positive = over-represented in that division)
- `spread` = max − min usage across the three divisions
- Includes `field_size` breakdown by division

### `deck_matchups(archetype, division, tournament_ids)`
Returns all matchup records for a given archetype against every opponent, sorted by win rate.

### `top_counters(archetype, division, n, min_games, tournament_ids)`
Top N decks that beat the given archetype. Prefers decks with win rate > 50%; falls back to best available if fewer than N clear that threshold.

### `consensus_decklist(archetype, division, tournament_ids)`
Aggregates decklists across all players of an archetype:
- `inclusion_rate` = % of decklists that include the card
- `avg_copies` = average quantity across lists that include it
- `is_staple` = `inclusion_rate >= 0.75`

### `players_for_archetype(archetype, division, tournament_ids)`
Returns players sorted by final standing (nulls last), whose `deck_archetype` matches the label or any of its family variants.

### `player_decklist(player_id)`
Returns the decklist for a specific player.

### `deck_viz(archetype, division, tournament_ids)`
Returns data for the Deck Anatomy section:
- `standings_buckets` — histogram buckets (Top 8, 9–16, 17–32, 33–64, 65+, Unranked)
- `card_type_breakdown` — Pokemon / Trainer / Energy counts
- `flex_slots` — cards with `inclusion_rate` between 20–75% (flex/tech choices), sorted by inclusion rate

---

## 8. Flask Routes (`app/app.py`)

### HTML Pages

| Route | Template | Notes |
|---|---|---|
| `GET /` | `index.html` | Dashboard |
| `GET /decks` | `decks_list.html` | All archetypes |
| `GET /decks/<archetype>` | `deck_detail.html` | Single archetype deep-dive; `<path:archetype>` to allow slashes |
| `GET /players` | `players.html` | Player standings |
| `GET /players/<int:player_id>` | `player_detail.html` | Individual player |
| `GET /matches` | `matches.html` | Match browser |
| `GET /compare` | `compare.html` | Division comparison |
| `GET /settings` | `settings.html` | Admin panel |
| `GET /quiz` | `quiz.html` | Quiz flow |
| `GET /quiz/result` | `quiz_result.html` | Quiz result (token in `?a=`) |

### API Envelope
All JSON responses use:
```json
{"data": <payload>, "error": null | "message string", "timestamp": "2026-05-09T12:00:00Z"}
```

### API Endpoints

**Meta / Analytics**
- `GET /api/meta` — archetype stats; params: `?division=`, `?merge=family|variant`, `?tournament_ids=1,2,3`
- `GET /api/matchup-matrix` — matchup matrix; same params
- `GET /api/insights` — insight cards; same params
- `GET /api/compare-divisions` — division comparison; `?top_n=25`, `?tournament_ids=`
- `GET /api/division-counts` — player counts per division pill; `?tournament_ids=`
- `GET /api/summary` — total counts (tournaments, players, matches, decklists)
- `GET /api/health` — `{"status":"ok","last_scraped_at":"..."}` for refresh button tooltip
- `GET /api/healthz` — simple `{"status":"ok"}`

**Decks**
- `GET /api/decks` — same as `/api/meta`
- `GET /api/decks/<archetype>` — `{summary, matchups, counters, consensus, players}`
- `GET /api/decks/<archetype>/viz` — `{standings_buckets, card_type_breakdown, flex_slots}`
- `GET /api/decks/<archetype>/neighbors` — `{prev, next, position, total}` for deck navigation
- `GET /api/decks/<archetype>/export` — PTCG Live export text; uses highest-finishing player's list, falls back to consensus

**Players**
- `GET /api/players` — filtered player list; params: `?division=`, `?archetype=`, `?tournament=`, `?tournament_ids=`, `?name=`, `?country=` (ISO 2-letter); max 1000 rows
- `GET /api/players/countries` — distinct countries with player counts for the filter dropdown
- `GET /api/players/<int:player_id>` — `{player, rounds, decklist}` for individual player

**Matches**
- `GET /api/matches` — match browser; params: `?division=`, `?archetype=`, `?player=`, `?round=`, `?result=`, `?tournament_ids=`; max 1000 rows

**Settings**
- `GET /api/settings/tournaments` — list all tournaments (public)
- `POST /api/settings/tournaments` — add tournament URL (requires `X-Settings-Password`); starts scrape in background thread
- `DELETE /api/settings/tournaments/<int:tid>` — remove tournament (requires `X-Settings-Password`)
- `POST /api/settings/check-password` — validate password `{"password":"..."}` → `{"ok":true|false}`
- `GET /api/settings/tournaments-list` — compact list of successfully scraped tournaments for the dashboard dropdown

**Scraping**
- `POST /api/scrape/now` — trigger scrape-all in background thread (no password required on a local dashboard)
- `GET /api/scrape/log` — last 50 lines of `scrape.log`

**Quiz**
- `GET /api/quiz/questions` — all questions, personality types, num_questions
- `POST /api/quiz/submit` — body `{"answers":[0,2,1,...]}` → full result object
- `GET /api/quiz/result/<token>` — decode 10-digit token and return same result object

---

## 9. Frontend Architecture

### Namespace
All JavaScript lives under `window.MetaScope` (IIFE, `'use strict'`). Charts live under `window.MetaScopeCharts`.

### State persistence
- `sessionStorage` key `mdTournamentIds` — JSON array of selected tournament IDs (empty = all)
- `sessionStorage` key `mdSettingsPwd` — settings edit password (cached after first successful auth)
- Division is stored in the URL as `?division=masters|seniors|juniors|all` and read/written via `history.replaceState`.

### Shared utilities (`main.js`)
- `MetaScope.api(path, opts)` — wrapper around `fetch` that: auto-appends `tournament_ids` param from state, injects `X-Settings-Password` header on mutating settings calls, unwraps the API envelope, throws on errors.
- `toast(message, type)` — ephemeral notification (3.5s fade, 4s remove); `type` = `success|error|''`.
- `getDivision()` / `setDivision(d)` — URL-based division state.
- `initDivisionTabs(onChange)` — wires division pill clicks + initializes tournament multi-select + populates player counts.
- `populateDivisionCounts()` — hits `/api/division-counts` and fills `[data-div-count]` spans.
- `initTournamentMulti(onChange)` — hidden when <2 tournaments. Popover with checkboxes. "Select all / Clear" actions. Prunes stale IDs.
- `initStickyDivisionBar()` — sets `--topbar-h` CSS custom property from actual topbar height; adds/removes `.compact` on `#division-bar` based on scroll position (compact at >120px, expand at <60px — hysteresis).
- `makeSortable(table, render)` — click-to-sort column headers.
- `sortRows(rows, key, dir, numeric)` — pure sort helper.
- `escapeHtml(s)`, `formatRecord(p)`, `archetypeLink(name)`, `divisionLabel(d)`, `consistencyColor(score)`, `countryFlag(isoCode)`.
- `openModal(el)` / `closeModal(el)` — Escape key + `[data-close]` wiring.
- `splitByUsageThreshold(rows, threshold)` — splits archetype list into head (covering `threshold`% usage) and tail.
- `renderArchetypeRow(r)` — renders one `<tr>` for the archetype table, including variant count badge and underperforming flag.
- `initSegToggle(root, mode, onChange)` — wires Families/Variants segmented toggle.
- `pickHeadlineInsight(stats)` — picks the single most interesting archetype insight for the dashboard preview.

### Page modules (`main.js`)

#### `MetaScope.dashboard`
Initialises on `window.load`. Loads stats + insights + matchup matrix in parallel (`Promise.all`). Renders:
- Archetype summary table (top 10 preview + "View all" → full-screen modal with long-tail disclosure)
- Insights carousel (up to 9 cards, prev/next buttons, dot indicators, loops both directions)
- Popularity vs. Win Rate scatter chart (compact) + 3 callout cards (Sleeper / Overplayed / Sweet-spot)
- Matchup matrix
- Full-screen chart modal (Families/Variants toggle, archetype highlight search)
- Full-screen archetype modal (Families/Variants toggle, text search, sortable)

#### `MetaScope.decks`
Deck list page. Sortable table with Families/Variants toggle and live search filter.

#### `MetaScope.deckDetail`
Deep-dive page. Loads `GET /api/decks/<archetype>` and `GET /api/decks/<archetype>/viz`:
- Summary stats row (usage %, win rate, avg placing, Day-2 %, consistency score, player count, games)
- Top counters badges
- Prev/Next archetype navigation links
- **Deck Anatomy**: standings distribution bar chart (Plotly), card-type donut (Plotly), flex-slot variance table (inclusion rate + avg copies)
- **Consensus decklist**: cards grouped by Pokemon / Trainer / Energy; staple vs. flex-slot badges; "Copy PTCG Live" button
- **Matchup breakdown**: Table/Chart toggle. Table shows win rate per opponent. Chart mode shows horizontal bar chart via Plotly.
- Optionally shows players list for the archetype.

#### `MetaScope.players`
Player standings table. Filters: division (pill), tournament (dropdown), archetype, name search, country (dropdown populated from `/api/players/countries`). Trophies (🥇🥈🥉) for top 3 placements. Sortable columns.

#### `MetaScope.playerDetail`
Individual player page. Shows player stats, record, round-by-round results table, and decklist if available.

#### `MetaScope.matches`
Match browser. Filters: division, archetype, player name, round number, result. Sortable table.

#### `MetaScope.compare`
Division comparison. Calls `/api/compare-divisions`. Table shows each archetype's usage/winrate in each division with colour-coded lift badges. Field-size summary row.

#### `MetaScope.quiz` / `MetaScope.quizResult`
Quiz flow: 10 questions shown one at a time with animated progress bar. Answers submitted to `/api/quiz/submit`. Result page decodes token from `?a=` URL param via `/api/quiz/result/<token>` so results are shareable. Displays personality type card, top deck recommendation, and 3 alternatives each with per-division breakdown.

#### `MetaScope.settings`
Admin panel. Password unlock screen → tournament list with scrape status badges. Add URL form. Remove button (with confirmation). "Refresh All" triggers `/api/scrape/now`. Live scrape log tail from `/api/scrape/log`.

---

## 10. Charts (`app/static/js/charts.js`)

`window.MetaScopeCharts = { scatter, matrix, donut, standingsBar }`

### `scatter(divId, stats, opts)`
**Popularity vs. Win Rate** bubble chart (Plotly):
- **X-axis:** popularity rank (1 = most played) — rank-based, never linear %, so the axis spreads evenly even when one archetype dominates
- **Y-axis:** win rate (%)
- **Bubble size:** proportional to `usage_share` (√(usage) × 13 × boost); clamped 9–58px
- **Bubble color:** `consistency_score` → green (≥70) / blue (≥45) / yellow (≥30) / red
- **Highlight mode:** when `opts.highlight` is set, matching bubbles stay full opacity; all others fade to 18%
- **Quadrant lines:** dashed at `xMid = (n+1)/2` and `yMid = 50%`
- **Quadrant labels:** Meta Staple / Sleeper / Overplayed / Fringe with colored badges
- **Compact mode** (`opts.fullscreen=false`): labels top-N bubbles directly; rank numbers on x-axis; `minGames=20`
- **Fullscreen mode** (`opts.fullscreen=true`): archetype names as rotated (−42°) x-axis tick labels; no bubble text; `minGames=10`
- Click on a bubble navigates to `/decks/<archetype>`
- Plotly interactive controls stripped to just hover; `fixedrange=true` on both axes

### `matrix(divId, data)`
Head-to-head matchup matrix rendered as a CSS grid (not Plotly):
- Row/column labels are archetype names
- Color scale: ≥60% dark green → ≥55% light green → ≥50% pale green → ≥45% grey → ≥40% light red → <40% dark red
- Diagonal cells show `—`
- Cells with insufficient data show `—` + game count
- Click on a cell opens the matchup detail modal

### `donut(divId, items, opts)`
Plotly pie/donut with `hole=0.55`. Used for card-type breakdown (Pokemon/Trainer/Energy). Centre annotation shows total card count.

### `standingsBar(divId, buckets, opts)`
Plotly vertical bar chart for standings distribution. Top-8 bucket is success-green; others primary-blue; Unranked is muted-grey. Values shown as text above bars.

---

## 11. Design System (`app/static/css/main.css`)

### CSS Custom Properties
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
  --mono: 'JetBrains Mono', ...;
  --sans: 'Inter', ...;
}
```

### Layout
- **`.topbar`:** `display: grid; grid-template-columns: auto 1fr auto` — brand left, nav center, actions right. `position: sticky; top: 0; z-index: 50`. Subtle diagonal stripe background pattern.
- **`.topnav`:** `display: flex; gap: 4px; justify-content: center` — nav links centered in the middle column.
- **`.filters-bar`:** sticky below topbar. Uses `position: sticky; top: var(--topbar-h, 64px)` so it sits immediately below the topbar regardless of topbar height. `z-index: 40`.
- **`.division-bar`:** inside `.filters-bar`; `position: static` (not independently sticky).
- **`--topbar-h`:** set dynamically by `initStickyDivisionBar()` from actual topbar `getBoundingClientRect().height`.
- **`.page`:** `max-width: 1400px; margin: 0 auto; padding: 20px 28px 60px; display: flex; flex-direction: column; gap: 20px`.
- **Responsive grids:** `.grid-2/3/4` collapse to 2 cols at 1024px, 1 col at 640px.

### Division tabs compaction
When the user scrolls past 120px, `.compact` is added to `#division-bar`:
- `padding: 4px 28px`
- `background: rgba(255,255,255,0.85); backdrop-filter: blur(6px)`
- `.division-tabs` scales to `0.82` via `transform: scale(0.82)`
At <60px scroll, compact class is removed (hysteresis prevents flicker).

### Brand logo (SVG, inline in `base.html`)
SVG at 40×36 viewBox 48×44. Three layers:
1. **Pokeball** — white circle, red upper half, dividing line, white centre button
2. **Deerstalker hat** — blue gradient (`#3B82F6` → `#1E3A8A`) crown/brim/earflaps, gold button
3. **Magnifying glass** — light-blue lens (`lensGrad`), gold accent ring, black handle at 45°

Brand wordmark: `font-weight: 800; background: linear-gradient(90deg, #3B82F6, #F97316); -webkit-background-clip: text; color: transparent`.

### Key component classes
- **`.card`** — white surface, border, radius, shadow
- **`.btn`** — variants: `btn-primary`, `btn-secondary`, `btn-ghost`, `btn-danger`; `.loading` shows spinner
- **`.badge`** — variants: `success`, `warn`, `subtle`, default muted
- **`.data-table.sortable`** — `sortable-th` headers with `sort-asc`/`sort-desc` indicators
- **`.modal`** — backdrop + panel; `.modal-fullscreen` + `.modal-panel-fs` for near-fullscreen overlays
- **`.insights-carousel-card`** — viewport + track + dots
- **`.callout-stack`** — aside with 3 callout cards
- **`.matrix-grid`** — CSS grid for H2H matrix
- **`.toast-host`** — fixed bottom-right notification container
- **`.tm-trigger`/`.tm-popover`** — tournament multi-select dropdown
- **`.seg-toggle`** — Families/Variants segmented button control

---

## 12. Quiz System (`app/quiz.py`)

### Personality model
4 axes, each question adds deltas:
- **A** — Aggro (+) vs. Control (−)
- **C** — Combo (+) vs. Linear (−)
- **R** — Risk/Variance (+) vs. Consistency (−)
- **X** — Complexity (0–10)

Clamped after scoring: A/C/R ∈ [−6, 6], X ∈ [0, 10].

### Questions (10 total)
Pop-culture themed. Each has 4 options with emoji and ACRX deltas. Topics: Mario Kart, Minecraft, board games, battle plans, Pokémon types, coin flips, turn speed, pressure moments, gaming character spirit animals, snack choice.

### Personality types (7)
The Blitzer (red), The Brawler (orange), The Mastermind (purple), The Engineer (blue), The Guardian (green), The Wildcard (yellow), The Strategist (indigo). Each has an anchor point in ACRX space. Nearest anchor by weighted Euclidean distance is selected. Weights: A×1.0, C×1.0, R×0.7, X×0.4.

### Archetype profiles (17 curated)
ACRX vectors and flavor text for: Dragapult, Dragapult Blaziken, Dragapult Dusknoir, Alakazam Dudunsparce, Cynthia's Garchomp, Lucario Hariyama, Mega Lucario, Rocket's Mewtwo, Rocket's Honchkrow, N's Zoroark, Ogerpon Meganium, Raging Bolt Ogerpon, Crustle, Festival Lead, Okidogi Barbaracle, Grimmsnarl Froslass, Ogerpon Box. Unknown archetypes receive a neutral default vector.

### `recommend_archetypes(vector, available, top_k=4)`
Ranks live DB archetypes (from `archetype_stats`) by distance to the player's vector. Converts distance to 0–100 fit score (relative to range). Ties broken by win rate.

### Result token
10 digits, one per question answer index. `encode_answers` / `decode_answers` for shareable URL `?a=3201415263`.

### PTCG Live export (`to_ptcg_live_text`)
Formats cards grouped by Pokémon / Trainer / Energy with section totals and a grand total. Used both by quiz recommendations and by `/api/decks/<archetype>/export`.

---

## 13. Scheduler (`app/scheduler.py`)

`APScheduler BackgroundScheduler`, daemon thread, UTC timezone. One job: `scraper.scrape_all` on `CronTrigger(hour=0, minute=0)` (midnight UTC daily). `misfire_grace_time=3600`.

Started during Flask app initialisation in `main.py`.

---

## 14. HTML Template Structure

### `base.html`
- `<head>`: Inter + JetBrains Mono from Google Fonts, `main.css`, Plotly CDN (deferred)
- `<body data-page="{{ page }}">`: page identifier for JS
- `.topbar`: brand (SVG logo + gradient wordmark), centered nav links (Dashboard / Decks / Players / Matches / Compare / ✨ Deck Recommender Quiz), actions (Refresh button, Settings gear)
- `.filters-bar` (hidden on quiz pages): tournament multi-select dropdown + division pills with player counts
- `<main class="page">`: `{% block content %}`
- `.toast-host`: live-region for toasts
- `<footer>`: attribution line
- Scripts: `main.js`, `charts.js`, then `{% block scripts %}`

### `index.html`
Row 1: Insights carousel (full width)
Row 2: Head-to-Head Matchup Matrix (full width)
Row 3: `dash-row-3-grid` — Popularity vs. Win Rate scatter (left) + callout stack (right) — with "Full chart →" button opening fullscreen modal
Row 4: Archetype Summary table (top 10 preview) + "View all archetypes →" button opening fullscreen archetype modal

Modals:
- `#matchup-modal` — matchup detail on cell click
- `#meta-chart-modal` — fullscreen scatter with Families/Variants toggle and highlight search
- `#archetype-modal` — fullscreen archetype table with Families/Variants toggle, search, long-tail `<details>` disclosure

---

## 15. Session Enhancements Applied

The following changes were made to the codebase during the development session that produced this document:

### 15.1 Sticky filters bar fix
**File:** `app/static/css/main.css`
- Changed `.filters-bar` from independently sticky to sticky at `top: var(--topbar-h, 64px)` so it always sits flush below the topbar, regardless of topbar height.
- Changed `.division-bar` inside `.filters-bar` to `position: static` (removed its own independent sticky position) so the two bars don't stack or fight.

### 15.2 Centered top navigation
**File:** `app/static/css/main.css`
- Changed `.topbar` from `display: flex` to `display: grid; grid-template-columns: auto 1fr auto` with the nav in the center column.
- Changed `.topnav` to `justify-content: center` so nav links are always horizontally centered in the available space regardless of brand/action widths.

### 15.3 Rank-based scatter chart (major rewrite)
**File:** `app/static/js/charts.js`

**Problem solved:** The original linear-usage X-axis clustered 99% of archetypes into the left 20% of the chart because Dragapult at ~31% usage dominated the scale, making the chart almost unreadable for any archetype outside the top few.

**Solution:** Replace the linear X-axis with a **popularity rank** axis:
- X-axis value = rank 1..N (1 = most played), sorted by `usage_share` descending.
- This guarantees even horizontal spacing across all archetypes regardless of usage distribution skew.
- Bubble size still encodes `usage_share` (√(usage) × 13) so meta footprint is still immediately visible.
- Bubble color still encodes `consistency_score`.

**Compact mode** (dashboard):
- Minimum games threshold: 20
- Top-8 bubble labels shown directly on bubbles
- X-axis shows rank numbers

**Fullscreen mode** (modal):
- Minimum games threshold: 10
- No bubble text; archetype names shown as rotated (−42°) x-axis tick labels
- Richer hover tooltips including popularity rank, usage share, win rate, player count, games, avg placing, Day-2 rate, consistency, variant merge count

**Quadrant labels updated** to plain language:
- Top-left: "Meta Staple — Popular & winning"
- Top-right: "Sleeper — Underplayed but winning"
- Bottom-left: "Overplayed — Popular but struggling"
- Bottom-right: "Fringe — Rare & struggling"

**Chart title / subtitle updated** in `app/templates/index.html`:
- Title: "Popularity vs. Win Rate"
- Subtitle: "Bubbles ranked left→right by popularity · size = meta share · color = consistency score"

---

## 16. Key Implementation Details and Gotchas

1. **No `.env` file.** Configuration is purely from environment variables or in-code defaults in `config.py`.
2. **SQLite WAL mode.** Enables concurrent reads during background scraping without locking the web process.
3. **Thread-safe scraping.** `db._lock` (threading.Lock) wraps `init_db`. Background scrape threads share the same connection factory but each opens/closes their own connections.
4. **Cache directory.** The `cache/` directory stores SHA1-keyed HTML files. Do not modify or delete cache files during development — they are the sole fallback for the player-country backfill mechanism.
5. **Decklist URLs are relative.** The scraper stores `"player/{tp_id}/decklist"` as a relative path; `scrape_tournament` resolves it against the tournament base URL.
6. **`merge=family` is the dashboard default.** The `?merge=` query param controls whether the `/api/meta`, `/api/matchup-matrix`, and `/api/insights` endpoints merge variants. The frontend default is `"family"`.
7. **Tournament multi-select persists across page navigation** via `sessionStorage`. The `api()` helper automatically appends `?tournament_ids=1,2` to every analytics request when a filter is active. Settings and health endpoints are excluded.
8. **Division stored in URL.** Enables browser back/forward and bookmarkable filtered views. `setDivision()` uses `history.replaceState` (no page reload).
9. **Plotly loaded deferred.** Charts check `if (!window.Plotly)` and retry after 200ms to handle race conditions.
10. **`<path:archetype>` route param.** Allows archetype slugs containing slashes (e.g. future nested names), though currently not needed.
11. **Scrape-now is not password-gated** because this is a local dashboard. The comment in `app.py` notes that public deployments should add the password check.
12. **Token encoding is digit-based** (one digit per answer index), not base64 or hash. This makes tokens human-readable and ensures the scored result can always be reproduced exactly from the URL.
13. **`_archetypes_for_label(label)`** bridges the gap between family slugs in URLs and raw `deck_archetype` values in the DB. It resolves `"Dragapult"` → all Dragapult variants for filter queries.
14. **Country flag emoji** is generated client-side via Unicode Regional Indicator code points: `String.fromCodePoint(0x1F1E6 + (code[0]-65), 0x1F1E6 + (code[1]-65))`.
15. **Plotly interactive controls** are stripped to just hover; `fixedrange: true` on both axes prevents accidental zoom.
