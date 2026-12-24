# Component logic: which act uses which part, where, and why (24 Dec 2026, version 1.1, 10:52 AM ET)
Law for all builders. Parts come from study/KIT.md (Untitled UI, shadcn). Page content comes from PLAN-v2 plus PLAN-v3-ADDENDUM. Where this page and a page plan differ on a control, this page wins. Gate: `python3 tools/kit_lint.py <base> <routes>`, 0 faults.
**The one sentence:** a thing that can be pressed looks raised, or ends in a chevron, or is underlined; a thing that cannot be pressed has none of the three; and it stands inside the object it acts on.

## 1 Decide in ten seconds
```
1 Is it a fact, not an act?            -> plain text or .badge. No face, no chevron, no underline.
2 Does it act on ONE object (a deck, a list, a card, a match, a player)?
     yes -> it stands inside that object's box: 3
     no  -> does it act on a whole SECTION?  way on -> foot of the section, .btn-secondary, full width on the phone
                                             filter or sort -> head of the section, .bar
            does it act on the PAGE?         back, previous, next, scope -> page bar
3 What happens on the press?
     the object itself opens               -> no button. The whole row or card is the target: .item or .card + chevron
     I take something with me (copy, save, apply) -> the object's one .btn-primary, in its foot
     I do something else with it           -> .act-tile, in the same foot, under the primary
     I mark it (pin)                       -> .act-tile with aria-pressed
4 Do I choose instead of act?
     1 of 2 or 3 short words -> .seg       1 of 4 or more -> .select       views of one page -> .tabs
     several at once         -> .check rows in a sheet      on or off, at once -> .toggle
5 Still unsure? It is an .item row with a chevron. Never invent a sixth look.
```
How many acts in the foot: **1** full width. **2** two halves. **3** three tiles. **4** two by two tiles. **5 or more, or a label over two words** a list of `.item` rows. Never three full-width buttons in a stack.

## 2 The law, one table
Sizes: phone `.btn-lg` 44, primary and anything of full width `.btn-xl` 48, `.act-tile` 72 or more. Desktop `.btn-md` 40 in bars and table rows, else the same. `.btn-sm` and `.btn-xs` never on the phone. Verb = the value of `data-does` (section 6).

