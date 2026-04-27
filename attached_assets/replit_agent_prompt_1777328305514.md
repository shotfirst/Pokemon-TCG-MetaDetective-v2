# BUILD: Pokémon TCG Meta Dashboard (Local Web App)

---

## PROJECT SUMMARY

Build a **locally hosted interactive web dashboard** for competitive Pokémon TCG players. The app scrapes tournament data from limitlesstcg.com, stores it locally, and surfaces rich data visualizations and insights to help players understand the meta, choose decks, and perform better at tournaments.

**Users:** Mid-level competitive players and their families — including kids/teens in Juniors and Seniors divisions. The UI must be data-dense for serious players but approachable and visually appealing to children and teenagers.

---

## TECH STACK (required)

- **Backend:** Python with Flask (preferred) or FastAPI
- **Frontend:** HTML + CSS + vanilla JS (or React if it significantly improves the experience — keep bundle size manageable)
- **Database:** SQLite (single `.db` file) for all tournament data, meta stats, and settings
- **Scraping:** `requests` + `BeautifulSoup4` as the primary scraper; use `playwright` only if a page requires JS rendering to display data
- **Charts:** Plotly.js (CDN) for all interactive charts and visualizations
- **Scheduler:** APScheduler (integrated into the Flask app) for daily auto-refresh of scraping
- **Dependencies:** Manage via `requirements.txt`

Do NOT use heavy frameworks or cloud services. Keep the architecture simple and locally runnable.

---

## DATA SOURCE & SCRAPING

### Seed URL
- `https://limitlesstcg.com/tournaments/539` — Prague Regional (first post-rotation legal tournament, April 20, 2026)

### Critical Rule
> **Only scrape and use tournaments dated April 20, 2026 or later.** Any earlier tournament data is pre-rotation and uses illegal card sets. Enforce this as a hard filter in the scraper — reject any tournament whose date is before this cutoff.

### What to Scrape Per Tournament
From each tournament page on limitlesstcg.com, extract:
- Tournament name, date, location, format, division(s)
- All player records: player name, division (Masters / Seniors / Juniors), deck archetype (as labeled by Limitless), final standing, round-by-round results (W/L/T), record (e.g., 7-2)
- Pairings per round: player 1 name, player 2 name, result, round number, table number
- Player decklists (where available): each card name, quantity, and card type (Pokémon / Trainer / Energy)
- Day 2 participation flag per player (where applicable)

### Scraping Robustness Requirements
- Handle pagination gracefully (standings pages, pairings pages may be multi-page)
- Implement exponential backoff and retry logic (max 3 retries) for failed requests
- Respect rate limits — add a 1–2 second delay between requests
- Log all scrape attempts, successes, and failures to a local log file (`scrape.log`)
- If a section of a tournament page is missing or malformed, skip it gracefully and continue — do not crash
- Store raw HTML responses in a local cache directory so re-runs don't re-fetch unnecessarily

### Auto-refresh
- Use APScheduler to trigger a full scrape of all registered tournament URLs once every 24 hours at midnight local time
- On app startup, check if any tournament has never been scraped and run an initial scrape immediately

---

## DATABASE SCHEMA (SQLite)

Design the schema around these core entities:

- **tournaments** — id, url, name, date, location, format, division, scrape_status, last_scraped_at
- **players** — id, tournament_id, name, division, deck_archetype, final_standing, record_wins, record_losses, record_ties, day2_flag
- **rounds** — id, tournament_id, round_number, player1_id, player2_id, result (win/loss/tie from player1 perspective), table_number
- **decklists** — id, player_id, card_name, quantity, card_type (Pokemon/Trainer/Energy)
- **settings** — key, value (for storing user-configured tournament URLs and other preferences)

---

## APPLICATION STRUCTURE

```
/app
  app.py              # Flask app entry point
  scraper.py          # All scraping logic
  scheduler.py        # APScheduler setup
  db.py               # SQLite setup and query helpers
  /static
    /css
      main.css
    /js
      main.js
      charts.js
  /templates
    base.html
    index.html        # Main dashboard
    deck_detail.html  # Deck deep-dive
    player.html       # Player profile
    matches.html      # Match browser
    settings.html     # Admin/settings panel
  /cache              # Raw HTML cache from scraper
  scrape.log
  data.db
  requirements.txt
  README.md
```

