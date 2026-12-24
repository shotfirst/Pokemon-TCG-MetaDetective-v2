# Layout lessons

General rules learned by looking at whole pages, for this product and the next.
Each lesson: the mistake, how to see it, the rule, the fix, one example from here.

## 1. The page was designed for its best case, not for its most common one
- **See it:** count the shapes of the data first. Here one query (`rounds per player`) said that 26,000 of 31,000 player pages have 3 to 9 rounds; every design picture had shown a winner with 18.
- **Rule:** list the shapes a page can take, with how often each occurs, before the grid. Draw the most common one first. Two or three named shapes are enough.
- **Fix:** three shapes on one grid: long day, short day, no list. Same 7 and 5 columns in all three.
- **Example:** a player with 9 rounds had a full-width table and a full-width list, 1,992 px high, with a hole of 415 by 320 under the third column of the list. Run, rounds and comparison now stand beside the list: 1,505 px, both columns end on one line.

## 2. "Stretch the card" moves a hole, it does not close it
- **See it:** measure the empty rectangle inside each stretched card, not only between cards. A tile of 120 px with 40 px of content is a hole with a background.
- **Rule:** a short column gets another module with real content. Stretch only rows, bars and charts, and only up to a third.
- **Fix:** find the module that floats alone at the end of the page; it is often the one that is missing beside the tall card.
- **Example:** quiz result: three meters of 56 px stretched to 120, while "Your quiz answers" stood alone at the bottom as a strip 1,344 px wide. It moved under the meters; the page is 106 px shorter and the hole is gone.

## 3. Two cards in a row, two title heights
- **See it:** draw a line under the first title of the row. Compare the `y` of all headings that share a row: anything but 0 is a fault.
- **Rule:** the head of a card has one height, with or without a control in it. The control may not decide where the title stands.
- **Fix:** the head takes the height of a control and gives the difference back as a negative margin, so nothing else moves.
- **Example:** "Round-by-Round Results" stood 6 px higher than "Decklist" beside it, because one had a switch.

## 4. A control that disappears from its place when you switch the view
- **See it:** put the two views on top of each other and blink. What jumps is wrong.
- **Rule:** sister views share head, tools and their order. Filters stand above what they filter, always.
- **Fix:** one order for both: head, filters, answer, list.
- **Example:** Standings had its filters at 231 px, Matches at 420 px under two tiles; on a phone the button "More" opened filters 300 px below itself. Both now start at 235 px and the button is called "Filters" on both.

## 5. The same small mark drawn a dozen times
- **See it:** search the CSS for the way the mark is made (`rotate(45deg)`), count sizes and margins. Put the mark from all pages in one picture.
- **Rule:** a mark (chevron, check, close) is one drawing in one square box. Pages may turn it, never draw it.
- **Fix:** one mask, 16 px, centred. The margins that corrected each drawing (-5, -4, 2, 4, 6 px) go away.
- **Example:** 12 chevrons in 5 sizes, one of them on the left of its row, became one.

## 6. A colour that already means something
- **See it:** list what each data colour says, then look for it outside the data.
- **Rule:** a colour that means "loses" is never used for a label. State and data do not share a hue; words on a coloured note stay ink.
- **Fix:** the label takes the colour of the selected state; the note keeps its fill, edge and icon.
- **Example:** "My deck" was orange, the colour of a loss, and stood 20 times in one table whose filter already said "My deck".

## 7. Equal bars that all say "fine" bury the one that does not
- **See it:** squint. If a column of finished things is the darkest part, the exceptions are lost.
- **Rule:** done is quiet, missing is loud. Colour goes to the row somebody must look at.
- **Fix:** a finished bar is grey, an unfinished one is blue, an empty one shows its empty track.
- **Example:** Settings: ten full blue bars and one that stood at 7%. Now only that one is blue.

## 8. The width between the designed widths
- **See it:** take pictures at 1024 and 768, not only at 1440 and 390. Look for one word per line and for a control over a text.
- **Rule:** a fixed-width part (20 rem of buttons) next to a flexible text needs a width under which it takes its own line. A centred column can be narrower at 1024 than at 768: test the column, not the window.
- **Fix:** wrap the fixed part to its own full line; put a bar under its count when the column is narrow.
- **Example:** at 1024 the player's name broke into "Owe / n / Park" behind the Follow button; Settings rows had four lines at 1024 and two at 768.

