/* Release 2 package G: version choices, card trend pills, card lift. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + v + ']' : '')); if (!ok) failures++; };
(async () => {
  const d = (await (await fetch(base + '/api/decks/Dragapult?division=masters')).json()).data;
  check('API version_choices 1 to 3 rows with with_label', Array.isArray(d.version_choices) && d.version_choices.length >= 1 && d.version_choices.length <= 3 && d.version_choices.every(v => v.with_label), d.version_choices && d.version_choices.length);
  check('API card_trend object', d.card_trend && typeof d.card_trend === 'object', Object.keys(d.card_trend || {}).length);
  check('API card_lift_available true', d.card_lift_available === true);
  const other = (await (await fetch(base + '/api/decks/Dragapult?division=juniors')).json()).data;
  check('juniors not computed', other.choices_computed === false);
  const key = Object.keys(d.card_lift_available ? d.card_trend : {})[0];
  const lift = (await (await fetch(base + '/api/decks/Dragapult/card-lift?division=masters&card=' + encodeURIComponent('Judge|Trainer'))).json()).data;
  check('card-lift keys', ['answers', 'hurts', 'no_effect_count', 'rows'].every(k => k in lift) && lift.rows.length > 0, lift.rows.length);
  check('answers <=3, hurts <=2, edges', lift.answers.length <= 3 && lift.hurts.length <= 2 && lift.answers.every(r => r.lift >= 3) && lift.hurts.every(r => r.lift <= -3));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const p = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage(); // a finger: the 44 sizes are for touch
  await p.goto(base + '/decks/Dragapult', { waitUntil: 'networkidle' });
  // Wave 2: a version is a Row M that opens in place; the lists stand behind "See the lists".
  await p.waitForSelector('#version-body .row-m'); await p.waitForTimeout(600);
  const i = await p.evaluate(() => ({
    rows: [...document.querySelectorAll('#version-body .row-m > summary')].map(e => Math.round(e.getBoundingClientRect().height)),
    order: ['build-section', 'best-lists', 'version-section'].map(id => Math.round(document.getElementById(id).getBoundingClientRect().top)),
  }));
  check('version rows: 1 to 3 Row M, 44 px or more', i.rows.length >= 1 && i.rows.length <= 3 && i.rows.every(h => h >= 44 && h <= 96), i.rows.join(','));
  check('order: the list, best lists, versions', i.order[0] < i.order[1] && i.order[1] < i.order[2], i.order.join(','));
  await p.click('#version-body .row-m > summary');
  await p.click('#version-body .row-m[open] [data-version]');
  await p.waitForFunction(() => !document.getElementById('player-sheet').hidden);
  const t = await p.$eval('#player-sheet-title', e => e.textContent);
  check('version row opens picker with title', /^Day 2 lists that run /.test(t), t);
  await p.keyboard.press('Escape'); await p.waitForTimeout(400);
  // The cards you choose stand open in the list editor (?view=edit).
  await p.goto(base + '/decks/Dragapult?view=edit', { waitUntil: 'networkidle' });
  await p.waitForSelector('.bd-row[data-card-key] .wall-open'); await p.waitForTimeout(600);
  // The card's own button is the target (study/COMPONENT-LOGIC.md 4: "the card opens the card sheet"). A sticky bar stands at the foot: the card is brought to the middle first.
  const card = p.locator('.bd-row[data-card-key] .wall-open').first();
  await card.evaluate(e => e.scrollIntoView({ block: 'center', behavior: 'instant' })); await card.click();
  await p.waitForFunction(() => !document.getElementById('card-sheet').hidden);
  const c = await p.evaluate(() => ({ t: document.getElementById('card-sheet-title').textContent, s: document.getElementById('card-sheet-sub').textContent,
    labels: [...document.querySelectorAll('#card-sheet-body .signal-group-label')].map(x => x.textContent), foot: (document.querySelector('.card-sheet-foot') || {}).textContent || '', none: (document.querySelector('#card-sheet-body .signal-empty') || {}).textContent || '' }));
  check('card sheet head', /^.+ in Dragapult$/.test(c.t), c.t);
  check('card sheet sub', /^Run by \d+% of lists/.test(c.s), c.s);
  // RS-16: a card with no effect at all says so in one line, without empty headings.
  check('card sheet labels', (!c.labels.length && c.none === 'No matchup effect seen yet.') || c.labels.join('|') === 'Helps against|Hurts against' && /^No clear effect against \d+ other decks$/.test(c.foot), c.labels.join('|') + ' / ' + c.foot);
  await p.keyboard.press('Escape'); await p.waitForTimeout(400);
  await p.goto(base + '/decks/Dragapult?view=matchups', { waitUntil: 'networkidle' });
  await p.waitForSelector('#vm-rows .row-m');
  await p.click('#vm-rows .row-m > summary'); await p.waitForSelector('#vm-rows .row-m[open] [data-p1-cards]', { timeout: 5000 });
  const h = await p.$eval('#vm-rows .row-m[open] [data-p1-cards]', e => Math.round(e.getBoundingClientRect().height));
  check('reverse cards button 44 px', h >= 44, h);
  await p.click('#vm-rows .row-m[open] [data-p1-cards]');
  await p.waitForFunction(() => !document.getElementById('card-sheet').hidden);
  const rt = await p.$eval('#card-sheet-title', e => e.textContent);
  check('reverse view title', /^Cards against /.test(rt), rt);
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