| Act (verb) | Part, class, size | Where it stands | Across | What it says | States | Never | Why, with source |
|---|---|---|---|---|---|---|---|
| **Copy a list** (`copy`) | `.btn .btn-primary .btn-xl` | foot of the list's own card; deck head for the best list | 1, full width | "Copy list". In the deck head "Copy best list"; whose list stands in the line above it | press; then "Copied" 2 s and a `.toast` | a second blue button; an icon alone; the player's name inside the button | The most likely act gets the prominent style, one or two per view [A1]. Nearer the object = found: actions far from their object go unnoticed [N1] |
| **Commit** (`commit`): Apply, Send, Save, Import | `.btn-primary .btn-xl` | foot of the sheet or form, stays in view | 1; with Cancel 2 halves, primary right | verb + thing: "Show 24 decks" | loading (`data-loading`) after 1 s | "OK", "Submit"; a disabled button without the reason beside it | Same place in every sheet: no search. Press state is a must for own buttons [A1] |
| **Destroy** (`destroy`): clear, remove | `.btn-danger .btn-secondary .btn-lg` | last in the foot, 24 apart from the others | 1 | "Clear my list" | undo in the `.toast` | the primary look | A destructive act must not have the primary role [A1]; keep apart from what is pressed often [N2] |
| **Other act on the object** (`edit`, `share`, `save`, `over`) | `.act-tile` in `.act-tiles` | same foot, right under the primary | 2, 3, or 4 as two by two | one or two words: Edit, Cards, Rounds, Best 5 lists | hover fill, 1 px down | text with an icon beside it and no face; tiles of different size; a row of loose buttons below the object | Equal size says "one set of choices"; style, not size, marks the preferred one [A1]. Common region: one box = one thing [L2] |
| **Mark** (`pin`) | `.act-tile` or `.btn-secondary.btn-lg`, `aria-pressed` | on the object | one of the set | "Pin deck", then "Pinned" | picked: brand tint, brand icon, new word | colour alone; a bare pin icon | A toggle must show its state in words, not only in colour (WCAG 1.4.1); two-state part [S2] |
| **Go to a page or full view, from a row** (`go`) | `<a class="item">` + chevron right | the row is the target, edge to edge | 1 per line, in `.item-group` | the object's name, one number | hover fill on the whole row | a link on the name only; a second target in the row that goes to the same place; "View" | One target for one way. On 76% of 50 shops it was unclear what in a list item can be clicked [B1]. shadcn's own link item ends in this chevron [S3] |
| **Go, from a picture** (`go`) | `<a class="card">`: tile, slide, scene | the whole card | tiles 2, slides 1 | name and number under the picture; chevron after the name | hover: lift and glow | text on the picture with no face; a flat picture that is a link | As above. Raised = pressable, flat picture = identity |
| **All of a section** (`go`) | `.btn-secondary .btn-xl .btn-block` + chevron right | last thing in the section | 1 | "See all 92 matchups": the count, the thing | press | a link at the top right; "More"; two ways on for one section | The act comes after the content that raises it, at thumb height, full width: short way, big target (Fitts [L1]) |
| **Go, inside a sentence** (`go`) | `.btn-link`, underlined at rest | in the sentence | 1 per sentence | the words that name the target | hover darker | blue text without a line; as a button on its own; in a card foot | Colour alone is no mark (WCAG 1.4.1). In a sentence WCAG frees it from the 24 px rule [W1] |
| **Back, up** (`back`) | `.btn-secondary .btn-lg`, arrow left | page bar, left edge | 1 | where it goes: "All decks" | press | "Back"; grey text with an arrow | It names the place, so nobody has to remember |
| **Open more in place** (`fold`) | `.accordion` for a section; `.item[aria-expanded]` for a row; chevron **down**, turns up | the head of what opens | 1 per line | what is inside: "The numbers" | open: chevron up, body right under | plus, arrow, chevron right; scrolling the page; open at first | Of the tested icons only the caret told people "it stays on this page" [N3] |
| **More of the same list** (`more`) | `.btn-secondary .btn-xl .btn-block`, no chevron | under the last row | 1; with "Show all" 2 halves | "Show 25 more" | loading | endless scroll; numbers of pages on the phone | A load-more button is what Baymard's tests favour, on phone and desktop [B2] |
| **Open over the page** (`over`) | from an object: `.act-tile`; from a row: `.item` + chevron right; from a bar: `.btn-secondary` | on the object | as its foot | the thing that opens: "Rounds" | `aria-haspopup="dialog"` | a number or a chip that opens a sheet with no mark; a sheet from a sheet | The way in must look like the other ways in. Two levels at most [N4] |
| **Choose one of 2 or 3** (`pick`) | `.seg.seg--lg` with `.seg-item` | head of what it changes, 16 above | one line; `.seg--fill` on the phone | one word each | picked: brand tint, `aria-pressed` | 4 or more; loose chips; three outlined buttons | All options in sight, one press. Toggle group is for state, button group for acts [S1] |
| **Choose one of 4 or more** (`pick`) | `.select` (44); on the phone it opens a `.sheet` of `.menu-item` rows | same head | 1 or 2 halves | the choice now: "Stuttgart" | tick on the picked row | a swiping row of chips; tabs that run off the screen | What runs off the side is missed: testers overlooked content in horizontal tabs [B3] |
| **Choose an object** (which list of five) (`pick`) | `.card[role=radio]` | side by side, beside the picked one | phone: swipe, the next one shows 40; desktop: a column | the object's own head | picked: brand ring, comes forward, only it shows its foot | a second selector for the same thing | The object is the control; its acts come with it |
| **Views of one page** (`pick`) | `.tabs` | under the page title | 2 or 3 | nouns: Standings, Matches, Top cut | underline and brand ink on the picked one | for filters; for going to other pages | Tabs for 2 or 3 parallel views at most on a phone [B3] |
| **Choose several** (`picks`) | `.check` in `.item` rows, in a `.sheet` | sheet | 1 per line | noun | tick | chips that look like badges | A row 44 high is one target for box and word [W1] |
| **On or off** (`toggle`) | `.toggle` in an `.item` row, right end | settings only | 1 per line | what is on: "Reduce motion" | on, off | when an Apply is needed | A switch acts at once [N5] |
| **Filter** (`filter`) | words: `.input.input-lg` with a search icon; the rest: one `.btn-secondary .btn-lg` "Filters", opens a `.sheet`; what is on: `.tag` with a close mark | `.bar` at the head of the list | search full width, under it Filters and Sort as halves | "Filters, 2 on" | count when on | a row of six chips; a filter far from its list | Result and control in one view. Few parts at rest, the rest one press away [N4] |
| **Sort** (`sort`) | phone `.select`; desktop the `.table` head: a button with an arrow, on every column that sorts | same `.bar` | half | "Sort: Share" | arrow, `aria-sort` | an arrow seen only on hover; a second sort control | A phone has no hover. One control, one order |
| **Step** (`step`): previous, next, plus, minus | `.btn-icon .btn-secondary .btn-lg`; a number in the middle: `.btn-group` | both sides of what moves, or the page bar at the right | 2 | `aria-label` "Next deck, Alakazam" | disabled at the end | dots as the only way; steppers on the count badge | 44 by 44 for a fingertip [A1]. Dots are 8 px: they show the place, they are not the control |
| **Follow** (`pin`) | as Mark | on the player's head | one of the set | "Follow", then "Following" | as Mark | as Mark | as Mark |
| **Answer** a quiz question (`pick`) | `.item.item-outline[role=radio]` in `.item-group`, picture or icon left | under the question | 1 per line | the answer, one line | picked: brand ring and tint; the next question comes by itself, Back stays | small chips; a separate Next for one choice | Large and far apart: 56 high. One question, one press |
| **Look into a grid or chart** (`over`) | desktop only: `.table[role=grid]` with `[role=gridcell]` 24 or larger and a line above that says "Press a square for its games" (`aria-describedby`). Phone: the chart is a picture; the way in is the rows under it or one `.btn-secondary` | the grid | - | what the square means, as its name | hover lifts the square; arrow keys move | bar parts 6 to 20 px wide as buttons; run squares of 36 px as links on the phone | A part of a chart is under 24 px and has no mark, so nobody knows it can be pressed. This is the only place where the mark may be words [W1] |
| **Close** (`close`) | `.btn-icon .btn-secondary .btn-lg`, cross | right end of the sheet head | 1 | `aria-label` "Close" | Back and Escape do the same | a bare cross; "Cancel" and a cross and "Close" together | Visible close and Back both work [N6] |
| **Explain** (`why`) | `.btn-icon .btn-secondary`, i mark, one per section | right end of the section's Heading | 1 | `aria-label` "How this is counted" | phone: `.sheet`; desktop: `.tooltip` for one line, else `.sheet` | numbers that open a text when pressed; dotted underlines; an i on every tile; a fact needed to decide | Tooltips do not exist on touch and may not hold what the task needs [N7]. One i per section explains all its figures in one sheet: still one press |

