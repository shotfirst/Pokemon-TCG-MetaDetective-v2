/* "Start your list": the tiles, their group heads, the total and the copied text are the
 * same cards, whatever you do. Also: Fill never turns into Reset, a swap at 60, the line
 * in the phone head, a failed call that says so.
 *   node scripts/check_deck_build.cjs [base] [deck,deck,deck] */
const path = require('node:path');
const base = process.argv[2] || 'http://localhost:5000';
const DECKS = (process.argv[3] || 'Dragapult,Alakazam,Mega Excadrill').split(',');
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) {
  ({ chromium } = require(path.join(process.cwd(), 'scripts/node_modules/playwright')));
}
let failures = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || detail === undefined ? '' : '  [' + JSON.stringify(detail) + ']')); if (!ok) failures += 1; };

(async () => {
  const browser = await chromium.launch();
  // view: 'edit' opens the list editor, a view with its own address (wave 2: study/checks-to-change.md, check_deck_build 53 to 107).
  const open = async (deck, division, width, before, view) => {
    const ctx = await browser.newContext({ viewport: { width, height: width < 700 ? 844 : 900 }, isMobile: width < 700, hasTouch: width < 700 });
    await ctx.addInitScript(() => { window.__copied = ''; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { window.__copied = t; } } }); });
    const page = await ctx.newPage();
    page.errs = [];
    page.on('pageerror', e => page.errs.push(String(e)));
    if (before) await before(page);
    await page.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=' + division + (view ? '&view=' + view : ''), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#consensus-list .core-grid', { timeout: 60000 });
    if (view) await page.waitForSelector('#bd-go', { timeout: 60000 });
    else await page.waitForFunction(() => /#|yet|not load/.test((document.querySelector('#deck-actions .da-whose') || {}).textContent || ''), null, { timeout: 60000 });
    return page;
  };
  const press = (page, sel) => page.evaluate(s => document.querySelector(s).click(), sel);
  // Tiles, heads, title and copied text as sorted "n name" lines.
  const read = async page => {
    await page.waitForTimeout(650); // the numbers count to their value
    await press(page, '#copy-consensus-btn');
    await page.waitForTimeout(60);
    return page.evaluate(() => {
      const grid = document.querySelector('#consensus-list .core-grid'), tiles = {}, sums = {}, heads = {};
      let group = '';
      [...grid.children].forEach(e => {
        if (e.matches('.core-type-head')) { group = e.dataset.bdGroup; heads[group] = Number(e.textContent.match(/· (\d+)/)[1]); sums[group] = 0; return; }
        const n = Number(e.querySelector('.qty').textContent), name = e.querySelector('.name').textContent;
        if (n) tiles[name] = (tiles[name] || 0) + n;
        sums[group] += n;
      });
      const text = {};
      window.__copied.split('\n').forEach(l => { const m = l.match(/^(\d+) (.+?)(?: [A-Z][A-Z0-9-]{1,6} [A-Z0-9]+)?$/); if (m) text[m[2]] = (text[m[2]] || 0) + Number(m[1]); });
      const flat = o => Object.keys(o).sort().map(k => o[k] + ' ' + k).join('; '), sum = o => Object.values(o).reduce((a, b) => a + b, 0);
      return { tiles: flat(tiles), text: flat(text), n: sum(tiles), copied: sum(text), heads: flat(heads), sums: flat(sums),
        total: Number(document.querySelector('[data-bd-total]').textContent.match(/· (\d+)/)[1]), bar: Number(document.querySelector('.bd-n').textContent),
        title: document.querySelector('#build-section .headline').textContent, go: document.getElementById('bd-go').textContent, act: document.getElementById('bd-go').dataset.bdAct };
    });
  };
  const same = (label, r, want) => {
    check(label + ': tiles and copied text are the same cards', r.tiles === r.text, r);
    check(label + ': heads, tiles, total, bar agree' + (want ? ' on ' + want : ''), r.heads === r.sums && [r.copied, r.total, r.bar].every(x => x === r.n) && (!want || r.n === want), r);
    check(label + ': the title and the button fit the count', r.n === 60 ? r.title === 'Your 60 is ready' && /^(Copy your 60|Copied 60)/.test(r.go) : r.go === 'Fill ' + (60 - r.n) && (r.title.includes('are yours') || r.title.includes((60 - r.n) + (r.n === 59 ? ' card to go' : ' cards to go')) || /start from these/.test(r.title)), r);
    check(label + ': the button in Fill\'s place never resets', r.act === (r.n === 60 ? 'copy' : 'fill'), r.act);
  };
  const plus = '#flex-top .bd-row [data-bd-step="1"]:not([aria-disabled])';

  for (const division of ['masters', 'juniors']) for (const deck of DECKS) {
    const page = await open(deck, division, division === 'masters' ? 390 : 1440, null, 'edit'), l = deck + ' ' + division;
    same(l + ', core', await read(page));
    // Fill, and a second tap at once in the same place.
    await press(page, '#bd-go'); await press(page, '#bd-go');
    const full = await read(page);
    same(l + ', Fill tapped twice', full, 60);
    // At 60 a plus asks what goes out.
    const got = await page.evaluate(s => { const b = document.querySelector(s); if (!b) return null; b.click(); return b.closest('[data-bd-key]').dataset.bdKey; }, plus);
    check(l + ': plus works at 60', !!got);
    if (got) {
      await page.waitForSelector('#build-swap-sheet.is-open');
      const out = await page.evaluate(() => { const b = document.querySelector('#build-swap-list [data-bd-out]'); b.click(); return b.dataset.bdOut; });
      await page.waitForFunction(() => !document.querySelector('.sheet.is-open'));
      const sw = await read(page);
      same(l + ', swap', sw, 60);
      check(l + ': the swap changed the cards', sw.text !== full.text && out !== got, [out, got]);
      check(l + ': Undo is offered', await page.evaluate(() => document.getElementById('bd-link').textContent === 'Undo' && !document.getElementById('bd-link').hidden));
      await press(page, '#bd-link');
      const back = await read(page);
      check(l + ': Undo brings the same 60 back', back.text === full.text, [back.text, full.text]);
    }
    await press(page, '#flex-top .bd-row [data-bd-step="-1"]:not([aria-disabled])');
    same(l + ', one taken out', await read(page), 59);
    await press(page, plus);
    same(l + ', one added', await read(page), 60);
    await press(page, '.bd-reset');
    const core = await read(page);
    same(l + ', Reset', core);
    // A card outside the core, added by hand, and out again. The row stays under the finger.
    const add = await page.evaluate(() => { const b = MetaScope.deckBuild, r = [...document.querySelectorAll('#flex-top .bd-row')].find(x => !b.core[x.dataset.cardKey]); return r && r.dataset.cardKey; });
    if (add) {
      const move = d => page.evaluate(([k, d]) => {
        const b = [...document.querySelectorAll('#flex-top .bd-row')].find(x => x.dataset.cardKey === k).querySelector('[data-bd-step="' + d + '"]');
        b.scrollIntoView({ block: 'center', behavior: 'instant' });
        const y = b.getBoundingClientRect().top; b.click(); return Math.abs(b.getBoundingClientRect().top - y);
      }, [add, d]);
      const jump = await move(1);
      const one = await read(page);
      same(l + ', a new card', one, core.n + 1);
      check(l + ': the pressed row stays under the finger', jump < 2, jump);
      await move(-1);
      const gone = await read(page);
      check(l + ': taken out, the core again', gone.text === core.text && gone.tiles === core.tiles, gone);
    }
    check(l + ': the stepper never stands on the count', await page.evaluate(() => [...document.querySelectorAll('#consensus-list .wall-card')].filter(c => c.offsetHeight).every(c => { const b = c.querySelector('.qty-badge'), s = c.querySelector('.bd-step'), a = c.querySelector('.art-card'); if (!b || !s || !a) return false; const rb = b.getBoundingClientRect(), rs = s.getBoundingClientRect(), ra = a.getBoundingClientRect(); return rb.bottom <= ra.bottom + 1 && rb.right <= ra.right + 1 && rb.top >= ra.top && rs.top >= ra.bottom - 1; })));
    check(l + ': no page errors', !page.errs.length, page.errs);
    await page.context().close();
    // Edit in the deck's head takes the best list along and opens the editor.
    const head = await open(deck, division, division === 'masters' ? 390 : 1440);
    await head.waitForFunction(() => MetaScope.deckBest && (MetaScope.deckBest.top || MetaScope.deckBest.failed || MetaScope.deckBest.data), null, { timeout: 30000 }).catch(() => {});
    const want = await head.evaluate(() => MetaScope.deckBest && MetaScope.deckBest.top ? 60 : 0);
    await Promise.all([head.waitForURL(/view=edit/, { timeout: 30000 }), press(head, '#da-edit')]);
    await head.waitForSelector('#bd-go', { timeout: 60000 });
    same(l + ', Edit', await read(head), want);
    await head.context().close();
  }

  if (process.env.BUILD_ONLY) { await browser.close(); console.log(failures ? failures + ' failed' : 'all good'); process.exit(failures ? 1 : 0); }   // the list editor alone; what follows is the deck page
  // Phone: the answer to "who do I beat" in the head, a tap opens the pair.
  let page = await open(DECKS[0], 'masters', 390);
  const beats = await page.evaluate(() => {
    const p = document.getElementById('deck-beats'), r = p.getBoundingClientRect(), side = id => [...document.querySelectorAll('#signals-' + id + ' .signal-row .name, #signals-' + id + ' .signal-row')].map(x => x.textContent).join('|');
    return { text: p.textContent, bottom: r.bottom, rows: side('wins') + side('struggles'), names: [...p.querySelectorAll('button')].map(b => b.firstChild.data.trim()),
      order: !!(document.getElementById('signals-body').compareDocumentPosition(document.getElementById('record-block')) & 4) };
  });
  check('phone head: ' + beats.text, /^(Beats|Loses to) .+\d%$/.test(beats.text) && beats.bottom < 400, beats);
  check('phone head: every deck in it stands in the list below', beats.names.every(n => beats.rows.includes(n)), beats.names);
  check('phone: rates by division under the matchups', beats.order);
  // Your 9 rounds: one target of 44 px over the whole bar.
  const bar = await page.evaluate(() => { const a = document.querySelector('.rounds-all'), b = document.querySelector('.rounds-bar'); b.scrollIntoView({ block: 'center' }); const r = a.getBoundingClientRect(), q = b.getBoundingClientRect(), hit = x => document.elementFromPoint(x, q.top + q.height / 2) === a; return { h: r.height, hits: [2, 60, 150, 280, q.width - 2].every(x => hit(q.left + x)), x: q.left + q.width - 4, y: q.top + 2 }; });
  check('phone: the rounds bar is one target of 44 px', bar.h >= 44 && bar.hits, bar);
  await page.touchscreen.tap(bar.x, bar.y);
  await page.waitForTimeout(500);
  check('phone: a tap on it opens Who you will meet', await page.evaluate(() => document.getElementById('round-sheet').classList.contains('is-open')));
  await press(page, '#round-sheet .sheet-close');
  await page.waitForFunction(() => !document.querySelector('.sheet.is-open') && document.getElementById('round-sheet').hidden);
  await press(page, '#deck-beats button');
  await page.waitForTimeout(400);
  check('phone head: a tap opens the pair', await page.evaluate(n => { const s = document.querySelector('.sheet.is-open'); return !!s && s.textContent.includes(n); }, beats.names[0]));
  await page.context().close();
  page = await open(DECKS[0], 'masters', 1440);
  check('desktop: every block of the rounds bar is its own button', await page.evaluate(() => !document.querySelector('.rounds-all').offsetHeight));
  check('desktop: rates by division stay in the answer card', await page.evaluate(() => !!document.querySelector('#deck-say > #record-block') && !document.getElementById('deck-beats').offsetHeight));
  await page.context().close();

  // The best lists do not load: nobody says there are none.
  page = await open(DECKS[0], 'masters', 390, p => p.route('**/api/decks/*/best?*', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' })));
  await page.waitForTimeout(300);
  const lost = await page.evaluate(() => { const b = document.getElementById('da-copy'); return [b.textContent, b.disabled]; });
  check('failed call: the copy button waits and says so', /Copy best list/.test(lost[0]) && /did not load/.test(lost[0]) && lost[1], lost);
  await page.context().close();
  // Lists from other events: the switch is not on the title.
  page = await open(DECKS[0], 'masters', 390);
  const over = await page.evaluate(() => { document.getElementById('best-more').open = true; const a = document.querySelector('#featured-lists .section-title').getBoundingClientRect(), b = document.getElementById('lists-view').getBoundingClientRect(); return [a.bottom, b.top, b.height]; });
  check('phone: the Tiles switch stands under the title', !over[2] || over[1] >= over[0], over);
  await browser.close();
  console.log(failures ? failures + ' failed' : 'all good');
  process.exit(failures ? 1 : 0);
})();
