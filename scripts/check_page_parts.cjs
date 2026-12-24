/* main.js by page (app/js_parts.py), in a real browser.
   node scripts/check_page_parts.cjs http://localhost:5001 */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + JSON.stringify(v) + ']' : '')); if (!ok) failures++; };

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const open = async (path, width, before) => {
    const phone = width < 700, context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: phone, isMobile: phone });
    const p = await context.newPage(), errors = [], late = [];
    p.on('pageerror', e => errors.push(e.message));
    p.on('request', r => { if (r.resourceType() === 'xhr' && /[?&]part=/.test(r.url())) late.push(r.url().split('part=')[1]); });
    if (before) await before(p, context);
    await p.goto(base + path); await p.waitForTimeout(2500);
    return { p, errors, late, close: () => context.close() };
  };
  const player = (await (await fetch(base + '/api/players?division=masters')).json()).data[0].id;
  const pages = ['/', '/decks', '/decks/Dragapult', '/compare', '/players', '/players/' + player, '/matches', '/top', '/settings', '/changelog', '/quiz', '/no-such-page'];

  // 1. No page has to fetch a part in the middle of its work.
  for (const width of [390, 1440]) for (const path of pages) {
    const o = await open(path, width);
    if (!await o.p.evaluate(() => !!window.mdPart)) { console.log('main.js is sent whole here: nothing to check'); process.exit(1); }
    await o.p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 700) { scrollTo(0, y); await new Promise(r => setTimeout(r, 60)); } });
    await o.p.waitForTimeout(600);
    check(path + ' at ' + width + ' has all it needs from the start', !o.late.length && !o.errors.length, { late: o.late, errors: o.errors });
    await o.close();
  }

  // 2. A part that is not there is fetched by whoever reads it.
  let o = await open('/changelog', 390);
  check('a missing part comes when it is read', await o.p.evaluate(() => typeof MetaScope.twoDecks.open === 'function' && typeof MetaScope.compare.init === 'function'), o.late);
  check('its popup knows the way back', await o.p.evaluate(() => !!MetaScope.ui.layer._ready['twoDecks.open'] && !!(MetaScope.deckDetail && MetaScope.ui.layer._ready['deckDetail.openPair'])));
  await o.close();

  // 3. The page's own part is lost on the way: the page still fills.
  o = await open('/decks', 390, async p => {
    let lost = 0;
    await p.route(/part=decks/, r => (lost++ ? r.continue() : r.abort()));
  });
  await o.p.waitForSelector('#decks-table tbody tr a', { timeout: 15000 }).catch(() => {});
  check('a lost part is asked for again', await o.p.evaluate(() => document.querySelectorAll('#decks-table tbody tr a').length > 5) && !o.errors.length, { late: o.late, errors: o.errors });
  await o.close();

  // 4. No connection: a sentence, never silence.
  o = await open('/changelog', 390);
  await o.p.route(/part=/, r => r.abort());
  const said = await o.p.evaluate(() => { try { return MetaScope.deckDetail && 'read'; } catch (e) { return document.getElementById('toast-host').textContent; } });
  check('a part that cannot be had is said', /did not load/.test(said), said);
  await o.p.unroute(/part=/);
  check('and it comes with the connection', await o.p.evaluate(() => typeof MetaScope.deckDetail.init === 'function'));
  await o.close();

  // 5. Another release answers: the page loads again, once.
  let stubs = 0;
  o = await open('/decks', 390, p => p.route(/part=decks/, r => { stubs++; return r.fulfill({ contentType: 'text/javascript', body: 'window.mdPartGone && mdPartGone();' }); }));
  check('parts of another release reload the page once', (await o.p.evaluate(() => performance.getEntriesByType('navigation')[0].type)) === 'reload' && stubs < 12, stubs);
  await o.close();

  await browser.close();
  console.log(failures ? failures + ' failed' : 'all passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