---

## UI LAYOUT & NAVIGATION

### Top-Level Layout
- Fixed top navigation bar with:
  - App name/logo (left) — abstract card-game motif, no official Pokémon IP
  - Navigation links: **Dashboard | Decks | Players | Matches | Settings** (right)
  - "Refresh Now" button (top right) — triggers immediate scrape of all registered URLs; shows a loading spinner and success/error toast notification

### Division Tabs
- Directly below the nav bar (or at the top of each page's content area), render **4 tabs**:
  - **All** | **Masters** | **Seniors** | **Juniors**
- All features, charts, and tables on every page must respond to the active division tab — filter all data accordingly
- Persist the active tab in the URL query string (e.g., `?division=masters`) so links are shareable

---

## FEATURE SPECIFICATIONS

---

### FEATURE 1 — Meta Overview Dashboard (Priority 1)

This is the landing page (`/`). It must be fully functional and polished before other features.

#### 1A. Deck Archetype Summary Table
A sortable table showing all archetypes with the following columns:
- Archetype name
- Usage count (# of players)
- Usage share (% of field)
- Win rate (%)
- Average placing (lower = better)
- Day 2 conversion rate (% of players who made Day 2)
- Consistency score (composite metric — see formula below)
- Flag column: show a warning icon if the deck is **overrepresented but underperforming** (usage share > average but win rate < average)

**Consistency Score Formula:**
```
consistency_score = (win_rate_normalized * 0.4) + (conversion_rate_normalized * 0.35) + (avg_placing_normalized * 0.25)
```
Where each metric is normalized to a 0–1 scale across all archetypes (avg_placing is inverted so lower placing = higher score). Display as a value from 0–100.

#### 1B. Head-to-Head Matchup Matrix
- A color-coded matrix grid showing top archetypes vs. each other
- Each cell shows: **win rate %** (large) and **raw record** e.g., `7W–3L` (small, below)
- Color gradient: green for favorable (>55%), red for unfavorable (<45%), gray/neutral for even
- Clicking a cell opens a modal or expands a panel with individual match results between those two archetypes
- Only include archetypes with at least 5 recorded matches in the matrix to ensure statistical relevance

#### 1C. Usage vs. Win Rate Scatter Plot
- X-axis: Usage share (%)
- Y-axis: Win rate (%)
- Each bubble = one archetype, sized by player count
- Quadrant labels: "Meta Staple" (high usage + high win rate), "Sleeper" (low usage + high win rate), "Overplayed" (high usage + low win rate), "Fringe" (low usage + low win rate)
- Interactive: hover for tooltip with full stats, click to navigate to deck detail page

---

### FEATURE 2 — Auto-Surfaced Insights (Priority 1, part of Dashboard)

Below the main charts, render a horizontal scrollable row of **Insight Cards**. Each card is a bold stat + short plain-language label.

Generate these automatically from the data. Always include at minimum:

1. **Most played deck** — e.g., "Charizard ex is the #1 played deck (22% of field)"
2. **Overrepresented but underperforming** — e.g., "Charizard ex wins less than expected for its popularity — consider teching against it"
3. **Highest win rate deck** — e.g., "Deck X has the best win rate this season (68%)"
4. **Sleeper pick** — e.g., "Deck Y is underplayed but winning above average — potential sleeper"
5. **Best Day 2 converter** — e.g., "Deck Z converts to Day 2 more than any other archetype"
6. **Division-specific note** — e.g., "In Juniors, the meta is significantly less diverse than Masters"

Write all insight text dynamically using Python string templates populated with real data. Tone should feel like a smart analyst or coach — not robotic.

**Insight card design:**
- White card with subtle shadow and a left-border accent color (vary by insight type)
- Large bold stat on top (e.g., "68%")
- Short plain-language sentence below
- Small icon or emoji to the left (non-IP: e.g., 🃏 📊 ⚡ 🏆)

---

### FEATURE 3 — Deck Deep-Dive (`/decks/<archetype>`)

Accessible by clicking any archetype name anywhere in the app.

#### 3A. Archetype Header
- Archetype name, record summary, win rate, usage share, consistency score

#### 3B. Matchup Breakdown Table
- How this deck performs against every other archetype it has faced
- Columns: Opponent archetype | Win rate | Record | Sample size
- Sort by win rate descending

#### 3C. Consensus Decklist
- Aggregate all decklists submitted by players using this archetype
- For each card, calculate:
  - Card name
  - Card type (Pokémon / Trainer / Energy)
  - Average copies run (mean across all lists)
  - Frequency % (% of lists that include this card)
- Sort by card type (Pokémon → Trainer → Energy), then by frequency % descending within each type
- Visually separate the three card type sections with section headers
- Show a "core cards" badge on cards with ≥80% frequency

#### 3D. Individual Decklists
- Dropdown or list to select a specific player who ran this archetype
- Display their exact submitted decklist in the same grouped card-type format
- Show their final standing next to their name

---

### FEATURE 4 — Player Performance Explorer (`/players`)

#### Player List View
- Searchable, sortable table of all players across all tournaments
- Columns: Name | Division | Deck Archetype | Tournament | Final Standing | Record
- Filter by: Division tab (inherited from global tabs), Deck Archetype (dropdown), Tournament (dropdown)

#### Player Detail View (`/players/<player_id>`)
- Player name, division, tournament, deck played
- Final standing and record
- Round-by-round results table: Round # | Opponent Name | Opponent Deck | Result (W/L/T) | Table #
- Link to opponent's player profile from each row

---

### FEATURE 5 — Match Browser (`/matches`)

- A searchable, filterable log of every individual match across all tournaments
- Default sort: most recent tournament, then by round descending
- Columns: Tournament | Round | Player 1 | Deck 1 | vs | Player 2 | Deck 2 | Result | Division
- Filter bar with dropdowns/inputs for: Division tab (global), Deck Archetype (either player), Player Name (text search), Round Number, Result (Win / Loss / All)
- Clicking a player name navigates to their player detail page

---

### FEATURE 6 — Settings / Admin Panel (`/settings`)

- **Tournament URLs list:** Display all currently registered tournament URLs in a table (URL, name, date, last scraped, scrape status)
- **Add Tournament:** Text input to paste a new Limitless tournament URL + "Add & Scrape" button
  - On add: validate the URL format, save to database, immediately trigger a scrape of that URL, show progress feedback
- **Remove Tournament:** Button to remove a URL (with confirmation dialog)
- **Manual Refresh:** "Refresh All Now" button — re-scrapes all registered URLs
- **Scrape Log Viewer:** Show the last 50 lines of `scrape.log` in a scrollable, monospace text box
- **Data Summary:** Show total tournaments, total players, total matches, total decklists in the database

---

## VISUAL DESIGN SYSTEM

### Color Palette
- Background: `#F8F9FB` (very light gray-white)
- Surface (cards, panels): `#FFFFFF`
- Border: `#E5E7EB`
- Primary accent: `#3B82F6` (electric blue) — used for buttons, active states, links
- Secondary accent: `#F97316` (warm orange) — used for insight cards, highlights
- Success: `#22C55E` | Warning: `#EAB308` | Danger: `#EF4444`
- Text primary: `#111827` | Text secondary: `#6B7280`

### Typography
- Font: Load **Inter** from Google Fonts
- Headings: Inter 700 (bold)
- Body: Inter 400
- Monospace (log viewer, card counts): `JetBrains Mono` or `Fira Code` from Google Fonts

### Component Patterns
- Cards: white background, `border-radius: 12px`, `box-shadow: 0 1px 4px rgba(0,0,0,0.08)`
- Buttons (primary): filled blue, white text, `border-radius: 8px`, hover darken 10%
- Tabs: pill-style, active tab has blue background + white text
- Tables: alternating row shading, sortable column headers with sort icons
- Loading states: skeleton loaders (animated gray placeholder bars) while data is fetching
- Toast notifications: slide in from top-right for success/error feedback

### Chart Styling (Plotly.js)
- All charts use a consistent color palette aligned with the design system
- Remove Plotly default toolbar except for download-as-PNG button
- Enable hover tooltips on all charts with rich formatted content
- Use `paper_bgcolor: 'rgba(0,0,0,0)'` and `plot_bgcolor: 'rgba(0,0,0,0)'` for transparent backgrounds so charts blend into cards

### Branding / Theming
- App name suggestion: **"MetaScope"** or choose something evocative of card game analytics
- Use abstract card/game motifs in the logo area (e.g., a stylized card silhouette or diamond shape)
- NO official Pokémon logos, character names, or trademarked artwork
- Subtle background texture on the sidebar or header: very faint diagonal lines or dot grid (CSS-only)
- The overall feel should resemble a well-designed sports analytics app (think Underdog Fantasy, Statmuse) with a slightly playful/youthful edge

---

## API ROUTES (Flask)

The frontend should fetch data from these JSON API endpoints:

```
GET  /api/meta?division=all|masters|seniors|juniors
     → Returns archetype stats: usage, win rate, avg placing, conversion rate, consistency score

GET  /api/matchup-matrix?division=...
     → Returns NxN matrix of head-to-head records

GET  /api/insights?division=...
     → Returns list of auto-generated insight objects {stat, label, type}

GET  /api/decks
     → Returns list of all archetypes with summary stats

GET  /api/decks/<archetype>
     → Returns full deck detail: matchups, consensus list, player lists

GET  /api/players?division=...&archetype=...&tournament=...
     → Returns filtered player list

GET  /api/players/<player_id>
     → Returns player detail with round-by-round results

GET  /api/matches?division=...&archetype=...&player=...&round=...
     → Returns filtered match log

GET  /api/settings/tournaments
     → Returns list of registered tournament URLs and their status

POST /api/settings/tournaments
     → Body: {url: "..."}. Adds a tournament URL and triggers scrape.

DELETE /api/settings/tournaments/<id>
     → Removes a tournament URL and its data.

POST /api/scrape/now
     → Triggers immediate re-scrape of all registered URLs.

GET  /api/scrape/log
     → Returns last 50 lines of scrape.log
```

All API responses should be JSON. Include a top-level `{data: ..., error: null, timestamp: "..."}` wrapper.

---

## README REQUIREMENTS

Include a `README.md` with these sections:

1. **Overview** — what the app does, who it's for
2. **Prerequisites** — Python 3.10+, pip, optional: Playwright browser install
3. **Installation**
   ```bash
   git clone / download the project
   cd project-directory
   pip install -r requirements.txt
   # If using Playwright:
   playwright install chromium
   python app.py
   ```
4. **First Run** — explain that the app will auto-scrape the seed tournament URL on first launch
5. **Adding Tournaments** — navigate to Settings, paste URL, click Add
6. **Scheduled Refresh** — explain daily auto-refresh at midnight
7. **Folder Structure** — brief description of each key file/folder
8. **Extending the App** — notes for future development (auth, hosting, additional data sources)

---

## BUILD ORDER / PRIORITIES

Build in this order. Do NOT move to the next phase until the current one works end-to-end:

1. **Phase 1:** Project scaffolding, SQLite schema, Flask app skeleton with all routes returning placeholder JSON, base HTML template with nav + division tabs
2. **Phase 2:** Scraper for a single tournament URL (standings + pairings + decklists). Test against `https://limitlesstcg.com/tournaments/539`. Store in SQLite. Validate data integrity.
3. **Phase 3:** Meta Overview Dashboard (Feature 1) — archetype table, matchup matrix, scatter plot — all pulling from real scraped data
4. **Phase 4:** Auto-Surfaced Insights (Feature 2) — dynamic insight cards on dashboard
5. **Phase 5:** Deck Deep-Dive (Feature 3)
6. **Phase 6:** Player Explorer (Feature 4) and Match Browser (Feature 5)
7. **Phase 7:** Settings/Admin Panel (Feature 6), APScheduler integration, "Refresh Now" button
8. **Phase 8:** Polish — loading states, error handling, responsive layout, README

---

## FINAL NOTES

- The app is for **local use only**. No authentication is required.
- Write code that is clean, commented, and maintainable — this app may be extended later to a hosted version.
- Handle all edge cases gracefully: missing decklists, unrecognized archetypes, tournaments with no Day 2, single-round tournaments.
- If a player's deck archetype is unlabeled on Limitless, group them under "Unknown" rather than erroring.
- Ensure the scraper logs its progress verbosely so the user can see what it's doing in the terminal.
- Use environment variables (`.env` file with `python-dotenv`) for any configurable values like the scrape interval, log level, or database path.
