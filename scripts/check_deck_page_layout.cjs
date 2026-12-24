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
  await page.waitForSelector('#signals-body .signal-row, #signals-body .signal-empty', { timeout: 60000 });
  await page.waitForSelector('#consensus-list .core-grid, #consensus-list .decklist-state', { timeout: 60000 });
  await page.waitForTimeout(800);
  const loadMs = Date.now() - t0;
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  const firstRow = await page.evaluate(() => {
    const r = document.querySelector('.signal-row');
    return r ? Math.round(r.getBoundingClientRect().bottom + window.scrollY) : null;
  });
  const closed = await page.evaluate(() => ({
    details: [...document.querySelectorAll('details')].filter(d => d.open).length,
    sheets: document.querySelectorAll('.sheet.is-open').length,
    nonRow: [...document.querySelectorAll('.signal-row')].filter(a => a.tagName !== 'A' || !(a.getAttribute('href') || '').startsWith('/decks/')).length,
    struggles: document.querySelectorAll('#signals-struggles .signal-row').length,
    wins: document.querySelectorAll('#signals-wins .signal-row').length,
    scrollers: [...document.querySelectorAll('main *, .content *')].filter(e => /auto|scroll/.test(getComputedStyle(e).overflowY) && !e.closest('.sheet-body, .table-wrap, .sheet') && e.scrollHeight > e.clientHeight + 1 && e.clientHeight > 0).length,
  }));
  check(`${label}: details closed, no sheet open`, closed.details === 0 && closed.sheets === 0, JSON.stringify([closed.details, closed.sheets]));
  check(`${label}: every signal row is a /decks/ link`, closed.nonRow === 0);
  check(`${label}: <=8 rows per group`, closed.struggles <= 8 && closed.wins <= 8, closed.struggles + '/' + closed.wins);
  check(`${label}: no inner scroll areas`, closed.scrollers === 0, closed.scrollers);
  console.log(`[${label}] scrollHeight=${height} firstSignalRowBottom=${firstRow} scrollWidth=${scrollWidth} loadMs=${loadMs}`);
  check(`${label}: page height`, height <= (mobile ? 3660 /* 61 of it let the page end clear the tab bar */ : 3000) /* 3,000 since Best lists stands on 12 columns, all cards in view */, height);
  if (mobile) {
    // The head answers first (ds/SYSTEM.md): the rate, the divisions and the three actions stand above the tab bar.
    const acts = await page.evaluate(() => Math.round(document.getElementById('deck-actions').getBoundingClientRect().bottom + window.scrollY));
    check(`${label}: actions in the first screen (bottom <= 783)`, acts <= 783, acts);
    check(`${label}: first .signal-row bottom <= 1000`, firstRow !== null && firstRow <= 1000, firstRow);
    check(`${label}: scrollWidth == viewport`, scrollWidth === viewport.width, scrollWidth);
  }
  check(`${label}: no page errors`, errors.length === 0, errors.join(' | '));

  // Tap targets: visible interactive controls in the main content.
  const small = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll('.signal-row, .featured-tile, .picker-row, .chip, .scope-chip, .sheet-close, #matchups-see-all, #core-gallery, #players-browse').forEach(el => {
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

  // Opening a list must not change page height.
  await page.waitForSelector('#featured-grid .featured-tile', { state: 'attached', timeout: 60000 }); await page.evaluate(() => { const d = document.getElementById('best-more'); if (d) d.open = true; }); /* the tiles moved into the fold of Best lists */
  await page.waitForTimeout(600); /* the fold has landed before the page is measured */
  const before = await page.evaluate(() => document.documentElement.scrollHeight);
  const tile = page.locator('#featured-grid .featured-tile').first();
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

  // Matchup sheet.
  const see = page.locator('#matchups-see-all');
  if (await see.count()) {
    await see.click();
    await page.waitForSelector('#matchup-sheet.is-open');
    const rows = await page.locator('#matchup-table tbody tr').count();
    check(`${label}: matchup sheet lists rows`, rows > 0, rows);
    // All matchups is wider than the other side panels: a table from 1100 px.
    if (!mobile) {
      const w = await page.evaluate(() => Math.round(document.getElementById('matchup-sheet').getBoundingClientRect().width));
      check(`${label}: desktop matchup sheet is min(720px, 60vw) wide`, w === Math.min(720, Math.round(viewport.width * 0.6)), w);
      const heads = await page.locator('#matchup-table thead th:visible').count();
      check(`${label}: matchup table shows six column heads`, heads === 6, heads);
    } else {
      const top = await page.evaluate(() => Math.round(document.querySelector('#matchup-table .mt-row').getBoundingClientRect().top - document.getElementById('matchup-sheet').getBoundingClientRect().top));
      check(`${label}: first matchup row within 180 px of the sheet top`, top <= 180, top);
    }
    await page.keyboard.press('Escape');
  }

  const overlap = await page.evaluate(() => [...document.querySelectorAll('.signal-row')].filter(row => {
    const t = row.querySelector('.signal-rate');
    return t.scrollWidth > t.clientWidth + 0.5 || t.getBoundingClientRect().left < row.querySelector('.signal-name').getBoundingClientRect().right - 0.5;
  }).length);
  check(`${label}: .signal-rate does not overlap .signal-name`, overlap === 0, overlap);
  const eyebrows = await page.evaluate(() => [...document.querySelectorAll('.section-title .eyebrow')].filter(e => {
    const lh = parseFloat(getComputedStyle(e).lineHeight) || 16;
    return e.getBoundingClientRect().height > lh * 1.5;
  }).length);
  check(`${label}: no .eyebrow wraps`, eyebrows === 0, eyebrows);
  const btns = await page.evaluate(() => [...document.querySelectorAll('.btn')].filter(b => {
    const r = b.getBoundingClientRect();
    return r.height && !b.closest('.sheet:not(.is-open)') && !b.classList.contains('btn-link') && r.height < 43.5;
  }).map(b => (b.id || b.className) + ':' + Math.round(b.getBoundingClientRect().height)).slice(0, 5));
  check(`${label}: every .btn >= 44 px`, btns.length === 0, btns.join(', '));
  const fieldTile = await page.evaluate(() => [document.getElementById('verdict-field').textContent, document.getElementById('verdict-field-label').textContent]);
  check(`${label}: vs field tile shows a rate`, /^\d+\.\d%$/.test(fieldTile[0]), fieldTile.join(' '));

  // Contrast of signal rate text on white.
  const contrast = await page.evaluate(() => {
    const lum = c => {
      const [r, g, b] = c.match(/\d+/g).slice(0, 3).map(Number).map(v => {
        v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratios = [];
    document.querySelectorAll('.signal-rate, .signal-meta, .signal-group-label, .core-coverage').forEach(el => {
      const fg = lum(getComputedStyle(el).color), bg = lum('rgb(255,255,255)');
      ratios.push((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05));
    });
    return ratios.length ? Math.min(...ratios) : 21;
  });
  check(`${label}: text contrast >= 4.5`, contrast >= 4.5, contrast.toFixed(2));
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
