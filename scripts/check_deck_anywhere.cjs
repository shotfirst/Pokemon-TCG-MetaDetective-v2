/* One rule: a deck name or its picture opens that deck, on what one was looking at.
   Walks every place at 390 and 1440 and ends on the deck page with the right
   division and event. node scripts/check_deck_anywhere.cjs http://localhost:5082 [division] [event id] */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001', DIV = process.argv[3] || 'juniors', EV = process.argv[4] || '22';
let failures = 0, skipped = 0;
const say = (state, n, v) => { console.log(state + ' ' + n + (v !== undefined ? ' [' + (typeof v === 'string' ? v : JSON.stringify(v)) + ']' : '')); if (state === 'FAIL') failures++; if (state === 'SKIP') skipped++; };
const wait = (p, ms) => p.waitForTimeout(ms);
// Every answer is in and nothing grows any more.
const ready = async p => { await p.waitForFunction(() => window.MetaScope && MetaScope.loads && !MetaScope.loads._open.size && document.readyState === 'complete' && (() => { const h = document.documentElement.scrollHeight, same = window.__h === h; window.__h = h; return same; })(), null, { polling: 300, timeout: 15000 }).catch(() => {}); await p.waitForTimeout(300); };
// place: [name, page, prep (runs in the page: what one opens first), selector of the name, picture or way on, own scope?]
// Since wave 2 a row opens in place and its opened row holds the way on (study/checks-to-change.md 2: "Per place: open the row, press Open deck;
// slides, tiles, podium and Top 10 rows stay direct"). fold() opens the section that holds a list, row() the first closed row in it.
const fold = id => "{ const f = document.querySelector('" + id + "').closest('details.fold') || document.querySelector('" + id + " details.fold'); if (f) { f.open = true; f.scrollIntoView(); } }";
const row = (list, sel) => "{ const d = document.querySelector('" + list + " " + (sel || 'details.row-l, ' + list + ' details.row-m') + "'); if (d) d.querySelector('summary').click(); }";
const later = (a, b) => a + "; setTimeout(() => " + b + ", 900)";
const BY = 'a[href^="/decks/"]';
const SHARED = [
  ['dashboard lead slide, Open deck', '/', '', '#insights-carousel a.insight-open'],
  ['dashboard lead slide, its back, Best 5 lists', '/', "document.querySelector('#insights-carousel .ic-flip').click()", '#insights-carousel a.deck-act', 'hash'],
  ['dashboard highlighted tile', '/', fold('#callout-stack'), '#callout-stack a.tile'],
  ['dashboard field row, Open deck', '/', row('#scatter-bar-list'), '#scatter-bar-list details[open] ' + BY],
  ['dashboard Day 2 row, Open deck', '/', row('#conversion-grid'), '#conversion-grid details[open] ' + BY],
  ['dashboard Top 10 row', '/', fold('#archetype-rows'), '#archetype-rows a.view-row, #archetype-table ' + BY],
  ['decks row, Open deck', '/decks', row('#decks-table'), '#decks-table details[open] a:has-text("Open deck"), #decks-rail a:has-text("Open deck")'],
  ['decks row, Best 5 lists', '/decks', row('#decks-table'), '#decks-table details[open] a:has-text("Best 5"), #decks-rail a:has-text("Best 5")', 'hash'],
  ['decks map, a deck', '/decks', fold('#decks-map-chart'), '#decks-map-chart a.map-mark'],
  ['players standings row, Open deck', '/players', row('#players-rows'), '#players-rows details[open] ' + BY, 'own'],
  ['players of one event, Open deck', '/players?tournament=' + EV, row('#players-rows'), '#players-rows details[open] ' + BY],
  ['player page, own deck', '/players/@player', '', 'a#player-scene, #player-scene ' + BY, 'own'],
  ['player page, opponent deck', '/players/@player', row('#rounds-list'), '#rounds-list details[open] ' + BY, 'own'],
  ['matches row, a deck', '/matches', row('#matches-list'), '#matches-list details[open] ' + BY],
  ['matches, a deck chosen', '/matches?archetype=Dragapult', row('#matches-list'), '#matches-list details[open] ' + BY],
  ['matches, the chosen deck in the lead', '/matches?archetype=Dragapult', '', '#matches-pick a.ma-who-deck'],
  ['compare tile, the way to the deck', '/compare', "document.querySelector('#compare-m-body details > summary, #compare-m-body .cmp-tile button, #compare-m-body button').click()", '#compare-m-body ' + BY + ', .sheet.is-open ' + BY],
  ['top cut row, the deck', '/top', row('#et-deck-list'), '#et-deck-list details[open] ' + BY, 'own'],
  ['deck page, matchup row, Open deck', '/decks/@deck', row('#signals-body'), '#signals-body details[open] ' + BY],
  ['deck page, matchup tile, its sheet', '/decks/@deck', later(row('#signals-body'), "(document.querySelector('#ref-pairs a.tile') || document.querySelector('#signals-body details[open] [data-p1-games]')).click()"), '#pair-sheet.is-open ' + BY],
  ['deck page, next deck', '/decks/@deck', '', '#deck-next-btn:not([disabled])'],
];
const PLACES = {
  390: SHARED.concat([
    ['dashboard matchups by deck, name', '/', fold('#mobile-matchup-list'), '#mobile-matchup-list .md-name'],
    ['dashboard matchups by deck, picture', '/', fold('#mobile-matchup-list'), '#mobile-matchup-list .md-art'],
    ['dashboard matchups by deck, a matchup row, then its deck', '/', later(fold('#mobile-matchup-list'), "(document.querySelector('#mobile-matchup-list details[open] a.mm-row') || document.querySelector('#mobile-matchup-list a.mm-row')).click()"), '.sheet.is-open ' + BY],
  ]),
  1440: SHARED.concat([
    // The name of a board row opens its line; both ways to the deck stand in it.
    ['board line, Open deck', '/', "document.querySelector('#matchup-matrix .mx-rowmore').click()", '#matchup-matrix .mx-line ' + BY + ':not([href*="#best"])'],
    ['board line, Best 5 lists', '/', "document.querySelector('#matchup-matrix .mx-rowmore').click()", '#matchup-matrix .mx-line a:has-text("Best 5")', 'hash'],
  ]),
};
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const errors = [];
  for (const width of [390, 1440]) {
    const phone = width < 700;
    const ctx = await browser.newContext(phone ? { viewport: { width, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width, height: 900 } });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(String(e).slice(0, 140)));
    // The scope one is looking at: one event, one division. It stays in the tab.
    await p.goto(base + '/?t=' + EV + '&division=' + DIV); await wait(p, 5000);
    const ids = await p.evaluate(async ([ev, div]) => {
      const r = await (await fetch('/api/players?tournament=' + ev + '&division=' + div + '&limit=5')).json();
      const rows = (r.data && (r.data.rows || r.data.players || r.data)) || [];
      const one = rows.find(x => x.deck_archetype && !/^unknown$/i.test(x.deck_archetype)) || {};
      return { player: one.id, deck: one.deck_archetype };
    }, [EV, DIV]);
    let at = '';
    for (const [name, path, prep, sel, kind] of PLACES[width]) {
      const label = width + ' ' + name;
      try {
        const url = base + path.replace('@player', ids.player).replace('@deck', encodeURIComponent(ids.deck || 'Dragapult'));
        if (at !== url || true) { await p.goto(url); await ready(p); at = url; }
        if (prep) { await p.evaluate(prep); await ready(p); }
        const el = p.locator(sel).locator('visible=true').first();
        await el.waitFor({ timeout: 4000 }).catch(() => {});
        if (!(await el.count())) { say('SKIP', label, 'nothing to press here in this scope'); continue; }
        const want = await el.evaluate((e, [div, ev, kind]) => {
          const box = e.closest('[data-deck-division], [data-deck-t]'), b = document.body.dataset;
          return kind !== 'own' ? { division: div, t: ev }
            : { division: (box && box.dataset.deckDivision) || b.deckDivision || div, t: (box && box.dataset.deckT) || b.deckT || ev };
        }, [DIV, EV, kind]);
        await el.scrollIntoViewIfNeeded();
        const from = new URL(p.url()).pathname;
        if (phone) await el.tap({ timeout: 5000 }); else await el.click({ timeout: 5000 });
        await p.waitForURL(u => u.pathname.startsWith('/decks/') && u.pathname !== from, { timeout: 8000 });
        const u = new URL(p.url()), got = { division: u.searchParams.get('division'), t: u.searchParams.get('t') };
        const ok = got.division === String(want.division) && got.t === String(want.t) && (kind !== 'hash' || u.hash === '#best-lists');
        say(ok ? 'PASS' : 'FAIL', label, u.pathname + u.search + u.hash);
      } catch (e) { say('FAIL', label, String(e).split('\n')[0].slice(0, 120) + ' at ' + p.url().replace(base, '')); }
    }
    // What must stay: the row's own line, the sort, the matchup behind a cell.
    if (!phone) {
      await p.goto(base + '/'); await wait(p, 5000);
      const here = p.url();
      await p.locator('#matchup-matrix .mx-rowmore').first().click(); await wait(p, 600);
      say((await p.locator('#matchup-matrix .mx-line').count()) === 1 && p.url() === here ? 'PASS' : 'FAIL', '1440 the arrow beside a name opens the line and stays on the page');
      await p.locator('#matchup-matrix .mx-colsort').nth(1).click(); await wait(p, 600);
      say((await p.locator('#matchup-matrix .mx-colsort[aria-pressed="true"]').count()) === 1 && p.url() === here ? 'PASS' : 'FAIL', '1440 the mark under a column sorts and stays on the page');
      await p.locator('#matchup-matrix button.matrix-cell').first().click(); await wait(p, 1200);
      say(await p.locator('#pair-sheet.is-open').count() === 1 ? 'PASS' : 'FAIL', '1440 a cell still opens the matchup');
      const acts = await p.locator('#pair-sheet #pair-actions a[href^="/decks/"]').count();
      say(acts >= 1 ? 'PASS' : 'FAIL', '1440 the matchup links its decks', acts);
      // Keyboard: a board row is one stop with one meaning (study/COMPONENT-LOGIC.md 2: "One target for one way"; never "a second target in the row"); the link to the deck stands in its open line.
      const kb = await p.evaluate(() => [...document.querySelectorAll('#matchup-matrix .mx-rowmore')].map(b => { const r = b.closest('.mx-row'); return [b.tagName, b.getAttribute('aria-label') || b.textContent.trim(), b.getAttribute('aria-expanded') === 'true' ? 0 : r.querySelectorAll('a').length, b.tabIndex]; }));
      say(kb.length > 0 && kb.every(k => k[0] === 'BUTTON' && /beats and loses/.test(k[1]) && !k[2]) && kb.filter(k => k[3] === 0).length >= 1 ? 'PASS' : 'FAIL', '1440 a board row is one named button', kb.slice(0, 3));
    }
    // A list in hand: open a deck's row on Decks (phone: in place; desktop: the rail beside the list), Copy list.
    await p.goto(base + '/decks'); await ready(p);
    await p.evaluate(() => document.querySelector('#decks-table details.deck-row > summary').click()); await ready(p);
    const copy = p.locator('#decks-table details.deck-row[open] [data-deck-copy], #decks-rail [data-deck-copy]').locator('visible=true').first();
    if (await copy.count()) {
      if (phone) await copy.tap(); else await copy.click();
      await wait(p, 1500);
      const clip = await p.evaluate(() => navigator.clipboard.readText()).catch(() => '');
      const total = (clip.match(/^(\d+) /gm) || []).reduce((s, x) => s + parseInt(x, 10), 0);
      say(/^Pok\u00e9mon: \d+/.test(clip) && total === 60 ? 'PASS' : 'FAIL', width + ' Copy list: two taps, 60 cards on the clipboard', { total, said: await copy.innerText() });
    } else say('FAIL', width + ' Copy list is in the open row of Decks');
    await ctx.close();
  }
  say(errors.length ? 'FAIL' : 'PASS', 'no script errors', errors.slice(0, 3));
  await browser.close();
  console.log(failures ? failures + ' FAILED' : 'ALL PASS' + (skipped ? ', ' + skipped + ' skipped' : ''));
  process.exit(failures ? 1 : 0);
})();