## 9. A frame inside a frame of the same height
- **See it:** look where two parallel lines are under 4 px apart.
- **Rule:** a control that fills its bar needs no border: the bar is the frame.
- **Corrected in loop 2:** the same holds for messages. An empty state in a card is words on that card, not a grey box in a white box; only an error keeps its fill.
- **Example:** the scope chip on the phone, 44 px in a bar of 44 px, touched the header line on every page.

## 10. "Take the whole line" pushes the last thing out
- **See it:** open every dialog at the widest size and look at the close button only. It must stand in the same corner in all of them.
- **Rule:** in a head with name, tools and close, the tools shrink; name and close never move.
- **Example:** three wide dialogs had their close under the tools, at the left, because the tools asked for 100%.

## 11. The first load shows more than anybody reads
- **See it:** divide the page height by the window height. Over four screens before the first "Show more" is too much.
- **Rule:** first show two screens, then steps of fifty. Say how many there are.
- **Corrected in loop 2:** "the number is the owner's choice" is no reason to leave a long table. A default is not a promise: show twelve, and one button with the full count beside it. Compare went from 2,521 to 1,838 px and lost nothing.
- **Example:** Matches on a phone: 50 rows and 4,427 px. 20 rows and 2,405 px, "Showing 20 of 92,914 matches".

## 12. Balanced when closed, broken when open
- **See it:** open every fold and take the picture again. The card beside it must not grow with nothing to show.
- **Rule:** a fold inside one of two cards in a row may add two rows at most. Longer content opens in a panel beside the page, or the fold stands in a row of its own.
- **Fix:** on wide screens the fold opens the side panel, on phones it stays a fold; one list, moved, not printed twice.
- **Example:** ten quiz answers opened under the meters pulled the picture tile beside them from 200 to more than 800 px high.

## 13. What the blur test cannot tell
- **See it:** a spot beside a fixed dark bar at the bottom of a phone gets the first place on several pages, whatever it is. The tool then names the row that happens to stand there.
- **Rule:** measure a phone twice, with the fixed bar and with it hidden. Before you change a part because of the number, change only its colour and measure again. If the number stays, it is the place, not the part.
- **Correction:** the first round here reported "pictures 100, answer tile 79" and "rounds bar 100, answer tile 97". Both were the upper edge of the tab bar. With the bar hidden the tile had 100 on both pages.
- **Example:** the caveat on the quiz result was first at 390, in amber and in plain grey alike; it stayed amber.

## 14. The hole beside a small thing belongs to the thing under it
- **See it:** search the whole page for empty rectangles from its pixels (8 px cells, nothing in them), not only the first screen. The worst holes sit inside cards: beside a legend, a small chart, a table's corner.
- **Rule:** a small part inside a card stands on the columns of the rows under it. What it does not need goes to the picture, not to air. A table's empty corner takes the key that explains the table.
- **Fix:** label over the name column, picture from the bar column to the right edge.
- **Example:** "Most runs: 3 to 6 wins" with a chart of 260 px at the far right left 256 by 112 px empty on every deck page. The colour key of the matchup board moved from the headline into the corner over the names, 408 by 64 px: the headline got the full width.

## 15. A headline that wraps early beside a row of controls
- **See it:** a two-line headline with more than a third of the card free at its right.
- **Rule:** headline on its own line. Controls stand on the columns of the thing they control, and the module beside that thing starts level with them.
- **Example:** the head of the best lists: headline 400 px wide in two lines, four controls floating at the right. Now one line, the controls fill the table's eight columns, the picked list starts beside them and shows three rounds more in the same height.

## 16. The loudest thing is the button, not the answer
- **See it:** `tools/squint.py`: rank the spots, write down who should be 1 and 2 before you look. A solid button always beats a headline of any size, because text is only a fifth ink.
- **Rule:** the answer needs a filled shape of its own, one per page, the same shape on every page. The button is as wide as its neighbours. A second solid button never shares the first screen.
- **Fix:** the page's number in the one dark tile beside its sentence; five actions in one row of equal cells; the lesser action loses its fill.
- **Example:** on the top 128 page Copy scored 100 and the headline 54. With "48 of 128" in the tile and Copy at 133 px instead of 345: the answer 100, Copy 92.

