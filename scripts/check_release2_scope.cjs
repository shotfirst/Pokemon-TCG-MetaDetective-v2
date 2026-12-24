/* Release 2 package B: Masters default, Last 6 weeks, measured line. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://localhost:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + v + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  for (const path of ['/', '/decks', '/decks/Basic', '/compare']) {
    await page.goto(base + path, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    const active = await page.$eval('#division-bar .div-tab.active', e => e.dataset.division).catch(() => null);
    const line = await page.$eval('[data-measured]', e => e.textContent).catch(() => null);
    const want = path === '/compare' ? 'masters' : 'masters';
    check(path + ' division active masters', active === want, active);
    check(path + ' measured line', /^Measured from \d+( of \d+)? events? · [\d,]+ players · top 32 cut/.test(line || ''), line);
    // It is not a line of the first screen: it stands in The numbers (a closed fold or the sheet behind About this number).
    // The dashboard keeps the source line off the screen and writes its three facts in the fold as rows (index.html, "The numbers: the facts that explain or prove, in one fold").
    const kept = await page.evaluate(() => {
      const el = document.querySelector('[data-measured]'); if (!el) return false;
      if (el.closest('#numbers-fold, .numbers-fold, details, [role="dialog"]')) return true;
      const r = el.getBoundingClientRect(); if (el.checkVisibility() && r.width > 1 && r.height > 1) return false;
      const fold = document.getElementById('numbers-fold'); if (!fold || fold.open) return false;
      const facts = [...fold.querySelectorAll('dd')].map(x => x.textContent.trim()), m = el.textContent.split(' \u00b7 ');
      return m.length >= 3 && [m[0].replace(/^Measured from /, ''), m[1].replace(/ players$/, ''), m[2]].every(x => facts.includes(x));
    });
    check(path + ' measured line stands in The numbers', kept);
  }
  // Last 6 weeks
  await page.goto(base + '/decks', { waitUntil: 'networkidle' });
  await page.click('#tm-trigger');
  // The picker says how many events Last 6 weeks holds; real dates move it.
  const picked = await page.textContent('#tm-options [data-tid="last6w"] .tm-opt-all-count');
  const events = (picked.match(/\d+/) || [])[0];
  await page.click('#tm-options [data-tid="last6w"]');
  await page.waitForTimeout(2500);
  const label = await page.textContent('#tm-label');
  const line = await page.textContent('[data-measured]');
  const url = page.url();
  check('last6w label', label.trim() === 'Last 6 weeks', label);
  check('last6w url', /t=last6w/.test(url), url);
  const m6 = line.match(/^Measured from (\d+)(?: of (\d+))? events?/) || [];
  check('last6w measured matches the picker count', (m6[2] || m6[1]) === events, line + ' | picker ' + events);
  const rows = await page.$$eval('#decks-table details.deck-row', r => r.length);
  check('last6w decks rows', rows > 5, rows);
  await page.goto(base + '/decks/Basic', { waitUntil: 'networkidle' });
  const l2 = await page.textContent('#tm-label');
  check('last6w persists across pages', l2.trim() === 'Last 6 weeks', l2);
  // Mobile chip
  const m = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mp = await m.newPage();
  await mp.goto(base + '/decks', { waitUntil: 'networkidle' });
  const chip = await mp.textContent('#scope-chip-text');
  check('mobile chip text', /Masters/.test(chip), chip);
  await mp.click('#scope-chip');
  const has = await mp.$('#scope-tournaments [data-scope-tid="last6w"]');
  check('mobile sheet offers last6w', !!has);
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
