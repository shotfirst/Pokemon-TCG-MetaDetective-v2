/* Back and Forward inside one page: a tap that shows other things is one step.
   node scripts/check_back.cjs http://localhost:5001
   Six journeys on a phone, three on a wide screen. Back brings the view before it,
   at its place, without asking the server again; typing, sorting, folds and the
   scope make no step; Back on the first page leaves the app. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + JSON.stringify(v) + ']' : '')); if (!ok) failures++; };

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const open = async (width, start) => {
    const phone = width < 700;
    const ctx = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone });
    const p = await ctx.newPage(); p.asked = []; p.errors = [];
    p.on('request', r => { if (/\/api\/(players|winners|matches|decks|event-top)(\?|$)/.test(r.url())) p.asked.push(r.url().split('/api/')[1]); });
    p.on('pageerror', e => p.errors.push(String(e).slice(0, 140)));
    await p.goto('about:blank');
    await p.goto(base + start);
    return p;
  };
  const calm = async p => { await p.waitForFunction(() => window.MetaScope && MetaScope.loads && !MetaScope.views.back && MetaScope.views._goal == null
    && ![...document.querySelectorAll('.skel-row, .is-stale')].some(e => e.offsetParent), null, { timeout: 60000 }); await p.waitForTimeout(350); };
  const steps = p => p.evaluate(() => history.length);
  const y = p => p.evaluate(() => Math.round(scrollY));
  const to = async (p, top) => { await p.evaluate(t => window.scrollTo(0, t), top); await p.waitForTimeout(80); return y(p); };
  const press = (p, sel) => p.locator(sel).first().evaluate(e => e.click()); // no scroll of its own: the place is what is tested
  const near = (a, b) => Math.abs(a - b) <= 2;
  // One press, and what the page then shows. `quiet`: the server was not asked.
  const move = async (p, dir) => { p.asked.length = 0; await p[dir](); await calm(p); return p.asked.slice(); };
  // Winners and standings are one page now, and Matches is a page of its own (study/checks-to-change.md 2: "winners and standings are one page, so 'See the standings' is no step").
  const people = p => p.evaluate(() => { const q = new URLSearchParams(location.search), on = id => { const e = document.getElementById(id); return !!e && e.checkVisibility(); };
    return { path: location.pathname, deck: q.get('archetype') || '', view: on('matches-list') ? 'matches' : 'standings', winners: on('winners-list'),
      first: (document.querySelector('#players-rows details.row-m, #matches-list details.ma-row') || { dataset: {} }).dataset.object || '', tags: [...document.querySelectorAll('#people-tags button, #matches-tags button')].filter(e => e.checkVisibility()).length }; });
  // A choice in the Filters sheet of a phone: open it, press, close it. On a wide screen the control stands on the page.
  const pick = async (p, sel) => { if (p.viewportSize().width >= 1024) { await press(p, '[data-decks-chips] ' + sel); await calm(p); return; }
    await press(p, '#decks-filters'); await p.waitForSelector('#decks-filter-sheet.is-open'); await press(p, '#decks-filter-sheet ' + sel); await p.waitForTimeout(100);
    if (await p.evaluate(() => document.getElementById('decks-filter-sheet').classList.contains('is-open'))) await press(p, '#decks-filter-sheet .sheet-close');
    await p.waitForFunction(() => document.getElementById('decks-filter-sheet').hidden, null, { timeout: 5000 }); await calm(p); };
  const decks = p => p.evaluate(() => ({ path: location.pathname, chip: (document.querySelector('[data-decks-chips] .is-active, #decks-filter-sheet [data-chip][aria-checked="true"]') || { dataset: {} }).dataset.chip,
    mode: document.querySelector('[data-decks-mode] .is-active').dataset.mode, first: (document.querySelector('#decks-table .deck-row') || { dataset: {} }).dataset.archetype,
    q: document.getElementById('decks-search').value, sort: MetaScope.decksList.state.sortKey }));
  const top = p => p.evaluate(() => { const s = MetaScope.eventTop.state; return { path: location.pathname, t: s.t, cut: MetaScope.eventTop.data.cut, deck: s.deck,
    said: (document.querySelector('#et-deck-list .is-selected') || { dataset: {} }).dataset.deck || '', lists: !!document.getElementById('best-lists').offsetParent,
    rows: !!document.getElementById('et-deck-list').offsetParent, url: new URLSearchParams(location.search).get('deck') || '' }; });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const leaves = async (p, name) => { await p.goBack().catch(() => {}); await p.waitForTimeout(300); check(name + ': Back on the first view leaves the app', p.url() === 'about:blank', p.url()); };
  const over = async (p, name) => { check(name + ': no script error', !p.errors.length, p.errors); await p.context().close(); };

  // ---- the same walk through the parts of Players, on both widths
  const players = async (w) => {
    const name = w + ' Players', p = await open(w, '/'); await p.waitForFunction(() => window.MetaScope && MetaScope.loads);
    await p.goto(base + '/players?division=masters&archetype=Dragapult'); await calm(p); await p.waitForSelector('#people-tags button', { timeout: 20000 }); await calm(p);
    const at = await to(p, 260), before = await people(p), h = await steps(p);
    await press(p, '#people-tags button'); await calm(p);
    const list = await people(p);
    check(name + ': the filter taken off shows everyone in one step', before.deck === 'Dragapult' && !list.deck && list.view === 'standings' && await steps(p) === h + 1, [before, list]);
    const asked = await move(p, 'goBack'), back = await people(p);
    check(name + ': Back brings the filter and its rows, at their place', same(back, before) && near(await y(p), at), [back, await y(p), at]);
    check(name + ': nothing is asked again', !asked.length, asked);
    await move(p, 'goForward');
    check(name + ': Forward brings everyone', same(await people(p), list), await people(p));
    return { p, name, h, list };
  };

  // 1. Phone: Dashboard, Players with a filter, everyone, a player, and all the way back.
  { const { p, name } = await players(390);
    const at = await to(p, 500), was = await people(p);
    await press(p, '#players-rows details.row-m > summary'); await p.waitForTimeout(400); const row = await to(p, 500); await press(p, '#players-rows details.row-m[open] a.player-link'); await p.waitForURL(/\/players\/\d+/);
    await p.goBack(); await calm(p);
    check(name + ': Back from a player finds the standings at their place', same(await people(p), was) && near(await y(p), row), [await people(p), await y(p), row, at]);
    await move(p, 'goBack');
    check(name + ': one more Back, the filter', (await people(p)).deck === 'Dragapult', await people(p));
    await p.goBack(); await p.waitForTimeout(400);
    check(name + ': one more Back, the dashboard', new URL(p.url()).pathname === '/', p.url());
    await leaves(p, name); await over(p, name); }

  // 2. Phone: Standings and Matches, a filter, then what makes no step.
  { const name = '390 Matches', p = await open(390, '/matches?division=masters'); await calm(p);
    const h = await steps(p), at = await to(p, 300);
    await press(p, '#players-mode [data-mode="standings"]'); await p.waitForURL(/\/players/); await calm(p);
    const mid = await people(p);
    check(name + ': Standings is one step', mid.path === '/players' && await steps(p) === h + 1, mid);
    await p.locator('#players-search, [type="search"], #people input[type="text"]').first().fill('an'); await p.waitForTimeout(600); await calm(p);
    await p.evaluate(() => MetaScope.players._setSort('name', 'desc')); await calm(p);
    await p.evaluate(() => { const b = document.querySelector('#division-bar [data-division="seniors"]'); b.click(); }); await calm(p);
    check(name + ': typing, a sort and the division make no step', await steps(p) === h + 1, await steps(p) - h);
    await move(p, 'goBack');
    const back = await people(p);
    check(name + ': one Back, the matches', back.view === 'matches' && back.path === '/matches', back);
    // Matches is a page of its own (study/checks-to-change.md 2), so Back loads its address, as between any two pages: what the
    // page shows, what its address says and what its scope bar says must be the same division.
    check(name + ': address, page and scope bar say one division', await p.evaluate(() => { const d = MetaScope.utils.getDivision(), b = document.querySelector('#division-bar .is-active, #division-bar [aria-pressed="true"]');
      return new URLSearchParams(location.search).get('division') === d && (!b || b.dataset.division === d); }), p.url());
    check(name + ': the place is kept', near(await y(p), at) || await p.evaluate(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 2), [await y(p), at]);
    await leaves(p, name); await over(p, name); }

  // ---- Decks: chips, on both widths
  const chips = async w => {
    const name = w + ' Decks', p = await open(w, '/decks?division=masters'); await calm(p);
    const h = await steps(p), one = await decks(p), at1 = await to(p, 240);
    await pick(p, '[data-chip="rising"]');
    const two = await decks(p), at2 = await to(p, 120);
    await pick(p, '[data-chip="falling"]');
    const three = await decks(p);
    check(name + ': Rising and Falling are two steps', two.chip === 'rising' && three.chip === 'falling' && await steps(p) === h + 2, [two.chip, three.chip, await steps(p) - h]);
    let asked = await move(p, 'goBack');
    check(name + ': Back brings Rising, at its place', same(await decks(p), two) && near(await y(p), at2), [await decks(p), await y(p), at2]);
    asked = asked.concat(await move(p, 'goBack'));
    check(name + ': Back brings all decks, at their place', same(await decks(p), one) && near(await y(p), at1), [await decks(p), await y(p), at1]);
    check(name + ': nothing is asked again', !asked.length, asked);
    await move(p, 'goForward'); check(name + ': Forward brings Rising', same(await decks(p), two), await decks(p));
    return { p, name, h, one, two };
  };

  // 3. Phone: chips, a sheet over them, a deck and back.
  { const { p, name, two } = await chips(390);
    const h = await steps(p);
    await press(p, '#decks-help'); await p.waitForTimeout(400);
    await p.goBack(); await p.waitForTimeout(500);
    check(name + ': Back closes a sheet and leaves the view alone', same(await decks(p), two) && await p.evaluate(() => !document.querySelector('.sheet.is-open')), await decks(p));
    await press(p, '#decks-help'); await p.waitForTimeout(400);
    await press(p, '#decks-help-sheet .sheet-close'); await pick(p, '[data-chip="under2"]');
    check(name + ': a chip tapped while a sheet closes is a step too', (await decks(p)).chip === 'under2' && /chip=under2/.test(p.url()), p.url());
    await move(p, 'goBack'); check(name + ': and one Back undoes it', same(await decks(p), two), await decks(p));
    const at = await to(p, 200);
    await press(p, '#decks-table .deck-row > summary'); await p.waitForTimeout(400); await press(p, '#decks-table .deck-row[open] a[href^="/decks/"]'); await p.waitForURL(/\/decks\/./); await p.goBack(); await calm(p);
    check(name + ': Back from a deck finds Rising at its place', same(await decks(p), two) && near(await y(p), at), [await decks(p), await y(p), at]);
    await move(p, 'goBack'); check(name + ': then all decks', (await decks(p)).chip === 'all', await decks(p));
    await leaves(p, name); await over(p, name); void h; }

  // 4. Phone: Families and Versions, and what makes no step on Decks.
  { const name = '390 Decks, no step', p = await open(390, '/decks?division=masters'); await calm(p);
    const h = await steps(p), one = await decks(p);
    await p.fill('#decks-search', 'dra'); await calm(p);
    await p.selectOption('#decks-sort', 'win_rate'); await calm(p);
    check(name + ': typing and a sort make no step', await steps(p) === h, await steps(p) - h);
    const typed = await decks(p);
    await press(p, '[data-decks-mode] [data-mode="variant"]'); await calm(p);
    check(name + ': Versions is one step', (await decks(p)).mode === 'variant' && await steps(p) === h + 1, await decks(p));
    const asked = await move(p, 'goBack');
    check(name + ': Back brings Families with the words and the sort', same(await decks(p), typed) && !asked.length, [await decks(p), asked]);
    check(name + ': the view did change', one.sort !== typed.sort);
    await leaves(p, name); await over(p, name); }

  // ---- /top: deck, cut and event, on both widths
  const cut = async w => {
    const name = w + ' Top cut', p = await open(w, '/top?division=masters'); await calm(p);
    const h = await steps(p), one = await top(p), at = await to(p, w < 700 ? 420 : 60);
    const other = await p.evaluate(d => [...document.querySelectorAll('#et-deck-list .et-deck:not([disabled])')].map(b => b.dataset.deck).filter(x => x !== d)[1], one.deck);
    await press(p, '#et-deck-list .et-deck[data-deck="' + other + '"] > summary'); await press(p, '#et-deck-list .et-deck[data-deck="' + other + '"] [data-lists]'); await calm(p);
    const two = await top(p);
    check(name + ': a deck is one step', two.deck === other && two.url === other && two.lists && await steps(p) === h + 1, two);
    let asked = await move(p, 'goBack');
    check(name + ': Back brings the view before it, at its place', same(await top(p), one) && near(await y(p), at) && !asked.length, [await top(p), await y(p), at, asked]);
    await move(p, 'goForward'); check(name + ': Forward brings the deck', same(await top(p), two), await top(p));
    const n = await p.evaluate(c => { const b = [...document.querySelectorAll('#et-cut .seg-item')].find(x => !x.hidden && Number(x.dataset.cut) !== c); return b && b.dataset.cut; }, two.cut);
    await press(p, '#et-pick'); await press(p, '#et-cut [data-cut="' + n + '"]'); await press(p, '#et-done'); await calm(p);
    const three = await top(p);
    const ev = await p.evaluate(t => { const o = [...document.querySelectorAll('#et-event option')].find(x => Number(x.value) !== t && !/no lists/.test(x.textContent)); return o && o.value; }, three.t);
    await press(p, '#et-pick'); await p.selectOption('#et-event', ev); await press(p, '#et-done'); await calm(p);
    check(name + ': a cut and an event are a step each', three.cut === Number(n) && (await top(p)).t === Number(ev) && await steps(p) === h + 3, [three.cut, (await top(p)).t, await steps(p) - h]);
    await move(p, 'goBack'); check(name + ': Back brings the event', same(await top(p), three), [await top(p), three]);
    asked = await move(p, 'goBack'); check(name + ': Back brings the cut', same(await top(p), two) && !asked.length, [await top(p), two, asked]);
    return { p, name, h, one };
  };

  // 5. Phone: the top cut, and out.
  { const { p, name, one } = await cut(390);
    await move(p, 'goBack'); check(name + ': Back brings the first view', same(await top(p), one), await top(p));
    await leaves(p, name); await over(p, name); }

  // 6. Phone: two quick presses of Back, and Back before the answer is there.
  { const name = '390 Fast presses', p = await open(390, '/decks?division=masters'); await calm(p);
    await pick(p, '[data-chip="rising"]'); await pick(p, '[data-chip="falling"]');
    await p.evaluate(() => { history.back(); setTimeout(() => history.back(), 30); }); await p.waitForTimeout(500); await calm(p);
    check(name + ': two presses, two steps', (await decks(p)).chip === 'all', await decks(p));
    await p.goto(base + '/top?division=masters'); await calm(p);
    const one = await top(p);
    await p.route('**/api/event-top*', async r => { await new Promise(d => setTimeout(d, 1500)); await r.continue(); });
    const other = await p.evaluate(d => [...document.querySelectorAll('#et-deck-list .et-deck:not([disabled])')].map(b => b.dataset.deck).filter(x => x !== d)[2], one.deck);
    await press(p, '#et-deck-list .et-deck[data-deck="' + other + '"] > summary'); await press(p, '#et-deck-list .et-deck[data-deck="' + other + '"] [data-lists]'); await p.waitForTimeout(200);
    await p.goBack(); await calm(p); await p.waitForTimeout(1600);
    check(name + ': Back before the lists came keeps the old view', same(await top(p), one), await top(p));
    await p.goBack(); await calm(p); check(name + ': and the next Back leaves the page', new URL(p.url()).pathname === '/decks', p.url());
    await over(p, name); }

  // 7 to 9. The same three pages on a wide screen.
  { const { p, name } = await players(1440); await move(p, 'goBack');
    check(name + ': Back brings the filter again', (await people(p)).deck === 'Dragapult', await people(p));
    await p.goBack(); await p.waitForTimeout(400); check(name + ': then the dashboard', new URL(p.url()).pathname === '/', p.url());
    await leaves(p, name); await over(p, name); }
  { const { p, name } = await chips(1440); await move(p, 'goBack'); await leaves(p, name); await over(p, name); }
  { const { p, name } = await cut(1440); await move(p, 'goBack'); await leaves(p, name); await over(p, name); }

  await browser.close();
  console.log(failures ? failures + ' failed' : 'All passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