## 17. A closed fold as wide as the page
- **See it:** a row of 1,344 px with 200 px of words.
- **Rule:** closed folds share a row, two on six columns each. An open one takes all twelve and the others slide under it, so a hole never opens beside it. Name left, chevron right, everywhere.
- **Correction:** "under it" must be true for each of them. In source order the right fold went under the left one, so what was pressed left the pointer by 82 px. The pressed one keeps its line, whichever it is.
- **Example:** Top 10 decks and Clefairy: two holes of 888 by 64 and 984 by 64, and chevrons on the left, on this page only.

## 18. Numbers with a badge behind them do not line up
- **See it:** draw a line down the last digit of the column.
- **Rule:** the number ends on one line, the badge starts on the next. The badge gets a slot of fixed width, not a fixed width of its own.
- **Example:** cut index: "1.18x A" and "0.58x 10 cuts" ended 27 px apart. On another page the same badges were stretched to 64 px to hide it.

## 19. A fallback sentence must be as careful as the real one
- **See it:** open the page with the least data, and the one in the middle: one clear fact, the rest thin.
- **Rule:** when the server says nothing, the page may only say what the data marks as clear. "Nothing is clear yet" is a finding too.
- **Example:** the matchup card had no headline for small decks, only a lone switch. The first try wrote "No matchup is clear yet" over a deck with 201 clear games against Dragapult. It now names the clear one: "Beats Dragapult; no other matchup is clear yet."

## 20. Two people fix the same root
- **See it:** two branches touch the same rule on the same night.
- **Rule:** shared parts go first, small, in a commit of their own, and are merged within the hour. The page rules come after.
- **Example:** page head, card head and chevron were repaired twice, in two ways; one merge at half time kept the better half of each.

## 21. In a list by size, the pictures lead and the sizes whisper
- **See it:** blur the list. A column of small colour pictures is one dark stripe; thin bars vanish. Then divide: area of one picture by area of the longest bar.
- **Rule:** the thing the list is sorted by gets the most ink of the row. Its bar takes a quarter of the width; the picture names the row and needs 20 px. Take the width from the name column: what is empty behind a short name is a hole.
- **Example:** Decks: picture 28 by 39 (1,092 px²) beside a bar of 128 by 8, 49 wide at 1024 and 4 high on the phone. Now 20 by 28 beside 200 by 8. The list itself has the first spot, not its pictures.

## 22. Two rows that both want to be first
- **See it:** the squint gives 100 and 90 to things in different modules.
- **Rule:** one module leads the screen. What stands above it is a way into it: smaller picture, number one step down, less height, so the leader also moves up into the first screen.
- **Example:** three insight cards (picture 129 by 178, number 40) stood at 90, 87 and 73 beside the matchup board. With 96 by 146 and 28 they fall to 68, the board has the first four spots and starts 30 px higher.

## 23. The page that moves when its last line lands
- **See it:** record layout shift with its sources at every width, not only at 1440 and 390. The widths between are where a line wraps.
- **Rule:** a line that is filled later may not take width from a line that is there. Under the width where both fit, each has its own line from the first frame. A tile that appears later sets the height of its row before it is there.
- **Example:** dashboard at 768: "Measured from 11 of 12 events" arrived beside the sentence, the sentence wrapped, everything fell 20 px: shift 0.334, now 0.002. Top 128 at 768: a tile 4 px higher than the sentence it stands beside, 0.089, now 0.007.

## 24. A highlight that comes from nowhere
- **See it:** ten frames in 500 ms after a change of data, not only after a press. Look for a shape over text where it has no business.
- **Rule:** only a highlight that already stands somewhere slides. One that was not there fades in on its place.
- **Example:** the blue column of the picked list was drawn at x 0 with width 0 each time a new deck landed and flew over the card names to its column.

## 25. Numbers that count while they lie
- **Rule:** a value may count from old to new. The size of the field ("of 128") may not: for 300 ms the page says "7 of 49".
- **Example:** switching from top 128 to top 32.

## 26. A row stretched by its neighbour's button
- **See it:** press every "Show all" and look at the card beside it, not at the one you opened.
- **Rule:** cards of a row end together when the page opens. When a person makes one longer, the other keeps its height: the rows somebody is reading do not drift apart.
- **Example:** "Show all 37 decks" pulled the rows of the card table from 32 to 56 px, 535 px in one frame.

