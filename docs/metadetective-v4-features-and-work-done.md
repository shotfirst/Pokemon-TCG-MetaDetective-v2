# MetaDetective v4.0.0: features and work done

24 December 2026. Built from the live version 3.2.0.

**TL;DR:** A player can now go from a deck to a list for TCG Live, see who made the cut, and plan nine rounds. Several numbers moved because the rules behind them are stricter. Every page shares one design. Real card art, real phones, Safari and a paste into the real TCG Live are not tested.

## Features

| Feature | Where | What it answers |
|---|---|---|
| Card art first | Every main page | Which deck is this about? The page takes that deck's colour. Faces stay in the frame |
| The deck bar that stays | Deck page, once the big picture has scrolled away | Which deck am I reading, how good is it, and where is Copy? |
| Light on the cards | Big pictures and whole cards | Nothing to answer: it is there to enjoy. Off with Reduce motion |
| Copy best list, Best 5 lists, Edit | Top of each deck page | Which 60 should I play? |
| Best placed or Most alike | Best lists, deck page | What did the winners run, and what do lists agree on? |
| Cards that differ, and real rounds | Best lists | Where do they differ, and who did that player beat? |
| Top 8, 16, 32, 64 or 128 | Top cut page, linked from Players and each deck page | Which decks made the cut? A smaller division opens on a smaller cut |
| Start your list | Deck page | What goes in my own 60? Tiles, count and copied text are the same cards. At 60, + asks which card to take out |
| Pin deck | Deck page, or one tap in Find a deck | How does my deck stand on Dashboard, Decks, Players, Matches and Compare? |
| Deck names and pictures | Across the site | Takes me to that deck. A name with a win rate opens the matchup |
| Your 9 rounds | Your matchups, deck page | Who will I meet, and how many wins is usual? |
| Latest winners | Top of Players | Who won, and with what? |
| Answer first | Compare and Matches | What is the difference? What is this deck's record? |
| Beats and loses to | Top card of a deck page on a phone | Which matchups are good and bad? |
| Find a deck or player | Top bar, or press / | Where is it, and what beats it? |
| Upset marks and usual rate | Player page rounds | Which results went against the odds? |
| Archived events and sources | Settings, no password needed | Where do the numbers come from? |
| Pages without a network | Every page opened before, except Settings and the quiz | Can I still read it in the hall? `MD_OFFLINE=0` turns it off |
| Loading bar | Top of every page that loads numbers | Is it still working? One bar for the site; it keeps moving until the numbers are in |
| Two decks side by side | Tick two on Decks | Which one is better? |
| Lists side by side | Deck page, Lists from other events and divisions | How do Day 2 lists differ? |

## What changed in the numbers, and why

| Number | Now | Why |
|---|---|---|
| Share, cut, trend | Players with no published list are left out | They had counted as one big deck |
| Last 3 events | The same three events on every page | Pages disagreed |
| Day 1 and Day 2 win rate | That day's rounds only | Day 2 had counted the whole record |
| Trend arrow | At least 1 point and more than chance | Small swings drew arrows. In a simulation with no real change, false arrows fell from 2.22 to 0.12 per Juniors page |
| Card effects | Shown only when clear | In the same kind of test, matchup sheets with a false card fell from about all to 7% or less |
| Version winner | Named only when clear | The old rule named one even when chance explained it |
| Off meta watch | Judged event by event, with a higher bar | The card showed in 60 of 60 random seasons. Now in 1 |
| Lists with two prints of one card | Repaired in the background, over up to about 10 hours | Some lists did not add up to 60 |
| Named best and worst matchups | One rule everywhere | Pages could name different decks |
| Quiz match | A fixed scale | The top deck always read 100 |

## Design system in ten lines

1. Buttons, fields, tabs, badges, menus and cards are the real Untitled UI and shadcn parts, in our colours.
2. One page says which part does which job, and why. A checker reads the code against it.
3. The deck in hand gives the page its colour: ground, lines, bar and glow.
4. Every crop of a card reads one marked face point. 101 cards are marked.
5. One row for every list: picture, name, fact, bar, value with its unit, chevron.
6. A number stands within 24 px of its label.
7. What you press has a raised edge and goes down 2 px. A field is sunk.
8. Blue means wins, orange means loses. Masters are violet, Seniors teal, Juniors pink.
9. Columns start on one line and nothing is stretched to fill air.
10. Reduce motion shows the end state of everything.

## Speed and stability

| Measure | Version 3.2.0 | Now |
|---|---|---|
| First number on the dashboard, simulated slow phone | 3.8 to 4.3 s | 2.3 s |
| First call for a popular deck after a restart | 0.4 to 1.8 s | Under 0.1 s on the build of 24 December, 1 AM |
| Dragapult deck data | 930 KB | 137 KB on the same build |
| Scrolling on the dashboard and a deck page | Not measured | 55 to 61 frames a second |
| 25 minute test, 12 visitors, build of 24 December, 1 AM | Not run | 1,569 pages, none failed. 14 of 27,688 requests refused, all recovered |

## How it was tested

| Check | Result |
|---|---|
| Unit tests | 351 pass |
| Page scripts | 27 of 29 pass. One is over its size limits. One cannot prove a point with the invented names |
| Numbers | 43 read off the pages and compared with the build before the redesign: 42 equal, 1 with a known reason |
| Copied lists | Four places read by a parser: 60 cards each, valid |
| Card art on the first phone screen | Deck page from 1% to 41%, dashboard from 35% to 48% |
| Numbers far from their label | None on eight main pages at 390 and 1440 wide |
| Cold art direction score | 7.0 phone, 6.8 desktop, before the last round of fixes. Not scored since |
| Data | A full size copy with invented player names and stand-in card pictures |

## Known limits

| Limit | Detail |
|---|---|
| Not tested | Real phones, Safari, screen readers, a paste into the real TCG Live |
| New cards | A card from a new set has no marked face yet, so its picture falls back to the middle |
| Quiz | The 40 answers keep their emoji |
| Speed | The longest pause on the dashboard is about 200 ms on a simulated slow phone; the limit is 150. Styles are 51 to 67 KB on four pages; the limit is 50. The deck page script is 150 KB; the limit is 140 |
| Database | New columns only. If the live site runs PostgreSQL, someone must add them by hand first |
| Real data | The first run on real data is the Replit preview |
| Version pages | The tier uses the whole family's cut figure. This needs a decision |
| Search | Short, broad player searches can feel slow |
| Offline | The event list, the quiz, Settings and card pictures are not kept |
