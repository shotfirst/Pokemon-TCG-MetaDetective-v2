/* What a reader can trip over: large text, numbers without a base, rows that do not fit their page.
 *   node scripts/check_reading.cjs [base] */
const path = require('node:path');
const base = process.argv[2] || 'http://localhost:5000';
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { ({ chromium } = require(path.join(process.cwd(), 'scripts/node_modules/playwright'))); }
let failures = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  [' + detail + ']' : '')); if (!ok) failures += 1; };

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  // A winner whose list and rounds are in.
  let id = null;
  const found = new Set(JSON.stringify(await (await fetch(base + '/api/winners?division=masters')).json()).match(/"player_id":\d+/g).map(x => x.slice(12)));
  for (const x of found) {
    const d = (await (await fetch(base + '/api/players/' + x)).json()).data;
    if (d && d.decklist.length && d.rounds.length > 11) { id = x; break; }
  }
  const pages = ['/', '/decks', '/decks/Dragapult', '/top', '/compare', '/players', '/players/' + id, '/matches', '/quiz', '/settings', '/changelog'];

  // 130% text on the narrowest phone: nothing sideways, no button on another, no cut word in the tab bar.
  const phone = await browser.newContext({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
  await phone.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { document.documentElement.style.fontSize = '20.8px'; }));
  for (const p of pages) {
    const page = await phone.newPage();
    await page.goto(base + p, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const r = await page.evaluate(() => {
      const box = e => e.getBoundingClientRect(), W = document.documentElement.clientWidth;
      const over = (a, b) => Math.min(box(a).right, box(b).right) - Math.max(box(a).left, box(b).left) > 3 && Math.min(box(a).bottom, box(b).bottom) - Math.max(box(a).top, box(b).top) > 3;
      const pairs = [['.decks-head h1', '.decks-head .seg-toggle'], ['#decks-chips', '#decks-help'], ['.decks-find', '.decks-sort-wrap'], ['#matchup-signals .eyebrow', '.grain-toggle'], ['.brand-link', '.topbar-find']]
        .filter(([a, b]) => { const x = document.querySelector(a), y = document.querySelector(b); return x && y && x.offsetParent && y.offsetParent && over(x, y); });
      const nav = [...document.querySelectorAll('.mobile-nav-item span')].filter(e => box(e).left < 0 || box(e).right > W).length;
      return { wide: document.documentElement.scrollWidth - W, pairs: pairs.map(x => x.join(' on ')).join(', '), nav };
    });
    check('130% text at 360: ' + p, r.wide <= 0 && !r.pairs && !r.nav, JSON.stringify(r));
    await page.close();
  }

  const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desk.newPage();
  await page.goto(base + '/players/' + id, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#rounds-list details.row-m', { timeout: 60000 });
  await page.waitForFunction(() => { const k = document.getElementById('rounds-key'); return !k.hidden && k.textContent.trim(); }, null, { timeout: 60000 });
  await page.waitForFunction(() => !document.getElementById('list-line').hidden, null, { timeout: 60000 }).catch(() => {});
  await page.waitForFunction(() => document.querySelectorAll('#run-strip [data-round]').length > 0, null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  // study/checks-to-change.md on this script: "player rows 44 to 52, cards end level" -> "Row M 72, no level ends".
  const one = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#rounds-list details.row-m')], high = rows.map(e => e.querySelector('summary').getBoundingClientRect().height);
    const fact = (r, k) => { const d = [...r.querySelectorAll('.row-facts > div')].find(x => x.querySelector('dt').textContent === k); return d ? d.querySelector('dd').textContent : ''; };
    // Both ways: a round marked must have gone the other way, and a round that went the other way must be marked.
    const bad = rows.filter(r => { const res = r.querySelector('.item-media').textContent.trim(), u = fact(r, 'Usual win rate'), n = /% in /.test(u) ? parseFloat(u) : null, odd = n !== null && (/^Win/.test(res) ? n <= 47 : /^Loss/.test(res) && n >= 53);
      return (fact(r, 'Against the odds') === 'Yes') !== odd; });
    return { of: document.getElementById('player-answer-text').textContent, low: Math.min(...high), high: Math.max(...high), marked: rows.filter(r => fact(r, 'Against the odds') === 'Yes').length,
      rates: rows.filter(r => /% in /.test(fact(r, 'Usual win rate'))).length, key: document.getElementById('rounds-key').textContent, bad: bad.map(r => r.innerText.replace(/\s+/g, ' ').slice(0, 80)),
      core: document.getElementById('list-line').hidden ? '' : document.getElementById('list-h').textContent + '. ' + document.getElementById('list-line').textContent };
  });
  check('player: the place says out of how many', /^of [\d,]+ (with .+|players)$/.test(one.of), one.of);
  check('player: rows are Row M, 72 px', one.low >= 71.5 && one.high <= 73, one.low + ' to ' + one.high);
  check('player: Against the odds only where the result went the other way', !one.bad.length && one.rates > 0, one.rates + ' rates, ' + one.marked + ' marked ' + one.bad.join(' | '));
  check('player: the line over the rounds counts them', one.key === (one.marked === 1 ? '1 result went against the usual odds' : one.marked ? one.marked + ' results went against the usual odds' : 'No surprise results'), one.key);
  check('player: the core line says what the list has', /^Has (all \d+ cards most lists|\d+ of \d+ cards most) share\. (\d+ of its own\. )?Compared with .+\.$/.test(one.core), one.core);
  const last = await page.evaluate(() => { const c = [...document.querySelectorAll('#run-strip [data-round]')].pop(); c.click(); return c.dataset.round; });
  await page.waitForTimeout(900);
  check('player: a press on a round opens its row in view', await page.evaluate(n => { const d = document.querySelector('#rounds-list details[data-round="' + n + '"]'), r = d && d.querySelector('summary').getBoundingClientRect(); return !!r && d.open && r.top > 0 && r.bottom < innerHeight; }, last), 'round ' + last);

  // A deck with players and no finished game: a dash, and last by win rate.
  await page.route(/\/api\/decks\?/, async route => {
    const res = await route.fetch(), body = await res.json();
    const r = body.data.filter(x => !/^unknown$/i.test(x.archetype)).pop();
    Object.assign(r, { games: 0, wins: 0, losses: 0, ties: 0, win_rate: 0, cut_index: 0, cut_slots: 0 });
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(base + '/decks?division=masters', { waitUntil: 'domcontentloaded' });
  const ROW = '#decks-table details.deck-row';
  await page.waitForSelector(ROW + ' .row-num', { timeout: 60000 });
  await page.selectOption('#decks-sort', 'win_rate');
  await page.waitForFunction(() => /sort=win_rate/.test(location.search));
  await page.click('#decks-longtail-all');
  await page.waitForFunction(() => { const s = MetaScope.decksList.state.stats.filter(r => r.archetype !== 'Unknown'); return document.querySelectorAll('#decks-table details.deck-row').length === s.length; }, null, { timeout: 15000 });
  await page.waitForTimeout(600);
  const none = await page.evaluate(ROW => { const rows = [...document.querySelectorAll(ROW)].filter(r => r.offsetParent && r.dataset.archetype !== 'Unknown'), dash = r => [...r.querySelectorAll('summary .row-num')].some(x => x.textContent.trim().startsWith('\u2014')), at = rows.findIndex(dash);
    return { at, n: rows.length, name: at < 0 ? '' : rows[at].dataset.archetype, text: at < 0 ? '' : rows[at].querySelector('summary').innerText.replace(/\s+/g, ' ') }; }, ROW);
  // Its win rate is a dash; the only percent in the row is the share of players.
  check('decks: no games is a dash and stands last', none.at === none.n - 1 && (none.text.match(/%/g) || []).length <= 1 && !/cut/i.test(none.text), JSON.stringify(none));

  // The map eases open, also at the foot of the window.
  const steps = await page.evaluate(async () => {
    const d = document.querySelector('#decks-map'), h = () => Math.round(d.getBoundingClientRect().height);
    d.scrollIntoView({ block: 'end' }); await new Promise(r => setTimeout(r, 300));
    const seen = new Set([h()]); d.querySelector('summary').click(); seen.add(h());
    for (const t0 = performance.now(); performance.now() - t0 < 700;) { await new Promise(r => requestAnimationFrame(r)); seen.add(h()); }
    return [...seen];
  });
  check('decks: the map grows open', steps.length >= 4 && steps[1] - steps[0] < 60, steps.join(' '));

  await page.goto(base + '/compare', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#compare-m-body .cmp-tile .cmp-b i', { timeout: 60000 });
  await page.waitForSelector('#compare-cols3 .cmp-col:not(.cmp-col--skel)', { timeout: 60000 });
  await page.waitForTimeout(900);
  // R2 (study/COMPARE-VALUE.md, compare.html): "a sentence with a plain factor; the three divisions side by side as equals; tiles with three thick labelled bars".
  // So the sentence stands right over the divisions it speaks of, and no bar runs the width of the page.
  const cmp = await page.evaluate(() => { const box = e => e.getBoundingClientRect(), cols = [...document.querySelectorAll('#compare-cols3 .cmp-col')].map(box), s = box(document.getElementById('compare-sentence'));
    return { bars: Math.round(Math.max(...[...document.querySelectorAll('#compare-m-body .cmp-b-in')].map(e => box(e).width))), cols: cols.length, level: Math.max(...cols.map(c => c.top)) - Math.min(...cols.map(c => c.top)) < 2, over: Math.round(Math.min(...cols.map(c => c.top)) - s.bottom) }; });
  check('compare: the sentence stands over the three divisions, bars of 760 px at most', cmp.bars > 0 && cmp.bars <= 760 && cmp.cols === 3 && cmp.level && cmp.over >= 0 && cmp.over <= 96, JSON.stringify(cmp));
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
