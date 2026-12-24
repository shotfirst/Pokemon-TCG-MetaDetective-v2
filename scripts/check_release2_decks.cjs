/* Release 2 package C: Decks list on mobile and desktop. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + v + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const m = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await m.goto(base + '/decks', { waitUntil: 'networkidle' });
  await m.waitForSelector('tr.deck-row[data-archetype]');
  await m.waitForTimeout(500);
  const info = await m.evaluate(() => {
    const main = document.querySelector('main.page').getBoundingClientRect().top + window.scrollY;
    const row = document.querySelector('tr.deck-row[data-archetype]');
    const r = row.getBoundingClientRect();
    const scrolls = Array.from(document.querySelectorAll('main *')).filter(e => {
      const cs = getComputedStyle(e);
      return /(auto|scroll)/.test(cs.overflowY + cs.overflowX) && (e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1);
    }).map(e => e.className || e.tagName);
    const cols = getComputedStyle(row).gridTemplateColumns;
    const chips = Array.from(document.querySelectorAll('#decks-chips .chip:not([hidden])')).map(c => c.getBoundingClientRect().height);
    const cells = row.querySelectorAll('td');
    return { topFromContent: r.top + window.scrollY - main, h: r.height, scrolls, cols, chips,
      docW: document.documentElement.scrollWidth,
      visible: Array.from(cells).filter(c => c.offsetParent !== null).map(c => c.className),
      rows: document.querySelectorAll('tr.deck-row[data-archetype]').length,
      band: document.querySelectorAll('.cut-cell .band-chip').length };
  });
  // v4: phones gained a Sort by row and a one-line filter rule above the list.
  check('mobile first row top <= 360', info.topFromContent <= 360, Math.round(info.topFromContent));
  // Loop 1 package C: phone rows are 64 px, desktop rows 52 px.
  check('mobile row height 64', Math.round(info.h) === 64, info.h);
  check('mobile grid 1fr 74 60 32', /74px 60px 32px$/.test(info.cols), info.cols);
  check('mobile zero inner scroll areas', info.scrolls.length === 0, info.scrolls.join('|'));
  check('mobile chips 44 px', info.chips.every(h => Math.round(h) === 44), info.chips.join(','));
  check('mobile no horizontal page scroll', info.docW <= 390, info.docW);
  check('mobile visible cells are 4', info.visible.length === 4, info.visible.join('|'));
  check('rows rendered', info.rows >= 10, info.rows);
  // Loop 1 package C: the long tail opens 25 rows at a time, with Hide beside it.
  await m.click('#decks-longtail-btn');
  const more = await m.$$eval('tr.deck-row[data-archetype]', e => e.length);
  check('long tail adds 25 rows', more === info.rows + 25, more);
  check('long tail says how many are left', /^Show 25 more \(\d+ left\)$/.test(await m.$eval('#decks-longtail-btn', e => e.textContent)));
  await m.click('#decks-longtail-hide');
  check('Hide closes the long tail', (await m.$$eval('tr.deck-row[data-archetype]', e => e.length)) === info.rows);
  // expand
  await m.click('tr.deck-row .row-expand');
  const open = await m.evaluate(() => {
    const o = document.querySelector('tr.deck-row-detail:not([hidden])');
    if (!o) return null;
    const t = o.querySelector('.deck-pick--detail');
    const tick = t ? t.getBoundingClientRect().height : 0;
    return { tick, rest: o.getBoundingClientRect().height - (t ? tick + parseFloat(getComputedStyle(t).marginTop) : 0) };
  });
  // v4: the detail also holds Into field and Versions.
  // Loop 3 package Q: below them, the tick that picks a deck for side by side.
  // Loop 4: one more line of 44 px, Copy list and Best 5 lists.
  check('detail row 140 to 156 px above the tick', open !== null && open.rest >= 139.5 && open.rest <= 156, open && open.rest);
  check('the tick is a 44 px target', open !== null && open.tick >= 44, open && open.tick);
  await m.click('tr.deck-row:nth-of-type(3) .row-expand').catch(() => {});
  const openCount = await m.$$eval('.row-expand[aria-expanded="true"]', e => e.length);
  check('one detail open at a time', openCount === 1, openCount);
  // sort by cut index tap
  await m.click('th.col-cut');
  const first = await m.$eval('tr.deck-row .cut-main', e => e.textContent);
  check('tap cut header sorts desc', parseFloat(first) >= 1.0, first);
  // chips
  await m.click('[data-chip="rising"]');
  const risingRows = await m.$$eval('tr.deck-row[data-archetype] .deck-sub .trend-up', e => e.length);
  const allRows = await m.$$eval('tr.deck-row[data-archetype]', e => e.length);
  check('Rising chip filters to up trend', risingRows === allRows, risingRows + '/' + allRows);
  await m.click('[data-chip="under2"]');
  const u2 = await m.$$eval('tr.deck-row[data-archetype] .deck-sub', e => e.map(x => parseFloat(x.textContent)));
  check('Under 2% chip: every row under 2', u2.every(v => v < 2), u2.length + ' rows');
  const shown = await m.evaluate(() => MetaScope.decksList.state.stats.filter(r => r.usage_share < 2 && r.cut_slots >= 3 && r.cut_events >= 2).length);
  const chipName = await m.$eval('[data-chip="under2"]', e => e.offsetParent ? e.textContent.trim() : 'hidden');
  check('the chip keeps its name and its rule', u2.length === shown && /^Under 2% share/.test(chipName), chipName + ', rule gives ' + shown);
  // v4: phone sort covers hidden columns, state sits in the address
  await m.click('[data-chip="all"]');
  await m.selectOption('#decks-sort', 'day2_conversion');
  // The sorted value leads in the middle column, under its own head.
  check('phone Sort by shows the sorted number', await m.$$eval('tr.deck-row .lead-main', e => e.length > 50 && e[0].offsetParent !== null));
  check('phone head names the sorted value', (await m.$eval('#decks-table .th-lead', e => e.textContent)) === 'Day 2');
  check('sort kept in the address', /sort=day2_conversion/.test(m.url()), m.url());
  check('Unknown is never a ranked row', await m.$$eval('tr.deck-row[data-archetype="Unknown"]', e => e.length === 0));
  // Every fold of a deck page open: the page stays as wide as the phone.
  const ph = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  await ph.goto(base + '/decks/Slowking', { waitUntil: 'networkidle' });
  await ph.$$eval('main details', d => d.forEach(e => { e.open = true; }));
  await ph.waitForTimeout(1200);
  const wide = await ph.evaluate(() => Math.max(innerWidth, document.documentElement.scrollWidth));
  check('open folds do not widen the deck page', wide === 390, wide);
  // desktop
  const dsk = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await dsk.goto(base + '/decks', { waitUntil: 'networkidle' });
  await dsk.waitForSelector('tr.deck-row[data-archetype]');
  const heads = await dsk.$$eval('#decks-table thead th', t => t.filter(x => x.offsetParent !== null).map(x => x.childNodes[0].textContent.trim()));
  check('desktop headers', heads.join('|') === 'Deck|Players|Usage %|Win Rate|Vs this field|Cut index|Avg finish|Day 2 %|Consistency', heads.join('|'));
  const rowH = await dsk.$eval('tr.deck-row[data-archetype]', e => e.getBoundingClientRect().height);
  check('desktop row 52 px', Math.round(rowH) === 52, rowH);
  const chipH = await dsk.$eval('#decks-chips .chip', e => e.getBoundingClientRect().height);
  check('desktop chip 32 px', Math.round(chipH) === 32, chipH);
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
