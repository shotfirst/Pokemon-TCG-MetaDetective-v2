/* A deck page says what its numbers can carry, and one act has one name.
 * A deck under 30 players or 100 games shows its record, never a large rate; the tier sheet
 * agrees with the cut grade; large text keeps card names whole; the rounds open in place on a
 * phone; names in the head are 42 px high; every copy button says "Copy list".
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
  const open = async (deck, division, width, size) => {
    const page = await (await browser.newContext({ viewport: { width, height: width < 700 ? 844 : 900 }, isMobile: width < 700, hasTouch: width < 700 })).newPage();
    page.errs = []; page.on('pageerror', e => page.errs.push(String(e)));
    if (size) await page.addInitScript(s => document.addEventListener('DOMContentLoaded', () => { document.documentElement.style.fontSize = s; }), size);
    await page.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=' + division, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#consensus-list .core-grid', { timeout: 60000 });
    await page.waitForSelector('#best-side .best-actions', { timeout: 60000 });
    await page.waitForTimeout(700);
    return page;
  };
  const all = await get('/api/decks?division=juniors'), rows = Array.isArray(all) ? all : all.decks || all.rows || all.archetypes || [];
  const enough = r => r.player_count >= 30 && r.games >= 100;
  const few = rows.find(r => r.archetype !== 'Unknown' && !enough(r) && r.games >= 30 && r.player_count >= 2);
  check('a Juniors deck under the floor is there to test', !!few, rows.length);
  if (few) for (const width of [390, 1440]) {
    const page = await open(few.archetype, 'juniors', width), d = await get('/api/decks/' + encodeURIComponent(few.archetype) + '?division=juniors&roster=0');
    const r = await page.evaluate(() => {
      document.getElementById('deck-details-details').open = true; const f = document.getElementById('verdict-field'), box = f.parentNode;
      return { big: f.textContent, label: document.getElementById('verdict-field-label').textContent, fits: f.scrollWidth <= box.clientWidth - 12,
        cells: [...document.querySelectorAll('.division-cell')].map(c => ({ text: c.querySelector('.ds-val').textContent, lab: c.querySelector('.ds-lab').textContent, fits: [...c.querySelectorAll('.ds-val, .div-chip, .ds-lab')].every(e => e.getBoundingClientRect().right <= c.getBoundingClientRect().right - 4) })) };
    });
    const rec = x => [x.wins, x.losses, x.ties].join('-'), l = few.archetype + ' ' + width;
    check(l + ': the large tile is the record, with its players', r.big === rec(d.summary) && r.label.startsWith(d.summary.player_count + ' player') && r.fits, r);
    check(l + ': division tiles under the floor too, and they fit', d.divisions.every((x, i) => !x.games || (enough({ player_count: x.players, games: x.games }) ? /%$/.test(r.cells[i].text) : r.cells[i].text === rec(x) && r.cells[i].lab.startsWith(x.players + ' player'))) && r.cells.every(c => c.fits), r.cells);
    await page.waitForFunction(() => /likely \d+ to \d+%/.test(document.getElementById('deck-stat-grid').textContent), null, { timeout: 5000 }).catch(() => {});
    check(l + ': the rate stands in the full numbers with its range', /\d%Raw win rate, likely \d+ to \d+%/.test(await page.textContent('#deck-stat-grid')));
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
  // Names in the head: a target of 42 px each, and none on another.
  const names = await page.evaluate(() => [...document.querySelectorAll('.beats-go')].map(b => { const r = b.getBoundingClientRect(); return [r.top, r.height, r.left]; }));
  check('phone head: every matchup is 42 px high', names.length > 0 && names.every(n => n[1] >= 41.5) && names.every((n, i) => names.every((m, k) => k === i || Math.abs(n[0] - m[0]) < 1 || Math.abs(n[0] - m[0]) >= 41.5)), names);
  check('phone: three columns of core cards at 100%', await page.evaluate(() => getComputedStyle(document.querySelector('.core-grid')).gridTemplateColumns.split(' ').length) === 3);
  // Rounds of a list stay on this page.
  await page.evaluate(() => document.querySelector('#best-side [data-rounds]').click());
  await page.waitForSelector('#best-rounds-sheet.is-open');
  const rounds = await page.evaluate(() => ({ at: location.pathname, n: document.querySelectorAll('#best-rounds-sheet .best-round').length, to: document.getElementById('best-rounds-player').getAttribute('href') }));
  check('phone: Rounds opens over the deck and leads on to the player', rounds.at === '/decks/Slowking' && rounds.n > 3 && /^\/players\/\d+$/.test(rounds.to), rounds);
  await page.keyboard.press('Escape'); await page.waitForFunction(() => document.getElementById('best-rounds-sheet').hidden);
  // One act, one name.
  await page.evaluate(() => { document.getElementById('bd-go').click(); }); await page.waitForTimeout(500);
  const copies = await page.evaluate(() => [...document.querySelectorAll('button')].map(b => (b.querySelector('.da-label') || b.firstChild || b).textContent.trim()).filter(t => /^Copy/.test(t)));
  check('deck page: Copy best list, else Copy list', copies.length >= 4 && copies.every(t => t === 'Copy list' || t === 'Copy best list'), copies);
  check('the full bar carries the solid copy button', await page.evaluate(() => { const b = document.getElementById('bd-go'); return b.matches('.btn-primary') && b.dataset.bdAct === 'copy'; }));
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
  check('phone at 130%: two columns, no card name broken in a word', core.cols === 2 && !core.cut.length, core);
  await page.context().close();
  await browser.close();

  const files = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(f => f.isDirectory() ? files(path.join(dir, f.name)) : [path.join(dir, f.name)]);
  const old = files(path.join(__dirname, '../app')).filter(f => /\.(html|js|py)$/.test(f) && /PTCG Live|Copy core list|Average event/.test(fs.readFileSync(f, 'utf8')));
  check('TCG Live is the only spelling in the app', !old.length, old);
  console.log(failures ? failures + ' failed' : 'all good');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
