# Direction A, "The scene": parts and how to use them

Tree `wt-dA`, branch `artA`, server http://localhost:5181. Files: `app/static/css/art.css`, `app/static/js/art.js` (loaded by `base.html`, deferred, after `motion.js`). Pictures: `art/dir-a/`.

Every deck is a place. Its artwork, cropped to the picture window of the card, stands behind the head of the page and behind the answer; a scrim in the deck's colour keeps white type readable; lists carry a strip of artwork at each row's start.

## Parts
| Part | Use | What it draws | Picture size | Cost |
|---|---|---|---|---|
| Deck colour | `data-art-colour="Deck name"`, or `data-art-type="psychic"` on any part | `--deck-h`, `--deck-s` on the element; `--deck`, `--deck-deep`, `--deck-mid`, `--deck-glow`, `--deck-tint` follow | none | none |
| Scene | `data-art-scene="#img"` (or a deck name, or empty for the first card picture inside) + `data-art-name` | deck colour at once, then the picture, glow and scrim behind the content. `data-art-bleed`: edge to edge of the window, sinks into the page. `data-art-tile`: behind one answer | plain scan, 736 wide (the bleed draws it up to 1,080 wide; tiles and doors reuse the picture the page already holds) | one layer, one `<img>`; no new request when the page holds the picture |
| Strip | `data-art-strip` on a row (empty: the row's own card picture; or a deck name) | picture whole for 46 px, faded out under the name, gone before the numbers; name keeps its ink | the row's own picture (0 bytes more); by name `artUrl(url, 320)` = `_LG` | one `<i>` per row; by name: one `/api/archetype-images` call per page, when the page is idle |
| Thumb | `<span data-art-thumb="Deck name">` | picture window in a fixed 64 by 44 box (`--art-tw`, `--art-th`); deck colour and name when no picture | `_XS` | one box |
| Glow | class `art-glow` | light in the deck's colour behind the part on hover, focus, press, selected, and once with `MetaArt.arrive(el)` | none | one pseudo element, opacity only |
| Next room | `data-art-room` on a page head | page change: old head fades out, new one comes in 28 px from the side walked to, 320 ms | none | view transition, no script per frame |

Script: `MetaArt.scan(root)`, `.scene(el)`, `.strip(el, source)`, `.thumb(el)`, `.colour(el, name, type)`, `.arrive(el)`, `.artUrl(url, px)`. New markup is picked up by itself (one observer on `main`, one pass per frame at most).
Rows that `main.js` prints are wired in one table at the foot of `art.js` (`WIRED`), so `main.js` is untouched: `.cv-row`, `.bar-row`, `.mx-rowlink`, `a.ds-tile.pick`, `.signal-row`, `.best-round`, `.insight-slide`, `.deck-nav-card`.

## Rules the parts keep
1. Crop: the card is drawn wide enough for its picture window (12 to 55% of the height) to cover the box (`max(118cqw, 172cqh)`), so no frame, name bar or rules text shows.
2. Words on a scene are white; the scrim under them is at least 66% of the deck's deep colour, which gives 4.5 to 1 even on a white picture (0.34 + 0.66 x 0.12 = sRGB 0.42).
3. Space for a strip is kept from the first frame; a missing picture leaves the deck's tint. A scene without a picture is the deck's colour with the name on it.
4. Motion: push in 400 ms (scale 1.08 to 1, fade), parallax up to 10 px with scroll and 5 px with a fine pointer (one frame request, only scenes on screen), hover scale 1.04 on a strip, glow 200 ms. Transform and opacity only. Reduce motion: no push, no drift, no room slide; pictures stand still.
5. Colour comes from the energy type, never from pixels (the card site sends no CORS). Order: `data-art-type`, the short list in `art.js` (`DECKS`), a hue from the name.
6. `artUrl(url, px)`: shown width x pixel ratio (2 at most): up to 136 `_XS`, 274 `_SM`, 460 `_LG`, wider the plain scan. Off on localhost (`MetaArt.sizes`): the stand-in pictures know only the plain address.

## Where they stand now
| Page | Scene | Strips | Other |
|---|---|---|---|
| Deck page | head, edge to edge (`.deck-top`); the answer tile `.ds-lead`; previous and next as doors in their own deck's picture | matchup rows (struggles, wins), the 15 rounds of the picked list | title 40 px white at 1024 and up; the whole card keeps its place with a glow |
| Dashboard | the three insight cards at every width (number 40 px white) | conversion rows, matrix row labels, phone field list, highlighted decks | |

## Measured (24 Dec, stand-in pictures)
| Page | Width | Height before / now | Art, tools/art.py | Art, clipped to what shows | First screen |
|---|---|---|---|---|---|
| / | 390 | 2,646 / 2,647 | 506k (brief: now 129k, old 174k) | 431k | 40% |
| / | 1440 | 2,511 / 2,523 | 738k (brief: now 280k, old 1,827k) | 595k | 22% |
| /decks/Slowking | 390 | 3,592 / 3,592 | 550k (brief: now 4k, old 64k) | 262k | 71% |
| /decks/Slowking | 1440 | 2,658 / 2,658 | 1,949k (brief: now 28k, old 348k) | 527k | 34% |

`tools/art.py` counts a clipped picture at its full box, so the scene inflates it; the clipped column is what the eye gets (`scratch-dA/measure.py`).
Contrast, sampled under the hidden words, lightest 2% of the ground: white on scenes 4.6 to 15.9 to 1 (lowest: the answer number on the phone tile, pale decks, 4.6 and 4.7); ink on strips at 1440: 6.6 to 13.8 to 1. `scripts/check_first_calls.cjs`: 66 pass, 0 fail. Reduce motion: no animation runs, transform none.

## Open
1. Deck colour needs the energy type from the server (`data-art-type`); the list in `art.js` covers about 40 names by hand and some are guesses. Others get a hue from the name.
2. `_XS`, `_SM`, `_LG` are written but not seen working here (stand-ins).
3. Dashboard at 1440 is 595k against the old 1,827k: under the brief's 40% target. The matrix has no art beyond its labels.
4. By-name strips come after `/api/archetype-images` (21 s cold on this loaded machine, 8 ms warm); the rows should carry `card_image_url` themselves.
5. Phone strip contrast was not sampled cleanly (the tab bar sat in the capture); checked by eye only.
6. The room change between decks is not filmed; only the push in has frames (`motion-push-in-000/160/400ms.png`).
7. At 1440 the insight cards now lead the dashboard, ahead of the board (ds/SYSTEM.md says the board leads).
8. The bleed draws a 736 px scan up to 1,080 px wide: soft on a large screen.
