# MetaDetective — Project Memory

## Overview
MetaDetective is a locally hosted Pokémon TCG meta dashboard designed for serious players. It scrapes tournament results from labs.limitlesstcg.com, stores them in SQLite, and provides dense visual analytics. Key capabilities include matchup matrices, scatter plots, auto-generated insights, and deep-dives into deck archetypes. The project aims to provide comprehensive tournament preparation tools, supporting all three divisions: Masters, Seniors, and Juniors. The brand features a "Meta Detective" logo, combining a Pokeball with a Sherlock-style deerstalker hat.

## User Preferences
- **Communication Style**: Clear and concise explanations are preferred.
- **Workflow**: Iterative development is expected.
- **Interaction**: Ask for confirmation before making any significant architectural or design changes.
- **Explanations**: Provide detailed explanations for complex logic or decisions.
- **Codebase Changes**:
    - Do not modify files in the `cache/` directory.
    - Do not modify `data.db` directly outside of intended schema migrations via `db.py`.
    - Do not modify `scrape.log` directly.

## System Architecture
The application is built with Python 3.11 and Flask, serving both server-rendered HTML and a JSON API. Data is stored in a single SQLite file (`data.db`). Frontend logic uses vanilla JavaScript modules under the `MetaScope` namespace, leveraging Plotly.js for charts. Background tasks, such as daily data refreshes, are managed by APScheduler.

**Key Features:**
- **Dashboard**: Features a full-width insights carousel, a head-to-head matchup matrix, and a Usage-vs-Win-Rate scatter plot with callout cards for "sleeper," "overplayed," and "sweet-spot" archetypes. It supports multi-tournament selection with state persisted in `sessionStorage`.
- **Deck Detail Page**: Provides "Deck Anatomy" with standings distribution, card-type donut charts, and flex-slot variance tables. It also includes matchup breakdowns with a Table/Chart toggle.
- **Players Table**: Displays player standings with trophies for top finishers and supports sorting.
- **Quiz**: A "Deck Recommender Quiz" with a gamified UI, personality profiles, and shareable results tokens.
- **Settings**: Admin password-gated editing for adding/removing tournaments, with the password cached in `sessionStorage`.
- **UI/UX**:
    - Responsive dashboard layout with full-width rows and progressive disclosure for detailed views (e.g., full-screen scatter modal, full archetype table modal).
    - Consistent branding with a new SVG logo and gradient wordmark.
    - Division pills display player counts.
    - Custom CSS (`static/css/main.css`) defines the entire design system.
    - Modals (`.modal-fullscreen`, `.modal-panel-fs`) are used for detailed views.
- **Technical Implementations**:
    - **Scraping**: Utilizes `requests` and `BeautifulSoup4` to scrape `labs.limitlesstcg.com`, specifically parsing JSON islands embedded in the SPA's HTML. It handles UTF-8 encoding and applies a rotation cutoff for tournaments.
    - **API Design**: All JSON responses follow an envelope structure: `{"data": ..., "error": null|string, "timestamp": ISO-Z}`.
    - **Analytics**: `app/analytics.py` handles archetype statistics, matchup matrices, and insight generation.
    - **Database**: `db.py` manages SQLite schema, helpers, and auto-seeding (e.g., seeding the Prague Regional tournament). Idempotent migrations ensure backward compatibility for schema changes like adding a country column to players.
    - **Configuration**: Environment variables can override default settings defined in `app/config.py`; no `.env` file is used.
    - **Search & Filtering**: Client-side filtering for players and matches by keyword, division, archetype, tournament, and country.
    - **Player Country Backfill**: A mechanism to backfill historical player country data from cached HTML.
    - **PTCG Live Export**: Provides decklist export functionality from top-finishing players or consensus lists.

## External Dependencies
- **labs.limitlesstcg.com**: Primary data source for tournament results.
- **SQLite**: Local database for storing scraped data (`data.db`).
- **Plotly.js**: JavaScript library for rendering interactive charts, integrated via CDN.
- **APScheduler**: Python library for scheduling background jobs, used for daily data refreshes.