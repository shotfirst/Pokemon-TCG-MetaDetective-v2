/* Release 2 package E: Compare on mobile and desktop. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + v + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const m = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await m.goto(base + '/compare', { waitUntil: 'networkidle' });
  await m.waitForSelector('.cmp-row');
  const i = await m.evaluate(() => {
    const vis = e => e && e.offsetParent !== null;
    return {
      cols: getComputedStyle(document.querySelector('.cmp-row')).gridTemplateColumns,
      pair: !!document.getElementById('compare-pair'),
      pairH: document.querySelector('#compare-pair').getBoundingClientRect().height /* design system: the track is the 44 px target, its buttons reach over the 2 px edge */,
      pills: [...document.querySelectorAll('.div-toggle-pill')].some(vis),
      help: (() => { const d = document.querySelector('details.compare-help'); const t = document.querySelector('.compare-m').getBoundingClientRect().bottom; return { open: d.open, below: d.getBoundingClientRect().top >= t - 1 }; })(),
      sw: document.documentElement.scrollWidth,
    };
  });
  // v4: phone rows are name, three-mark track and the three numbers, the chosen two in bold.
  // The answer (pair, sentence, six bars) stands over the list, so the first row is lower: y 640 or less on the page.
  const y = await m.$eval('.cmp-row', r => Math.round(r.getBoundingClientRect().top + scrollY));
  check('answer on top: six bars, mobile first row at y 640 or less', y <= 640 && (await m.locator('.cmp-gaprow').count()) === 6, y);
  const shape = await m.$eval('.cmp-row', r => ({ marks: r.querySelectorAll('.cmp-track .mk').length,
    nums: r.querySelectorAll('.cmp-num').length, gap: r.querySelector('.cmp-gap').textContent,
    cut: r.querySelector('.cmp-deck').scrollWidth > r.querySelector('.cmp-deck').clientWidth + 1 }));
  check('row has three marks, three numbers, a gap in pts, full name', shape.marks === 3 && shape.nums === 3 && /pts|Even/.test(shape.gap) && !shape.cut, JSON.stringify(shape));
  check('#compare-pair present, 44 px', i.pair && Math.round(i.pairH) === 44, i.pairH);
  check('pills hidden', !i.pills);
  check('explanation in closed details below table', !i.help.open && i.help.below, JSON.stringify(i.help));
  check('no horizontal scroll', i.sw <= 390, i.sw);
  await m.click('.cmp-row');
  const dh = await m.$eval('.cmp-detail:not([hidden])', e => ({ rows: e.querySelectorAll('tbody tr').length, link: !!e.querySelector('a.cmp-open') }));
  check('expanded row: three divisions and Open deck', dh.rows === 3 && dh.link, JSON.stringify(dh));
  await m.click('#compare-pair [data-pair="seniors-juniors"]');
  const hdr = await m.$eval('#cmp-h-a', e => e.textContent);
  check('pair switch updates header', hdr === 'Seniors', hdr);
  // API
  const rows = await (await fetch(base + '/api/compare-divisions?top_n=25')).json();
  const bad = rows.data.rows.slice(0, 5).filter(r => Math.abs(r.spread_pts - (r.divisions.masters.usage_share - r.divisions.juniors.usage_share)) > 0.1);
  check('spread_pts equals masters minus juniors (5 decks)', bad.length === 0 && rows.data.rows.every(r => 'spread_pts' in r));
  // desktop
  const d = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await d.goto(base + '/compare', { waitUntil: 'networkidle' });
  await d.waitForSelector('#compare-tbody tr td.diff-cell');
  const diffs = await d.$$eval('#compare-tbody td.diff-cell', e => e.slice(0, 25).map(x => x.textContent.trim()));
  const okSym = diffs.every(t => /^((Masters|Seniors|Juniors) \+\d|Even$)/.test(t));
  check('desktop Difference column names who plays it more', okSym, diffs.slice(0, 4).join(' | '));
  const sub = await d.$eval('#compare-card .cmp-sub', e => ({ t: e.textContent.trim().length, one: e.getBoundingClientRect().height < 30 }));
  check('desktop page-sub one line <= 90 chars', sub.t <= 90 && sub.one, JSON.stringify(sub));
  // The sentence names the largest clear gap first, with a true minus; three figures stand under it, level with the bars.
  for (const pair of ['masters-juniors', 'masters-seniors', 'seniors-juniors']) {
    await d.click('#compare-pair [data-pair="' + pair + '"]'); await d.waitForTimeout(700);
    const a = await d.evaluate(() => {
      const first = document.querySelector('.cmp-gaprow:not(.is-chance)'), s = document.getElementById('compare-sentence'), box = e => e.getBoundingClientRect();
      return { lead: first && first.querySelector('.cmp-gaprow-name').textContent, said: s.textContent, named: (s.querySelector('.cmp-ans-deck') || {}).textContent,
        level: Math.abs(box(s).top - box(document.querySelector('.cmp-gapbar')).top), tiles: [...document.querySelectorAll('#compare-top3 .ds-lab')].map(e => e.textContent),
        rows: [...document.querySelectorAll('.cmp-gaprow-name')].slice(0, 3).map(e => e.textContent) };
    });
    check(pair + ': sentence leads with the largest clear gap', !a.lead || (a.named === a.lead && !/\(-/.test(a.said)), a.said);
    check(pair + ': three largest gaps as figures, sentence level with the first bar', a.tiles.join() === a.rows.join() && a.level <= 2, a.tiles.join() + ' ' + a.level);
  }
  await d.click('#compare-pair [data-pair="masters-juniors"]');
  await d.click('th[data-sort="spread_pts"]');
  const vals = await d.$$eval('#compare-tbody td.diff-cell', e => e.map(x => parseFloat(x.textContent.replace(/[^\d.+-]/g, ''))));
  const mono = vals.every((v, k) => k === 0 || v >= vals[k - 1]) || vals.every((v, k) => k === 0 || v <= vals[k - 1]);
  check('sort by Difference orders rows', mono && vals.length > 5, vals.slice(0, 3).join(','));
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
