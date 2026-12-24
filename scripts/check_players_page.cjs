/* Phase 3 checks (handoff 9.3). Needs Playwright + Chromium.
 *   CHROMIUM_PATH=... LD_LIBRARY_PATH=... node scripts/check_players_page.cjs [base] */
const path = require('node:path');
const base = process.argv[2] || 'http://localhost:5000';
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) {
  ({ chromium } = require(path.join(process.cwd(), 'scripts/node_modules/playwright')));
}
let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  [' + detail + ']' : ''));
  if (!ok) failures += 1;
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(base + '/players?division=masters', { waitUntil: 'domcontentloaded' });
  // Nothing chosen: both on one page. A tile per event's winner, then the standings.
  await page.waitForSelector('#winners-list a.tile', { timeout: 60000 });
  const ROWS = '#players-rows > li > details.row-m';
  await page.waitForSelector(ROWS, { timeout: 60000 });
  await page.waitForTimeout(800);
  const events = await page.evaluate(async () => (await (await fetch('/api/winners?division=masters')).json()).data);
  const won = events.filter(e => e.top && e.top.length).length;
  if (await page.locator('#winners-earlier').count()) { await page.click('#winners-earlier'); await page.waitForTimeout(600); }
  const tiles = await page.locator('#winners-list a.tile[href^="/players/"]').count();
  check('players: one winner tile per event with a winner', tiles === won, tiles + '/' + won);
  check('players: an event without places is named', won === events.length || await page.locator('#winners-none').isVisible(), (events.length - won) + ' without');
  const order = await page.evaluate(() => [document.getElementById('players-winners'), document.getElementById('people-list')].map(e => e.checkVisibility() ? Math.round(e.getBoundingClientRect().top) : null));
  check('players: winners first, standings on the same page', order[0] !== null && order[1] !== null && order[0] < order[1], order.join());
  const count = () => page.locator(ROWS).count();
  check('players: 10 rows on first paint', await count() === 10, await count());
  await page.click('#players-more'); await page.waitForTimeout(600);
  check('players: Show 25 more adds exactly 25 rows', await count() === 35, await count());
  check('players: Show all is offered', await page.locator('#players-all').isVisible());
  // The name and the star stand in the opened row: Open player, and Follow as a tool. Its size by study/COMPONENT-LOGIC.md 2b
  // ("Four ranks", wins over sections 1 and 2): "Tool ... .act-tile in .act-tiles ... 40 desktop, 44 touch". On the player's own page it is a lead act: 48.
  const top = page.locator(ROWS).first();
  const id = await top.getAttribute('data-id');
  await top.locator('summary').click(); await page.waitForTimeout(500);
  const href = await top.locator('a.player-link').getAttribute('href').catch(() => '');
  check('players: the opened row has Open player', href === '/players/' + id, href);
  const star = top.locator('[data-follow]');
  const box = await star.boundingBox();
  check('players: the star in the opened row is a 44 px target', !!box && box.width >= 44 && box.height >= 44, box && Math.round(box.width) + 'x' + Math.round(box.height));
  await star.click();
  await page.waitForTimeout(600);
  const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('mdFollow:v1') || '[]').length);
  check('players: a star is kept and listed', kept === 1 && await page.locator('#follow-list > *').count() === 1, kept);
  await star.click();
  await page.waitForTimeout(600);
  check('players: unfollow empties the list', await page.locator('#players-follow').isHidden());
  await page.goto(base + '/players/' + id, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-follow]', { timeout: 60000 }); await page.waitForTimeout(800);
  const own = await page.locator('[data-follow]').first().boundingBox();
  check('player page: the star is a 48 px target', !!own && own.width >= 48 && own.height >= 48, own && Math.round(own.width) + 'x' + Math.round(own.height));
  await page.goto(base + '/players?division=masters', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(ROWS, { timeout: 60000 }); await page.waitForTimeout(500);

  const searchPh = await page.getAttribute('#players-search', 'placeholder');
  check('players: search placeholder', searchPh === 'Player name', searchPh);
  const mode = await page.locator('#players-mode .tab').allInnerTexts();
  check('players: Standings, Matches, Top cut', mode.map(x => x.trim()).join('|') === 'Standings|Matches|Top cut', mode.join('|'));
  await page.click('#players-mode [data-mode="matches"]');
  const MROWS = '#matches-list details.ma-row';
  await page.waitForSelector(MROWS, { timeout: 30000 });
  await page.waitForTimeout(500);
  const mrows = await page.locator(MROWS).count();
  check('players: matches mode opens on 10 versus rows', mrows === 10, mrows);
  await page.click('#players-more'); await page.waitForTimeout(1500);
  check('players: Show 25 more adds 25 matches', await page.locator(MROWS).count() === mrows + 25, await page.locator(MROWS).count());
  check('players: standings hidden in matches mode', await page.locator('#players-standings').isHidden());

  // Mobile nav.
  const nav = await page.evaluate(() => [...document.querySelectorAll('nav.mobile-nav a.mobile-nav-item')]
    .map(a => ({ t: a.textContent.trim(), h: Math.round(a.getBoundingClientRect().height) })));
  check('nav: five items in order', nav.map(n => n.t).join(',') === 'Dashboard,Decks,Players,Compare,Quiz', nav.map(n => n.t).join(','));
  check('nav: each >= 56 px', nav.every(n => n.h >= 56), nav.map(n => n.h).join(','));

  // Params on load.
  await page.goto(base + '/players?division=masters&archetype=Dragapult', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('filter-archetype').value === 'Dragapult', null, { timeout: 30000 });
  check('players?archetype= applies', true);
  const tid = await page.evaluate(async () => {
    const r = await fetch('/api/settings/tournaments'); const j = await r.json();
    const list = j.data || j; const t = list.find(x => x.scrape_status === 'ok'); return t ? String(t.id) : '';
  });
  await page.goto(base + '/players?division=masters&tournament=' + tid, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(id => document.getElementById('filter-tournament').value === id, tid, { timeout: 30000 });
  check('players?tournament= applies', true, tid);
  await page.goto(base + '/matches?division=masters&archetype=Dragapult', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('filter-archetype').value === 'Dragapult', null, { timeout: 30000 });
  check('matches?archetype= applies', true);
  await page.goto(base + '/compare?archetype=Dragapult', { waitUntil: 'domcontentloaded' });
  // The deck's own panel opens and the whole list stays (loop 1, package G; R2: a tile per deck, the panel is a sheet).
  await page.waitForSelector('#compare-deck-sheet.is-open .cmp-sheet-div', { timeout: 30000 }).catch(() => {});
  await page.waitForFunction(() => document.querySelectorAll('#compare-m-body .cmp-tile').length > 3, null, { timeout: 30000 });
  check('compare?archetype= applies', await page.evaluate(() => document.getElementById('compare-search').value === '' &&
    !document.getElementById('compare-deck-sheet').hidden && /Dragapult/.test(document.getElementById('compare-deck-title').textContent)));

  // About this number (the consistency blend): a 44 px target and a sheet with the words. study/COMPONENT-LOGIC.md 2b, rule 2:
  // "Info: .btn-icon[data-does=why] is a 32 ghost with a 44 hit area". So the area that answers the finger is measured, not the drawing.
  await page.goto(base + '/decks?division=masters', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#decks-help', { timeout: 30000 }); await page.waitForTimeout(800);
  const tip = await page.evaluate(() => { const el = document.getElementById('decks-help'), r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const run = (dx, dy) => { let n = 0; while (n < 60) { const at = document.elementFromPoint(x + dx * n, y + dy * n); if (!at || at.closest('#decks-help') !== el) break; n++; } return n; };
    return { width: run(1, 0) + run(-1, 0) - 1, height: run(0, 1) + run(0, -1) - 1 }; });
  await page.click('#decks-help'); await page.waitForTimeout(500);
  const said = await page.locator('[role="dialog"]:visible').first().innerText().catch(() => '');
  check('decks: About this number is a 44 px target with the text of the blend', tip.width >= 44 && tip.height >= 44 && said.includes('A 0 to 100 blend: 40% win rate'), Math.round(tip.width) + 'x' + Math.round(tip.height));
  await page.goto(base + '/?division=masters', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('a.insight-open', { timeout: 60000 });
  const open = await page.evaluate(() => [...document.querySelectorAll('a.insight-open')].map(a => a.getAttribute('href')));
  check('dashboard: a.insight-open links to decks', open.length > 0 && open.every(h => h.startsWith('/decks/')), open.length);

  // A record belongs to one deck or one person; for more, the names to pick from and all their matches.
  const names = await page.evaluate(async () => (await (await fetch('/api/players?group=1&division=masters&name=a')).json()).data.map(g => g.name));
  const first = names[0].split(' ')[0];
  const people = q => page.evaluate(async q => (await (await fetch('/api/players?group=1&division=masters&name=' + encodeURIComponent(q))).json()).data.length, q);
  let single = null;
  for (const n of [...new Set(names)].slice(0, 80)) if (await people(n) === 1) { single = n; break; }
  await page.goto(base + '/matches?division=masters&q=' + encodeURIComponent(first), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#matches-names .item', { timeout: 60000 }); await page.waitForSelector(MROWS, { timeout: 60000 });
  check('matches: several people, no record, names to pick', await page.locator('.ma-rate:visible').count() === 0 && await page.locator('#matches-names .item').count() > 1 && await page.locator(MROWS).count() > 0, first);
  check('matches: a name of one person is there to try', !!single, single);
  if (single) {
    await page.goto(base + '/matches?division=masters&q=' + encodeURIComponent(single), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#matches-pick .ma-rate', { timeout: 60000 }).catch(() => {});
    check('matches: one person has a record', await page.locator('.ma-rate:visible').count() === 1 && await page.locator('#matches-total').isVisible() && await page.locator('#matches-names').isHidden(), single);
  }

  check('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();
  if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
  console.log('players page checks passed');
})().catch(e => { console.error(e); process.exit(1); });
