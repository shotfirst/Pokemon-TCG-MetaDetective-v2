/* Release 2 package F: Round by round sheet on the deck page. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + v + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  for (const [label, vp] of [['mobile', { width: 390, height: 844 }], ['desktop', { width: 1280, height: 900 }]]) {
    const p = await (await browser.newContext({ viewport: vp })).newPage();
    // Wave 2: round by round is a view with its own address (?view=rounds), not a sheet. Back closes it.
    await p.goto(base + '/decks/Dragapult', { waitUntil: 'networkidle' });
    await p.waitForSelector('#ref-rounds-more'); await p.waitForTimeout(600);
    const h0 = await p.evaluate(() => document.documentElement.scrollHeight);
    await p.click('#ref-rounds-more');
    await p.waitForSelector('#round-rows .row-m');
    check(label + ' view has its own address', /view=rounds/.test(p.url()), p.url());
    const i = await p.evaluate(() => ({
      shown: !document.getElementById('view-rounds').hidden && !document.querySelector('.sheet.is-open'),
      summary: document.getElementById('round-summary').textContent,
      rows: document.querySelectorAll('#round-rows .row-m').length,
      else: ([...document.querySelectorAll('#round-rows p')].map(x => x.textContent).find(x => /^Everyone else/.test(x)) || ''),
      mirror: [...document.querySelectorAll('#round-rows .item-title')].some(x => x.textContent === 'Mirror'),
      opts: document.getElementById('round-event-size').options.length,
      optTxt: document.getElementById('round-event-size').options[0].textContent }));
    check(label + ' view shown, no sheet', i.shown);
    check(label + ' summary text', /^Expected [\d.]+ wins of 9 in an average Masters event of [\d,]+ players\. Most runs land (between \d+ and \d+|on \d+)\.$/i.test(i.summary), i.summary);
    check(label + ' rows 1 to 12 with the own deck, then everyone else', i.rows >= 1 && i.rows <= 12 && i.mirror && /^Everyone else is [\d.]+% of the field/.test(i.else), i.rows + ' / ' + i.else);
    check(label + ' event select has average + events', i.opts >= 2 && /^Average/.test(i.optTxt), i.optTxt);
    await p.click('#round-field [data-field="2"]');
    await p.waitForFunction(() => /of 6/.test(document.getElementById('round-summary').textContent));
    const note = await p.$eval('#round-note', e => !e.hidden);
    check(label + ' Day 2 note shown, 6 rounds', note);
    await p.selectOption('#round-event-size', { index: 1 });
    await p.waitForFunction(() => !/average/i.test(document.getElementById('round-summary').textContent));
    check(label + ' named event label', true, await p.$eval('#round-summary', e => e.textContent));
    await p.goBack(); await p.waitForTimeout(500);
    check(label + ' one Back closes the view', !/view=rounds/.test(p.url()) && await p.$eval('#view-rounds', e => e.hidden), p.url());
    const h1 = await p.evaluate(() => document.documentElement.scrollHeight);
    check(label + ' zero page growth', Math.abs(h1 - h0) <= 1, h0 + '/' + h1);
  }
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