## 3 Order of weight
| Weight | Look | How many |
|---|---|---|
| 1 | primary: solid blue | **one per view** (page, sheet). A page with many objects shows it on the one that is picked or in the head, never on each row |
| 2 | raised white: `.btn-secondary`, `.act-tile`, `.seg`, `.select` | one group per object, all of one size |
| 3 | row with chevron: `.item` | as many as the list has |
| 4 | underlined words: `.btn-link` | one per sentence |
| - | `.btn-tertiary` (no face at rest) | only inside a `.menu`, a `.toast` or a table head, where the box around it is the face. Never on a page |

1. Heavy stands nearest to the object and first in its foot; lighter ones follow under it.
2. One act has one look on the whole site. Need another look? Then it is another act, with another word.
3. Same group, same size, same gap (12). Different importance = different style, not different size [A1].
4. Colour of a button never carries win or lose. Blue solid is only the primary.
5. Distance: act to its object 0 (inside) or at most 24. Object to the next object 24 or more. So nearness alone tells what belongs together [L3].
6. A `.card` (edge and shadow) is only for an object that is pressed or carries its acts in its own foot. A section is `.mod`: no face, no box. Facts, notes and stats never sit in a raised box.

## 4 Anatomy of every object
Box = `data-object`. "Head / body / foot" are shadcn's card and item slots.

