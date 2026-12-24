/* "Start your list": the tiles, their group heads, the total and the copied text are the
 * same cards, whatever you do. Also: Fill never turns into Reset, a swap at 60, the four
 * tiles of the matchups, the rounds bar and its way in, a failed call that says so.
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
    // The count is said once, inside the picture; the stepper stands around it and never on it (study/PLAN-v3-ADDENDUM.md D4). Since wave 4 the two are one
    // pill on the picture's foot (study/AD-2.md 25: "steppers sit on the card, bottom edge, as a 32 px pill: minus, count, plus"), so what is measured is ink against ink.
    const pills = await page.evaluate(() => [...document.querySelectorAll('#consensus-list .wall-card')].filter(c => c.offsetHeight).map(c => {
      const box = e => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; }, step = c.querySelector('.bd-step'), art = c.querySelector('.art-card');
      const counts = [...c.querySelectorAll('.qty-badge, .bd-count')].filter(e => e.checkVisibility() && e.getBoundingClientRect().width), marks = step ? [...step.querySelectorAll('[data-bd-step] svg')].map(box) : [];
      if (counts.length !== 1 || marks.length !== 2 || !art) return 'parts ' + counts.length + '/' + marks.length;
      const g = document.createRange(); g.selectNodeContents(counts[0]); const n = box(g), a = box(art);
      if (c.querySelector('.qty') && counts[0].textContent.trim() !== c.querySelector('.qty').textContent.trim()) return 'another count';
      if (n.l < a.l || n.r > a.r + 1 || n.t < a.t || n.b > a.b + 1) return 'outside the picture';
      if (marks.some(m => m.l < n.r && m.r > n.l && m.t < n.b && m.b > n.t)) return 'on the count';
      return [...step.querySelectorAll('[data-bd-step]')].some(b => b.offsetHeight < 43.5 && innerWidth < 1024) ? 'small' : ''; }).filter(Boolean));
    check(l + ': the stepper never stands on the count', !pills.length, pills.slice(0, 4));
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
  // The answer to "who do I beat" is a module of four tiles (study/checks-to-change.md, check_deck_build 118 to 131:
  // "module of four tiles; every deck in it also stands in ?view=matchups; a tile opens the matchup").
  const arrived = page => page.waitForFunction(() => { if (document.getAnimations().some(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity)) return false; const h = document.documentElement.scrollHeight, same = window.__h === h; window.__h = h; return same; }, null, { polling: 250, timeout: 20000 });
  let page;
  for (const width of [390, 1440]) {
    const w = width < 700 ? 'phone' : 'desktop';
    page = await open(DECKS[0], 'masters', width); await arrived(page);
    const beats = await page.evaluate(() => ({ text: document.getElementById('ref-beats-h').textContent, top: document.getElementById('ref-beats-h').getBoundingClientRect().top + scrollY,
      tiles: [...document.querySelectorAll('#ref-pairs a.tile')].map(t => [t.querySelector('.t-label').textContent, t.dataset.opp, t.querySelector('.tile-name').textContent.trim(), t.querySelector('.tile-num').textContent]) }));
    check(w + ': ' + beats.text, /^(Beats .+\.( Loses to .+\.)?|Loses to .+\.)$/.test(beats.text) && beats.top < 781 && beats.tiles.length >= 1 && beats.tiles.length <= 4 && beats.tiles.every(t => (t[0] === 'Beats' ? parseInt(t[3], 10) > 50 : t[0] === 'Loses to' && parseInt(t[3], 10) < 50)) && beats.tiles.some(t => beats.text.includes(t[2])), beats);
    // Rates by division stand in The numbers at both widths (same row, 120 and 135: "one fold").
    const fold = await page.evaluate(() => { const f = document.getElementById('ref-numbers'), shut = !f.open; f.open = true; return { shut, facts: [...document.querySelectorAll('#ref-numbers #p1-division-facts .fact')].map(e => e.innerText.replace(/\s+/g, ' ')),
      after: !!(document.getElementById('signals-body').compareDocumentPosition(f) & 4), other: document.querySelectorAll('#p1-division-facts').length }; });
    check(w + ': rates by division in The numbers, under the matchups', fold.shut && fold.after && fold.other === 1 && ['Masters', 'Seniors', 'Juniors'].every((d, i) => new RegExp('(\\d%|\\d+-\\d+-\\d+|\u2014) ' + d).test(fold.facts[i])), fold);
    // Your rounds: the bar is a picture, the button under it is the one way in (study/COMPONENT-LOGIC.md 5: "rounds bar ... Who you will meet, the button under the bar"; never "bar parts 6 to 20 px wide as buttons").
    const bar = await page.evaluate(() => { const b = document.querySelector('#rounds-strip .rounds-bar'), go = document.getElementById('ref-rounds-more'); go.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = go.getBoundingClientRect();
      return { role: b.getAttribute('role'), says: b.getAttribute('aria-label'), pressed: document.querySelectorAll('#rounds-strip .rounds-track :is(a, button, [tabindex])').length, h: r.height, gap: r.top - b.getBoundingClientRect().bottom, word: go.textContent.trim(),
        hits: [4, r.width / 2, r.width - 4].every(x => { const e = document.elementFromPoint(r.left + x, r.top + r.height / 2); return !!e && e.closest('#ref-rounds-more') === go; }) }; });
    check(w + ': the rounds bar is a picture with one way in under it, 44 px or more', bar.role === 'img' && /rounds/.test(bar.says) && !bar.pressed && bar.h >= 44 && bar.gap >= 0 && bar.hits && bar.word === 'Who you will meet', bar);
    await page.click('#ref-rounds-more'); await page.waitForSelector('#view-rounds:not([hidden]) #round-rows .item', { timeout: 20000 }).catch(() => {});
    check(w + ': a press on it opens Who you will meet, with an address', /view=rounds/.test(page.url()) && await page.evaluate(() => document.getElementById('vr-h').checkVisibility() && document.querySelectorAll('#round-rows .item').length > 0), page.url());
    await page.goBack(); await page.waitForFunction(() => !/view=/.test(location.search)); await arrived(page);
    await page.click('#ref-pairs a.tile'); await page.waitForSelector('.sheet.is-open');
    check(w + ': a tile opens the matchup', await page.evaluate(n => { const s = document.querySelector('#pair-sheet.is-open'); return !!s && s.textContent.includes(n) && /matchup=/.test(location.search); }, beats.tiles[0][2]), page.url());
    await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('.sheet.is-open'));
    await page.click('#matchups-see-all'); await page.waitForSelector('#vm-rows .row-m');
    check(w + ': every deck of the tiles stands in all matchups', await page.evaluate(names => { const rows = [...document.querySelectorAll('#vm-rows .row-m')].map(e => e.dataset.opp); return names.every(n => rows.includes(n)); }, beats.tiles.map(t => t[1])), beats.tiles);
    check(w + ': no page errors', !page.errs.length, page.errs);
    await page.context().close();
  }

  // The best lists do not load: nobody says there are none.
  page = await open(DECKS[0], 'masters', 390, p => p.route('**/api/decks/*/best?*', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' })));
  // The line right over the button names the list (study/COMPONENT-LOGIC.md 2b: one word on the button), so it says it there.
  const says = () => document.querySelector('.ref-best-line').textContent + ' ' + document.getElementById('da-copy').textContent;
  await page.waitForFunction(() => /did not load/.test(document.querySelector('.ref-best-line').textContent), null, { timeout: 15000 }).catch(() => {});
  const lost = [await page.evaluate(says), await page.evaluate(() => document.getElementById('da-copy').disabled)];
  check('failed call: the copy button waits and says so', /Copy best list/.test(lost[0]) && /did not load/.test(lost[0]) && lost[1], lost);
  await page.context().close();
  // Lists from other events have a view of their own (study/checks-to-change.md: "?view=lists"): nothing one can press stands on its title.
  page = await open(DECKS[0], 'masters', 390); await page.goto(base + '/decks/' + encodeURIComponent(DECKS[0]) + '?division=masters&view=lists', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#lv-featured [data-player-id]', { timeout: 60000 }); await arrived(page);
  const over = await page.evaluate(() => { const h = [...document.querySelectorAll('h1')].find(e => e.checkVisibility()), t = h.getBoundingClientRect(), box = h.closest('section') || document.getElementById('main');
    return { title: h.textContent, on: [...box.querySelectorAll('a, button, select, input')].filter(e => e.checkVisibility() && !h.contains(e)).filter(e => { const r = e.getBoundingClientRect(); return r.height && r.top < t.bottom && r.bottom > t.top && r.left < t.right && r.right > t.left; }).map(e => e.id || e.className) }; });
  check('phone: nothing to press stands on the title of the lists', /lists/.test(over.title) && !over.on.length, over);
  await browser.close();
  console.log(failures ? failures + ' failed' : 'all good');
  process.exit(failures ? 1 : 0);
})();
