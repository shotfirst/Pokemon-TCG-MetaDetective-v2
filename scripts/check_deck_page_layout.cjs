/* Deck page layout checks (handoff 9.2). Needs Playwright + Chromium.
 *   LD_LIBRARY_PATH=<alsa lib dir> node scripts/check_deck_page_layout.cjs [base] [deck]
 * Prints measured numbers and exits non-zero on any failed check. */
const path = require('node:path');
const base = process.argv[2] || 'http://localhost:5000';
const DECKS = (process.argv[3] || 'Basic,Dragapult,Raging Bolt').split(',');
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) {
  ({ chromium } = require(path.join(process.cwd(), 'scripts/node_modules/playwright')));
}
let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  [' + detail + ']' : ''));
  if (!ok) failures += 1;
}

async function measure(browser, viewport, mobile, deck) {
  const label = deck + ' ' + viewport.width + 'x' + viewport.height;
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const t0 = Date.now();
  await page.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=masters', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#signals-body .row-m, #signals-body .signal-empty, #signals-body .empty', { timeout: 60000 });
  await page.waitForSelector('#consensus-list .core-grid, #consensus-list .decklist-state', { timeout: 60000 });
  await page.waitForTimeout(800);
  const loadMs = Date.now() - t0;
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  const firstRow = await page.evaluate(() => {
    const r = document.querySelector('#ref-beats-h');
    return r && r.offsetParent ? Math.round(r.getBoundingClientRect().top + window.scrollY) : null;
  });
  const closed = await page.evaluate(() => ({
    details: [...document.querySelectorAll('details')].filter(d => d.open).length,
    sheets: document.querySelectorAll('.sheet.is-open').length,
    nonRow: [...document.querySelectorAll('#signals-body .row-m')].filter(d => !d.querySelector('summary') || !(((d.querySelector('.row-more a[data-does="go"]') || {}).getAttribute && d.querySelector('.row-more a[data-does="go"]').getAttribute('href')) || '').startsWith('/decks/')).length,
    struggles: document.querySelectorAll('#ref-pairs .tile').length,
    wins: [...document.querySelectorAll('#signals-body .row-m')].filter(e => e.checkVisibility()).length, // rows at rest: the ones seen
    scrollers: [...document.querySelectorAll('main *, .content *')].filter(e => /auto|scroll/.test(getComputedStyle(e).overflowY) && !e.closest('.sheet-body, .table-wrap, .sheet') && e.scrollHeight > e.clientHeight + 1 && e.clientHeight > 0).length,
  }));
  check(`${label}: details closed, no sheet open`, closed.details === 0 && closed.sheets === 0, JSON.stringify([closed.details, closed.sheets]));
  check(`${label}: every matchup row opens in place and holds Open deck`, closed.nonRow === 0, closed.nonRow);
  check(`${label}: at most 4 tiles and 5 rows at rest`, closed.struggles <= 4 && closed.wins <= 5, closed.struggles + '/' + closed.wins);
  check(`${label}: no inner scroll areas`, closed.scrollers === 0, closed.scrollers);
  console.log(`[${label}] scrollHeight=${height} beatsHeadingTop=${firstRow} scrollWidth=${scrollWidth} loadMs=${loadMs}`);
  // No height cap since wave 2; words, facts and module gaps are gated by tools/density.py.
  if (mobile) {
    // The head answers first (ds/SYSTEM.md): the rate, the divisions and the three actions stand above the tab bar.
    const acts = await page.evaluate(() => Math.round(document.getElementById('deck-actions').getBoundingClientRect().bottom + window.scrollY));
    check(`${label}: primary button and the three tiles end by 781`, acts <= 781, acts);
    check(`${label}: the heading of Beats and Loses starts by 781`, firstRow !== null && firstRow <= 781, firstRow);
    check(`${label}: scrollWidth == viewport`, scrollWidth === viewport.width, scrollWidth);
  }
  check(`${label}: no page errors`, errors.length === 0, errors.join(' | '));

  // Tap targets: visible interactive controls in the main content.
  const small = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll('#signals-body summary, .featured-tile, .lv-row, .picker-row, .chip, .scope-chip, .sheet-close, .btn-icon, .act-tile, #matchups-see-all, #core-gallery, #players-browse').forEach(el => {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') return;
      const least = el.matches('.chip') && innerWidth >= 1024 ? 31.5 : 43.5; // chips are 32 px under a mouse (ds/SYSTEM.md)
      if ((r.height < least || r.width < least) && !el.closest('.sheet:not(.is-open)')) {
        out.push((el.id || el.className || el.tagName) + ':' + Math.round(r.height));
      }
    });
    return out.slice(0, 8);
  });
  check(`${label}: tap targets >= 44 px`, small.length === 0, small.join(', '));

  // Opening a list must not change page height. Wave 2: the tiles stand in the view ?view=lists.
  await page.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=masters&view=lists', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#lv-featured [data-player-id], #lv-count:not(:empty)', { state: 'attached', timeout: 60000 }); // the lists are rows of the view (js/lists-view.js)
  await page.waitForTimeout(1000); /* the view has landed before the page is measured */
  const before = await page.evaluate(() => document.documentElement.scrollHeight);
  const tile = page.locator('#lv-featured [data-player-id]').first();
  if (await tile.count()) {
    await tile.click();
    await page.waitForSelector('#list-sheet.is-open', { timeout: 5000 });
    await page.waitForSelector('#individual-list .card-row', { timeout: 15000 });
    const after = await page.evaluate(() => document.documentElement.scrollHeight);
    check(`${label}: opening a list grows page by 0 px`, after === before, after - before);
    const diffCount = await page.evaluate(() => document.querySelectorAll('#individual-list .diff-add, #individual-list .diff-cut').length);
    const rowsInDom = await page.evaluate(() => document.querySelectorAll('#individual-list').length);
    const qtySum = await page.evaluate(() => [...document.querySelectorAll('#individual-list .card-row .qty')].reduce((a, e) => a + Number(e.textContent), 0));
    check(`${label}: one list in DOM, quantities sum 60`, rowsInDom === 1 && qtySum === 60, qtySum);
    if (diffCount === 0) console.log(`NOTE ${label}: viewed list equals baseline (no diff marks)`);
    if (!mobile) {
      const w = await page.evaluate(() => Math.round(document.getElementById('list-sheet').getBoundingClientRect().width));
      check(`${label}: desktop viewer is a 420 px side panel`, w === 420, w);
    }
    await page.keyboard.press('Escape');
    check(`${label}: Escape closes viewer`, await page.evaluate(() => !document.getElementById('list-sheet').classList.contains('is-open')));
  } else {
    console.log(`SKIP ${label}: no featured lists for ${deck}`);
  }

  // All matchups: a view with its own address (?view=matchups); Back closes it.
  await page.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=masters', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#signals-body .row-m, #signals-body .signal-empty, #signals-body .empty', { timeout: 60000 });
  await page.waitForTimeout(800);
  const see = page.locator('#matchups-see-all');
  if (await see.count()) {
    await see.click();
    await page.waitForSelector('#vm-rows .row-m', { timeout: 15000 });
    check(`${label}: all matchups has its own address`, /view=matchups/.test(page.url()), page.url());
    const rows = await page.locator('#vm-rows .row-m').count();
    check(`${label}: matchup view lists rows`, rows > 0, rows);
    const top = await page.evaluate(() => Math.round(document.querySelector('#vm-rows .row-m').getBoundingClientRect().top - document.querySelector('.p1-tools').getBoundingClientRect().bottom));
    check(`${label}: first matchup row right under search and chips`, top >= 0 && top <= 48, top);
    // The column heads of the old panel: each row, opened, still holds games, record and rounds.
    await page.locator('#vm-rows .row-m > summary').first().click();
    const facts = await page.locator('#vm-rows .row-m[open] .row-facts dt').allTextContents();
    check(`${label}: an opened matchup says games, record and rounds`, facts.length >= 3, facts.join('|'));
    await page.goBack(); await page.waitForTimeout(500);
    check(`${label}: Back closes all matchups`, !/view=matchups/.test(page.url()) && await page.locator('#view-matchups').isHidden(), page.url());
  }

  // The number of a row ends on the right edge and the name stands whole on one or two lines; no eyebrow is seen.
  const overlap = await page.evaluate(() => [...document.querySelectorAll('#signals-body .row-m > summary')].filter(row => {
    const t = row.querySelector('.row-num'), n = row.querySelector('.item-title'), a = row.querySelector('.item-actions');
    const lh = parseFloat(getComputedStyle(n).lineHeight) || 24;
    return t.scrollWidth > t.clientWidth + 0.5 || t.getBoundingClientRect().left < n.getBoundingClientRect().right - 0.5 || n.scrollWidth > n.clientWidth + 1 || n.getBoundingClientRect().height > lh * 2.2 || Math.abs(row.getBoundingClientRect().right - a.getBoundingClientRect().right) > 20;
  }).length);
  check(`${label}: row number on the right edge, name whole`, overlap === 0, overlap);
  const eyebrows = await page.evaluate(() => [...document.querySelectorAll('main .eyebrow')].filter(e => e.checkVisibility() && e.getBoundingClientRect().width > 1).length);
  check(`${label}: no eyebrow on the page`, eyebrows === 0, eyebrows);
  const btns = await page.evaluate(() => [...document.querySelectorAll('.btn')].filter(b => {
    const r = b.getBoundingClientRect();
    return r.height && !b.closest('.sheet:not(.is-open)') && !b.classList.contains('btn-link') && r.height < 43.5;
  }).map(b => (b.id || b.className) + ':' + Math.round(b.getBoundingClientRect().height)).slice(0, 5));
  check(`${label}: every .btn >= 44 px`, btns.length === 0, btns.join(', '));
  // The scene says the rate whole, The numbers says it with a decimal.
  const said = await page.evaluate(() => { const fold = document.getElementById('ref-numbers'); if (fold) fold.open = true; return document.getElementById('ref-num').textContent.trim(); });
  await page.waitForTimeout(700);
  const proof = await page.evaluate(() => (document.getElementById('p1-numbers') || {}).textContent || '');
  check(`${label}: the scene shows the rate, The numbers shows it with one decimal`, /^\d+%$/.test(said) && /Expected win rate\s*\d+\.\d%/.test(proof), said);
  // Contrast of signal rate text on white.
  const contrast = await page.evaluate(() => {
    const lum = c => {
      const [r, g, b] = c.match(/\d+/g).slice(0, 3).map(Number).map(v => {
        v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratios = [];
    document.querySelectorAll('#signals-body .row-num, #signals-body .item-desc, #p1-numbers dt, .signal-group-label, .core-coverage').forEach(el => {
      const fg = lum(getComputedStyle(el).color), bg = lum('rgb(255,255,255)');
      ratios.push((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05));
    });
    return ratios.length ? Math.min(...ratios) : 21;
  });
  check(`${label}: text contrast >= 4.5`, contrast >= 4.5, contrast.toFixed(2));
  // Text on the scene's ground: hidden, then the pixels under it are read (4.5 for large, 7 for the rest).
  await page.evaluate(() => window.scrollTo(0, 0));
  const boxes = await page.evaluate(() => [...document.querySelectorAll('.ref-scene h1, .ref-num, .ref-num-lab')].filter(e => e.checkVisibility()).map(e => { const r = e.getBoundingClientRect(), c = getComputedStyle(e), px = parseFloat(c.fontSize); e.dataset.lc = c.color; return { x: r.x, y: r.y, w: r.width, h: r.height, color: c.color, need: px >= 24 ? 4.5 : 7, t: e.textContent.trim() }; }));
  if (boxes.length) {
    await page.addStyleTag({ content: '.ref-scene-say, .ref-scene-say * { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; }' });
    await page.waitForTimeout(150);
    const shot = (await page.screenshot()).toString('base64');
    const low = await page.evaluate(async ([shot, boxes]) => {
      const img = new Image(); img.src = 'data:image/png;base64,' + shot; await img.decode();
      const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height; const g = cv.getContext('2d'); g.drawImage(img, 0, 0);
      const k = img.width / innerWidth, lum = v => { const [r, gg, b] = v.map(x => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * gg + 0.0722 * b; };
      return boxes.map(b => { const fg = lum(b.color.match(/\d+/g).slice(0, 3).map(Number)), d = g.getImageData(Math.max(0, b.x * k), Math.max(0, b.y * k), Math.max(1, b.w * k), Math.max(1, b.h * k)).data, rs = [];
        for (let i = 0; i < d.length; i += 16) { const bg = lum([d[i], d[i + 1], d[i + 2]]); rs.push((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)); }
        rs.sort((a, c) => a - c); return { t: b.t, need: b.need, got: +rs[Math.floor(rs.length * 0.05)].toFixed(2) }; }).filter(x => x.got < x.need);
    }, [shot, boxes]);
    check(`${label}: text on the scene reads (4.5 large, 7 body)`, low.length === 0, JSON.stringify(low));
  }
  if (mobile) await page.screenshot({ path: '/tmp/deck_mobile.png', fullPage: true });
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  for (const deck of DECKS) {
    await measure(browser, { width: 390, height: 844 }, true, deck);
    await measure(browser, { width: 1440, height: 900 }, false, deck);
  }
  await browser.close();
  if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
  console.log('deck page layout checks passed');
})().catch(e => { console.error(e); process.exit(1); });
