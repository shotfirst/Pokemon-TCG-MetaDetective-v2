/* Release 2 package D: dashboard order, slides, matrix list, first screen. */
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
    await page.waitForSelector('.insight-slide[data-archetype]', { timeout: 30000 });
    await page.waitForTimeout(1500);
    if (label === 'mobile') {
      // 40 words on the first screen, instead of a height cap. Counted before anything scrolls.
      const words = await page.evaluate(() => {
        const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n = 0, t;
        while ((t = w.nextNode())) {
          const e = t.parentElement;
          if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || e.closest('script, style, .sr-only, [inert]')) continue;
          const g = document.createRange(); g.selectNodeContents(t);
          if ([...g.getClientRects()].some(r => r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth))
            n += t.textContent.split(/\s+/).filter(x => /[\p{L}\p{N}]/u.test(x)).length;
        }
        return n;
      });
      check('40 words on the first screen at most', words <= 40, words);
    }
    // Modules draw as they come near the screen: go down once, then back.
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < height + 900; y += 600) { await page.evaluate(v => window.scrollTo(0, v), y); await page.waitForTimeout(150); }
    await page.waitForLoadState('networkidle'); await page.waitForTimeout(800);
    await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(300);
    const parts = { slides: '.insights-carousel-card', field: '#field-card', board: '#matchup-matrix-section', pairs: '#pairs-section', day2: '#conversion-card',
      highlighted: '.picks-card', podium: '#podium-section', map: '.chart-card', folds: '#dash-folds' };
    const box = await page.evaluate(sel => Object.fromEntries(Object.entries(sel).map(([k, s]) => {
      const e = document.querySelector(s), r = e && e.getBoundingClientRect();
      return [k, r && r.width > 1 && r.height > 1 && e.checkVisibility() ? { x: Math.round(r.left), y: Math.round(r.top + scrollY), w: Math.round(r.width) } : null];
    })), parts);
    const want = label === 'mobile'
      ? [['slides'], ['field'], ['pairs'], ['day2'], ['highlighted'], ['podium'], ['folds']]
      : [['slides'], ['board'], ['day2', 'podium'], ['map', 'highlighted'], ['folds']];
    const flat = want.flat(), gone = flat.filter(k => !box[k]);
    check(label + ' every section of the page is shown', !gone.length, gone.join() || flat.length);
    let ordered = !gone.length;
    want.forEach((row, i) => {
      if (!ordered) return;
      if (row.length > 1) ordered = Math.abs(box[row[0]].y - box[row[1]].y) <= 24 && box[row[1]].x > box[row[0]].x; // side by side
      if (i && ordered) ordered = row.every(k => want[i - 1].every(j => box[k].y > box[j].y));
    });
    check(label + ' section order', ordered, flat.filter(k => box[k]).sort((a, b) => box[a].y - box[b].y || box[a].x - box[b].x).join());
    const cards = await page.$$eval('.insight-slide[data-archetype]', e => e.length);
    const links = await page.$$eval('.insight-slide[data-archetype] a.insight-open[href^="/decks/"]', e => e.length);
    check(label + ' slides 1 to 7, each with its deck link', cards >= 1 && cards <= 7 && links === cards, cards + '/' + links);
    if (label === 'desktop' && cards >= 3) {
      const t = await page.$$eval('.insight-slide[data-archetype]', e => e.slice(0, 3).map(x => { const r = x.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width }; }));
      check('desktop slides: a lead and two tiles stacked beside it', t[0].w > t[1].w * 1.5 && t[1].x > t[0].x && Math.abs(t[1].x - t[2].x) < 2 && t[2].y > t[1].y,
        t.map(r => Math.round(r.x) + ',' + Math.round(r.y) + ' ' + Math.round(r.w)).join('; '));
    }
    // Why shows the reasons, the slide itself opens its deck. The reasons stand on the back of the card, not in a sheet:
    // main.js, insights: "The whole scene opens the deck; Why turns the card, Back or a tap on the back turns it again." One press and one Back, as with a sheet.
    const lead = page.locator('.insight-slide[data-archetype]').first(), back = lead.locator('.insight-face-back');
    await lead.getByRole('button', { name: /^Why/ }).first().click();
    await page.waitForFunction(() => { const s = document.querySelector('.insight-slide[data-archetype]'), b = s.querySelector('.insight-face-back'); return s.classList.contains('is-flipped') && !b.inert && !s.querySelector('.insight-slide-inner').getAnimations().length; }, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    const why = await back.evaluate(b => ({ inert: b.inert, facts: b.querySelectorAll('.ic-fact dd').length, seen: (r => { const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!at && b.contains(at); })(b.querySelector('.ic-facts').getBoundingClientRect()) }));
    check(label + ' Why shows its reasons', !why.inert && why.facts >= 1 && why.seen, JSON.stringify(why));
    await page.goBack(); await page.waitForTimeout(700);
    check(label + ' one Back puts the reasons away', new URL(page.url()).pathname === '/' && await back.evaluate(b => b.inert), page.url().replace(base, ''));
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.waitForSelector('.insight-slide[data-archetype]', { timeout: 30000 });
    await page.locator('.insight-slide[data-archetype]').first().click({ position: { x: 24, y: 24 } });
    const opened = await page.waitForURL(/\/decks\//, { timeout: 8000 }).then(() => true, () => false);
    check(label + ' whole slide opens the deck', opened, page.url().replace(base, ''));
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.waitForSelector('.insight-slide[data-archetype]', { timeout: 30000 });
    const amm = await page.$eval('#amm-details', e => e.open);
    check('anti meta closed on ' + label, amm === false);
    if (label === 'mobile') {
      // The teaser: five tall rows, then the way to all of them.
      await page.waitForSelector('#scatter-bar-list li:not(.skel-row)', { timeout: 30000 });
      const barRows = await page.$$eval('#scatter-bar-list > li', e => e.length);
      check('field list 5 rows', barRows === 5, barRows);
      check('then See all', await page.$$eval('#field-card .field-all', e => e.some(x => x.checkVisibility() && /^(See all|All) /.test(x.textContent.trim()))));
      const sw = await page.evaluate(() => document.documentElement.scrollWidth);
      check('no horizontal page scroll', sw <= 390, sw);
      // The list of all matchups is a view with its own address.
      await page.goto(base + '/?view=matchups', { waitUntil: 'networkidle' });
      await page.waitForTimeout(1500);
      const seen = await page.locator('details.matrix-deck summary').first().isVisible().catch(() => false);
      check('/?view=matchups shows the decks', seen);
      if (!seen) { // the facts below are still checked where the list is kept
        await page.evaluate(() => { const f = document.getElementById('mm-fold'); if (f) { f.scrollIntoView(); f.open = true; } });
      }
      await page.waitForSelector('details.matrix-deck', { timeout: 30000 });
      const det = await page.$$eval('details.matrix-deck', e => e.length);
      check('matrix list 12 details.matrix-deck', det === 12, det);
      // Two decks may stand open at once, to be read against each other.
      await page.locator('details.matrix-deck summary .md-bw').nth(1).click();
      await page.locator('details.matrix-deck summary .md-bw').nth(0).click();
      await page.waitForTimeout(500);
      check('two decks open at the same time', (await page.locator('details.matrix-deck[open]').count()) === 2);
      await page.locator('details.matrix-deck summary .md-bw').nth(1).click();
      await page.locator('details.matrix-deck summary .md-bw').nth(0).click();
      await page.waitForFunction(() => !document.querySelector('details.matrix-deck[open]'));
      await page.click('details.matrix-deck summary');
      const rows = await page.$$eval('details.matrix-deck[open] a.mm-row', e => e.length);
      const counts = await page.$$eval('details.matrix-deck a.mm-row .item-desc', e => e.map(x => parseInt(x.textContent.replace(/,/g, ''), 10)));
      const bad = counts.filter(n => !(n >= 5)).length;
      check('open deck shows 1 to 8 rows', rows >= 1 && rows <= 8, rows);
      check('no row under 5 games', counts.length > 0 && bad === 0, bad + ' of ' + counts.length);
      await page.click('details.matrix-deck[open] summary');
      await page.waitForFunction(() => !document.querySelector('details.matrix-deck[open]')); // closes in 200 ms
    } else {
      // Thin cells are dashed, and their text still reads at 4.5 to 1.
      await page.locator('#matchup-matrix-section').scrollIntoViewIfNeeded();
      await page.waitForSelector('#matchup-matrix .matrix-cell', { timeout: 30000 });
      if (!await page.locator('#matchup-matrix .matrix-cell--thin').count()) { // Masters has games enough everywhere: a smaller division shows them
        await page.goto(base + '/?division=juniors', { waitUntil: 'networkidle' });
        await page.locator('#matchup-matrix-section').scrollIntoViewIfNeeded(); await page.waitForSelector('#matchup-matrix .matrix-cell--thin', { timeout: 30000 }).catch(() => {}); await page.waitForTimeout(900);
      }
      const thin = await page.$$eval('#matchup-matrix .matrix-cell--thin', cells => {
        const rgb = v => { const x = (window.__ck = window.__ck || Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })); x.clearRect(0, 0, 1, 1); x.fillStyle = v; x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; return { c: [d[0], d[1], d[2]], a: d[3] / 255 }; }; // any colour space: the page writes oklch and color-mix too
        const mix = (top, under) => top.c.map((v, i) => v * top.a + under[i] * (1 - top.a));
        const lum = c => c.map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
        let dashed = 0, worst = 21;
        cells.forEach(cell => {
          const cs = getComputedStyle(cell);
          if (cs.borderTopStyle === 'dashed' || cs.outlineStyle === 'dashed') dashed++;
          let ground = [255, 255, 255];
          const own = rgb(cs.backgroundColor); if (own) ground = mix(own, ground);
          const fill = cell.querySelector('.matrix-fill');
          if (fill) { const f = rgb(getComputedStyle(fill).backgroundColor); if (f) ground = mix({ c: f.c, a: f.a * +getComputedStyle(fill).opacity }, ground); }
          [cell, ...cell.querySelectorAll('*')].filter(e => [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) && e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })).forEach(e => {
            const ink = rgb(getComputedStyle(e).color); if (!ink) return;
            let alpha = ink.a; for (let p = e; p && p !== cell.parentElement; p = p.parentElement) alpha *= +getComputedStyle(p).opacity;
            const a = lum(mix({ c: ink.c, a: alpha }, ground)), b = lum(ground);
            worst = Math.min(worst, (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05));
          });
        });
        return { n: cells.length, dashed, worst: Math.round(worst * 100) / 100 };
      });
      check('desktop thin cells dashed', thin.n > 0 && thin.dashed === thin.n, thin.dashed + ' of ' + thin.n);
      check('desktop thin cells: text 4.5 to 1', !thin.n || thin.worst >= 4.5, thin.worst);
      // The cut cells stand in the Top 10 fold.
      await page.locator('#archetype-details > summary').click();
      // Rows with numbers under one head, not table cells: the column is found by its head.
      await page.waitForSelector('#archetype-rows .view-row .view-num', { timeout: 30000 });
      const cut = await page.evaluate(() => { const at = [...document.querySelectorAll('#archetype-table thead th')].findIndex(x => /^Top 32/.test(x.textContent.trim())) - 1;
        return [...document.querySelectorAll('#archetype-details #archetype-rows .view-row')].filter(r => { const c = r.querySelectorAll('.view-num')[at]; return c && c.checkVisibility() && /^\d+\.\d\dx$|^\d+ places?$/.test(c.textContent.trim()); }).length; });
      check('Top 10 fold has cut cells on ten rows', cut === 10, cut);
    }
  }
  // One answer to one question, on every page and every width.
  const one = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  await one.goto(base + '/', { waitUntil: 'networkidle' });
  await one.waitForSelector('.unknown-note-text', { state: 'attached', timeout: 30000 });
  await one.evaluate(() => { const f = document.getElementById('numbers-fold'); if (f) f.open = true; });
  const line = await one.evaluate(() => { const move = document.getElementById('field-move'), sum = document.querySelector('#amm-details > summary');
    return { where: (/\([^)]*\)/.exec(document.querySelector('.unknown-note-text').textContent) || [''])[0],
      // The fold writes the line as one of its rows (index.html, "They are read from the lines the page already fills"); its source is not on the screen.
      move: move && move.textContent, moved: !move || !move.textContent.trim() || !!move.closest('#numbers-fold') ||
        [...document.querySelectorAll('#numbers-fold dd')].some(d => d.checkVisibility() && d.textContent.trim() === move.textContent.replace(/\s+/g, ' ').trim()) && !(move.checkVisibility() && move.getBoundingClientRect().width > 1),
      way: !!document.querySelector('#numbers-fold a[href^="/decks/Unknown"]'), tech: sum ? sum.innerText : '' }; });
  check('closed tech card says what it is and a line', /^Tech card check: .+\n.+/.test(line.tech), line.tech.replace(/\n/g, ' / '));
  check('the move line stands in The numbers', line.moved);
  check('the move line says which decks it speaks of', !line.move || !line.move.trim() || /among these: /.test(line.move), line.move);
  check('The numbers leads to the players without a list', line.way);
  // The key of Day 2: one sheet, the same words on a phone and on a wide screen.
  const keys = [];
  for (const vp of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    await one.setViewportSize(vp); await one.goto(base + '/', { waitUntil: 'networkidle' });
    await one.locator('.mod-why[data-why="day2"]').scrollIntoViewIfNeeded(); await one.waitForTimeout(800);
    await one.locator('.mod-why[data-why="day2"]').click(); await one.waitForTimeout(500);
    keys.push((await one.locator('[data-why-part="day2"]').innerText().catch(() => '')).trim());
    await one.keyboard.press('Escape'); await one.waitForTimeout(400);
  }
  check('Day 2 key: a wide screen says what a phone says', keys[0].length > 0 && keys[0] === keys[1], keys[1].replace(/\n/g, ' ').slice(0, 120));
  await one.setViewportSize({ width: 390, height: 844 });
  await one.goto(base + '/decks/Unknown', { waitUntil: 'networkidle' });
  await one.waitForTimeout(800);
  const none = await one.evaluate(() => ({ h1: document.querySelector('h1').textContent.trim(), p: document.querySelector('#unknown-deck-note p').textContent }));
  check('players without a list: same place as on the dashboard', none.h1 === 'Players without a list' && (!line.where || none.p.includes(line.where)), none.h1 + ' ' + line.where);
  // Headline and colour agree: an orange cell in the first row is named.
  await one.setViewportSize({ width: 1440, height: 900 });
  for (const d of ['masters', 'seniors', 'juniors']) {
    await one.goto(base + '/?day=2&division=' + d, { waitUntil: 'networkidle' }); await one.waitForSelector('#matchup-matrix .mx-row[data-deck]', { timeout: 30000 });
    const h = await one.evaluate(() => { const m = MetaScope.dashboard.state.matrix; return { text: document.getElementById('mx-headline').innerText,
      low: m.matrix[0].some((c, j) => j && c && c.games >= 20 && c.win_rate <= 47) }; });
    check(d + ' Day 2 headline hides no orange cell', !h.low || !/no clear losing/.test(h.text), h.text.replace(/\n/g, ' / '));
  }
  // Sentence case in the headings of every main page; names of products and decks keep theirs.
  const loud = [];
  for (const u of ['/', '/settings', '/compare', '/top']) { await one.goto(base + u, { waitUntil: 'networkidle' });
    loud.push(...await one.$$eval('main :is(h1, h2)', e => e.filter(x => !x.querySelector('a, .headline')).map(x => x.textContent.trim()).filter(t => /^(Meta|Key|Data|Popularity|Round|Scrape|Unmapped|Card|Database|Day 1)\b/.test(t) && /[a-z.] (?!Day )[A-Z]/.test(t)))); }
  check('headings are in sentence case', !loud.length, loud.join(' | '));
  await one.setViewportSize({ width: 390, height: 844 }); await one.goto(base + '/', { waitUntil: 'networkidle' });
  await one.evaluate(() => document.getElementById('conversion-card').scrollIntoView()); await one.waitForSelector('#conversion-grid .cv-face', { timeout: 30000 });
  await one.locator('#conversion-grid .cv-face > summary').first().click(); await one.waitForTimeout(400);
  const pair = await one.$$eval('#conversion-grid .cv-face[open] dt', e => e.filter(x => x.checkVisibility()).map(x => x.textContent));
  check('phone: the pair of win rates has its label', pair.some(t => /Win rate, Day 1/.test(t)), pair.join(' | '));
  // Sort and Filters fit the line, at the narrowest phone.
  await one.setViewportSize({ width: 360, height: 780 });
  await one.goto(base + '/decks?division=juniors', { waitUntil: 'networkidle' });
  await one.waitForSelector('#decks-filters', { timeout: 30000 });
  const fit = await one.evaluate(() => ({ page: document.documentElement.scrollWidth,
    right: ['#decks-sort', '#decks-filters'].map(s => { const e = document.querySelector(s); return e && e.checkVisibility() ? Math.round(e.getBoundingClientRect().right) : 999; }) }));
  check('deck filters fit at 360', fit.page <= 360 && fit.right.every(x => x <= 360), fit.right.join() + ' page ' + fit.page);
  await one.goto(base + '/quiz/result?a=1111111111', { waitUntil: 'networkidle' });
  await one.waitForSelector('#qr-divisions table', { state: 'attached', timeout: 30000 });
  const divs = await one.$$eval('#qr-divisions tbody tr:first-child td', e => e.map(x => x.textContent.trim()));
  check('quiz: the three divisions have their numbers before they are scrolled to', divs.length === 3 && divs.every(t => /\d/.test(t)), divs.join());
  check('no page errors', errors.length === 0, errors.join('|'));
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