## 27. What a film must not report
- **See it:** a jump of 370 px in one frame, in the numbers, and nothing in the pictures.
- **Rule:** count only what is inside the window. A fold may travel to the lower edge of the screen and take its full height out of sight in one step. Scrolling by the test tool is not a jump either.

## 28. The second line of a button
- **Rule:** a line that says what the button acts on is never cut with dots. Write it in parts, most important first; the part that does not fit steps out whole.
- **Example:** "#1419 Dario Lindqvist, Stutt..." is now "#1419 Dario Lindqvist". The full words stay in the label for screen readers.

## 29. The table with two columns has the widths of five
- **See it:** open the deck with the fewest lists on the smallest screen.
- **Rule:** a column's width comes from what it must hold and from how many there are. Test with the longest number.
- **Example:** two lists, places #1419 and #1714 of 43 px in columns of 36: they stood over each other while 180 px were free. Up to three lists now get 52 px each.

## 30. A row that is right at one width is a hole at the next
- **See it:** the same list at 390, 768 and 1440. A track of 640 px for "3 of 128" is empty space with a border.
- **Rule:** between phone and desktop, more width means more columns, not longer rows.
- **Example:** top 128 at 768: one column of twelve rows, 1,351 high, 400 by 472 free. Two columns: 944.
## 31. The page that has nothing to say is still a page
- **See it:** open a wrong address at the widest size. Compare the height of the content with the window.
- **Rule:** an error page has the title where every title stands, one way to search, the few most wanted things, and the places of the site. What it needs from the database is asked by the browser from an answer that is already cached, so a flood of wrong addresses costs nothing.
- **Example:** not found was one card of 200 px in a window of 900. It has find, four most played decks and six places now, and still fits one screen.

## 32. One row of content, one page of width
- **See it:** count how often a list has one, two, three or more entries, then look at the one-entry case at the widest size.
- **Rule:** a list with one or two entries stands on the line of its own title, on the page's columns. From three on it gets rows.
- **Example:** "Same name, other events": 6,430 of 26,059 Masters have exactly one other event. One row of three words was 1,344 px wide; it is 5 of 12 columns beside its title.

## 33. The same bad news twice on one screen
- **See it:** open every page in its empty state, not only one card of it. Count equal sentences and equal buttons.
- **Rule:** the reason and the ways on stand once, at the top. A card below says in one line what will be there. A table without rows shows no head.
- **Example:** an event without lists: the dashboard said the same sentence twice, with six buttons, and Compare kept eleven column heads over nothing.

## 34. A headline that is true and wrong
- **See it:** read each headline in the state with no data.
- **Rule:** a finding needs data behind it. Check for "there is nothing yet" before the rule that picks the sentence.
- **Example:** top 128 of an event without lists: "No deck took more places than its share of the field gives." It now says that the lists are not out.

## 35. The mark that falls to a line of its own
- **See it:** look at two-line column heads and at numbers with a badge at 768 and 1024.
- **Rule:** a mark belongs to a word: put both in one box that cannot break. A badge that has no room goes under its number, on the same edge.
- **Example:** six sort arrows stood alone on a third line of the Compare head; the cut letter stood left under a number that ends right.

## 36. The grey shape is a promise about height
- **See it:** after every change to how many rows a list opens with, measure the skeleton against the list. Layout shift does not show it when the list is the last thing on the page.
- **Rule:** the skeleton has the height of the first view. Change both in one commit.
- **Example:** Matches had opened with 20 rows (1,477 px) since loop 1 and still announced 3,558 px; the scroll bar jumped to twice its size.

## 37. A table that is 29 px too wide
- **See it:** compare `scrollWidth` with `clientWidth` of every table at 1000, 1024, 1100, 1240 and 1280, not only at the drawn widths. A shadow at the right edge in a picture is a cut column.
- **Rule:** find the column with air (names, a drawn scale) and take it from there.
- **Example:** Compare at 1024: 947 px in 918, the last win rate was cut. The name column went from 216 to 184.

## 38. The last line of the page lives under the tab bar
- **See it:** scroll to the very end on a phone and tap the last link. A picture of the full page hides this fault, because the bar is drawn elsewhere.
- **Rule:** the foot of every page keeps the height of the fixed bar free.
- **Example:** Changelog and Settings could not be tapped on any phone page. The cold reviewers missed it; the click robot found it.

