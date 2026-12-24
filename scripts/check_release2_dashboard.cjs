/* Release 2 package D: dashboard order, signal cards, matrix list, height. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + v + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const errors = [];
  for (const [label, vp] of [['mobile', { width: 390, height: 844 }], ['desktop', { width: 1440, height: 900 }]]) {
    const page = await (await browser.newContext({ viewport: vp })).newPage();
    page.on('pageerror', e => errors.push(label + ' ' + e.message));
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.waitForSelector('.insight-slide[data-archetype]', { timeout: 20000 });
    await page.waitForTimeout(1500);
    const order = await page.$$eval('main section', s => s.map(x => x.id || x.className.split(' ').find(c => /hero|insights-carousel-card|dash-row-3/.test(c)) || '?'));
    // Reading order follows the screen: the field list is third on phones.
    const want = label === 'mobile'
      ? ['hero', 'insights-carousel-card', 'dash-row-3', 'matchup-matrix-section', 'conversion-card', 'archetype-summary-card', 'anti-meta-card']
      : ['hero', 'insights-carousel-card', 'matchup-matrix-section', 'conversion-card', 'dash-row-3', 'archetype-summary-card', 'anti-meta-card'];
    check(label + ' section order', order.join() === want.join(), order.join());
    const cards = await page.$$eval('.insight-slide[data-archetype]', e => e.length);
    const links = await page.$$eval('.insight-slide a.insight-open', e => e.length);
    check(label + ' signal cards 3 to 7 with links', cards >= 3 && cards <= 7 && links === cards, cards + '/' + links);
    if (label === 'mobile') {
      const det = await page.$$eval('details.matrix-deck', e => e.length);
      check('matrix list 12 details.matrix-deck', det === 12, det);
      await page.click('details.matrix-deck summary');
      const rows = await page.$$eval('details.matrix-deck[open] a.signal-row', e => e.length);
      const bad = await page.$$eval('details.matrix-deck a.signal-row .signal-meta span:first-child', e => e.filter(x => parseInt(x.textContent) < 5).length);
      check('open deck shows up to 8 rows', rows >= 1 && rows <= 8, rows);
      check('no row under 5 games', bad === 0, bad);
      await page.click('details.matrix-deck[open] summary');
      await page.waitForFunction(() => !document.querySelector('details.matrix-deck[open]')); // closes in 200 ms
      const h = await page.evaluate(() => document.documentElement.scrollHeight);
      check('dashboard height <= 2600', h <= 2600, h);
      const amm = await page.$eval('#amm-details', e => e.open);
      check('anti meta closed on mobile', amm === false);
      const barRows = await page.$$eval('.bar-row', e => e.length);
      check('bar list 8 rows', barRows === 8, barRows);
      const sw = await page.evaluate(() => document.documentElement.scrollWidth);
      check('no horizontal page scroll', sw <= 390, sw);
    } else {
      const thin = await page.$$eval('.matrix-cell-thin', e => e.map(x => getComputedStyle(x).opacity));
      check('desktop thin cells opacity 0.55', thin.every(o => o === '0.55'), thin.length + ' cells');
      const amm = await page.$eval('#amm-details', e => e.open);
      check('anti meta closed on desktop', amm === false);
      const cut = await page.$$eval('#archetype-table tbody tr td.col-cut', e => e.length);
      check('desktop summary has cut cells', cut === 10, cut);
    }
  }
  check('no page errors', errors.length === 0, errors.join('|'));
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