| Object | Box | Head | Body | Acts on it, in order | Not on it |
|---|---|---|---|---|---|
| **Deck row** `deck` | `.item` in `.item-group` | picture, name, one number | bar | the row opens in place (chevron down). In the open row's foot: "Open deck" (tile), "Copy list" (tile), "Best 5 lists" (tile) | a primary; a pin or copy icon at rest |
| **Deck head** `deck` | scene + foot, one box | name, number | facts, one i | "Best list: 24th, Ximena Park" as a line; **Copy best list** primary; tiles Best 5 lists, Edit, Pin deck | facts that open when pressed; versions as a loose button (they are a section) |
| **Picked list** `list` | `.card`, brand ring | place, player, record, event | fan of key cards, cards that differ | **Copy list** primary; tiles Edit, Cards, Rounds | "Start from the 49 all share": it belongs to the group |
| **List among five** `list` | `.card[role=radio]` | place, player, record | two key cards | the card is the pick | any button |
| **The five** `group` | `.mod` | "49 of 60 cards are the same" | the cards | under all: two halves "Start from the 49", "Compare card by card" | a third button |
| **Card with quantity** `card` | the picture | - | count badge inside, lower right, 6 from both edges, also for 1 | the card opens the card sheet; in the builder a `.btn-group` minus, count, plus under it, inside the cell | a badge outside the picture; a badge that is pressed |
| **Slide** `deck` | `<a class="card">` | the one token | picture; number, name | the whole slide goes to the deck, chevron after the name. Under it, one line: dots left, i right ("Why") | two buttons on the picture |
| **Matchup row** `matchup` | `.item` | opponent's picture, name, win rate | bar | opens in place (chevron down); foot: "Cards", "Games" as halves | a rate that is a link of its own |
| **Event** `event` | `.item` or `.card` | name, date, players | winner's deck | the row goes to the event (chevron right) | separate links on deck and winner in the closed row |
| **Player** `player` | `.item`; head on the player's page | place, name, record | deck picture | the row goes to the player. On the page: **Copy list** primary; tiles Cards, Save image | a flag or a deck name that is a second link in the row |
| **Module with its way on** `module` | `.mod` | Heading, one i at the right end | five rows | one "See all N", full width, last | two ways on; a link beside the Heading |
| **Filter bar** `bar` | `.bar` | - | search | Filters, Sort as halves; under them the `.tag`s that are on | more than two controls beside the search |
| **Empty** `empty` | `.empty` | icon, what is missing, why | - | one `.btn-primary` that solves it; at most one `.btn-secondary` | an empty box with no way out |

## 5 What builders must not do
| Fault | Instead |
|---|---|
| Blue, grey or bold text that opens something | row with chevron, or `.btn-secondary` |
| An icon and a word side by side with no face | `.act-tile` or `.btn-secondary` |
| A number or a stat that opens an explanation | plain number; one i in the section head |
| A `.badge` that can be pressed, or a chip that cannot | badge = fact, flat. Pressable = raised |
| A `div` with a click | `<a>` when the address changes, `<button>` when it does not |
| Buttons under a group that act on one member | into that member's foot |
| Two controls for the same act near each other | keep the one on the object |
| Hover as the only sign | the mark is there at rest; hover only adds |

**What this changes in the feature map (study/taps.json), same number of taps:**

