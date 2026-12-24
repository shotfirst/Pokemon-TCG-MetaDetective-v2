/* Release 2 package C: Decks list on mobile and desktop. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + v + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  // A phone: a finger, so the bar's controls are at their touch size.
  const m = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  await m.goto(base + '/decks', { waitUntil: 'networkidle' });
  const ROW = 'details.deck-row[data-archetype]';
  await m.waitForSelector(ROW);
  await m.waitForTimeout(500);
  const info = await m.evaluate(ROW => {
    const main = document.querySelector('main').getBoundingClientRect().top + window.scrollY;
    const row = document.querySelector(ROW), sum = row.querySelector('summary');
    const r = sum.getBoundingClientRect();
    const scrolls = Array.from(document.querySelectorAll('main *')).filter(e => {
      const cs = getComputedStyle(e);
      return /(auto|scroll)/.test(cs.overflowY + cs.overflowX) && (e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1);
    }).map(e => e.className || e.tagName);
    const art = sum.querySelector('.item-media').getBoundingClientRect();
    const tools = ['decks-sort', 'decks-filters'].map(id => { const e = document.getElementById(id); return e && e.offsetParent ? e.getBoundingClientRect().height : 0; });
    return { topFromContent: r.top + window.scrollY - main, h: r.height, art: [Math.round(art.width), Math.round(art.height)], scrolls, tools,
      tags: [...document.querySelectorAll('[data-decks-chips] .tag')].filter(c => c.offsetParent).length,
      docW: document.documentElement.scrollWidth,
      parts: ['.item-title', '.bar', '.row-num'].map(q => [...sum.querySelectorAll(q)].filter(x => x.offsetParent).length),
      rows: document.querySelectorAll(ROW).length };
  }, ROW);
  // Wave 2: the field strip stands above the list; rows are Row L (96, art 96 by 72, name, bar, one number).
  check('mobile first row starts by 450', info.topFromContent <= 450, Math.round(info.topFromContent));
  check('mobile row height 96', Math.round(info.h) === 96, info.h);
  check('mobile row art 96 by 72', info.art[0] === 96 && info.art[1] === 72, info.art.join(' by '));
  check('mobile zero inner scroll areas', info.scrolls.length === 0, info.scrolls.join('|'));
  check('mobile two controls, sort and Filters, 44 px or more', info.tools.every(h => h >= 43.5) && info.tags === 0, info.tools.join(',') + ', tags ' + info.tags);
  check('mobile no horizontal page scroll', info.docW <= 390, info.docW);
  check('mobile a row holds name, bar and one number', info.parts.join('|') === '1|1|1', info.parts.join('|'));
  check('rows at rest are 10', info.rows === 10, info.rows);
  // Ten rows, then 25 more at a time, or all, then Show fewer.
  await m.click('#decks-longtail-btn');
  const more = await m.$$eval(ROW, e => e.length);
  check('long tail adds 25 rows', more === info.rows + 25, more);
  check('long tail button keeps its words', /^Show 25 more$/.test((await m.$eval('#decks-longtail-btn', e => e.textContent)).trim()));
  await m.click('#decks-longtail-all');
  const ranked = await m.evaluate(() => MetaScope.decksList.state.stats.filter(r => r.archetype !== 'Unknown').length);
  const opened = await m.$$eval(ROW, e => e.length);
  check('one press opens the whole list', opened === ranked && /tail=all/.test(m.url()), opened + ' of ' + ranked);
  await m.click('#decks-longtail-hide');
  check('Show fewer closes the long tail', (await m.$$eval(ROW, e => e.length)) === info.rows);
  // expand: the opened row has its facts and four tiles two by two
  await m.click(ROW + ' > summary');
  await m.waitForTimeout(400);
  const open = await m.evaluate(() => {
    const o = document.querySelector('details.deck-row[open] .row-more');
    if (!o) return null;
    const tiles = [...o.querySelectorAll('.act-tile')].filter(t => t.offsetParent).map(t => { const r = t.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.height), t.textContent.trim()]; });
    const all = [...o.querySelectorAll('.row-facts > div')], rest = all.filter(x => x.closest('details') !== o.closest('details.deck-row'));
    return { facts: all.length - rest.length, rest: rest.length, shut: !!rest.length && !rest[0].closest('details').open, tiles };
  });
  // study/5-type-space.md, do 8: "move everything past the first 4 facts into a tray or an accordion with a plain label"; main.js: "Four at rest; the rest stands in one fold" (a pinned deck adds a fifth).
  check('opened row holds four facts, the others in one fold', open !== null && open.facts === 4 && open.rest >= 2 && open.shut, open && open.facts + ' and ' + open.rest);
  check('opened row: four tiles, two by two', open !== null && open.tiles.length === 4 && new Set(open.tiles.map(t => t[0])).size === 2 && new Set(open.tiles.map(t => t[1])).size === 2, open && JSON.stringify(open.tiles));
  // study/COMPONENT-LOGIC.md 2b: "Tool ... .act-tile in .act-tiles ... 40 desktop, 44 touch"; "are tools now, not raised tiles of 72".
  check('Compare is a tool of 44, like the other three', open !== null && open.tiles.some(t => t[3] === 'Compare') && open.tiles.every(t => t[2] >= 44), open && JSON.stringify(open.tiles.map(t => t[2])));
  await m.click(ROW + ':not([open]) > summary >> nth=1').catch(() => {});
  const openCount = await m.$$eval('details.deck-row[open]', e => e.length);
  check('one detail open at a time', openCount === 1, openCount);
  // sort through the sort chip
  const num = () => m.$$eval('details.deck-row .row-num', e => e.map(x => parseFloat(x.textContent)).filter(n => !Number.isNaN(n)));
  await m.selectOption('#decks-sort', 'cut_index'); await m.waitForTimeout(500);
  const cut = await num();
  check('Top 32 for its size sorts desc', cut.length > 1 && cut[0] >= 1.0 && cut[0] >= cut[1], cut.slice(0, 3).join(','));
  await m.selectOption('#decks-sort', 'usage_share'); await m.waitForTimeout(400);
  // filters in the sheet
  const filter = async key => { await m.click('#decks-filters'); await m.waitForSelector('#decks-filter-sheet.is-open'); await m.click('#decks-filter-sheet [data-chip="' + key + '"]'); await m.waitForTimeout(600);
    if (await m.$('#decks-filter-sheet.is-open')) { await m.keyboard.press('Escape'); await m.waitForTimeout(400); } };
  await filter('rising');
  const rising = await m.$$eval(ROW, e => e.map(x => x.dataset.archetype));
  const upOnly = await m.evaluate(names => names.filter(n => { const r = MetaScope.decksList.pickRow(n); return !(r && r.trend && r.trend.direction === 'up'); }), rising);
  check('Rising filters to up trend', rising.length > 0 && upOnly.length === 0, upOnly.join('|'));
  check('the filter stays in the address', /chip=rising/.test(m.url()), m.url());
  await filter('under2');
  const u2 = await m.evaluate(ROW => [...document.querySelectorAll(ROW)].map(x => MetaScope.decksList.pickRow(x.dataset.archetype).usage_share), ROW);
  check('Small, but in the top 32: every row under 2', u2.every(v => v < 2), u2.length + ' rows');
  const rule = await m.evaluate(() => MetaScope.decksList.state.stats.filter(r => r.usage_share < 2 && r.cut_slots >= 3 && r.cut_events >= 2).length);
  check('the filter keeps its name and its rule', u2.length === Math.min(rule, 10) || u2.length === rule, u2.length + ' shown, rule gives ' + rule);
  await filter('all');
  await m.selectOption('#decks-sort', 'day2_conversion'); await m.waitForTimeout(500);
  check('the row shows the sorted number', (await num()).length >= 5);
  check('the sort chip names the sorted value', /Day 2/.test(await m.$eval('#decks-sort', e => e.options[e.selectedIndex].textContent)));
  check('sort kept in the address', /sort=day2_conversion/.test(m.url()), m.url());
  check('Unknown is never a ranked row', await m.$$eval('details.deck-row[data-archetype="Unknown"]', e => e.length === 0));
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
  await dsk.waitForSelector('details.deck-row[data-archetype]'); await dsk.waitForTimeout(800);
  // Desktop: Row L with two numbers in 8 columns, the picked deck in 4.
  const d = await dsk.evaluate(() => {
    const row = document.querySelector('details.deck-row > summary'), list = document.querySelector('.p3-list'), rail = document.getElementById('decks-rail'), grid = document.querySelector('.p3-grid');
    const chips = [...document.querySelectorAll('[data-decks-chips] [data-chip]')].filter(x => x.offsetParent).map(x => x.getBoundingClientRect().height); // the filter's items stand in one button group: "Button group items (.seg-item, .seg-btn): 40 desktop, 44 touch, in every bar" (COMPONENT-LOGIC 2b, 4)
    return { nums: [...row.querySelectorAll('.row-num')].filter(x => x.offsetParent).length, share: list.getBoundingClientRect().width / grid.getBoundingClientRect().width,
      rail: rail && rail.offsetParent ? rail.getBoundingClientRect().width / grid.getBoundingClientRect().width : 0, chips };
  });
  check('desktop row holds two numbers', d.nums === 2, d.nums);
  check('desktop list in 8 columns, picked deck in 4', d.share > 0.6 && d.share < 0.7 && d.rail > 0.28 && d.rail < 0.36, d.share.toFixed(2) + ' and ' + d.rail.toFixed(2));
  check('desktop filter items 40 px', d.chips.length >= 4 && d.chips.every(h => Math.round(h) === 40), d.chips.join());
  // The bar for two decks comes with the first Compare and says what is missing.
  const bar = () => dsk.evaluate(() => { const b = document.getElementById('pick-bar'); return [!b.hidden && !!b.offsetParent || getComputedStyle(b).display !== 'none', document.getElementById('pick-names').textContent, document.getElementById('pick-go').disabled].join('|'); });
  const tick = async n => { await dsk.locator('details.deck-row > summary').nth(n).click(); await dsk.locator('#decks-rail .deck-pick').click(); };
  await tick(0); await dsk.waitForTimeout(400);
  const one = await bar(); check('one Compare: the bar asks for one more', /^true\|.+\. Pick one more to compare\|true$/.test(one), one);
  await tick(1); await dsk.waitForTimeout(400);
  const both = await bar(); check('two: the same bar, ready', /^true\|.+ and .+\|false$/.test(both), both);
  await tick(1); await tick(0); await dsk.waitForTimeout(500);
  check('none picked: no bar', /^false/.test(await bar()), await bar());
  // Small grey counts can be read: 4.5 to 1 or more.
  await dsk.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && a.effect.getTiming().iterations === 1), null, { timeout: 8000 }).catch(() => {}); // a colour read during a fade is not the colour
  const ratio = await dsk.evaluate(() => {
    const x = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
    const rgba = v => { x.clearRect(0, 0, 1, 1); x.fillStyle = v; x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; }; // any colour space: the page writes oklch and color-mix too
    const over = (t, u) => [0, 1, 2].map(i => t[i] * t[3] + u[i] * (1 - t[3])), l = c => { const v = c.map(n => { n /= 255; return n <= .03928 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4; }); return .2126 * v[0] + .7152 * v[1] + .0722 * v[2]; };
    const bg = e => { const up = []; for (; e; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor); if (c[3]) up.push(c); if (c[3] === 1) break; } return up.reduceRight((u, t) => over(t, u), [255, 255, 255]); };
    const all = [...document.querySelectorAll('.p3-list .item-desc, .p3-list .t-label, #decks-rail dt, .p3-cols span')].filter(e => e.offsetParent && e.textContent.trim() && !e.closest('.scene, .tile.lit'));
    const got = all.map(e => { const g = bg(e), a = l(over(rgba(getComputedStyle(e).color), g)) + .05, b = l(g) + .05; return [Math.max(a, b) / Math.min(a, b), e.className + ' ' + e.textContent.trim().slice(0, 30)]; }).sort((a, b) => a[0] - b[0]);
    return { n: got.length, worst: got[0] ? got[0][0] : 0, who: got[0] ? got[0][1] : '' }; });
  check('grey counts and labels have contrast', ratio.n > 0 && ratio.worst >= 4.5, ratio.worst.toFixed(2) + ' of ' + ratio.n + ', ' + ratio.who);
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
