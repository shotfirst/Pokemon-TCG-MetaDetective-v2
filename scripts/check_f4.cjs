/* The last review round: one share and one rate on every page, the way from a cut to its
   players, a name typed on a phone, one deck typed on Matches, the two decks a matrix panel names.
   node scripts/check_f4.cjs [base URL] */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + JSON.stringify(v) + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const errors = [];
  const open = async (w, h, path) => {
    const c = await browser.newContext({ viewport: { width: w, height: h }, isMobile: w < 700, hasTouch: w < 700 }), p = await c.newPage();
    p.on('pageerror', e => errors.push(String(e).slice(0, 140))); p.asked = [];
    p.on('request', r => { if (r.url().includes('/api/event-top')) p.asked.push(r.url()); });
    await p.goto(base + path); return p;
  };

  // Top cut on a wide screen: the decks and the best lists in one answer.
  let p = await open(1440, 900, '/top?division=masters');
  await p.waitForSelector('#et-deck-list .et-deck', { timeout: 60000 }); await p.waitForSelector('#ref-lists [data-copy]', { state: 'attached', timeout: 60000 });
  check('Top cut 1440: one question brings the decks and the lists', p.asked.length === 1, p.asked.length);
  const top = await p.evaluate(() => { const d = MetaScope.eventTop.data; return { t: d.event.id, known: d.known, decks: d.decks.filter(x => x.archetype !== 'Unknown').slice(0, 5).map(x => [x.archetype, x.share]), foot: '' }; });
  await p.click('#et-why'); await p.waitForSelector('#et-why-sheet.is-open'); top.foot = await p.textContent('#et-why-body'); await p.keyboard.press('Escape');
  check('How this is counted says the base of the share', top.foot.includes(top.known.toLocaleString('en') + ' players with a known deck'), top.foot);
  check('rows that open something say so', await p.evaluate(() => [...document.querySelectorAll('.et-deck')].every(b => (b.tagName === 'DETAILS') === !!b.querySelector('.row-chev'))));
  const same = await p.evaluate(async ({ t, decks }) => {
    const d = (await (await fetch('/api/meta?division=masters&merge=family&tournament_ids=' + t)).json()).data, rows = d.shares || d.rows || d;
    const own = decks.map(x => rows.find(r => r.archetype === x[0]));
    return decks.map((x, i) => [x[0], MetaScope.ui.pct(x[1]), MetaScope.ui.pct(own[i].usage_share)]);
  }, top);
  check('a share is the same on Top cut and on the dashboard', same.every(x => x[1] === x[2]), same);
  // The browser rounds as round1() does; app/test_v4_field.py holds the same list.
  const half = await p.evaluate(() => [53.25, 53.75, 0.25, 50.05, 99.95, 53.249999999999993, 51.64].map(v => MetaScope.ui.one(v)).join(' '));
  check('a half goes up in the browser too', half === '53.3 53.8 0.3 50.0 100.0 53.3 51.6', half);
  await p.context().close();

  // The way from the cut to its people.
  p = await open(390, 844, '/top?t=' + top.t + '&division=masters');
  await p.waitForSelector('.et-deck', { timeout: 60000 });
  await p.click('#et-pick'); await p.click('#et-cut [data-cut="32"]'); await p.click('#et-done'); await p.waitForFunction(() => /32/.test(document.getElementById('et-people').textContent));
  check('the button counts the people of the cut', await p.textContent('#et-people') === 'See the 32 players');
  for (const [sel, path] of [['#et-people', '/players'], ['.et-mode [data-people="/players"]', '/players'], ['.et-mode [data-people="/matches"]', '/matches']]) {
    const u = new URL(await p.getAttribute(sel, 'href'), base);
    check(sel + ' carries event and division', u.pathname === path && u.searchParams.get('tournament') === String(top.t) && u.searchParams.get('division') === 'masters', u.search);
  }
  await p.click('#et-people'); await p.waitForSelector('#players-rows details.row-m[data-id]', { timeout: 60000 });
  const st = await p.evaluate(() => MetaScope.players.state.rows.slice(0, 32).map(r => [r.tournament_id, r.final_standing]));
  check('it opens the standings of that event, by place', st.length === 32 && st.every((r, i) => r[0] === top.t && r[1] >= (i ? st[i - 1][1] : 1)), st.slice(0, 4));
  // Another event in the scope must not empty the list.
  await p.goto(base + '/players?t=' + (await p.evaluate(t => MetaScope.players._tournaments.find(x => x.id !== t).id, top.t))); await p.waitForTimeout(1200);
  await p.evaluate(() => { MetaScope.views && 0; });
  await p.goto(base + '/top?division=masters'); await p.waitForSelector('.et-deck', { timeout: 60000 });
  await p.click('#et-pick'); await p.selectOption('#et-event', String(top.t)); await p.click('#et-done'); await p.waitForTimeout(1500);
  await p.click('#et-people'); await p.waitForSelector('#players-rows details.row-m[data-id]', { timeout: 60000 });
  check('also with another event in the scope', (await p.evaluate(() => MetaScope.players.state.rows[0].tournament_id)) === top.t);
  await p.context().close();

  // A name typed on a phone with its keyboard open.
  p = await open(390, 480, '/players?division=masters&t=all');
  await p.waitForSelector('#winners-list a.tile', { timeout: 60000 });
  const name = await p.evaluate(() => document.querySelector('#winners-list a.tile .tile-name').textContent.trim().split(' ').pop());
  await p.click('#players-search'); await p.type('#players-search', name, { delay: 40 });
  await p.waitForSelector('#players-rows details.row-m[data-id]', { timeout: 60000 }); await p.waitForTimeout(900);
  const seen = await p.evaluate(() => { const rows = [...document.querySelectorAll('#players-rows details.row-m[data-id]')].slice(0, 2).map(r => r.getBoundingClientRect()), nav = document.querySelector('.mobile-nav').getBoundingClientRect().top;
    return { ends: rows.map(r => Math.round(r.bottom)), room: Math.round(Math.min(innerHeight, nav)), filters: document.getElementById('people-filters').offsetHeight, y: scrollY }; });
  check('two people stand on the screen, the filters stay shut', seen.ends.length === 2 && seen.ends[1] <= seen.room && !seen.filters, seen);
  await p.click('#people-more'); await p.waitForTimeout(400);
  check('Filters still opens them', await p.isVisible('#filter-country'));
  await p.context().close();

  // One deck typed on Matches: the same answer as that deck picked in the filter.
  for (const w of [390, 1440]) {
    p = await open(w, 844, '/matches?division=masters&q=slowking');
    await p.waitForFunction(() => /win rate/.test((document.querySelector('#matches-pick .ma-match .scene-num') || {}).textContent) && !!document.getElementById('matches-total'), null, { timeout: 60000 });
    // The answer is the lead's scene now: the deck as a link, its rate, and under it won, lost and tied (templates/matches.html, "the record of the deck ... that is picked").
    const said = () => p.evaluate(() => ['.scene-num', '#matches-total'].map(s => document.querySelector('#matches-pick').querySelector(s).innerText.replace(/\s+/g, ' ')).join(' | '));
    const words = await said(), link = await p.getAttribute('#matches-pick a.ma-who-deck', 'href');
    check(w + ': a typed deck has its record and a link to its page', /\d\.\d%.* \| [\d,]+ matches [\d,]+ wins [\d,]+ losses/.test(words) && /^\/decks\/Slowking/.test(link), link);
    await p.goto(base + '/matches?division=masters'); await p.waitForSelector('#matches-list details.ma-row', { timeout: 60000 });
    await p.click('#matches-more'); await p.waitForSelector('#people-filters.is-open');   // Filters is one sheet at both widths
    await p.waitForFunction(() => document.querySelectorAll('#filter-archetype option').length > 1);
    await p.selectOption('#filter-archetype', 'Slowking');
    await p.waitForFunction(() => /win rate/.test((document.querySelector('#matches-pick .ma-match .scene-num') || {}).textContent) && !!document.getElementById('matches-total'), null, { timeout: 60000 }); await p.keyboard.press('Escape'); await p.waitForTimeout(600);
    check(w + ': the same numbers as the deck picked in Filters', await said() === words && await p.isVisible('#matches-total'));
    await p.context().close();
  }

  // The panel of a matrix cell names its two decks and leads to the right one. It copies no list any more:
  // study/checks-to-change.md 2: "the matchup sheet has no Copy list, so line 90 goes with N-67" (Copy list is in the opened row of Decks, check_deck_anywhere).
  p = await open(1440, 900, '/?division=masters');
  await p.waitForSelector('#matchup-matrix button.matrix-cell[aria-label*=" against "]', { timeout: 60000 });
  const cell = await p.evaluate(() => { const b = [...document.querySelectorAll('#matchup-matrix button.matrix-cell[aria-label*=" against "]')].find(x => x.offsetWidth); b.click(); return b.getAttribute('aria-label'); });
  await p.waitForSelector('#pair-sheet.is-open #pair-actions a[href^="/decks/"]', { timeout: 30000 });
  const said = await p.evaluate(() => ({ title: document.querySelector('#pair-sheet .sheet-title').textContent.trim(), copy: document.querySelectorAll('#pair-sheet [data-deck-copy]').length,
    ways: [...document.querySelectorAll('#pair-actions a[href^="/decks/"]')].map(a => [a.querySelector('.item-title').textContent, decodeURIComponent(new URL(a.href).pathname.split('/').pop())]) }));
  const two = cell.split(':')[0].split(' against ');
  check('the matrix panel names the two decks of its cell, and every way out names where it goes', two.every(t => said.title.includes(t)) && said.ways.length === 2 && said.ways.every(([t, to]) => t.startsWith('Open ') && two.includes(t.slice(5))) && !said.copy, { cell, said });
  if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });
  await p.context().close();
  check('no page errors', !errors.length, errors);
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
