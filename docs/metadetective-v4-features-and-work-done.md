# MetaDetective v4.0.0: features and work done

23 December 2026. Built from the live version 3.2.0 (commit 4615884).

**TL;DR:** v4 makes the numbers agree with each other, makes every page work on a phone, and shows a player the rounds they will likely face. No feature was removed.

1. Players with no published list no longer count as a deck. Shares, ranks and trends moved because of it.
2. Each deck page opens on your likely nine rounds and which of them you win.
3. Matches, Compare, the quiz result and Settings were rebuilt for phones.

## What is new

| Feature | Where | What it does |
|---|---|---|
| Your 9 rounds | Deck page | One bar of the decks you will likely meet. Tap a piece to open that matchup |
| Matchup sheet | Dashboard, deck page | The record, the likely range, the matches behind it, the cards that move it |
| My deck | Deck page | Pin a deck. Its matchups lead the dashboard and the Decks page. Saved on your device only |
| Families and Versions | Deck page, Compare | Families first, versions one tap away. Your choice is remembered |
| Best into this field | Decks | Sorts decks by how they do against what people play now |
| Row focus | Matchup grid | Tap a deck name to see its three best and three worst |
| Three divisions on one scale | Compare | Masters, Seniors and Juniors side by side on a phone |
| Match search | Matches | Searches every match by player or deck, 50 at a time |
| Event health | Settings | Shows which events have their decklists in |
| Saved view | Dashboard, Decks | Shows your last numbers, with the time, while new ones load |
| Find a deck | Wrong deck name | Suggests the closest names |

## What changed form

| Before | Now | Why |
|---|---|---|
| Green and red matchups | Blue wins, orange loses, grey is 47 to 53% | Red and green look alike to some people |
| Day 2 conversion flip cards | One ranked list with the average marked | You can compare decks. Every number from the cards is on the row |
| Popularity chart, even spacing | Share of players on a true scale | Distance on the chart now means something |
| Compare opened on versions | Opens on families | Fewer rows and bigger samples |
| Division tabs on Compare | "All divisions" | The page shows all three at once, so the tabs did nothing |
| Matches had no phone menu entry | Inside Players, beside Standings | One tap away without a sixth tab |
| Settings showed every operator tool | Event health first, tools folded until unlocked | Visitors saw a wall of greyed out buttons |

## Numbers that moved, and why

1. **Share, cut letter and trend.** Las Vegas has 2,876 Masters players with no published list. They are left out until lists arrive.
2. **Last 3 events.** Every page now uses the same three events.
3. **Day 1 and Day 2 win rates.** They count that day's rounds only. Day 2 used to count a player's whole record.
4. **Against the field.** The score matches decks at the same level, so versions no longer hide.
5. **Quiz match.** The score sits on a fixed scale. The top deck used to show 100 every time.

## Under the hood

1. Events that publish lists late are checked again, at most every 12 hours, until they are 60 days old.
2. Failed decklists get another try each day.
3. The server gives finished memory back before it turns a visitor away. In a test of 477 requests, 8 at a time, the old version refused 164 and v4 refused 4.
4. The database structure did not change, so going back to 3.2.0 is safe.

## Checked

| Check | Result |
|---|---|
| Unit tests | 164 pass |
| Every page, phone and desktop | 24 of 24 load with no errors |
| Feature ledger, old against new | 220 rows walked. None missing. 6 faults found and fixed. 5 rows not tested |
| Page height on a phone | Dashboard 2,550 px (limit 2,600). Longest deck page tested 3,522 px (limit 3,600) |

## Known limits

1. Tested on a full-size copy with invented player names. The first run on real data is the Replit preview.
2. The card choice block on a deck page is 282 px tall against a 236 px target set in October. It was 292 px before.
3. Save image from Card view, screen readers and real phones were not tested.
