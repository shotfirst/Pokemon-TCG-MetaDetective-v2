/* One rule: a deck name or its picture opens that deck, on what one was looking at.
   Walks every place at 390 and 1440 and ends on the deck page with the right
   division and event. node scripts/check_deck_anywhere.cjs http://localhost:5082 [division] [event id] */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001', DIV = process.argv[3] || 'juniors', EV = process.argv[4] || '22';
let failures = 0, skipped = 0;
const say = (state, n, v) => { console.log(state + ' ' + n + (v !== undefined ? ' [' + (typeof v === 'string' ? v : JSON.stringify(v)) + ']' : '')); if (state === 'FAIL') failures++; if (state === 'SKIP') skipped++; };
const wait = (p, ms) => p.waitForTimeout(ms);
// place: [name, page, prep (runs in the page, may be async), selector of the name or picture, own scope?]
const open1 = "document.querySelector('#mobile-matchup-list details:not([open]) .md-bw').click()";
const PLACES = {
  390: [
    ['dashboard field list', '/', '', '#scatter-bar-list .bar-name'],
    ['dashboard art card name', '/', '', '#insights-carousel .ic-arch'],
    ['dashboard matchups by deck, name', '/', '', '#mobile-matchup-list .md-name'],
    ['dashboard matchups by deck, picture', '/', '', '#mobile-matchup-list .md-art'],
    // A name with its win rate is a matchup: it opens the matchup, which links both decks.
    ['dashboard matchups by deck, a matchup row, then its deck', '/', open1 + "; setTimeout(() => document.querySelector('#mobile-matchup-list details[open] .signal-row').click(), 300)", '.sheet.is-open a[href^="/decks/"]'],
    ['dashboard conversion row', '/', '', '#conversion-grid .cv-name'],
    ['decks row', '/decks', '', '#decks-table .archetype-link'],
    ['decks row detail, Best 5 lists', '/decks', "document.querySelector('#decks-table .row-expand').click()", '#decks-table .deck-row-detail:not([hidden]) a.deck-act', 'hash'],
    ['players winners, deck', '/players', '', '#winners-list .win-deck .deck-jump', 'own'],
    ['players finishes, deck', '/players?tournament=' + EV, '', '#players-table .archetype-link'],
    ['player page, own deck', '/players/@player', '', '.pm-rest .archetype-link', 'own'],
    ['player page, opponent deck', '/players/@player', '', '#rounds-table .archetype-link', 'own'],
    ['player page, other events', '/players/@player', '', '#also-list .deck-jump', 'own'],
    ['matches, deck', '/matches', '', '#matches-list a.mrow-deck'],
    ['matches, a deck chosen', '/matches?archetype=Dragapult', '', '#matches-list a[href^="/decks/"]'],
    ['compare row, deck', '/compare', '', '#compare-m-body .cmp-deck'],
    ['compare gap row, deck', '/compare', '', '#compare-gap-rows .cmp-gaprow-name'],
    ['compare answer, deck', '/compare', '', '#compare-answer .cmp-ans-deck'],
    ['deck page, opponent', '/decks/@deck', '', '#signals-wins .signal-name-text, #signals-struggles .signal-name-text'],
    ['deck page, next deck', '/decks/@deck', '', '#deck-next-btn:not([disabled])'],
  ],
  1440: [
    ['board row name', '/', '', '#matchup-matrix .mx-rowlink .matrix-row-text'],
    ['board row picture', '/', '', '#matchup-matrix .mx-rowlink .mx-row-thumb'],
    ['board column head', '/', '', '#matchup-matrix .mx-collink'],
    ['board line, Open deck', '/', "document.querySelector('#matchup-matrix .mx-rowmore').click()", '#matchup-matrix .mx-line a.btn'],
    ['board line, Best 5 lists', '/', "document.querySelector('#matchup-matrix .mx-rowmore').click()", '#matchup-matrix .mx-line a.deck-act', 'hash'],
    ['dashboard deck table', '/', '', '#archetype-table .archetype-link'],
    ['dashboard callout', '/', '', '.pick-name'],
    ['dashboard conversion row', '/', '', '#conversion-grid .cv-name'],
    ['dashboard counter picks', '/', '', '#amm-stats .amm-deck'],
    ['dashboard art card name', '/', '', '#insights-carousel .ic-arch'],
    ['decks row', '/decks', '', '#decks-table .archetype-link'],
    ['players winners, deck', '/players', '', '#winners-list .win-deck .deck-jump', 'own'],
    ['players finishes, deck', '/players?tournament=' + EV, '', '#players-table .archetype-link'],
    ['player page, opponent deck', '/players/@player', '', '#rounds-table .archetype-link', 'own'],
    ['matches, deck', '/matches', '', '#matches-table .archetype-link'],
    ['compare table, deck', '/compare', '', '#compare-table .archetype-link'],
    ['compare gap row, deck', '/compare', '', '#compare-gap-rows .cmp-gaprow-name'],
    ['deck page, opponent', '/decks/@deck', '', '#signals-wins .signal-name-text, #signals-struggles .signal-name-text'],
  ],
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
        if (at !== url || true) { await p.goto(url); await wait(p, /\/decks\/|\/$/.test(path) ? 4500 : 3000); at = url; }
        if (prep) { await p.evaluate(prep); await wait(p, 1500); }
        const el = p.locator(sel).locator('visible=true').first();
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
      say((await p.locator('#matchup-matrix .matrix-col-label-wrap.is-sorted').count()) === 1 && p.url() === here ? 'PASS' : 'FAIL', '1440 the mark under a column sorts and stays on the page');
      await p.locator('#matchup-matrix button.matrix-cell').first().click(); await wait(p, 1200);
      say(await p.locator('#pair-sheet.is-open').count() === 1 ? 'PASS' : 'FAIL', '1440 a cell still opens the matchup');
      const acts = await p.locator('#pair-sheet #pair-actions a[href^="/decks/"]').count();
      say(acts >= 1 ? 'PASS' : 'FAIL', '1440 the matchup links its decks', acts);
      // Keyboard: the link and the arrow are two stops, each with one meaning.
      const kb = await p.evaluate(() => { const h = document.querySelector('#matchup-matrix .matrix-axis-label'); return [h.querySelector('a.mx-rowlink').tabIndex, h.querySelector('button.mx-rowmore').getAttribute('aria-label')]; });
      say(kb[0] === 0 && /beats and loses/.test(kb[1]) ? 'PASS' : 'FAIL', '1440 the name is a link and the arrow a named button', kb);
    }
    // A list in hand: open a deck's detail (phone: the Decks row; desktop: the board line), Copy list.
    await p.goto(base + (phone ? '/decks' : '/')); await wait(p, phone ? 3500 : 5000);
    await p.evaluate(phone => document.querySelector(phone ? '#decks-table .row-expand' : '#matchup-matrix .mx-rowmore').click(), phone); await wait(p, 1500);
    const copy = p.locator(phone ? '#decks-table .deck-row-detail:not([hidden]) [data-deck-copy]' : '#matchup-matrix .mx-line [data-deck-copy]').first();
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
