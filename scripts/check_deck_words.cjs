/* A deck page says what its numbers can carry, and one act has one name.
 * A deck under 30 players or 100 games shows its record, never a large rate; the tier sheet
 * agrees with the cut grade; large text keeps card names whole; the rounds open in place on a
 * phone; the four tiles of the matchup module each take their own press; every copy button names its list or says "Copy list".
 *   node scripts/check_deck_words.cjs [base] */
const fs = require('node:fs'), path = require('node:path');
const base = process.argv[2] || 'http://localhost:5000';
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { ({ chromium } = require(path.join(process.cwd(), 'scripts/node_modules/playwright'))); }
let failures = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || detail === undefined ? '' : '  [' + JSON.stringify(detail) + ']')); if (!ok) failures += 1; };
const get = async url => (await (await fetch(base + url)).json()).data;

(async () => {
  const browser = await chromium.launch();
  // Numbers and pictures have landed: no running motion, and two readings of the height are equal.
  const settled = page => page.waitForFunction(() => { if (document.getAnimations().some(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity)) return false;
    const h = document.documentElement.scrollHeight, same = window.__h === h; window.__h = h; return same && !/\u2014/.test(document.getElementById('ref-num').textContent); }, null, { polling: 250, timeout: 20000 });
  const open = async (deck, division, width, size) => {
    const page = await (await browser.newContext({ viewport: { width, height: width < 700 ? 844 : 900 }, isMobile: width < 700, hasTouch: width < 700 })).newPage();
    page.errs = []; page.on('pageerror', e => page.errs.push(String(e)));
    if (size) await page.addInitScript(s => document.addEventListener('DOMContentLoaded', () => { document.documentElement.style.fontSize = s; }), size);
    await page.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=' + division, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#consensus-list .core-grid', { timeout: 60000 });
    await page.waitForSelector('#ref-lists [data-copy]', { timeout: 60000 }); // the picked list is a card with its own Copy
    await settled(page);
    return page;
  };
  const all = await get('/api/decks?division=juniors'), rows = Array.isArray(all) ? all : all.decks || all.rows || all.archetypes || [];
  const enough = r => r.player_count >= 30 && r.games >= 100;
  const few = rows.find(r => r.archetype !== 'Unknown' && !enough(r) && r.games >= 30 && r.player_count >= 2);
  check('a Juniors deck under the floor is there to test', !!few, rows.length);
  if (few) for (const width of [390, 1440]) {
    const page = await open(few.archetype, 'juniors', width), d = await get('/api/decks/' + encodeURIComponent(few.archetype) + '?division=juniors&roster=0');
    // study/checks-to-change.md, check_deck_words 38, 41: "the scene shows the record in words under the floor, no large rate"; divisions stand in The numbers.
    const r = await page.evaluate(() => {
      document.getElementById('ref-numbers').open = true; const f = document.getElementById('ref-num'), box = f.closest('.ref-scene');
      return { big: f.textContent.trim(), label: document.getElementById('ref-num-lab').textContent.trim(), fits: f.getBoundingClientRect().right <= Math.min(innerWidth, box.getBoundingClientRect().right) - 12 && f.getClientRects().length === 1,
        cells: [...document.querySelectorAll('#p1-division-facts .fact')].map(c => ({ text: c.querySelector('.fact-num').textContent, lab: c.querySelector('.fact-lab').textContent,
          fits: [...c.children].every(e => { const g = document.createRange(); g.selectNodeContents(e); return g.getBoundingClientRect().right <= c.getBoundingClientRect().right + 1; }) })) };
    });
    const rec = x => [x.wins, x.losses, x.ties].join('-'), l = few.archetype + ' ' + width, people = n => n + (n === 1 ? ' player' : ' players');
    check(l + ': the large number is the record, with its players', r.big === rec(d.summary) && r.label.startsWith(people(d.summary.player_count)) && r.fits, r);
    check(l + ': divisions under the floor too, and they fit', r.cells.length === d.divisions.length && d.divisions.every((x, i) => !x.games || (enough({ player_count: x.players, games: x.games }) ? /%$/.test(r.cells[i].text) : r.cells[i].text === rec(x) && r.cells[i].lab.endsWith(', ' + people(x.players)))) && r.cells.every(c => c.fits), r.cells);
    const raw = await page.evaluate(() => [...document.querySelectorAll('#p1-numbers .numbers > div')].map(e => e.innerText.replace(/\s+/g, ' ')).find(t => /^Raw win rate/.test(t)));
    check(l + ': the rate stands in the full numbers with its range', /\d%, likely \d+ to \d+%$/.test(raw), raw);
    check(l + ': no page errors', !page.errs.length, page.errs);
    await page.context().close();
  }

  // The sheet and the letter: whatever the number of places, both hold.
  let page = await open('Slowking', 'masters', 390);
  const tier = (band, slots) => page.evaluate(([band, slots]) => {
    const p = MetaScope.deckDetail, d = p.state.detail, h = document.createElement('div');
    h.innerHTML = MetaScope.deckStory._tier(p, Object.assign({}, d.verdict, { tier: 1, cut_band: band, cut_slots: slots }), d.summary); return h.textContent;
  }, [band, slots]);
  const a = await tier('A', 25), none = await tier(null, 6), many = await tier('A', 40);
  check('tier sheet: 25 places are enough for a grade, the tier counts from 30', /25 top 32 places, enough for a cut grade \(A\)\. The tier counts the cut only from 30/.test(a) && !/too few/i.test(a), a);
  check('tier sheet: 6 places give no grade', /6 top 32 places\. A cut grade needs 15/.test(none), none);
  check('tier sheet: from 30 the cut is drawn', !/counts the cut only/.test(many), many);
  // The names of the head line are the four tiles now (study/checks-to-change.md, check_deck_words 67, 68: "leaves with the head line; tiles are the target").
  // At any text size: one heading of at most two lines right over them, no hole, no name cut, and a press lands on its own tile.
  const tiles = () => page.evaluate(() => {
    const h = document.getElementById('ref-beats-h'), ts = [...document.querySelectorAll('#ref-pairs a.tile')], lh = parseFloat(getComputedStyle(h).lineHeight);
    h.scrollIntoView({ block: 'start', behavior: 'instant' }); scrollBy(0, -140);
    const box = ts.map(t => t.getBoundingClientRect()), tops = [...new Set(box.map(b => Math.round(b.top)))].sort((a, b) => a - b), high = Math.max(...box.map(b => b.height));
    return { n: ts.length, words: h.textContent, lines: Math.round(h.getBoundingClientRect().height / lh), under: Math.round(tops[0] - h.getBoundingClientRect().bottom), step: Math.max(0, ...tops.slice(1).map((t, i) => t - tops[i] - high)),
      names: ts.map(t => t.querySelector('.tile-name').textContent.trim()), cut: ts.filter(t => { const e = t.querySelector('.t-clip'); return e.scrollWidth > e.clientWidth + 1; }).length, small: box.filter(b => b.height < 44 || b.width < 44).length,
      own: ts.map(t => { const b = t.querySelector('.tile-text').getBoundingClientRect(), y = Math.min(b.top + b.height / 2, innerHeight - 90), e = document.elementFromPoint(b.left + b.width / 2, y); return !!e && e.closest('.tile') === t || b.top > innerHeight - 90; }) };
  });
  for (const size of ['', '130%']) {
    await page.evaluate(v => { document.documentElement.style.fontSize = v; window.scrollTo(0, 0); }, size); await settled(page);
    const l = await tiles();
    check('phone tiles: no hole under the heading or between the lines, text ' + (size || '100%'), l.n >= 2 && l.lines <= (size ? 3 : 2) && l.under >= 0 && l.under <= 32 && l.step <= 32 && l.names.some(n => l.words.includes(n)), l);
    check('phone tiles: every one takes its own press, no name cut, text ' + (size || '100%'), l.own.every(Boolean) && !l.small && !l.cut, l);
  }
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; }); await settled(page);
  // The mirror: one row, one label, the same numbers in both views.
  const mirrors = await page.evaluate(() => { const d = MetaScope.deckDetail; return ['family', 'variant'].map(g => d._oneMirror((d._signals(g).all || [])).filter(r => r.mirror).map(r => [r.games, r.ties, r.win_rate, r.wins].join())); });
  check('mirror: one row with the same numbers in Families and Versions', mirrors.every(m => m.length === 1) && mirrors[0][0] === mirrors[1][0], mirrors);
  // Where it finishes: a small gap is grey as chance (it was hatched), a large one has its colour; the line under the bars says what grey means.
  const bands = await page.evaluate(() => { document.getElementById('ref-numbers').open = true; const D = MetaScope.deckDetail, own = D._bands;
    D._bands = () => [{ label: 'a', count: 7, slots: 88, share: 8 }, { label: 'b', count: 300, slots: 3000, share: 10 }]; document.querySelector('#p1-finish-view [data-mode="bar"]').click();
    const out = [...document.querySelectorAll('#p1-finish-rows .bar')].map(b => b.classList.contains('bar--even')), note = document.getElementById('p1-finish-note').textContent;
    D._bands = own; document.querySelector('#p1-finish-view [data-mode="bar"]').click(); return { out, note }; });
  check('finishing bands: 7 players are grey as chance, 300 are not', bands.out.length === 2 && bands.out[0] && !bands.out[1] && /Grey: the gap could be chance/.test(bands.note), bands);
  // A message leaves when a popup opens, on the place where it stood.
  const toast = await page.evaluate(async () => { document.getElementById('deck-pin').click(); await new Promise(r => setTimeout(r, 400)); const t = document.querySelector('.toast'), y = t.getBoundingClientRect().top;
    MetaScope.sheet.open('verdict-sheet'); /* Who you will meet is a view now (PLAN-v3-ADDENDUM, settled 2); this sheet stands for every sheet */ const moved = Math.abs(t.getBoundingClientRect().top - y); await new Promise(r => setTimeout(r, 400)); const left = document.querySelectorAll('.toast').length; MetaScope.sheet.close(); await new Promise(r => setTimeout(r, 400)); return { moved, left }; });
  check('a message does not jump over an opening sheet', toast.moved < 12 && toast.left === 0, toast);
  // study/PLAN-v3-ADDENDUM.md D3: "4 across on the phone, card 76 wide"; checks-to-change 83, 109: "wall 4 across at 100%, 3 or fewer at 130%, no name cut in a word".
  const across = await page.evaluate(() => { const e = document.querySelector('.core-grid'); return [getComputedStyle(e).gridTemplateColumns, e.clientWidth, getComputedStyle(document.documentElement).fontSize]; });
  check('phone: four core cards across at 100%', across[0].split(' ').length === 4, across);
  // Rounds of a list stay on this page.
  await page.evaluate(() => document.querySelector('#ref-lists [data-rounds]').click());
  await page.waitForSelector('#best-rounds-sheet.is-open');
  const rounds = await page.evaluate(() => ({ at: location.pathname, n: document.querySelectorAll('#best-rounds-sheet .best-round').length, to: document.getElementById('best-rounds-player').getAttribute('href') }));
  check('phone: Rounds opens over the deck and leads on to the player', rounds.at === '/decks/Slowking' && rounds.n > 3 && /^\/players\/\d+$/.test(rounds.to), rounds);
  await page.keyboard.press('Escape'); await page.waitForFunction(() => document.getElementById('best-rounds-sheet').hidden);
  // One act, one name. A list that is not full says how much of it is copied.
  const part = await page.evaluate(() => [document.getElementById('copy-consensus-btn').textContent, document.querySelector('.bd-n').textContent]);
  check('the builder says how many cards it copies', Number(part[1]) < 60 && part[0] === 'Copy these ' + part[1] + ' cards', part);
  // The line under the rate went into The numbers: both rates by name, and one sentence that says what the weights are.
  const rates = await page.evaluate(() => ({ list: [...document.querySelectorAll('#p1-numbers .numbers > div')].map(e => e.innerText.replace(/\s+/g, ' ')).filter(t => /win rate/.test(t)), how: document.getElementById('p1-count').innerText }));
  check('the headline rate and the raw one stand side by side, and the page says how one becomes the other', /^Expected win rate \d+\.\d%$/.test(rates.list[0]) && /^Raw win rate \d+\.\d%$/.test(rates.list[1]) && /weighs each matchup by how often that deck is met/.test(rates.how), [rates.list, rates.how.slice(0, 80)]);
  await page.evaluate(() => { document.getElementById('bd-go').click(); }); await page.waitForFunction(() => document.getElementById('bd-go').dataset.bdAct === 'copy', null, { timeout: 10000 });
  const copies = await page.evaluate(() => [...document.querySelectorAll('button')].map(b => (b.querySelector('.da-label') || b.firstChild || b).textContent.trim()).filter(t => /^Copy/.test(t)));
  // study/checks-to-change.md, check_deck_words 96: "allowed: Copy best list, Copy list, Copy, Copy your 60, Copy these N cards". Copy alone is the bar that stays, beside the deck's name.
  check('deck page: Copy best list, Copy your 60 in the builder, else Copy list', copies.length >= 4 && copies.every(t => t === 'Copy list' || t === 'Copy' || t === 'Copy best list' || t === 'Copy your 60') && copies.filter(t => t === 'Copy').length <= 1 && copies.filter(t => t === 'Copy your 60').length === 2, copies);
  // study/COMPONENT-LOGIC.md 2b: "ONE per page. Deck page: Copy best list in the head; every other copy button there is secondary." In the editor the full bar is the primary one.
  const solid = await page.evaluate(() => ({ act: document.getElementById('bd-go').dataset.bdAct, primary: [...document.querySelectorAll('#main .btn-primary')].filter(b => b.checkVisibility() && !b.closest('.sheet, .world-stick')).map(b => b.id) }));
  check('the full bar copies, and Copy best list stays the one solid button of the page', solid.act === 'copy' && solid.primary.join() === 'da-copy', solid);
  const edit = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  await edit.goto(base + '/decks/Slowking?division=masters&view=edit'); await edit.waitForSelector('#bd-go', { timeout: 60000 }); await edit.click('#bd-go');
  await edit.waitForFunction(() => document.getElementById('bd-go').dataset.bdAct === 'copy', null, { timeout: 10000 }).catch(() => {});
  check('the full bar of the editor carries the solid copy button', await edit.evaluate(() => { const b = document.getElementById('bd-go'); return b.matches('.btn-primary') && b.dataset.bdAct === 'copy'; }));
  await edit.context().close();
  check('no page errors', !page.errs.length, page.errs);
  await page.context().close();

  page = await open('Slowking', 'masters', 390, '130%');
  const core = await page.evaluate(() => {
    // A word is broken when the text on either side of a line end holds no space or hyphen.
    const cut = [];
    document.querySelectorAll('.core-row .name').forEach(e => { const t = e.firstChild, r = document.createRange(); let y = null;
      for (let i = 0; i < t.length; i++) { r.setStart(t, i); r.setEnd(t, i + 1); const b = r.getBoundingClientRect(); if (!b.width) continue; if (y != null && b.top > y + 4 && !/[\s-]/.test(t.data[i - 1])) cut.push(t.data); y = b.top; } });
    return { cols: getComputedStyle(document.querySelector('.core-grid')).gridTemplateColumns.split(' ').length, cut };
  });
  check('phone at 130%: three columns or fewer, no card name broken in a word', core.cols <= 3 && !core.cut.length, core);
  await page.context().close();
  await browser.close();

  const files = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(f => f.isDirectory() ? files(path.join(dir, f.name)) : [path.join(dir, f.name)]);
  const old = files(path.join(__dirname, '../app')).filter(f => /\.(html|js|py)$/.test(f) && /PTCG Live|Copy core list|Average event/.test(fs.readFileSync(f, 'utf8')));
  check('TCG Live is the only spelling in the app', !old.length, old);
  console.log(failures ? failures + ' failed' : 'all good');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
