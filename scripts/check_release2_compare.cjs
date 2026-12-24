/* Compare (R2, wave 3): a page that answers a question. Phone and desktop.
   What the old script held is held here in its new place: an answer on top that names the largest clear difference, every division with its
   numbers, a deck that opens its figures and its ways on, the pair as a control of 44 px (now in Sort and show), sorting, no sideways scroll,
   and the API. New: my division first on the phone and in step with the scope, level rows, bars of 8 px or more with the value at the bar. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + v + ']' : '')); if (!ok) failures++; };
const DIVS = ['masters', 'seniors', 'juniors'], NAME = { masters: 'Masters', seniors: 'Seniors', juniors: 'Juniors' };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const api = (await (await fetch(base + '/api/compare-divisions?top_n=200&merge=family')).json()).data;
  const rows = api.rows.filter(r => !/^unknown$/i.test(r.archetype));
  const use = (r, d) => (r.divisions[d] || {}).usage_share || 0;
  const top = d => rows.filter(r => ((r.divisions[d] || {}).player_count || 0) > 0).sort((a, b) => use(b, d) - use(a, d)).slice(0, 5);

  // ---------- phone ----------
  const mc = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }); // a finger: the 44 sizes are for touch
  const m = await mc.newPage();
  const errs = []; m.on('pageerror', e => errs.push(String(e).slice(0, 120)));
  await m.goto(base + '/compare?division=juniors', { waitUntil: 'networkidle' });
  await m.waitForSelector('#compare-m-body .cmp-tile');
  await m.waitForSelector('#compare-cols3 .cmp-col .cmp-deck');
  const i = await m.evaluate(() => {
    const vis = e => e && e.offsetParent !== null, box = e => e.getBoundingClientRect();
    const cols = [...document.querySelectorAll('#compare-cols3 .cmp-col')];
    return {
      my: (document.querySelector('#compare-my [aria-pressed="true"]') || {}).dataset.my,
      myH: Math.round(box(document.getElementById('compare-my')).height),
      order: cols.slice().sort((a, b) => box(a).top - box(b).top || box(a).left - box(b).left).map(c => c.dataset.div),
      // The three stand side by side and swipe (page-compare.css): whole means that all of it is on the screen, and it has at least three quarters of the line.
      firstFull: (r => r.left >= 0 && r.right <= innerWidth && r.width >= innerWidth * .75)(box(cols.find(c => c.classList.contains('is-my')))),
      colTop: Math.round(box(cols.find(c => c.classList.contains('is-my'))).top + scrollY),
      sentence: document.getElementById('compare-sentence').textContent,
      scopeDivs: vis(document.getElementById('division-bar')) || vis(document.getElementById('scope-divisions')),
      pills: [...document.querySelectorAll('.div-toggle-pill')].some(vis),
      pairSeen: vis(document.getElementById('compare-pair')),
      helpSeen: vis(document.getElementById('compare-help-sheet')),
      sw: document.documentElement.scrollWidth,
      stored: sessionStorage.getItem('division') || '',
    };
  });
  check('my division follows the scope (?division=juniors) and its column stands first and whole', i.my === 'juniors' && i.order[0] === 'juniors' && i.firstFull, i.my + ' ' + i.order.join());
  check('answer on top: the sentence, then my division by y 640', /\S/.test(i.sentence) && i.colTop <= 640, i.colTop);
  check('My division control present, 44 px', i.myH >= 44 && i.myH <= 48, i.myH);
  check('one control for the division: scope bar part hidden, pills and pair in the sheet', !i.scopeDivs && !i.pills && !i.pairSeen);
  check('explanation closed at rest', !i.helpSeen);
  check('no horizontal scroll', i.sw <= 390, i.sw);

  // every division: its players, a word on trust, its five most played decks with picture, value at the bar
  const cols = await m.$$eval('#compare-cols3 .cmp-col', cs => cs.map(c => ({ div: c.dataset.div, name: c.querySelector('.cmp-col-name').textContent,
    players: c.querySelector('.cmp-col-head > .t-label').textContent, trust: (c.querySelector('.cmp-trust') || {}).textContent || '',
    decks: [...c.querySelectorAll('button[data-arch]')].map(b => ({ a: b.dataset.arch, v: b.querySelector('.cmp-b b').textContent, pic: !!b.querySelector('.art img, .art .art-name'),
      bar: b.querySelector('.cmp-b i').getBoundingClientRect().height })) })));
  const colsOk = DIVS.every(d => { const c = cols.find(x => x.div === d), t = top(d);
    return c && c.name.indexOf(NAME[d]) === 0 && /^[\d,]+ players$/.test(c.players) && c.trust.length > 8 && c.decks.length === t.length &&
      c.decks.every((k, n) => k.a === t[n].archetype && k.v === use(t[n], d).toFixed(1) + '%' && k.pic && k.bar >= 8); });
  check('three divisions as equals: name, players, trust words, five decks in order with art and the value at an 8 px bar', colsOk && cols.length === 3, JSON.stringify(cols.map(c => [c.name, c.players, c.trust, c.decks.length, Math.min(...c.decks.map(k => k.bar)), c.decks.every(k => k.pic)])));
  const names = await m.$$eval('#compare-cols3 .cmp-col', cs => cs.every(c => !/\b[A-Z][a-z]+ [A-Z][a-z]+\b.*\b(1st|2nd|3rd|\dth)\b/.test(c.textContent)));
  check('no player names in the columns', names);

  // the grid: a tile a deck, three labelled bars, value at the bar, words, full name
  const shape = await m.$eval('#compare-m-body .cmp-tile', t => ({ bars: t.querySelectorAll('.cmp-b').length, labels: [...t.querySelectorAll('.cmp-b-name')].map(e => e.textContent).join(),
    vals: [...t.querySelectorAll('.cmp-b b')].map(e => e.textContent), thick: Math.min(...[...t.querySelectorAll('.cmp-b i')].map(e => e.getBoundingClientRect().height)),
    // study/AD-3.md fault 11: "Bars 8px on a neutral track"; page-compare.css: "then the value in its own column, so the three values stand under each other". The bar's line is the track now, and the value stands at its end.
    near: Math.max(...[...t.querySelectorAll('.cmp-b-in')].map(b => b.querySelector('b').getBoundingClientRect().left - b.getBoundingClientRect().left - parseFloat(getComputedStyle(b).gridTemplateColumns))),
    level: new Set([...t.querySelectorAll('.cmp-b b')].map(b => Math.round(b.getBoundingClientRect().right))).size,
    words: t.querySelector('.cmp-words').textContent, cut: t.querySelector('.t-clip').scrollWidth > t.querySelector('.t-clip').clientWidth + 1, pic: !!t.querySelector('.art img') }));
  check('tile: three bars named Masters, Seniors, Juniors, 8 px or thicker, value within 8 px of its bar, words, full name, art',
    shape.bars === 3 && shape.labels === 'Masters,Seniors,Juniors' && shape.vals.every(v => /^\d+\.\d%$/.test(v)) && shape.thick >= 8 && shape.near >= 0 && shape.near <= 8.5 && shape.level === 1 && shape.words.length > 8 && !shape.cut && shape.pic, JSON.stringify(shape));
  const tiles = await m.$$eval('#compare-m-body .cmp-tile', ts => ts.map(t => t.dataset.arch));
  const bySpread = rows.slice().sort((a, b) => (b.spread || 0) - (a.spread || 0)).slice(0, 12).map(r => r.archetype);
  check('largest differences first: 12 tiles in the order of the biggest difference', tiles.length === 12 && tiles.join() === bySpread.join(), tiles.slice(0, 3).join());

  // a deck opens its figures: every division and all, and the ways on
  await m.click('#compare-m-body .cmp-tile');
  await m.waitForSelector('#compare-deck-sheet:not([hidden]) .cmp-sheet-div');
  const dh = await m.$eval('#compare-deck-sheet', e => ({ divs: e.querySelectorAll('.cmp-sheet-div').length, facts: e.querySelectorAll('.fact').length,
    links: [...e.querySelectorAll('a[data-does="go"]')].map(a => a.getAttribute('href')), first: e.querySelector('.cmp-sheet-div').className }));
  check('deck sheet: three divisions and all, share, win rate and Day 2 each, mine first', dh.divs === 4 && dh.facts === 12 && /is-juniors/.test(dh.first), JSON.stringify([dh.divs, dh.facts, dh.first]));
  check('deck sheet: a way on to the deck in every division, and Open deck', DIVS.every(d => dh.links.some(h => h.indexOf('/decks/') === 0 && h.endsWith('?division=' + d))) && dh.links.some(h => !/\?/.test(h)), dh.links.join(' '));
  await m.keyboard.press('Escape');
  await m.waitForSelector('#compare-deck-sheet', { state: 'hidden' });

  // my division: picked here, it is the scope's division too, and it is remembered
  await m.click('#compare-my [data-my="seniors"]'); await m.waitForTimeout(500);
  const after = await m.evaluate(() => ({ url: new URL(location.href).searchParams.get('division'), first: [...document.querySelectorAll('#compare-cols3 .cmp-col')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0].dataset.div,
    seen: (r => r.left >= 0 && r.right <= innerWidth)(document.querySelector('#compare-cols3 .cmp-col.is-my').getBoundingClientRect()),
    said: document.getElementById('compare-sentence').textContent, badge: document.querySelector('#compare-cols3 .cmp-col.is-my .cmp-mine-word').textContent }));
  check('My division switch: Seniors first, the address and the sentence follow', after.url === 'seniors' && after.first === 'seniors' && after.seen && /Seniors/.test(after.said) && after.badge === 'My division', JSON.stringify(after));
  await m.goto(base + '/compare', { waitUntil: 'networkidle' });
  await m.waitForSelector('#compare-cols3 .cmp-col');
  check('my division is remembered after a reload', await m.$eval('#compare-my [aria-pressed="true"]', b => b.dataset.my) === 'seniors');

  // Sort and show: search, versions, top N, divisions, 15 sorts, the pair at 44 px
  await m.click('#compare-view');
  await m.waitForSelector('#compare-view-sheet:not([hidden]) [data-sortopt]');
  const sh = await m.evaluate(() => { const vis = e => e && e.offsetParent !== null;
    return { sorts: document.querySelectorAll('#compare-m-sort [data-sortopt]').length, search: vis(document.getElementById('compare-search')), top: document.querySelectorAll('#compare-top-n option').length,
      mode: document.querySelectorAll('#compare-m-mode [data-mode]').length, pills: [...document.querySelectorAll('.div-toggle-pill')].filter(vis).length,
      pair: vis(document.getElementById('compare-pair')), pairH: Math.round(document.getElementById('compare-pair').getBoundingClientRect().height) }; });
  check('Sort and show holds 15 sorts, search, top N, Decks or Versions, three divisions', sh.sorts === 15 && sh.search && sh.top === 5 && sh.mode === 2 && sh.pills === 3, JSON.stringify(sh));
  check('#compare-pair present in the sheet, 44 px or more', sh.pair && sh.pairH >= 44, sh.pairH);
  await m.click('#compare-pair [data-pair="seniors-juniors"]');
  await m.click('#compare-m-sort [data-sortopt="gap"]'); await m.waitForTimeout(500);
  const gapWord = await m.$eval('#compare-m-sort [data-sortopt="gap"]', e => e.textContent.trim());
  const gapTiles = await m.$$eval('#compare-m-body .cmp-tile', ts => ts.map(t => t.dataset.arch));
  const byGap = rows.slice().sort((a, b) => Math.round(Math.abs(use(b, 'seniors') - use(b, 'juniors')) * 10) - Math.round(Math.abs(use(a, 'seniors') - use(a, 'juniors')) * 10)).slice(0, 12).map(r => r.archetype);
  const gapVals = gapTiles.map(a => { const r = rows.find(x => x.archetype === a); return Math.round(Math.abs(use(r, 'seniors') - use(r, 'juniors')) * 10); });
  check('pair switch updates the sort it belongs to, and that sort orders the tiles', /Seniors and Juniors/.test(gapWord) && gapVals.every((v, k) => k === 0 || v <= gapVals[k - 1]) && gapVals[0] === Math.round(Math.abs(use(rows.find(x => x.archetype === byGap[0]), 'seniors') - use(rows.find(x => x.archetype === byGap[0]), 'juniors')) * 10), gapWord + ' ' + gapVals.slice(0, 4).join());
  await m.click('#compare-m-sort [data-sortopt="spread"]');
  await m.keyboard.press('Escape');
  check('no script errors on the phone', errs.length === 0, errs.join(' | '));

  // API (as before)
  const api25 = await (await fetch(base + '/api/compare-divisions?top_n=25')).json();
  const bad = api25.data.rows.slice(0, 5).filter(r => Math.abs(r.spread_pts - (r.divisions.masters.usage_share - r.divisions.juniors.usage_share)) > 0.1);
  check('spread_pts equals masters minus juniors (5 decks)', bad.length === 0 && api25.data.rows.every(r => 'spread_pts' in r));

  // ---------- desktop ----------
  const d = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await d.goto(base + '/compare?division=masters', { waitUntil: 'networkidle' });
  await d.waitForSelector('#compare-cols3 .cmp-col .cmp-deck');
  await d.waitForSelector('#compare-m-body .cmp-tile');
  const w = await d.evaluate(() => { const box = e => e.getBoundingClientRect(), cols = [...document.querySelectorAll('#compare-cols3 .cmp-col')];
    const tops = cols.map(c => [...c.querySelectorAll('button[data-arch]')].map(b => Math.round(box(b).top)));
    const tiles = [...document.querySelectorAll('#compare-m-body .cmp-tile')];
    const lines = {}; tiles.forEach(t => { const y = Math.round(box(t).top); (lines[y] = lines[y] || []).push(t); });
    return { order: cols.map(c => c.dataset.div).join(), widths: cols.map(c => Math.round(box(c).width)), tops,
      less: cols.map(c => Math.round(box(c.querySelector('.cmp-less')).top)),
      bands: cols.some(c => [...c.querySelectorAll('.cmp-col-head *')].some(e => { const r = box(e); return r.width > 0 && r.width < 6 && r.height > 16; })),
      barLines: Object.values(lines).every(ts => new Set(ts.map(t => Math.round(box(t.querySelector('.cmp-b')).top))).size === 1 && new Set(ts.map(t => Math.round(box(t).height))).size === 1),
      perLine: Object.values(lines)[0].length, scopeDivs: document.getElementById('division-bar').offsetParent !== null,
      gap: Math.round(box(document.getElementById('compare-sentence')).top - box(document.getElementById('compare-my')).bottom),
      said: document.getElementById('compare-sentence').textContent, sub: document.getElementById('compare-list-sub').textContent.trim(), sw: document.documentElement.scrollWidth }; });
  check('desktop: Masters, Seniors, Juniors side by side, equal widths', w.order === 'masters,seniors,juniors' && new Set(w.widths).size === 1, w.widths.join());
  check('desktop: rows 1 to 5 and the last line stand level across the three columns', [0, 1, 2, 3, 4].every(k => new Set(w.tops.map(t => t[k])).size === 1) && new Set(w.less).size === 1, JSON.stringify(w.tops.map(t => t[4])) + ' ' + w.less.join());
  check('desktop: no thin colour band beside a division name, no second division control', !w.bands && !w.scopeDivs);
  check('desktop: three tiles a line, equal heights, bars start on one line', w.perLine === 3 && w.barLines);
  check('desktop: 32 to 40 px between My division and the sentence', w.gap >= 32 && w.gap <= 40, w.gap);
  check('desktop: the line under the heading is one line of 90 characters or fewer', w.sub.length <= 90, w.sub.length);
  check('desktop: no horizontal scroll', w.sw <= 1440, w.sw);
  // The sentence names the largest clear difference of my division, with a plain factor and the division that plays it more first.
  for (const my of DIVS) {
    await d.click('#compare-my [data-my="' + my + '"]'); await d.waitForTimeout(500);
    const a = await d.evaluate(() => ({ said: document.getElementById('compare-sentence').textContent, sub: document.getElementById('compare-sub').textContent }));
    const hit = /^(.+) is (.+) (?:as common in|more common in) (Masters|Seniors|Juniors) (?:as|than) in (Masters|Seniors|Juniors)$/.exec(a.said);
    const row = hit && rows.find(r => (r.display_name || r.archetype) === hit[1] || r.archetype === hit[1]);
    const hi = hit && hit[3].toLowerCase(), lo = hit && hit[4].toLowerCase();
    const true_ = row && use(row, hi) > use(row, lo) && (hi === my || lo === my) && a.sub.indexOf(use(row, hi).toFixed(1) + '% of ' + hit[3]) === 0 && !/\(-|-\d/.test(a.said);
    const factor = row && use(row, hi) / use(row, lo), word = hit && hit[2];
    const fits = factor && ((/almost twice/.test(word) && factor >= 1.7 && factor < 1.9) || (/^twice/.test(word) && factor >= 1.9 && factor < 2.25) || (/more than twice/.test(word) && factor >= 2.25 && factor < 2.75) ||
      (/one and a half/.test(word) && factor >= 1.4 && factor < 1.7) || (/three times/.test(word) && factor >= 2.75 && factor < 3.5) || (/four times/.test(word) && factor >= 3.5 && factor < 4.5) ||
      (/about \d+ times/.test(word) && factor >= 4.5) || (/little|quarter|third/.test(word) && factor >= 1.1 && factor < 1.4));
    check(my + ': the sentence names a true difference of that division, and its factor fits the shares', !!(hit && true_ && fits), a.said + ' (' + (factor || 0).toFixed(2) + ')');
  }
  // Win rate: bars from the 50% line, value at the bar, few players in words
  await d.click('#compare-metric [data-metric="win"]'); await d.waitForTimeout(600);
  const win = await d.evaluate(() => { const t = [...document.querySelectorAll('#compare-m-body .cmp-tile')];
    return { n: t.length, vals: t.every(x => [...x.querySelectorAll('.cmp-b b')].every(b => /^(\d+\.\d%(, few players)?|no games)$/.test(b.textContent))),
      few: t.every(x => [...x.querySelectorAll('.cmp-b.is-few')].every(b => !b.querySelector('i'))), words: t.every(x => /win|chance|few|same/i.test(x.querySelector('.cmp-words').textContent)),
      sub: document.getElementById('compare-list-sub').textContent }; });
  check('Win rate switch: values at the bars, few players in words without a bar, the line says where the bars start', win.n === 12 && win.vals && win.few && win.words && /50%/.test(win.sub), win.sub);
  await d.click('#compare-metric [data-metric="share"]');
  // Deep link
  await d.goto(base + '/compare?archetype=' + encodeURIComponent(rows[20].archetype), { waitUntil: 'networkidle' });
  await d.waitForSelector('#compare-deck-sheet:not([hidden]) .cmp-sheet-div');
  const deep = await d.evaluate(() => ({ title: document.getElementById('compare-deck-title').textContent, tiles: document.querySelectorAll('#compare-m-body .cmp-tile').length }));
  check('?archetype= opens that deck and shows every deck', deep.title.indexOf(rows[20].display_name || rows[20].archetype) === 0 && deep.tiles === rows.length, deep.title + ' ' + deep.tiles);
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
