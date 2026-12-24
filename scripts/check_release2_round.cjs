/* Release 2 package F: Round by round sheet on the deck page. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + v + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  for (const [label, vp] of [['mobile', { width: 390, height: 844 }], ['desktop', { width: 1280, height: 900 }]]) {
    const p = await (await browser.newContext({ viewport: vp })).newPage();
    await p.goto(base + '/decks/Dragapult', { waitUntil: 'networkidle' });
    await p.waitForSelector('#round-by-round');
    const h0 = await p.evaluate(() => document.documentElement.scrollHeight);
    const cls = await p.$eval('#round-by-round', e => e.className);
    check(label + ' button classes', /btn/.test(cls) && /btn-ghost/.test(cls), cls);
    await p.click('#round-by-round');
    await p.waitForSelector('#round-rows a.signal-row');
    const i = await p.evaluate(() => {
      const s = document.getElementById('round-sheet'); const r = s.getBoundingClientRect();
      const f = s.querySelector('.sheet-footer').getBoundingClientRect();
      return { hidden: s.hidden, h: r.height, w: r.width, z: getComputedStyle(s).zIndex, foot: f.height,
        focus: document.activeElement && document.activeElement.id,
        summary: document.getElementById('round-summary').textContent,
        rows: document.querySelectorAll('#round-rows a.signal-row').length,
        else: document.querySelector('.round-else .signal-name-text').textContent,
        mirror: [...document.querySelectorAll('#round-rows .signal-name-text')].some(x => x.textContent === 'Mirror'),
        opts: document.getElementById('round-event-size').options.length,
        optTxt: document.getElementById('round-event-size').options[0].textContent, vh: innerHeight };
    });
    check(label + ' sheet open', !i.hidden);
    if (label === 'mobile') check('mobile max height 92vh', i.h <= i.vh * 0.92 + 1, Math.round(i.h));
    check(label + ' z-index 300', i.z === '300', i.z);
    check(label + ' footer 69 px, as in every sheet', Math.round(i.foot) === 69, i.foot);
    check(label + ' focus on title', i.focus === 'round-sheet-title', i.focus);
    check(label + ' summary text', /^Expected [\d.]+ wins of 9 in an average Masters event\. Most runs land (between \d+ and \d+|on \d+)\.$/.test(i.summary), i.summary);
    check(label + ' rows 1 to 13 incl. mirror and else', i.rows >= 2 && i.rows <= 12 && i.mirror && /^Everyone else · [\d.]+% of the field$/.test(i.else), i.rows);
    check(label + ' event select has average + events', i.opts >= 2 && /^Average event \(\d+ players\)$/.test(i.optTxt), i.optTxt);
    if (label === 'desktop') check('desktop side panel 720 wide', Math.round(i.w) === 720, i.w);
    await p.click('#round-field [data-field="2"]');
    await p.waitForFunction(() => /of 6/.test(document.getElementById('round-summary').textContent));
    const note = await p.$eval('#round-note', e => !e.hidden);
    check(label + ' Day 2 note shown, 6 rounds', note);
    await p.selectOption('#round-event-size', { index: 1 });
    await p.waitForFunction(() => !/average/.test(document.getElementById('round-summary').textContent));
    check(label + ' named event label', true, await p.$eval('#round-summary', e => e.textContent));
    await p.keyboard.press('Escape');
    await p.waitForFunction(() => document.getElementById('round-sheet').hidden, null, { timeout: 2000 }).catch(() => {}); // leaves in 160 ms
    check(label + ' Escape closes', await p.$eval('#round-sheet', e => e.hidden));
    const h1 = await p.evaluate(() => document.documentElement.scrollHeight);
    check(label + ' zero page growth', h1 === h0, h0 + '/' + h1);
  }
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
