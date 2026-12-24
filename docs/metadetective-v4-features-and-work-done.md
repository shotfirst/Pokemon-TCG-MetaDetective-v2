# MetaDetective v4.0.0: features and work done

24 December 2026. Built from the live version 3.2.0.

**TL;DR:** A player can now go from a deck to a list for TCG Live, see who made the cut, and plan nine rounds. Several numbers moved because the rules behind them are stricter. Every page shares one design. Real card art, real phones, Safari and a paste into the real TCG Live are not tested.

## Features

| Feature | Where | What it answers |
|---|---|---|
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

1. One file holds the colours, type, spacing and shared parts.
2. The grid has 12 columns on desktop, 8 on tablet and 4 on a phone.
3. A page uses one split: 7 and 5, or 8 and 4.
4. Cards in one row end together.
5. Each screen has one answer first and one solid blue button.
6. Blue means wins, orange means loses, grey means even. Hatching marks few games or possible chance.
7. Selected looks the same everywhere: fill, weight and a full ring.
8. There are five levels of shadow and fixed corner sizes.
9. Controls are 44 px high on phones.
10. A headline states the finding. A list that is cut says how many more there are.

## Speed and stability

| Measure | Before | After |
|---|---|---|
| First numbers on a simulated slow phone | 3.8 to 4.3 s | 2.1 to 2.7 s on five pages |
| First call for a popular deck after a restart | 0.4 to 1.8 s | Under 0.1 s |
| Dragapult deck data | 930 KB | 137 KB |
| Script sent to a phone | 233 KB | 155 KB |
| 25 minute test, 12 visitors | Not run | 1,569 pages, none failed. 14 of 27,688 requests refused, all recovered |

## How it was tested

| Check | Result |
|---|---|
| Unit tests, 24 December | 320 pass, on Python 3.11 and 3.13 |
| Sideways scroll | None at 360, 390, 768, 1024 and 1440 wide on the pages measured |
| Page scripts | 21 check scripts pass on the final build |
| Features of version 3.2.0 | 219 compared with the old version: none missing. 16 work differently |
| Every control pressed | More than 2,000 controls on phone and desktop, no script errors |
| Deck page height, desktop | 2,486 to 2,694 px across 24 decks |
| Data | A full size copy with invented player names |

## Known limits

| Limit | Detail |
|---|---|
| Not tested | Real card art, real phones, Safari, screen readers, a paste into the real TCG Live |
| Speed | On a simulated slow phone, first numbers come in 2.1 to 2.7 s; the target is 2.5 s. The longest pause on the dashboard is still over its limit |
| Database | New columns only. If the live site runs PostgreSQL, someone must add them by hand first |
| Real data | The first run on real data is the Replit preview |
| Version pages | The tier uses the whole family's cut figure. This needs a decision |
| Keyboard | The dots on the Decks map cannot be reached. The list has every deck |
| Search | Short, broad player searches can feel slow |
| Offline | The event list, the quiz, Settings and card pictures are not kept |
| Large text | At 360 wide and 130% text, the win rate touches the cuts badge on Decks |
