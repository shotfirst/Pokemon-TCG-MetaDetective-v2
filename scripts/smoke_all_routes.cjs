/* Smoke pass over every route and key interactions at two viewport sizes.
 *   CHROMIUM_PATH=... LD_LIBRARY_PATH=... node scripts/smoke_all_routes.cjs [base] */
const path = require('node:path');
const base = process.argv[2] || 'http://localhost:5000';
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { ({ chromium } = require(path.join(process.cwd(), 'scripts/node_modules/playwright'))); }
const SIZES = [{ w: 390, h: 844 }, { w: 1440, h: 900 }];
const rows = [];

async function visit(browser, size, name, url, rendered, act) {
  const ctx = await browser.newContext({ viewport: { width: size.w, height: size.h } });
  const page = await ctx.newPage();
  const consoleErr = [], failed = [];
  page.on('console', m => { if (m.type() === 'error') consoleErr.push(m.text().slice(0, 140)); });
  page.on('pageerror', e => consoleErr.push('pageerror: ' + String(e).slice(0, 140)));
  page.on('requestfailed', r => failed.push('FAILED ' + r.url().replace(base, '').slice(0, 90) + ' ' + (r.failure() || {}).errorText));
  page.on('response', r => { if (r.status() >= 400) failed.push(r.status() + ' ' + r.url().replace(base, '').slice(0, 90)); });
  let ok = false, note = '';
  try {
    await page.goto(base + url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (typeof rendered === 'function') note = await rendered(page);
    else { await page.waitForSelector(rendered, { state: 'attached', timeout: 60000 }); note = 'rendered'; }
    ok = true;
    if (act) note += ' | ' + await act(page);
    await page.waitForTimeout(600);
  } catch (e) { ok = false; note = 'ERROR ' + String(e.message).split('\n')[0].slice(0, 120); }
  rows.push({ size: size.w, name, ok, consoleErr, failed, note });
  await ctx.close();
}
const rowsOf = sel => async page => {
  await page.waitForFunction(s => [...document.querySelectorAll(s)].some(r => !/loading|no data/i.test(r.textContent) && r.textContent.trim()), sel, { timeout: 60000 });
  return (await page.locator(sel).count()) + ' rows';
};

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  const probe = await browser.newPage();
  await probe.goto(base + '/', { waitUntil: 'domcontentloaded' });
  const info = await probe.evaluate(async () => {
    const p = (await (await fetch('/api/players?division=masters')).json()).data[0].id;
    const nq = (await (await fetch('/api/quiz/questions')).json()).data.num_questions;
    const tok = (await (await fetch('/api/quiz/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answers: Array(nq).fill(0) }) })).json()).data.token;
    return { p, tok };
  });
  await probe.close();

  for (const size of SIZES) {
    const mobile = size.w < 700;
    // study/checks-to-change.md, table 2: "the dashboard waits for the first slide, not for the closed table"
    await visit(browser, size, '/', '/', rowsOf('.insight-slide[data-archetype]'), async page => {
      if (mobile) { await page.click('#scope-chip'); await page.click('[data-scope-division="masters"]'); await page.click('#scope-apply'); }
      else await page.click('.div-tab[data-division="masters"]');
      await page.waitForTimeout(2500);
      await rowsOf('.insight-slide[data-archetype]')(page);
      return 'division change to Masters ok';
    });
    await visit(browser, size, '/decks', '/decks', rowsOf('#decks-table details.deck-row'), async page => {
      const before = await page.locator('#decks-table details.deck-row').count();
      if (mobile) {
        await page.click('#scope-chip');
        const opts = page.locator('.scope-opt');
        const n = await opts.count();
        await opts.nth(Math.min(1, n - 1)).click();
        await page.click('#scope-apply');
      } else {
        await page.waitForSelector('#tournament-multi:not([hidden])');
        await page.click('#tm-trigger');
        const opts = page.locator('#tm-options .tm-opt:not(.tm-opt-all)');
        await opts.first().click();
      }
      await page.waitForTimeout(3500);
      const after = await rowsOf('#decks-table details.deck-row')(page);
      return `tournament change ok (${before} -> ${after})`;
    });
    await visit(browser, size, '/decks/Basic', '/decks/Basic', '#signals-body .row-m, #consensus-list .wall-card', async page => {
      await page.waitForSelector('#consensus-list .wall-card', { timeout: 60000 });
      await page.evaluate(() => { window.__c = []; navigator.clipboard.writeText = async t => { window.__c.push(t); }; });
      await page.click('#copy-consensus-btn');
      await page.waitForFunction(() => window.__c.length > 0, null, { timeout: 5000 });
      const len = await page.evaluate(() => window.__c[0].split('\n').length);
      await page.click('#best-other'); // wave 2: the lists of other events stand in the view ?view=lists
      await page.waitForSelector('#lv-list [data-player-id]', { timeout: 20000 });
      await page.locator('#lv-list [data-player-id]').first().click();
      await page.waitForSelector('#list-sheet.is-open #individual-list .card-row', { timeout: 15000 });
      return `copy ok (${len} lines), picker opened a list`;
    });
    await visit(browser, size, '/decks/Dragapult', '/decks/Dragapult', '#signals-body .row-m, #consensus-list .wall-card', async page => {
      await page.waitForSelector('#consensus-list .wall-card', { timeout: 60000 });
      await page.evaluate(() => { window.__c = []; navigator.clipboard.writeText = async t => { window.__c.push(t); }; });
      await page.click('#copy-consensus-btn');
      await page.waitForFunction(() => window.__c.length > 0, null, { timeout: 5000 });
      await page.click('#best-other'); // wave 2: the lists of other events stand in the view ?view=lists
      await page.waitForSelector('#lv-list [data-player-id]', { timeout: 20000 });
      await page.locator('#lv-list [data-player-id]').first().click();
      await page.waitForSelector('#list-sheet.is-open #individual-list .card-row', { timeout: 15000 });
      return 'copy ok, picker ok';
    });
    await visit(browser, size, '/players', '/players', rowsOf('#winners-list a.tile'));
    await visit(browser, size, '/players/' + info.p, '/players/' + info.p, async page => {
      await page.waitForSelector('#player-stat-grid *', { timeout: 60000 });
      await page.waitForSelector('#rounds-list details.row-m', { timeout: 60000 });
      return 'stats + ' + (await page.locator('#rounds-list details.row-m').count()) + ' round rows';
    });
    await visit(browser, size, '/matches', '/matches', rowsOf('#matches-list details.ma-row'));
    await visit(browser, size, '/compare', '/compare', rowsOf('#compare-m-body .cmp-tile'));
    await visit(browser, size, '/quiz', '/quiz', async page => {
      await page.click('#quiz-start-btn');
      await page.waitForSelector('#quiz-options .quiz-option', { timeout: 15000 });
      return (await page.locator('#quiz-options .quiz-option').count()) + ' options';
    });
    await visit(browser, size, '/quiz/result', '/quiz/result?a=' + info.tok, async page => {
      await page.waitForSelector('#quiz-result-content:not([hidden]) #qr-alts-grid > *', { timeout: 60000 });
      return 'result rendered';
    });
    await visit(browser, size, '/settings', '/settings', rowsOf('#data-health .health-row'));
    await visit(browser, size, '/changelog', '/changelog', '.changelog-entry');
  }
  await browser.close();
  let bad = 0;
  for (const r of rows) {
    const flag = r.ok && !r.consoleErr.length && !r.failed.length ? 'PASS' : 'FAIL';
    if (flag === 'FAIL') bad++;
    console.log(`${flag} | ${r.size} | ${r.name} | console ${r.consoleErr.length} | failed ${r.failed.length} | ${r.note}`);
    r.consoleErr.forEach(e => console.log('     console: ' + e));
    r.failed.forEach(e => console.log('     net: ' + e));
  }
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
