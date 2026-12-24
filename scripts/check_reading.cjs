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
  await page.waitForSelector('#rounds-table .r-res', { timeout: 60000 });
  await page.waitForFunction(() => document.querySelector('#rounds-key').textContent.trim() || document.querySelector('.no-usual'), null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  const one = await page.evaluate(() => {
    const end = s => Math.round(document.querySelector(s).getBoundingClientRect().bottom), rows = [...document.querySelectorAll('#rounds-table tbody tr')].map(e => e.getBoundingClientRect().height);
    const bad = [...document.querySelectorAll('.u-upset')].filter(b => { const tr = b.closest('tr'), n = parseFloat(b.parentNode.textContent); return !(tr.classList.contains('res-win') ? n <= 47 : tr.classList.contains('res-loss') && n >= 53); }).length;
    const core = document.querySelector('#core-card'), left = core.offsetHeight ? '#core-card' : '#rounds-card';
    return { of: document.querySelector('.pl-of').textContent, low: Math.min(...rows), high: Math.max(...rows), gap: Math.abs(end(left) - end('#decklist-card')), bad, core: (document.querySelector('.pl-core-n') || {}).textContent };
  });
  check('player: the place says out of how many', /^of [\d,]+$/.test(one.of), one.of);
  check('player: rows 44 to 52 px, cards end level', one.low >= 43.5 && one.high <= 53 && one.gap <= 1, JSON.stringify(one));
  check('player: Upset only where the result went the other way', one.bad === 0, one.bad);
  check('player: the core line says what the list has', !one.core || /^Has (all|\d+ of) \d+ core cards and (none|\d+) of its own$/.test(one.core), one.core);
  await page.evaluate(() => [...document.querySelectorAll('.run-cell')].pop().click());
  await page.waitForTimeout(500);
  check('player: a press on a round lights its row in view', await page.evaluate(() => { const tr = document.querySelector('#rounds-table tr.m-tint'), r = tr && tr.getBoundingClientRect(); return !!r && r.top > 0 && r.bottom < innerHeight; }));

  // A deck with players and no finished game: a dash, and last by win rate.
  await page.route(/\/api\/decks\?/, async route => {
    const res = await route.fetch(), body = await res.json();
    const r = body.data.filter(x => !/^unknown$/i.test(x.archetype)).pop();
    Object.assign(r, { games: 0, wins: 0, losses: 0, ties: 0, win_rate: 0, cut_index: 0, cut_slots: 0 });
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(base + '/decks?division=masters', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#decks-table tr.deck-row .wr-main', { timeout: 60000 });
  await page.click('#decks-table th.col-wr');
  const more = page.locator('#decks-longtail-btn');
  for (let i = 0; i < 6 && await more.isVisible(); i++) await more.click();
  await page.waitForTimeout(600);
  const none = await page.evaluate(() => { const rows = [...document.querySelectorAll('#decks-table tr.deck-row')].filter(r => r.offsetParent), at = rows.findIndex(r => r.querySelector('.wr-main').textContent === '\u2014'); return { at, n: rows.length, text: at < 0 ? '' : rows[at].querySelector('.wr-cell').textContent + '|' + rows[at].querySelector('.cut-cell').textContent }; });
  check('decks: no games is a dash and stands last', none.at === none.n - 1 && !/%|cut/.test(none.text), JSON.stringify(none));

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
  await page.waitForSelector('.cmp-gaprow', { timeout: 60000 });
  await page.waitForTimeout(600);
  const cmp = await page.evaluate(() => { const b = document.querySelector('.cmp-gaprow').getBoundingClientRect(), s = document.querySelector('.cmp-sentence').getBoundingClientRect(); return { bars: Math.round(b.width), beside: s.right <= b.left && s.bottom > b.top }; });
  check('compare: the sentence stands beside bars of 760 px at most', cmp.bars <= 760 && cmp.beside, JSON.stringify(cmp));
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