| There | Rows | Now |
|---|---|---|
| "tier", "win rate", "Day 2" as things to press | 12 | the i in the head of the fact strip opens one sheet with a short part per figure. Still 1 tap |
| "round square" on the phone | 3 | the strip is a picture; the round rows under it open, "See all 18 rounds" is the way on. Desktop keeps the squares |
| "rounds bar" | 1 | "Who you will meet", the button under the bar |
| "board cell" | 5 | desktop only, as the grid row in section 2; phone: matchup rows |

## 6 Marks in the HTML (the gate reads them)
| Attribute | On | Value | Example |
|---|---|---|---|
| `data-object` | the box of every object in section 4 | `type:id` | `<article class="card" data-object="list:24">` |
| `data-does` | every control | the verb from section 2 | `<button class="btn btn-primary btn-xl" data-does="copy">` |
| `data-acts-on` | only a control that cannot stand inside its box | that box's `data-object` | `<button data-does="step" data-acts-on="group:slides">` |

A control inside a box needs no `data-acts-on`. A control outside every box acts on the page and must stand in the page bar or in a sheet's foot.

## 7 Where the kit's source is not enough (for the kit keeper, all five are needed for the law)
| Source | What it does | What the law needs | Reason |
|---|---|---|---|
| Untitled UI `button.tsx:82-90`, link colours | the underline is transparent until hover | underline visible at rest: `decoration-fg-brand-secondary_alt` without `hover:` | no hover on a phone |
| Untitled UI `button-group.tsx:22`, picked item | only a slightly greyer fill | the picked look of its own tabs, `tabs.tsx:20` (brand tint, brand ink) | picked must be seen at arm's length and not by shade alone |
| Untitled UI `button.tsx:75-81`, tertiary | no face at rest | page use forbidden (section 3) | breaks the one sentence at the top |
| shadcn `item.tsx:34`, item | transparent, no mark | an `<a>` or `<button>` item always carries the chevron, as in shadcn's own `item-link.tsx` | same |
| Untitled UI `badges.tsx:139` as `.qty-badge` | 12 px text, about 22 high | 24 high or more, text 14 or more, one fixed corner | counts are read from arm's length; PLAN-v3 D |

