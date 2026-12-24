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
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(base + '/players?division=masters', { waitUntil: 'domcontentloaded' });
  // Nothing chosen: one row per event. "All finishes" opens the table.
  await page.waitForSelector('#winners-list .win-row', { timeout: 60000 });
  const events = await page.evaluate(async () => (await (await fetch('/api/winners?division=masters')).json()).data.length);
  const winRows = await page.locator('#winners-list .win-row').count();
  check('players: opens on one winners row per event', winRows === events && await page.locator('#players-standings').isHidden(), winRows + '/' + events);
  await page.click('#winners-all');
  await page.waitForSelector('#players-table tbody tr[data-id]', { timeout: 60000 });
  await page.waitForTimeout(800);
  const rows = await page.locator('#players-table tbody tr[data-id]').count();
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  check('players: 40 rows on first paint', rows === 40, rows);
  check('players: scrollHeight <= 4000 at 390', height <= 4000, height);
  const badLinks = await page.evaluate(() => [...document.querySelectorAll('#players-table tbody tr[data-id]')]
    .filter(tr => { const a = tr.querySelector('a.player-link'); return !a || !a.getAttribute('href').startsWith('/players/'); }).length);
  check('players: every name is a /players/ link', badLinks === 0, badLinks);
  const moreVisible = await page.locator('#players-more').isVisible();
  if (moreVisible) {
    await page.click('#players-more');
    await page.waitForTimeout(300);
    const after = await page.locator('#players-table tbody tr[data-id]').count();
    check('players: #players-more adds exactly 40 rows', after === 80, after);
  } else {
    console.log('NOTE: fewer than 51 players in dev, #players-more hidden');
  }
  // A star: 44 px, kept on this device.
  const star = page.locator('#players-table tbody tr[data-id] .follow-star').first();
  const box = await star.boundingBox();
  check('players: the star is a 44 px target', box.width >= 44 && box.height >= 44, box.width + 'x' + box.height);
  await star.click();
  await page.waitForTimeout(600);
  const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('mdFollow:v1') || '[]').length);
  check('players: a star is kept and listed', kept === 1 && await page.locator('#follow-list .follow-row').count() === 1, kept);
  await page.locator('#follow-list .follow-star').first().click();
  await page.waitForTimeout(400);
  check('players: unfollow empties the list', await page.locator('#players-follow').isHidden());

  const searchPh = await page.getAttribute('#players-search', 'placeholder');
  check('players: search placeholder', searchPh === 'Player name', searchPh);
  const mode = await page.locator('#players-mode .seg-btn').allInnerTexts();
  check('players: Standings, Matches, Top cut', mode.join('|') === 'Standings|Matches|Top cut', mode.join('|'));
  await page.click('#players-mode [data-mode="matches"]');
  // v4: phones get the shared match row (a list), desktop keeps the table.
  const MROWS = '#matches-list .mrow, #matches-table tbody tr:not(.match-group)';
  await page.waitForSelector(MROWS, { timeout: 15000 });
  const mrows = await page.locator(MROWS).count();
  check('players: matches mode renders <= 50 rows', mrows > 0 && mrows <= 50, mrows);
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
  // The deck's own row opens and the whole list stays (loop 1, package G).
  await page.waitForFunction(() => document.querySelectorAll('#compare-tbody tr').length > 3, null, { timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('.compare-m [aria-expanded="true"], #compare-tbody [aria-expanded="true"]'), null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(300);
  check('compare?archetype= applies', await page.evaluate(() => (document.getElementById('compare-search').value === '') &&
    [...document.querySelectorAll('[aria-expanded="true"]')].some(b => /Dragapult/.test((b.closest('tr, li, .cmp-row') || b).textContent))));

  // Decks list tooltip and dashboard link.
  await page.setViewportSize({ width: 1440, height: 900 }); // Consistency column is hidden on phones by design
  await page.goto(base + '/decks?division=masters', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('th.col-cons .info-tip');
  const tip = await page.evaluate(() => { const b = document.querySelector('th.col-cons .info-tip'); const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height), b.dataset.tip]; });
  check('decks: 16 px info icon with tooltip text', tip[0] === 16 && tip[1] === 16 && tip[2].startsWith('A 0 to 100 blend: 40% win rate'), tip.slice(0, 2).join('x'));
  await page.goto(base + '/?division=masters', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('a.insight-open', { timeout: 60000 });
  const open = await page.evaluate(() => [...document.querySelectorAll('a.insight-open')].map(a => a.getAttribute('href')));
  check('dashboard: a.insight-open links to decks', open.length > 0 && open.every(h => h.startsWith('/decks/')), open.length);

  // A record belongs to one deck or one person; for more, the names to pick from and all their matches.
  const names = await page.evaluate(async () => (await (await fetch('/api/players?group=1&division=masters&name=a')).json()).data.map(g => g.name));
  const first = names[0].split(' ')[0], single = names.find(n => names.filter(x => x.toLowerCase().includes(n.toLowerCase())).length === 1);
  await page.goto(base + '/matches?division=masters&q=' + encodeURIComponent(first), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#matches-total .ma-names', { timeout: 60000 });
  check('matches: several people, no record, names to pick', await page.locator('#matches-total .ma-rate').count() === 0 && await page.locator('.ma-names .btn').count() > 1 && await page.locator(MROWS).count() > 0, first);
  await page.goto(base + '/matches?division=masters&q=' + encodeURIComponent(single), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#matches-total', { state: 'visible', timeout: 60000 });
  check('matches: one person has a record', (await page.evaluate(async q => (await (await fetch('/api/players?group=1&division=masters&name=' + encodeURIComponent(q))).json()).data.length, single)) === 1 ? await page.locator('#matches-total .ma-rate').count() === 1 : await page.locator('#matches-total .ma-names').count() === 1, single);

  check('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();
  if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
  console.log('players page checks passed');
})().catch(e => { console.error(e); process.exit(1); });
