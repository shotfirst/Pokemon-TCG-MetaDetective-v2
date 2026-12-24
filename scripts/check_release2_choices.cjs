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
  const p = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await p.goto(base + '/decks/Dragapult', { waitUntil: 'networkidle' });
  await p.waitForSelector('.version-row');
  const i = await p.evaluate(() => ({
    rows: [...document.querySelectorAll('.version-row')].map(e => Math.round(e.getBoundingClientRect().height)),
    chip: Math.round(document.querySelector('.vchip').getBoundingClientRect().height),
    block: Math.round(document.getElementById('version-section').getBoundingClientRect().height),
    pills: document.querySelectorAll('.flex-row .trend-pill').length,
    page: document.documentElement.scrollHeight,
    order: [...document.querySelectorAll('#build-section, #version-section')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map(x => x.id).join(','),
  }));
  // A tile per choice, 44 px or more: a long card name takes a second line, it is never cut.
  check('version rows 44 px or more on a phone', i.rows.length >= 1 && i.rows.every(h => h >= 44 && h <= 72), i.rows.join(','));
  check('chips 20 px', i.chip === 20, i.chip);
  check('Pick your version <= 310 px', i.block <= 310, i.block);
  check('Pick your version card follows Start your list', i.order === 'build-section,version-section', i.order);
  check('deck page <= 3660 px', i.page <= 3660, i.page);
  await p.click('.version-row');
  await p.waitForFunction(() => !document.getElementById('player-sheet').hidden);
  const t = await p.$eval('#player-sheet-title', e => e.textContent);
  check('version row opens picker with title', /^Day 2 lists that run /.test(t), t);
  await p.keyboard.press('Escape');
  await p.click('.flex-row[data-card-key]');
  await p.waitForFunction(() => !document.getElementById('card-sheet').hidden);
  const c = await p.evaluate(() => ({ t: document.getElementById('card-sheet-title').textContent, s: document.getElementById('card-sheet-sub').textContent,
    labels: [...document.querySelectorAll('#card-sheet-body .signal-group-label')].map(x => x.textContent), foot: (document.querySelector('.card-sheet-foot') || {}).textContent || '', none: (document.querySelector('#card-sheet-body .signal-empty') || {}).textContent || '' }));
  check('card sheet head', /^.+ in Dragapult$/.test(c.t), c.t);
  check('card sheet sub', /^Run by \d+% of lists/.test(c.s), c.s);
  // RS-16: a card with no effect at all says so in one line, without empty headings.
  check('card sheet labels', (!c.labels.length && c.none === 'No matchup effect seen yet.') || c.labels.join('|') === 'Answers|Hurts against' && /^No clear effect against \d+ other decks$/.test(c.foot), c.labels.join('|') + ' / ' + c.foot);
  await p.keyboard.press('Escape');
  await p.click('#matchups-see-all');
  await p.waitForSelector('#matchup-table .cards-link');
  const h = await p.$eval('#matchup-table .cards-link', e => Math.round(e.getBoundingClientRect().height));
  check('reverse cards link 44 px', h >= 44, h);
  await p.click('#matchup-table .cards-link');
  await p.waitForFunction(() => !document.getElementById('card-sheet').hidden);
  const rt = await p.$eval('#card-sheet-title', e => e.textContent);
  check('reverse view title', /^Cards against /.test(rt), rt);
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
