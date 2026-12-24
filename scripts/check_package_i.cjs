/* Package I checks 36-46 (addendum v2.3). Needs Playwright + Chromium.
 *   node scripts/check_package_i.cjs [base] [deck]   (checks 43 and 44 also run the layout, contract and copy scripts) */
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const base = process.argv[2] || 'http://localhost:5000';
const deck = process.argv[3] || 'Basic';
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { ({ chromium } = require(path.join(process.cwd(), 'scripts/node_modules/playwright'))); }
let failures = 0;
const check = (n, name, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + n + ' ' + name + (detail !== undefined ? '  [' + detail + ']' : ''));
  if (!ok) failures += 1;
};
const url = base + '/decks/' + encodeURIComponent(deck) + '?division=masters';
// The page follows study/checks-to-change.md, table 1: "Layout checks with a new expectation". The facts checked are the same, the parts are the new ones.
async function open(browser, viewport, mutate) {
  const ctx = await browser.newContext({ viewport, isMobile: viewport.width < 700, hasTouch: viewport.width < 700 });
  const page = await ctx.newPage();
  if (mutate) await page.route('**/api/decks/*', async route => {
    if (/\/(round|signal)/.test(route.request().url())) return route.continue();
    const res = await route.fetch();
    let j; try { j = await res.json(); } catch (_) { return route.fulfill({ response: res }); }
    if (j && j.data && j.data.signals) mutate(j.data);
    await route.fulfill({ response: res, body: JSON.stringify(j), headers: { ...res.headers(), 'content-type': 'application/json' } });
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#signals-body .row-m, #signals-body .signal-empty', { timeout: 60000 });
  await page.waitForSelector('#consensus-list .wall-card, #consensus-list .decklist-state', { timeout: 60000 });
  await page.waitForTimeout(800);
  return { ctx, page };
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  const { ctx, page } = await open(browser, { width: 390, height: 844 });
  const api = await page.evaluate(async u => (await (await fetch(u)).json()).data, '/api/decks/' + encodeURIComponent(deck) + '?division=masters');

  // 36 headlines. "templates of copy.json, 10 words, 2 lines; still only clear matchups named; empty payload gives the 'missing' text"
  const heads = await page.evaluate(() => [['matchups', '#ref-beats-h'], ['build', '#build-section .headline'], ['version', '#version-section .headline']].map(([id, q]) => {
    const h = document.querySelector(q);
    return h && !h.hidden && h.checkVisibility() ? { id, text: h.textContent.trim(), lines: Math.round(h.getBoundingClientRect().height / parseFloat(getComputedStyle(h).lineHeight)) } : { id, text: null };
  }));
  const shown = heads.filter(h => h.text), said = id => heads.find(h => h.id === id).text;
  const hl = api.headlines || {}, cs = api.consensus_summary;
  const sg = api.signals_family || api.signals;   // the page groups opponents by family at rest
  const calls = (t, l) => { const r = l.find(x => (x.display_name || x.opponent) === t); return !!r && r.clear !== false && r.games >= 100; };
  const named = /^(?:Beats (.+?)\.)?(?: ?Loses to (.+)\.)?$/.exec(said('matchups') || 'x');
  const ok36m = !!named && (named[1] || named[2]) && (!named[1] || calls(named[1], sg.favorable)) && (!named[2] || calls(named[2], sg.unfavorable));
  const ok36a = shown.every(h => h.text.length <= 64 && h.lines <= 2) && said('build') === cs.total_lists.toLocaleString('en-US') + ' lists agree on ' + cs.baseline_card_count + ' cards. ' + (60 - cs.baseline_card_count) + ' are yours.';
  const vc = api.version_choices || [];
  const known = vc[0] && vc[0].clear && Math.abs(vc[0].delta_wr) >= 1.5 && cs.total_lists >= 30;
  const ok36c = !hl.build || (known ? /slot that matters most|win less/.test(hl.build) : /then spend/.test(hl.build));
  const { ctx: c2, page: p2 } = await open(browser, { width: 390, height: 844 }, d => {
    d.headlines = { matchups: null, matchups_sub: null, build: null, version: null, lists: null };
  });
  const sparse = await p2.evaluate(() => [...document.querySelectorAll('#version-section .headline, #featured-lists .headline')].filter(h => !h.hidden && h.textContent.trim()).length);
  // With no headline from the server the matchup line is still written from the numbers, and names the same clear matchups.
  const noCall = await p2.evaluate(() => document.querySelector('#ref-beats-h').textContent.trim());
  check(36, 'headlines render, <=64 chars, <=2 lines; none on sparse payload, matchups name the clear ones; known beats normal', ok36a && ok36c && ok36m && sparse === 0 && noCall === said('matchups'), JSON.stringify(shown.map(h => h.text.length + 'c/' + h.lines + 'l')) + ' sparse=' + sparse + ' ' + noCall);
  await c2.close();
  const { ctx: c3, page: p3 } = await open(browser, { width: 390, height: 844 }, d => { const none = l => (l || []).forEach(r => { r.clear = false; }); [d.signals, d.signals_family].filter(Boolean).forEach(x => { none(x.favorable); none(x.unfavorable); x.favorable = []; x.unfavorable = []; }); });
  const none36 = await p3.evaluate(() => ({ beats: document.querySelector('#ref-beats-h').checkVisibility() ? document.querySelector('#ref-beats-h').textContent.trim() : '', all: document.querySelector('#ref-matchups-h').textContent.trim() }));
  check(36, '  no clear matchup: no deck is named, and the page says so', !none36.beats && none36.all === 'No clear matchup yet', JSON.stringify(none36));
  await c3.close();

  // 37 matchups: five rows on the page ("4 tiles and 5 rows at rest"), all of them in ?view=matchups; "one chip" with the same sorts.
  // Cost: share times points from 50. The share comes rounded to 0.1, hence the 1.5.
  const cost = r => r.opp_share * Math.abs((r.wins + r.ties / 2) * 100 / r.games - 50);
  const nonInc = l => l.every((r, i) => i === 0 || cost(r) <= cost(l[i - 1]) + 1.5);
  const groups = await page.evaluate(() => { const vis = [...document.querySelectorAll('#signals-body .row-m')].filter(r => r.checkVisibility()), in_ = c => vis.filter(r => r.closest('.p1-side--' + c)).length;
    return { rows: vis.length, s: in_('hard'), w: in_('good'), thin: document.querySelectorAll('#signals-body .badge.thin').length,
      clipped: vis.filter(r => { const n = r.querySelector('.item-title'); return n.scrollWidth > n.clientWidth + 0.5; }).length }; });
  const firstCost = await page.evaluate(() => [...document.querySelectorAll('#signals-body .p1-side--hard .row-m')].map(r => r.dataset.opp));

  // 38 row geometry: "Row M 72, art 64 by 48, text edge at 100, number on the right edge"; "rows open in place", opened it holds Open deck with the right address.
  const geo = await page.evaluate(() => {
    const d = [...document.querySelectorAll('#signals-body .row-m')].find(r => r.checkVisibility()), r = d.querySelector('summary'), g = e => e.getBoundingClientRect(), edge = g(d.closest('ul')), num = g(r.querySelector('.item-actions'));
    let hoverOutside = 0;
    const walk = (rules, inHover) => [...rules].forEach(x => { // the rules for less motion take a hover away, they add none
      const now = inHover || (x.media && /hover:\s*hover|prefers-reduced-motion/.test(x.media.mediaText));
      if (x.selectorText && /:hover/.test(x.selectorText) && /\.(item|row-m|row-l|tile|signal-row|card-row|picker-row|featured-tile)(?![\w-])/.test(x.selectorText) && !now) hoverOutside++;
      if (x.cssRules && x.cssRules.length) walk(x.cssRules, now);
    });
    [...document.styleSheets].forEach(s => { try { walk(s.cssRules, false); } catch (_) {} });
    const art = g(r.querySelector('.item-media'));
    return { h: Math.round(g(r).height), art: Math.round(art.width) + 'x' + Math.round(art.height), text: Math.round(g(r.querySelector('.item-title')).left), right: Math.round(edge.right - num.right), tag: r.tagName, border: getComputedStyle(d.closest('li').nextElementSibling || d).borderTopStyle, hoverOutside, opp: d.dataset.opp };
  });
  await page.locator('#signals-body .row-m[data-opp="' + geo.opp + '"] > summary').click(); await page.waitForTimeout(500);
  const inRow = await page.evaluate(o => { const d = document.querySelector('#signals-body .row-m[data-opp="' + o + '"]'), a = d.querySelector('a[data-does="go"]'); return { open: d.open, to: a && a.checkVisibility() ? decodeURIComponent(new URL(a.href).pathname) : '', h: a ? a.offsetHeight : 0 }; }, geo.opp);
  check(38, 'rows of 72 that open, art 64 by 48, text at 100, number on the right edge, Open deck inside, hover only in media', geo.h === 72 && geo.art === '64x48' && geo.text === 100 && geo.right >= 0 && geo.right <= 20 && geo.tag === 'SUMMARY' && geo.hoverOutside === 0 && inRow.open && inRow.to === '/decks/' + geo.opp && inRow.h >= 44, JSON.stringify([geo, inRow]));

  await page.click('#matchups-see-all'); await page.waitForSelector('#vm-rows .row-m');
  const sorts = await page.locator('#matchup-sort-one option').count();
  const rates = async f => { await page.selectOption('#vm-filter', f); await page.selectOption('#matchup-sort-one', 'rate'); await page.waitForTimeout(400); return page.$$eval('#vm-rows .row-m', l => l.map(r => ({ v: parseFloat(r.querySelector('.row-num').textContent), few: /few games/.test(r.querySelector('summary').textContent) }))); };
  const sRates = await rates('struggles'), wRates = await rates('wins');
  const viewThin = await page.locator('#vm-rows .badge.thin').count();
  await page.goBack(); await page.waitForTimeout(500);
  // A rate sort ranks what has the games behind it; the rest follow (deck-p1.js), so each part is in order by itself.
  const inOrder = (l, d) => [false, true].every(k => l.filter(x => x.few === k).every((x, i, a) => i === 0 || d * (x.v - a[i - 1].v) >= 0)) && l.every((x, i) => i === 0 || x.few || !l[i - 1].few);
  check(37, '<=8 per group, biggest effect on results first, 3 sort options or more, rate order, no thin badge, no clipped names',
    groups.rows <= 5 && groups.s <= 8 && groups.w <= 8 && groups.rows > 0 && nonInc(sg.unfavorable.slice(0, 8)) && nonInc(sg.favorable.slice(0, 8)) && firstCost.every((o, i) => sg.unfavorable[i].opponent === o) &&
    sorts >= 3 && sRates.length > 0 && wRates.length > 0 && inOrder(sRates, 1) && inOrder(wRates, -1) && groups.thin === 0 && viewThin === 0 && groups.clipped === 0,
    JSON.stringify({ ...groups, sorts, sRates: sRates.length, wRates: wRates.length }));

  // 39 start your list: "wall 4 across, badge 28 (24 under 72 wide) inside the picture, 6 from both edges"; tools two by two, study/COMPONENT-LOGIC.md 2b: "44 touch".
  const sl = await page.evaluate(() => {
    const g = e => e.getBoundingClientRect(), t = [...document.querySelectorAll('#consensus-list .core-type-head')].map(e => e.textContent.trim().split(' ')[0]);
    const cards = [...document.querySelectorAll('#consensus-list .wall-card')].filter(e => e.checkVisibility()), top = Math.round(g(cards[0]).top);
    const off = cards.filter(c => { const q = c.querySelector('.qty-badge'), i = c.querySelector('img'); if (!q || !i) return true; const a = g(q), b = g(i); return Math.abs(b.right - a.right - 6) > 1 || Math.abs(b.bottom - a.bottom - 6) > 1 || a.height < 23.5; }).length;
    const copy = g(document.getElementById('copy-consensus-btn')), b = ['p7-edit', 'share-build-btn', 'download-consensus-btn', 'core-gallery'].map(id => document.getElementById(id)).filter(e => e && e.checkVisibility()).map(g);
    const more = document.getElementById('ref-wall-more');
    return { core: !!document.getElementById('core-full'), t, across: cards.filter(c => Math.round(g(c).top) === top).length, cards: cards.length, off, copy: Math.round(copy.height), nb: b.length, twoByTwo: new Set(b.map(r => Math.round(r.top))).size === 2 && new Set(b.map(r => Math.round(r.left))).size === 2, low: Math.min(...b.map(r => r.height)), narrow: Math.min(...b.map(r => r.width)),
      settled: (document.body.innerText.match(/slots are settled/g) || []).length, more: more && more.checkVisibility() ? more.offsetHeight : null };
  });
  const order = ['Pok\u00e9mon', 'Trainer', 'Energy'].filter(x => sl.t.includes(x));
  check(39, 'no #core-full, wall in order and 4 across, count on every card, Copy and four tools two by two of 44 px, no "slots are settled", See all of 44',
    !sl.core && sl.t.length > 0 && JSON.stringify(sl.t) === JSON.stringify(order) && sl.across === 4 && !sl.off && sl.copy >= 44 && sl.nb === 4 && sl.twoByTwo && sl.low >= 44 && sl.narrow >= 120 && sl.settled === 0 && (sl.more === null || sl.more >= 44), JSON.stringify(sl));

  // 40 version card: "the same three states as Row M with the card's art"
  const vis = async mut => { const o = await open(browser, { width: 390, height: 844 }, mut);
    const r = await o.page.evaluate(() => { const s = document.getElementById('version-section'); return { hidden: s.hidden || !s.offsetHeight, note: /counted for Masters only/.test(s.innerText), title: !!s.querySelector('.headline') && s.querySelector('.headline').checkVisibility(), rows: s.querySelectorAll('.row-m').length, art: s.querySelectorAll('.row-m .item-media').length }; });
    await o.ctx.close(); return r; };
  const un = await vis(d => { d.choices_computed = false; d.version_choices = d.version_choices || []; });
  const emp = await vis(d => { d.choices_computed = true; d.version_choices = []; });
  const real = await vis(null);
  check(40, 'uncomputed: only note; computed none: absent; rows: a heading and <=3 rows', un.note && !un.rows && !un.hidden && !emp.rows && !emp.note && !emp.title && (real.hidden ? vc.length === 0 : real.rows <= 3 && real.rows === Math.min(3, vc.length) && real.art === real.rows && real.title), JSON.stringify({ un, emp, real }));

  // 42 record block: "all in The numbers; words of the record from copy.json; Seniors still switches the page"
  const s = api.summary, num = v => Number(v).toLocaleString('en-US'); // v4: grouped digits, F-19
  await page.evaluate(() => { document.getElementById('ref-numbers').open = true; }); await page.waitForTimeout(600);
  const rec = await page.evaluate(() => ({ text: document.getElementById('p1-numbers').innerText.replace(/\s+/g, ' '), line: document.getElementById('record-line').textContent,
    facts: [...document.querySelectorAll('#p1-division-facts > *')].map(x => x.innerText.replace(/\s+/g, ' ').trim()), share: document.getElementById('p1-division-line').textContent,
    cells: [...document.querySelectorAll('#division-strip .division-cell')].map(c => c.dataset.division), inFold: ['division-strip', 'compare-link', 'p1-division-facts'].every(id => !!document.getElementById(id).closest('#ref-numbers') && document.getElementById(id).checkVisibility()) }));
  const word = (n, one, many) => num(n) + ' ' + (n === 1 ? one : many);
  const words = [word(s.games, 'game', 'games'), word(s.wins, 'win', 'wins'), word(s.losses, 'loss', 'losses'), word(s.ties, 'tie', 'ties'), 'Games tied ' + Math.round(s.ties / s.games * 100) + '%'].filter(w => !rec.text.includes(w));
  const divOk = (api.divisions || []).length === 3 && rec.cells.join() === api.divisions.map(x => x.division).join() && api.divisions.every(x => { const name = x.division[0].toUpperCase() + x.division.slice(1), f = rec.facts.find(t => t.includes(name)) || '';
    return x.players >= 30 && x.games >= 100 ? f.includes(x.win_rate.toFixed(1) + '%') && rec.share.includes(name + ' ' + x.usage_share.toFixed(1) + '%') : !!f; });
  await page.locator('#division-strip [data-division="seniors"]').click(); await page.waitForTimeout(1500);
  const sen = await page.evaluate(() => document.querySelector('#division-strip [data-division="seniors"]').getAttribute('aria-pressed') === 'true' && /seniors/.test(location.search + sessionStorage.getItem('mdDivision')));
  check(42, 'record in words, three divisions equal the API, tap Seniors switches division, compare link in the same fold', !words.length && divOk && sen && rec.inFold, JSON.stringify({ missing: words, facts: rec.facts, sen, inFold: rec.inFold }));

  // 41 and 45: "the same content in ?view=lists; counts and chips stay"
  await page.goto(url + '&view=lists', { waitUntil: 'domcontentloaded' }); await page.waitForSelector('#lv-featured [data-player-id]', { timeout: 60000 }); await page.waitForSelector('#lv-list [data-player-id]', { timeout: 60000 }); await page.waitForTimeout(600);
  const ft = await page.evaluate(() => [...document.querySelectorAll('#lv-featured [data-player-id]')].map(t => ({ id: t.dataset.playerId, say: t.getAttribute('aria-label') || '', text: t.innerText.replace(/\s+/g, ' ') })));
  const apif = api.featured_lists || [], rank = { masters: 0, seniors: 1, juniors: 2 };
  check(41, '<=8 lists, division order, division/place/event/diff said, count matches API',
    ft.length > 0 && ft.length <= 8 && ft.length === apif.length && apif.every((f, i) => i === 0 || rank[f.division] >= rank[apif[i - 1].division]) && apif.every((f, i) => { const t = ft[i]; return t.id === String(f.player_id) && t.text.includes(f.name) && (!f.final_standing || t.text.includes('#' + f.final_standing) && t.say.includes('place ' + f.final_standing)) && t.say.toLowerCase().includes(f.division) && /: .+/.test(t.text) && /, [^,]+\. Open the list$/.test(t.say); }),
    ft.map(t => t.text).join(' | ').slice(0, 300) + ' (quota fixture: unit test QuotaTests)');

  const made = Number((await page.textContent('#view-lists-head')).replace(/,/g, '').match(/\d+/)[0]);
  const count = async () => Number((await page.textContent('#lv-count')).replace(/,/g, '').match(/\d+/)[0]);
  const says = () => page.$$eval('#lv-list [data-player-id]', r => r.map(x => x.getAttribute('aria-label') + ' ' + x.innerText.replace(/\s+/g, ' ')));
  const labelled = await says();
  await page.click('#lv-filters'); await page.waitForSelector('#lv-div', { state: 'visible' });
  await page.selectOption('#lv-div', ''); await page.waitForTimeout(400); const allN = await count();
  await page.selectOption('#lv-div', 'seniors'); await page.waitForTimeout(400); const onlyS = await says(), sN = await count();
  await page.click('#lv-top [data-top="8"]'); await page.waitForTimeout(400); const topS = await says(), tN = await count();
  check(45, 'roster labelled by division, chips filter and combine, browse count = roster', made === allN && allN === (api.roster_count != null ? api.roster_count : api.players.filter(p => p.day2_flag === 1).length) && labelled.length > 0 && labelled.every(t => /Masters|Seniors|Juniors/.test(t)), JSON.stringify({ made, allN, sN, tN, listRows: labelled.length }));
  check(45, '  filter detail', onlyS.length > 0 && onlyS.every(t => /Seniors/.test(t) && !/Masters|Juniors/.test(t)) && topS.every(t => /Seniors/.test(t) && Number((t.match(/#(\d+)/) || [0, 0])[1]) <= 8) && sN < allN && tN <= sN, onlyS.length + ' then ' + topS.length);

  // 46 round by round: "Row M in ?view=rounds; 'estimate' as Label line"
  await page.goto(url, { waitUntil: 'domcontentloaded' }); await page.waitForSelector('#ref-rounds-more'); await page.waitForTimeout(800);
  await page.click('#ref-rounds-more'); await page.waitForSelector('#round-rows .row-m'); await page.waitForTimeout(600);
  const rd = await page.evaluate(() => [...document.querySelectorAll('#round-rows .row-m')].slice(0, 6).map(r => ({ meta: r.querySelector('.item-desc').textContent, h: r.querySelector('summary').offsetHeight, badge: !!r.querySelector('.badge.thin'), face: !!r.querySelector('.item-media') })));
  await page.locator('#round-rows .row-m > summary').first().click(); await page.waitForTimeout(500);
  const games = await page.evaluate(() => { const d = document.querySelector('#round-rows .row-m[open] .row-more'); return d ? d.innerText.replace(/\s+/g, ' ') : ''; });
  check(46, 'round rows: faces first, rounds in words, "games" spelled out in the opened row, no thin badge', rd.length > 0 && rd.every(r => /^(under )?[\d.]+ rounds?( \u00b7 .+)?$/.test(r.meta) && r.h === 72 && !r.badge && r.face) && /[\d,]+ games|^Games [\d,]+/.test(games), JSON.stringify(rd.slice(0, 3)) + ' ' + games.slice(0, 60));
  await ctx.close(); await browser.close();

  // 43 and 44 via the other scripts
  const run = (f, args) => spawnSync('node', [...process.execArgv, 'scripts/' + f, ...args], { encoding: 'utf8', env: process.env, timeout: 280000 });
  const lay = run('check_deck_page_layout.cjs', [base, deck]);
  check(43, 'layout script (actions in the first screen, no inner scroll, button sizes)', lay.status === 0, (lay.stdout.match(/^FAIL.*/gm) || []).join(' ').slice(0, 300));
  const con = run('check_deck_detail_contract.cjs', []); const cp = run('check_copy_text.cjs', [base]);
  check(44, 'contract script and copy-text script pass', con.status === 0 && cp.status === 0, 'contract=' + con.status + ' copy=' + cp.status);
  if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
  console.log('package I checks passed');
})().catch(e => { console.error(e); process.exit(1); });