## 8 Sources
| Key | Source | What it says here |
|---|---|---|
| A1 | [Apple, Buttons](https://developer.apple.com/design/human-interface-guidelines/buttons) | 44 by 44 pt hit region; one or two prominent buttons per view; style, not size, for the preferred one; press state always; no primary role for destructive acts |
| B1 | [Baymard, list items and hit areas](https://baymard.com/blog/list-items-hover-and-hit-area) | 76% of 50 large shops leave it unclear what in a list item can be clicked; one target for one way, other acts together at the bottom of the item |
| B2 | [Baymard tests in Smashing Magazine](https://smashingmagazine.com/2016/03/pagination-infinite-scrolling-load-more-buttons) | load more button; phone lists 15 to 30 at a time |
| B3 | [Baymard, avoid horizontal tabs](https://baymard.com/blog/avoid-horizontal-tabs) | read in study 6 |
| L1, L2, L3 | [Fitts's law](https://lawsofux.com/fittss-law/), [common region](https://lawsofux.com/law-of-common-region/), [NN/g on proximity](https://www.nngroup.com/articles/gestalt-proximity/) | big and near is fast; one box = one thing; near = related. Known principles, these three pages were not opened in this run |
| M1 | [Material, cards](https://m1.material.io/components/cards.html) | the card is the main act; other acts at the bottom, same place on every card; no links inside card text. Old version of Material, no longer kept up |
| N1 | [NN/g, closeness of actions and objects](https://www.nngroup.com/articles/closeness-of-actions-and-objects-gui/) | acts too far from their object are not noticed; people take the feature as missing |
| N2 | [NN/g, consequential options](https://www.nngroup.com/articles/proximity-consequential-options/) | title only seen in search, page not opened |
| N3 | [NN/g, accordion icons](https://www.nngroup.com/articles/accordion-icons/) | 136 people, 5 icon versions: only the caret said "stays on the page"; icon and label must do the same |
| N4 | [NN/g, progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/) | read in study 6: two levels |
| N5 | [NN/g, toggle switches](https://www.nngroup.com/articles/toggle-switch-guidelines/) | page not opened in this run |
| N6 | [NN/g, bottom sheets](https://www.nngroup.com/articles/bottom-sheet/) | read in study 6: visible close, Back works, no sheet on a sheet |
| N7 | [NN/g, tooltips](https://nngroup.com/articles/tooltip-guidelines) | not on touch; nothing the task needs; an i or ? that is pressed instead |
| N8 | [NN/g, flat design and click uncertainty](https://www.nngroup.com/articles/flat-design-long-exposure/); test numbers as reported by [The Register](https://tollbit.theregister.com/2017/09/05/flat_uis_designs_are_22_per_cent_slower_official) | 71 people, 9 sites: 22% more time and 25% more eye stops where the marks were weak |
| S1 | [shadcn, button group](https://ui.shadcn.com/docs/components/button-group) | button group for acts, toggle group for state; a group carries a name |
| S2 | [shadcn, toggle group](https://ui.shadcn.com/docs/components/toggle-group) | two-state buttons |
| S3 | [shadcn, item](https://ui.shadcn.com/docs/components/item) and `src/shadcn/.../examples/item-link.tsx` | item for content, field for input; link item with a chevron in its actions slot |
| W1 | [WCAG 2.2, 2.5.8](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) and [2.5.5](https://www.w3.org/WAI/WCAG22/Understanding/target-size-enhanced) | 24 by 24 at least, sentence links free; 44 by 44 for what matters |

## 2b Four ranks (wave 5, 24 Dec, after study/AD-3.md). Wins over sections 1 and 2 where they differ
Why: every control had the same white raised face, so nothing led. Source of the looks: `kit/parts/96-ranks.mjs` and `95-depth.mjs`, built with `node kit/ship.mjs`.
| Rank | Look | Class | How many | Size |
|---|---|---|---|---|
| Primary | solid brand, raised edge, 16/600 | `.btn-primary` | ONE per page. Deck page: Copy best list in the head; every other copy button there is secondary. A sheet may have its own | 48 |
| Secondary | white, raised edge, 14/600 | `.btn-secondary` | few per block: the way on, Filters, back | 40 desktop, 44 touch |
| Lead acts | secondary, 48 high, equal widths, one line; press goes down 2 px | `.act-tiles--lead` | the three acts under the page's primary (deck head, player head) | 48 |
| Tool | a soft tone of the ground (black 5%), no shadow; icon with its word, 14/600, ink of body text; darker on hover; picked = brand tint and a new word | `.act-tile` in `.act-tiles`, `.btn-tertiary` | as many as the object needs, one line, wraps | 40 desktop, 44 touch |
| Field | flat, inset 1 px outline, never raised | `.input`, `.select`, `.input-wrap`, and the triggers that read as a field: `.tm-trigger`, `.scope-own`, `.finder-field` | | 40 desktop, 44 phone |
1. "Other act on the object" and "Mark" (section 2) are tools now, not raised tiles of 72. They stay in the object's foot, under its primary. Nothing was removed.
2. Info: `.btn-icon[data-does="why"]` is a 32 ghost with a 44 hit area, right after its heading's text, 8 apart, same place everywhere. On a picture its ink is white.
3. Tabs: one part, `.tabs > .tab`, 14/600, 44 phone, 40 from 1024, left aligned under the page's h1 (/players, /matches, /top). No `.tabs--md`, no page sizing.
4. Button group items (`.seg-item`, `.seg-btn`): 40 desktop, 44 touch, in every bar.
5. Type: tokens equal what renders (system.css, space.css): 14 Label, 16 Body, 24 Heading (28/700 from 1024), 30 Title (36 from 1024), 60 Number (72 from 1024). Buttons other than the primary are 14/600. `:where(button, input, select, textarea) { font: inherit }`.
6. Corners: tokens only (2, 4, 6, 8, 12, 16, full). shadcn's 14 is 12 (`kit/shadcn-theme.css`).
7. The band of a deck sub view names its view in white after the back button; its ground is 78% or more to the right end (world.css), so the name holds 4.5 to 1.
