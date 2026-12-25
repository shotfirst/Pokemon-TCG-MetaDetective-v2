// Loading, one rule for the site. node scripts/check_loading.cjs <base>
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://localhost:5000';
let failed = 0;
const check = (name, ok, got) => { if (!ok) failed++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  [' + JSON.stringify(got) + ']')); };
const STATE = () => {
  const seen = s => [...document.querySelectorAll(s)].filter(e => e.offsetWidth && e.offsetHeight && !e.closest('details:not([open])')); // a closed fold far down loads when one comes near
  return { cards: seen('.state-card--error').map(e => e.innerText.replace(/\s+/g, ' ')), page: !!document.getElementById('load-card'),
    stale: seen('.is-stale').length, shapes: seen('main .skel-row, main .skeleton').length,
    foot: (document.querySelector('#md-status.is-on') || {}).textContent || '', toasts: window.__toasts || [] };
};
(async () => {
  const browser = await chromium.launch();
  const open = async (path, width, rules) => {
    const page = await browser.newPage({ viewport: { width, height: width < 700 ? 844 : 900 } });
    page.errors = []; page.on('pageerror', e => page.errors.push(String(e)));
    await page.addInitScript(() => {
      window.__cls = 0; window.__toasts = [];
      new PerformanceObserver(l => l.getEntries().forEach(e => { if (!e.hadRecentInput) window.__cls += e.value; })).observe({ type: 'layout-shift', buffered: true });
      new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(n => { if (n.classList && n.classList.contains('toast')) window.__toasts.push(n.textContent); }))).observe(document, { childList: true, subtree: true });
    });
    if (rules) await page.route('**/api/**', rules);
    await page.goto(base + path, { waitUntil: 'commit' });
    return page;
  };
  const settle = page => page.waitForFunction(() => window.MetaScope && MetaScope.loads && !MetaScope.loads._open.size && !document.querySelector('main .is-stale') &&
    ![...document.querySelectorAll('main .skel-row, main .skeleton')].some(e => e.offsetHeight && !e.closest('details:not([open])')), null, { timeout: 60000 }).catch(() => {});

  // First frame has the shapes; the numbers land without moving the page.
  for (const path of ['/', '/decks', '/decks/Dragapult', '/players', '/matches', '/compare', '/settings']) for (const width of [390, 1440]) {
    const page = await open(path, width);
    await settle(page); await page.waitForTimeout(800);
    // Blocks far down the dashboard are asked for when they come near: go there.
    if (path === '/') { await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); await page.waitForTimeout(500); await settle(page); await page.waitForTimeout(800); }
    const cls = await page.evaluate(() => window.__cls), s = await page.evaluate(STATE);
    check(path + ' ' + width + ' settles, shift under 0.05', cls < 0.05 && !s.shapes && !s.stale && !page.errors.length, { cls, s, e: page.errors });
    await page.close();
  }

  // The line along the top: on every page with numbers, one run, never backwards, gone at the end (also when all fails).
  for (const [path, width] of [['/', 390], ['/decks', 390], ['/decks/Dragapult', 390], ['/players', 390], ['/matches', 390], ['/compare', 1440], ['/top-cut', 1440], ['/settings', 390]]) for (const fails of [false, true]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    await page.addInitScript(() => { window.__bar = []; setInterval(() => { const b = document.getElementById('md-load-bar'); window.__bar.push(b && +getComputedStyle(b).opacity > .1 ? Math.round(b.getBoundingClientRect().width / innerWidth * 100) : -1); }, 50); });
    await page.route('**/api/**', async r => { await new Promise(z => setTimeout(z, 2000)); (fails ? r.fulfill({ status: 404, contentType: 'application/json', body: '{"data":null,"error":"x"}' }) : r.continue()).catch(() => {}); });
    await page.goto(base + path, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(12000);
    const bar = await page.evaluate(() => window.__bar);
    const runs = bar.filter((v, i) => v >= 0 && !(bar[i - 1] >= 0)).length, back = bar.some((v, i) => v >= 0 && bar[i - 1] > v + 1);
    check('bar ' + path + (fails ? ', all calls fail' : ''), runs >= 1 && runs <= 2 && !back && bar.at(-1) < 0, { runs, back, end: bar.at(-1) });
    await page.close();
  }

  // Settings on a phone moved once in a while: ten loads, the answers in any order.
  const moved = [];
  for (let i = 0; i < 10; i++) {
    const page = await open('/settings', 390, async r => { await new Promise(d => setTimeout(d, (i * 7 + r.request().url().length * 3) % 10 * 60)); await r.fallback().catch(() => {}); });
    await page.waitForSelector('.health-row'); await settle(page); await page.waitForTimeout(700);
    moved.push(+(await page.evaluate(() => window.__cls)).toFixed(3)); await page.close();
  }
  console.log('settings 390, ten loads: ' + moved.join(' '));
  check('/settings 390 ten loads, each under 0.05', moved.every(v => v < 0.05), moved);

  // The dashboard's head holds its place whatever answer comes first, with a pinned deck too.
  const ORDERS = [['signal-cards', 200, 'field-summary', 1500], ['field-summary', 200, 'signal-cards', 1500], ['division-counts', 1400, 'signal-cards', 1400]];
  for (const pin of [false, true]) for (const [a, ms, b, late] of ORDERS) {
    const page = await open('/', 1440, async r => { const u = r.request().url(); await new Promise(d => setTimeout(d, u.includes(a) ? ms : u.includes(b) ? late : 700)); await r.fallback().catch(() => {}); });
    if (pin) { await page.evaluate(() => localStorage.setItem('mdMyDeck', JSON.stringify({ archetype: 'Dragapult', name: 'Dragapult' }))); await page.reload({ waitUntil: 'commit' }); }
    await page.waitForTimeout(1000); await settle(page); await page.waitForTimeout(800);
    const cls = await page.evaluate(() => window.__cls);
    check('/ 1440 ' + a + ' ' + ms + ', ' + b + ' ' + late + (pin ? ', pinned' : '') + ': shift under 0.03', cls < 0.03, cls);
    await page.close();
  }

  // One failed call: one card that names it, no alarm, heals alone.
  let down = true;
  const boom = r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"data":null,"error":"boom"}' });
  let page = await open('/decks', 390, r => (down && /\/api\/decks\?/.test(r.request().url()) ? boom(r) : r.fallback()));
  await page.waitForFunction(() => document.querySelector('.state-card--error'), null, { timeout: 20000 });
  let s = await page.evaluate(STATE);
  check('one failure, one card that says what', s.cards.length === 1 && /deck list for Masters/.test(s.cards[0]) && !s.foot, s);
  down = false; await settle(page); await page.waitForTimeout(6000);
  s = await page.evaluate(STATE);
  check('it heals alone, without "Data updated"', !s.cards.length && !s.shapes && !s.toasts.some(t => /updated|not responding/i.test(t)), s);
  await page.close();

  // Three or more: one card for the page.
  down = true;
  page = await open('/', 1440, r => (down && !/tournaments-list/.test(r.request().url()) ? boom(r) : r.fallback()));
  await page.waitForFunction(() => document.getElementById('load-card'), null, { timeout: 20000 });
  s = await page.evaluate(STATE);
  check('five failures, one card for the page', s.page && s.cards.length === 1, s);
  down = false; await page.click('#load-card [data-retry]'); await settle(page); await page.waitForTimeout(500);
  s = await page.evaluate(STATE);
  check('one press brings all back', !s.cards.length && !s.shapes, s);
  await page.close();

  // Everything fails, the event list too. "Try again" brings the event list, which loads the
  // page a second time and drops the calls of the first: a block far down the page is not
  // asked for again, so its dropped call must not leave "Still loading" on.
  for (let run = 1; run <= 2; run++) {
    down = true;
    page = await open('/', 1440, async r => {
      if (down) return boom(r);
      const u = r.request().url(), ms = /anti-meta/.test(u) ? 2500 : /tournaments-list/.test(u) ? 800 : 0;
      if (ms) await new Promise(d => setTimeout(d, ms));
      await r.fallback().catch(() => {});
    });
    await page.waitForFunction(() => document.getElementById('load-card'), null, { timeout: 20000 });
    down = false; await page.click('#load-card [data-retry]');
    await page.waitForTimeout(12000);
    s = await page.evaluate(STATE);
    const left = await page.evaluate(() => [...MetaScope.loads._open.keys()]);
    check('all fail, Try again: nothing is left loading, run ' + run, !left.length && !s.foot && !s.cards.length, { left, s });
    await page.close();
  }
  // The rule behind it, for every block: a dropped call is settled when the view changes.
  page = await open('/decks', 1440); await settle(page);
  check('a dropped block is settled', await page.evaluate(() => { const l = MetaScope.loads; l.start('x'); l._open.get('x').slow = true; l._paintBar(); const on = !!document.querySelector('#md-status.is-on'); l.forget('x'); return on && !l._open.has('x') && !document.querySelector('#md-status.is-on'); }));
  await page.close();

  // Another scope that fails leaves nothing of the old one; offline says so.
  page = await open('/decks/Dragapult', 1440); await settle(page); await page.waitForTimeout(500);
  const before = await page.innerText('#deck-vitals-hero');
  await page.context().setOffline(true); await page.waitForTimeout(300);
  s = await page.evaluate(STATE);
  check('offline: the foot line says so', /You are offline/.test(s.foot), s);
  await page.click('#division-bar [data-division="juniors"]');
  await page.waitForFunction(() => document.querySelector('.state-card--error'), null, { timeout: 20000 });
  s = await page.evaluate(STATE);
  // The scene says the rate now, not the number of players: that number and the three facts under it must be gone too.
  const slab = await page.innerText('#deck-vitals-hero'), facts = await page.$$eval('#ref-facts3 b', all => all.map(b => b.textContent.trim()));
  check('no Masters number under Juniors', /\b\d+%\s+wins against the field/.test(before) && !/\d/.test(slab) && facts.every(t => /^\D*$/.test(t)) && s.cards.length === 1 && /Juniors/.test(s.cards[0]) && /offline/.test(s.cards[0]), { before, slab, facts, s });
  await page.context().setOffline(false); await settle(page); await page.waitForTimeout(1500);
  s = await page.evaluate(STATE);
  check('back online: heals, says so once', !s.cards.length && s.toasts.filter(t => t === 'Back online').length === 1, s);
  await page.close();

  // Something on screen stays while a slow answer comes; after 8 s one sentence.
  let slow = false;
  page = await open('/compare', 1440, async r => { if (slow && /compare-divisions/.test(r.request().url())) await new Promise(d => setTimeout(d, 10000)); await r.fallback(); });
  await settle(page); slow = true;
  // "Show top" cuts in the page now; the other grouping is what asks the server again.
  // It stands in the sheet "Sort and show" (study/checks-to-change.md, check_release2_compare 30 to 33: "pills in Sort and show").
  await page.click('#compare-view'); await page.waitForSelector('#compare-view-sheet.is-open');
  await page.click('#compare-view-sheet [data-compare-mode] [data-mode="variant"]'); await page.waitForTimeout(400);
  s = await page.evaluate(STATE);
  check('old rows stay, dimmed', s.stale > 0 && !s.shapes && (await page.locator('#compare-m-body .cmp-tile').count()) >= 12, s);
  await page.waitForTimeout(8300); s = await page.evaluate(STATE);
  check('after 8 s one sentence', /Still loading/.test(s.foot) && !s.cards.length, s);
  await settle(page); await page.waitForTimeout(400); s = await page.evaluate(STATE);
  check('then the numbers', !s.stale && !s.foot, s);
  await page.close();

  // A 503 that names a time is waited out, unseen.
  let busy = 2;
  page = await open('/players', 390, r => (/\/api\/winners\?/.test(r.request().url()) && busy-- > 0
    ? r.fulfill({ status: 503, headers: { 'Retry-After': '1' }, contentType: 'application/json', body: '{"error":"busy"}' }) : r.fallback()));
  await settle(page); s = await page.evaluate(STATE);
  check('busy is not broken', !s.cards.length && !s.shapes && busy < 0, { s, busy });
  await page.close();

  await browser.close();
  console.log(failed ? failed + ' check(s) failed' : 'all loading checks passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
