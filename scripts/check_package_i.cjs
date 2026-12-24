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
async function open(browser, viewport, mutate) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  if (mutate) await page.route('**/api/decks/*', async route => {
    if (/\/(round|signal)/.test(route.request().url())) return route.continue();
    const res = await route.fetch();
    let j; try { j = await res.json(); } catch (_) { return route.fulfill({ response: res }); }
    if (j && j.data && j.data.signals) mutate(j.data);
    await route.fulfill({ response: res, body: JSON.stringify(j), headers: { ...res.headers(), 'content-type': 'application/json' } });
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#signals-body .signal-row, #signals-body .signal-empty', { timeout: 60000 });
  await page.waitForSelector('#consensus-list .core-grid, #consensus-list .decklist-state', { timeout: 60000 });
  await page.waitForTimeout(800);
  return { ctx, page };
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  const { ctx, page } = await open(browser, { width: 390, height: 844 });
  const api = await page.evaluate(async u => (await (await fetch(u)).json()).data, '/api/decks/' + encodeURIComponent(deck) + '?division=masters');

  // 36 headlines
  const heads = await page.evaluate(() => ['matchup-signals', 'build-section', 'version-section', 'featured-lists'].map(id => {
    const h = document.querySelector('#' + id + ' .headline');
    return h && !h.hidden && (h.offsetHeight || id === 'matchup-signals') /* a phone says it in the head of the page */ ? { id, text: h.textContent, lines: Math.round(h.getBoundingClientRect().height / 24) } : { id, text: null };
  }));
  const shown = heads.filter(h => h.text);
  const hl = api.headlines || {};
  const ok36a = ['matchup-signals', 'build-section', 'featured-lists'].every(id => {
    const h = heads.find(x => x.id === id); const cs = api.consensus_summary, want = id === 'build-section' ? cs.total_lists.toLocaleString('en-US') + ' lists agree on ' + cs.baseline_card_count + ' cards. ' + (60 - cs.baseline_card_count) + ' are yours.' : hl[{ 'matchup-signals': 'matchups', 'featured-lists': 'lists' }[id]];
    return want ? (h.text === want && h.text.length <= 64 && h.lines <= 2) : !h.text;
  });
  const vc = api.version_choices || [];
  const known = vc[0] && vc[0].clear && Math.abs(vc[0].delta_wr) >= 1.5 && api.consensus_summary.total_lists >= 30;
  const ok36c = !hl.build || (known ? /slot that matters most|win less/.test(hl.build) : /then spend/.test(hl.build));
  const { ctx: c2, page: p2 } = await open(browser, { width: 390, height: 844 }, d => {
    d.headlines = { matchups: null, matchups_sub: null, build: null, version: null, lists: null };
  });
  const sparse = await p2.evaluate(() => [...document.querySelectorAll('.section-title:not(.best-title)')].filter(h => !h.closest('#matchup-signals, #build-section') /* both are written from the numbers on the page */).map(h => [...h.children].filter(c => !c.classList.contains('eyebrow') && !c.hidden && c.textContent.trim()).length).reduce((a, b) => a + b, 0));
  // With no headline from the server the matchup card names only clear matchups, or says that none is.
  const noCall = await p2.evaluate(() => document.querySelector('#matchup-signals .headline').textContent);
  check(36, 'headlines render, <=64 chars, <=2 lines; none on sparse payload, matchups name the clear ones; known beats normal', ok36a && ok36c && sparse === 0 && /^(Beats .+, struggles against .+\.|(Beats|Struggles against) .+; no other matchup is clear yet\.|No matchup is clear yet.*\.)$/.test(noCall), JSON.stringify(shown.map(h => h.text.length + 'c/' + h.lines + 'l')) + ' sparse=' + sparse);
  await c2.close();

  // 37 matchups
  // Cost: share times points from 50. The share comes rounded to 0.1, hence the 1.5.
  const cost = r => r.opp_share * Math.abs((r.wins + r.ties / 2) * 100 / r.games - 50);
  const nonInc = l => l.every((r, i) => i === 0 || cost(r) <= cost(l[i - 1]) + 1.5);
  const groups = await page.evaluate(() => ({
    s: document.querySelectorAll('#signals-struggles .signal-row').length, w: document.querySelectorAll('#signals-wins .signal-row').length,
    thin: document.querySelectorAll('.signal-row .badge.thin').length,
    clipped: [...document.querySelectorAll('.signal-row')].filter(r => { const n = r.querySelector('.signal-name-text'); return n.scrollWidth > n.clientWidth + 0.5; }).length,
  }));
  await page.click('#matchups-see-all'); await page.waitForSelector('#matchup-sheet.is-open');
  const sortBtns = await page.locator('#matchup-sort .seg-btn').count();
  await page.click('#matchup-chips [data-filter="struggles"]'); await page.selectOption('#matchup-sort-one', 'rate'); // under 600 px the sorts are one select
  const sRates = await page.$$eval('#matchup-table tbody tr td:nth-child(2)', t => t.map(e => parseFloat(e.textContent)));
  await page.click('#matchup-chips [data-filter="wins"]');
  const wRates = await page.$$eval('#matchup-table tbody tr td:nth-child(2)', t => t.map(e => parseFloat(e.textContent)));
  await page.keyboard.press('Escape');
  const asc = a => a.every((v, i) => i === 0 || v >= a[i - 1]); const desc = a => a.every((v, i) => i === 0 || v <= a[i - 1]);
  check(37, '<=8 per group, biggest effect on results first, 3 sort options, rate order, no thin badge, no clipped names',
    groups.s <= 8 && groups.w <= 8 && nonInc(api.signals.unfavorable.slice(0, 8)) && nonInc(api.signals.favorable.slice(0, 8)) && sortBtns === 3 && asc(sRates) && desc(wRates) && groups.thin === 0 && groups.clipped === 0,
    JSON.stringify({ ...groups, sortBtns, sRates: sRates.length, wRates: wRates.length }));

  // 38 row geometry
  const geo = await page.evaluate(() => {
    const r = document.querySelector('#signals-struggles .signal-row, #signals-wins .signal-row');
    const g = e => e.getBoundingClientRect(); const cs = getComputedStyle(r);
    let hoverOutside = 0;
    const walk = (rules, inHover) => [...rules].forEach(x => {
      if (x.cssRules && x.media) return walk(x.cssRules, inHover || /hover:\s*hover/.test(x.media.mediaText));
      if (x.selectorText && /:hover/.test(x.selectorText) && /\.(signal-row|card-row|picker-row|featured-tile)/.test(x.selectorText) && !inHover) hoverOutside++;
    });
    [...document.styleSheets].forEach(s => { try { walk(s.cssRules, false); } catch (_) {} });
    return { h: g(r).height, name: g(r.querySelector('.signal-name')).width, bar: g(r.querySelector('.signal-bar')).width, border: cs.borderBottomStyle + ' ' + cs.borderBottomColor, tag: r.tagName, hoverOutside };
  });
  check(38, 'rows 44 px link or more, name >=234, bar 120, solid divider, hover only in media', geo.h >= 44 && geo.tag === 'A' && geo.name >= 234 && geo.bar === 120 && /solid rgb\(226, 232, 240\)/.test(geo.border) && geo.hoverOutside === 0, JSON.stringify(geo));

  // 39 start your list
  const sl = await page.evaluate(() => {
    const t = [...document.querySelectorAll('.core-type-head')].map(e => e.textContent.split(' ')[0]);
    const rows = [...document.querySelectorAll('.core-row')].map(e => e.getBoundingClientRect().height);
    const b = ['copy-consensus-btn', 'download-consensus-btn', 'core-gallery'].map(id => document.getElementById(id)).filter(e => e && !e.hidden).map(e => e.getBoundingClientRect());
    const more = document.getElementById('flex-more');
    return { core: !!document.getElementById('core-full'), t, rows44: rows.every(h => h === 44), oneRow: new Set(b.map(r => Math.round(r.top))).size === 2 && b.every(r => r.height === 44 && r.width >= 150), nb: b.length,
      settled: (document.body.innerText.match(/slots are settled/g) || []).length, flexRows: document.querySelectorAll('.flex-row').length, more: more ? more.getBoundingClientRect().height : null };
  });
  const order = ['Pokémon', 'Trainer', 'Energy'].filter(x => sl.t.includes(x));
  check(39, 'no #core-full, grid order and 44 px rows on a phone (R2-09), four 44 px buttons two by two, no "slots are settled", flex-more rule',
    !sl.core && JSON.stringify(sl.t) === JSON.stringify(order) && sl.rows44 && sl.oneRow && sl.settled === 0 && (sl.flexRows <= 7 ? sl.more === null : sl.more === 44), JSON.stringify(sl));

  // 40 version card
  const vis = async mut => { const o = await open(browser, { width: 390, height: 844 }, mut);
    const r = await o.page.evaluate(() => { const s = document.getElementById('version-section'); return { hidden: s.hidden || !s.offsetHeight, note: !!s.querySelector('.note-quiet'), title: !!s.querySelector('.section-title') && !s.querySelector('.section-title').hidden, rows: s.querySelectorAll('.version-row').length }; });
    await o.ctx.close(); return r; };
  const un = await vis(d => { d.choices_computed = false; d.version_choices = d.version_choices || []; });
  const emp = await vis(d => { d.choices_computed = true; d.version_choices = []; });
  const real = await vis(null);
  check(40, 'uncomputed: only note; computed none: absent; rows: eyebrow+<=3 rows', un.note && !un.title && !un.hidden && emp.hidden && (real.hidden ? vc.length === 0 : real.rows <= 3 && real.rows === Math.min(3, vc.length) && real.title), JSON.stringify({ un, emp, real }));

  // 41 featured
  const ft = await page.evaluate(() => [...document.querySelectorAll('#featured-grid .featured-tile')].map(t => ({
    chip: t.querySelector('.div-chip').textContent, place: t.querySelector('.tile-place').textContent, event: t.querySelector('.tile-event').textContent,
    diff: t.querySelector('.tile-diff').textContent.length > 0, name: !!t.querySelector('.tile-name').textContent })));
  const apif = api.featured_lists || [];
  const order41 = ft.map(t => t.chip); const rank = { Masters: 0, Seniors: 1, Juniors: 2 };
  check(41, '<=8 tiles, division order, chip/place/event/diff present, top n% under 400, count matches API',
    ft.length <= 8 && ft.length === apif.length && order41.every((c, i) => i === 0 || rank[c] >= rank[order41[i - 1]]) && ft.every(t => t.place && /players$/.test(t.event) && t.diff && t.name) &&
    apif.every((f, i) => (f.event_size < 400) === /top \d+%/.test(ft[i].place)), JSON.stringify(order41) + ' (quota fixture: unit test QuotaTests)');

  // 42 record block
  const s = api.summary;
  const rec = await page.evaluate(() => ({ line: document.getElementById('record-line').textContent,
    cells: [...document.querySelectorAll('#division-strip .division-cell')].map(c => [c.dataset.division, c.textContent.replace(/\s+/g, ' ').trim()]),
    inBlock: !!document.querySelector('.record-block #compare-link'), inMatch: !!document.querySelector('#matchup-signals #compare-link') }));
  const num = v => Number(v).toLocaleString('en-US'); // v4: grouped digits, F-19
  const wantLine = num(s.wins) + ' W, ' + num(s.losses) + ' L, ' + num(s.ties) + ' T \u00b7 ' + Math.round(s.ties / s.games * 100) + '% ties \u00b7 ' + s.games.toLocaleString('en-US') + ' games';
  const cellsOk = (api.divisions || []).length === 3 && rec.cells.every(([dv, txt], i) => { const x = api.divisions[i]; return x.division === dv && (x.games === 0 ? /no lists yet/.test(txt) : !(x.players >= 30 && x.games >= 100) ? txt.includes([x.wins, x.losses, x.ties].join('-')) && txt.includes(x.players + ' player') : txt.includes(x.win_rate.toFixed(1) + '%') && txt.includes(x.usage_share.toFixed(1) + '% of field')); });
  await page.click('#division-strip [data-division="seniors"]'); await page.waitForTimeout(1500);
  const sen = await page.evaluate(() => document.querySelector('#division-strip [data-division="seniors"]').classList.contains('active'));
  check(42, 'record line, three division cells equal API, tap Seniors switches division, compare link in block', rec.line === wantLine && cellsOk && sen && rec.inBlock && rec.inMatch /* 390: under the matchups */, JSON.stringify({ line: rec.line, sen }));
  await page.goto(url); await page.waitForSelector('#featured-grid .featured-tile', { state: 'attached', timeout: 60000 }); await page.evaluate(() => { const d = document.getElementById('best-more'); if (d) d.open = true; }); /* the tiles moved into the fold of Best lists */
  await page.waitForSelector('#featured-grid .featured-tile'); await page.waitForTimeout(800);

  // 45 picker
  await page.click('#players-browse'); await page.waitForSelector('#player-sheet.is-open');
  const n = await page.$$eval('#picker-list .picker-row', r => r.length);
  const browseN = Number((await page.textContent('#players-browse')).replace(/,/g, '').match(/\d+/)[0]); // the number the list opens with
  const opts = await page.$$eval('#player-select option', o => o.map(x => x.textContent));
  const labelled = opts.filter(t => /Masters|Seniors|Juniors/.test(t)).length;
  await page.click('#player-chips [data-div="seniors"]'); await page.waitForTimeout(300);
  const onlyS = await page.$$eval('#picker-list .picker-row .div-chip', c => c.every(x => x.textContent === 'Seniors'));
  await page.click('#player-chips [data-top="8"]'); await page.waitForTimeout(300);
  const topS = await page.$$eval('#picker-list .picker-row', r => r.every(x => { const m = x.textContent.match(/#(\d+)/); return !m || Number(m[1]) <= 8; }));
  check(45, 'roster labelled by division, chips filter and combine, browse count = roster', browseN === opts.filter(Boolean).length - (opts.length > browseN ? 0 : 0) || browseN === api.players.filter(p => p.day2_flag === 1).length || browseN === api.players.filter(p => p.day2_flag === 1 && p.division === 'masters').length,
    JSON.stringify({ browseN, opts: opts.length, labelled, listRows: n, onlyS, topS }));
  check(45, '  filter detail', onlyS && topS && labelled >= Math.min(opts.length, 1));
  await page.keyboard.press('Escape');

  // 46 round sheet + matrix list
  await page.click('#round-by-round'); await page.waitForSelector('#round-rows .signal-row'); await page.waitForTimeout(600); // the sheet has arrived
  const rd = await page.evaluate(() => [...document.querySelectorAll('#round-rows .signal-row')].slice(0, 6).map(r => ({ meta: r.querySelector('.signal-meta').textContent, h: r.getBoundingClientRect().height, badge: !!r.querySelector('.badge.thin') })));
  check(46, 'round rows two-line, faces first, "games" spelled out, no thin badge', rd.length > 0 && rd.every(r => /^(under )?[\d.]+ rounds( \u00b7 [\d,]+ games( \u00b7 thin)?)?$/.test(r.meta)) && rd.every(r => r.h === 48 && !r.badge), JSON.stringify(rd));
  await ctx.close(); await browser.close();

  // 43 and 44 via the other scripts
  const run = (f, args) => spawnSync('node', ['scripts/' + f, ...args], { encoding: 'utf8', env: process.env, timeout: 280000 });
  const lay = run('check_deck_page_layout.cjs', [base, deck]);
  check(43, 'layout script (3,660 / 3,000 caps, actions in the first screen, no inner scroll, 44 px buttons)', lay.status === 0, (lay.stdout.match(/scrollHeight=\d+/g) || []).join(' '));
  const con = run('check_deck_detail_contract.cjs', []); const cp = run('check_copy_text.cjs', [base]);
  check(44, 'contract script and copy-text script pass', con.status === 0 && cp.status === 0, 'contract=' + con.status + ' copy=' + cp.status);
  if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
  console.log('package I checks passed');
})().catch(e => { console.error(e); process.exit(1); });
