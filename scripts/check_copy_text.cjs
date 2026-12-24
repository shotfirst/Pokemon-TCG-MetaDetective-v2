/* Check 21: copied text of each featured list equals its stored decklist, line by line. */
const path = require('node:path');
const base = process.argv[2] || 'http://localhost:5000';
const deck = process.argv[3] || 'Basic';
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { ({ chromium } = require(path.join(process.cwd(), 'scripts/node_modules/playwright'))); }
(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await page.addInitScript(() => { window.__copied = []; navigator.clipboard.writeText = async t => { window.__copied.push(t); }; });
  await page.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=masters', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#featured-grid .featured-tile', { state: 'attached', timeout: 60000 }); await page.evaluate(() => { const d = document.getElementById('best-more'); if (d) d.open = true; }); /* the tiles moved into the fold of Best lists */
  await page.waitForSelector('#featured-grid .featured-tile', { timeout: 60000 });
  const api = await page.evaluate(async d => (await (await fetch('/api/decks/' + encodeURIComponent(d) + '?division=masters')).json()).data.featured_lists, deck);
  const n = Math.min(3, api.length);
  let total = 0, diffs = 0;
  for (let i = 0; i < n; i++) {
    await page.locator('#featured-grid .featured-tile').nth(i).click();
    await page.waitForSelector('#list-sheet.is-open #individual-list .card-row', { timeout: 15000 });
    await page.click('#copy-individual-btn');
    await page.waitForFunction(k => window.__copied.length > k, i, { timeout: 5000 });
    const text = await page.evaluate(() => window.__copied[window.__copied.length - 1]);
    const got = text.split('\n').filter(l => l && !/^(Pok|Trainer|Energy|Other)[^:]*:\s*\d+$/.test(l));
    const want = api[i].decklist.map(c => [c.quantity, (c.card_name || '').trim(), (c.set_code || '').trim(), (c.card_number || '').trim()].filter(x => x !== '').join(' '));
    const gs = [...got].sort(), ws = [...want].sort();
    const only = (a, b) => { const m = new Map(); b.forEach(x => m.set(x, (m.get(x) || 0) + 1)); return a.filter(x => { const c = m.get(x) || 0; if (c) { m.set(x, c - 1); return false; } return true; }); };
    const extra = only(gs, ws), missing = only(ws, gs);
    total += want.length; diffs += extra.length + missing.length;
    console.log(`list ${i + 1} (${api[i].name || api[i].player_name || ''}): stored ${want.length} lines, copied ${got.length} lines, differences ${extra.length + missing.length}`);
    extra.forEach(x => console.log('  copied only: ' + x)); missing.forEach(x => console.log('  stored only: ' + x));
    await page.keyboard.press('Escape');
  }
  console.log(`lines compared: ${total}, differences: ${diffs}`);
  await browser.close();
  process.exit(diffs ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