## 39. Finger room must not become white space
- **See it:** make a link inside a sentence 44 px high and look at the sentence again.
- **Rule:** the finger room is an invisible area over the line, not the height of the line. If two links stand too close, make two short lines.
- **Example:** "Beats Dragapult 57%, Crustle 68%. Loses to" had an empty line in the middle. Both cold reviewers named it first. It is now two lines, "Beats" and "Loses to".

## 40. Two pages, one fact, two numbers
- **See it:** write down ten facts and look each one up on every page that shows it.
- **Rule:** one rule and one rounding for each number, in one place. If two numbers must differ, say why where the bigger one stands.
- **Example:** 10 of 12 events here and 11 of 12 there; 51.0% and 51.6%; Dragapult 25.5% and 25.6%.

## 41. The picture is not what gets copied
- **See it:** count the tiles, read the title, paste the text. Three numbers, one list.
- **Rule:** what a person copies is what the screen shows, always. Test the three against each other.
- **Example:** "Your list, 60 cards" showed 58.

## 42. An invitation that ends in a hunt
- **See it:** press every link that promises something and ask whether the next screen does it.
- **Rule:** a link that says "Pin a deck" pins a deck. It does not open the page where one could start looking.
- **Example:** the pin link opened the list of decks, which had no pin. It now opens the search and one tap pins.

## 43. A fix that takes something away
- **See it:** after each round, compare with the old version again, not with the round before.
- **Rule:** a bigger target may not swallow another target. Check every feature once more at the end.
- **Example:** larger rows on Matches turned the deck name into a link to the player. The feature check found it; two reviewers had praised the rows.

## 44. The disease, not the symptom
- **See it:** the same complaint on a second page. One far number is a fault; three are a missing rule.
- **Rule:** name the shared part that allows it, change that part, then count the fault on every page.
- **Fix:** a page file only loses rules. If it gains one, ask which shared part should have had it.
- **Example:** "Games" stood far from "266" in the matchup sheet. The count found 2,175 such pairs across the site. One part, value over label, brought 14 main pages to 0.

## 45. A value lives with its label
- **Rule:** at most 24 px between a number and the word that explains it. In a list, name and number share one row, and a number without a bar carries its unit.
- **Example:** "2.6" beside a deck name is now "2.6 rounds".

## 46. Art on top of a white sheet is a banner
- **See it:** scroll one screen down and squint. If the page turns white, the world ended.
- **Rule:** one colour, taken from the deck in hand, tints the ground, the lines and the bar that stays. Inner views keep a slim strip of the same art.
- **Example:** the first art round scored 6 of 10 because everything under the first screen was a white sheet again.

## 47. A character has a face, and the face is in the frame
- **See it:** look at every crop with real cards, not with one example.
- **Rule:** mark the face on each card once. Every crop, wide or square, reads that mark. An unknown card falls back to the middle of its picture.
- **Example:** Rayquaza showed only its back in a wide frame.

## 48. Use the real component, then theme it
- **See it:** count the looks one job has. "Open more" had 19, "go to a page" had 23.
- **Rule:** write down which component does which job and why, before the first page. Take it from the library as it is; change colour, corner and type only.
- **Example:** 57% of the pressable things on the phone had no sign that they could be pressed.

## 49. A flat button is a rectangle with words
- **Rule:** what you press has an edge and goes down 2 px. What you type in is sunk. What you only read has neither.
- **Fix:** both looks come from the shared kit, so no page can forget them.

## 50. "Columns end together" is met by choosing the split, not by stretching
- **See it:** search the CSS for space-between, margin-top auto and stretch on stacks.
- **Rule:** columns start on one line and stacks run from the top. Pick the split so they end level. Stretch only where the free place holds something.
- **Example:** 100 px of nothing inside "About 4.6 wins"; and the other way round, the fan of cards that fell on the buttons when its place lost its height.

## 51. A colour for a group may not be a colour for a result
- **Rule:** blue wins, orange loses, everywhere. Groups take other hues.
- **Example:** Juniors were orange in Compare. Now Masters are violet, Seniors teal, Juniors pink.

## 52. The number of nobody
- **See it:** open an event that is still being played.
- **Rule:** "won" needs a finished event. Before that the page says who leads, after how many rounds.
- **Example:** Las Vegas had a winner after 6 rounds.
