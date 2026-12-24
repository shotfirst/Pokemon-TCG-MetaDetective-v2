/* The motion and popup layer: exits, fast taps, history, drag, scroll, reduced motion. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + JSON.stringify(v) + ']' : '')); if (!ok) failures++; };
// Watches one popup while something runs. A busy machine draws few frames, so the
// movement itself is read: how long the longest one that travels takes, in ms.
const watch = (p, sel, start, ms) => p.evaluate(async ([sel, start, ms]) => {
  const seen = new Set(), el = document.querySelector(sel), t0 = performance.now(); let ms_ = 0;
  eval(start);
  while (performance.now() - t0 < ms) { await new Promise(r => requestAnimationFrame(r));
    [el, el.querySelector('.modal-panel')].filter(Boolean).forEach(x => x.getAnimations().forEach(a => { if (a.effect.getKeyframes().some(k => k.transform && k.transform !== 'none')) ms_ = Math.max(ms_, a.effect.getTiming().duration); }));
    if (!el.hidden && !el.classList.contains('hidden')) seen.add(Math.round((el.querySelector('.modal-panel') || el).getBoundingClientRect().top)); }
  return { travel: ms_, steps: seen.size, gone: el.hidden || el.classList.contains('hidden'), level: (history.state || {}).mdLayer || 0 };
}, [sel, start, ms]);
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, errors = [];
  const open = async opts => { const p = await (await browser.newContext(opts)).newPage(); p.on('pageerror', e => errors.push(String(e).slice(0, 140))); return p; };
  // The matchup sheet opens from the four Beats and Loses tiles; the rows under them open in place (study/checks-to-change.md: "rows open in place", "a tile opens the matchup").
  const PAIR = 'a.tile[data-opp]';
  const deck = async p => { await p.goto(base + '/decks/Dragapult?division=masters'); await p.waitForSelector(PAIR, { timeout: 60000 }); await p.waitForTimeout(900); };
  const p = await open(phone);
  await p.goto(base + '/'); await p.waitForSelector('#scatter-bar-list li details', { timeout: 60000 }); await p.waitForTimeout(900);
  let r = await watch(p, '#scope-sheet', "document.getElementById('scope-chip').click()", 500);
  check('scope sheet travels in', r.travel >= 200 && r.level === 1, r);
  r = await watch(p, '#scope-sheet', "document.getElementById('scope-close').click()", 500);
  check('scope sheet travels out', r.travel >= 100 && r.gone && r.level === 0, r);
  r = await watch(p, '#archetype-modal', "document.getElementById('open-archetype-modal-btn').click()", 500);
  check('popup travels in', r.travel >= 200 && r.level === 1, r);
  r = await watch(p, '#archetype-modal', "const m = document.getElementById('archetype-modal'); m.querySelector('[data-close]').click(); setTimeout(() => document.getElementById('open-archetype-modal-btn').click(), 60)", 700);
  check('a popup that is closing opens again', !r.gone && r.level === 1, r);
  await p.goBack(); await p.waitForTimeout(500);
  check('one Back closes it', await p.evaluate(() => document.getElementById('archetype-modal').classList.contains('hidden')));
  check('a number counts from the old one', await p.evaluate(async () => {
    const b = document.createElement('b'); b.textContent = '28.7%'; document.body.append(b);
    MetaScope.motion.number(b, '31.1%'); const a = b.textContent; await new Promise(r => setTimeout(r, 700)); const z = b.textContent; b.remove(); return a === '28.7%' && z === '31.1%';
  }));
  check('storage is written when the page is put away', await p.evaluate(() => { localStorage.removeItem('mdTournamentIds'); window.dispatchEvent(new Event('pagehide')); return localStorage.getItem('mdTournamentIds') !== null; }));

  await deck(p);
  for (const ms of [40, 120, 300]) {
    await p.evaluate(() => document.querySelector('a.tile[data-opp]').click()); await p.waitForTimeout(600);
    await p.evaluate(ms => { MetaScope.sheet.close(); setTimeout(() => document.querySelectorAll('a.tile[data-opp]')[1].click(), ms); }, ms);
    await p.waitForTimeout(900);
    const up = await p.evaluate(() => [(history.state || {}).mdLayer || 0, !!document.querySelector('.sheet.is-open')]);
    await p.goBack(); await p.waitForTimeout(600);
    const after = await p.evaluate(() => [location.pathname, !!document.querySelector('.sheet.is-open')]);
    check('close, then open after ' + ms + ' ms: one Back closes it', up[0] === 1 && up[1] && after[0] === '/decks/Dragapult' && !after[1], [up, after]);
  }
  await p.evaluate(() => document.querySelector('a.tile[data-opp]').click()); await p.waitForTimeout(700);
  const drag = dist => p.evaluate(async dist => {
    const el = document.getElementById('pair-sheet'), h = el.querySelector('.sheet-head'), y = el.getBoundingClientRect().top + 14, tops = [];
    const send = (t, d) => h.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerId: 1, clientX: 60, clientY: y + d, isPrimary: true }));
    send('pointerdown', 0);
    for (let d = 10; d <= dist; d += 10) { send('pointermove', d); await new Promise(r => setTimeout(r, 24)); }
    const at = el.getBoundingClientRect().top; send('pointerup', dist);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); const first = el.getBoundingClientRect().top;
    await new Promise(r => setTimeout(r, 500));
    return { at: Math.round(at), first: Math.round(first), closed: el.hidden, top: Math.round(el.getBoundingClientRect().top) };
  }, dist);
  r = await drag(80); check('a short drag springs back', !r.closed && r.top < r.at - 40, r);
  r = await drag(200); check('a long drag closes from where the finger let go', r.closed && r.first >= r.at - 2, r);

  const MORE = '#ref-wall-more:not([hidden]), #flex-more, .flex-more, .longtail-btn';
  check('Show more stands on the page', !!await p.$(MORE));
  if (await p.$(MORE)) {
    const s = await p.evaluate(async MORE => {
      const b = document.querySelector(MORE);
      b.scrollIntoView({ block: 'center' }); await new Promise(r => setTimeout(r, 400));
      const y = scrollY; b.focus({ preventScroll: true }); b.click(); await new Promise(r => setTimeout(r, 700)); return [Math.round(y), Math.round(scrollY)];
    }, MORE);
    check('Show more does not move the page', Math.abs(s[0] - s[1]) < 2, s);
  }
  check('no style is left behind', await p.evaluate(() => document.documentElement.style.overflowAnchor === ''));

  const q = await open(Object.assign({ reducedMotion: 'reduce' }, phone));
  await q.goto(base + '/'); await q.waitForSelector('#scatter-bar-list li details', { timeout: 60000 }); await q.waitForTimeout(600);
  r = await watch(q, '#scope-sheet', "document.getElementById('scope-chip').click()", 400);
  check('reduced motion: the sheet does not travel', r.travel === 0 && !r.gone, r);
  r = await watch(q, '#scope-sheet', "document.getElementById('scope-close').click()", 300);
  check('reduced motion: it closes at once', r.gone && r.travel === 0, r);

  const l = await open({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });
  await l.goto(base + '/'); await l.waitForSelector('.insight-slide-content', { timeout: 60000 }); await l.waitForTimeout(600);
  r = await l.evaluate(() => ({ bar: document.querySelector('.topbar').offsetHeight, chip: Math.round(document.getElementById('scope-chip').getBoundingClientRect().bottom), first: Math.round(document.querySelector('.insights-carousel-card').getBoundingClientRect().top), wide: document.documentElement.scrollWidth }));
  check('a phone on its side: one bar of 48 px', r.bar === 48 && r.chip <= 48 && r.first < 110 && r.wide === 844, r);

  // The matchup panel beside a live page (pairSheet.open with beside: true).
  const w = await open({ viewport: { width: 1440, height: 900 } });
  await w.goto(base + '/'); await w.waitForFunction(() => window.MetaScope && MetaScope.dashboard && MetaScope.dashboard.state.matrix, null, { timeout: 60000 }); await w.waitForTimeout(600);
  await w.evaluate(() => {
    const m = MetaScope.dashboard.state.matrix, box = document.createElement('div'); box.style.order = -1; // the page is a grid with an order now: the harness stays at its top
    m.archetypes.slice(1, 6).forEach((x, j) => {
      const b = document.createElement('button'), c = m.matrix[0][j + 1];
      b.className = 'try-cell'; b.textContent = j + 1;
      b.onclick = () => MetaScope.pairSheet.open({ beside: true, deck: m.archetypes[0].name, opponent: x.name, rate: c.win_rate, games: c.games, hint: m.archetypes[0].card_hint, opponentHint: x.card_hint }, b);
      box.append(b);
    });
    document.querySelector('main').prepend(box);
  });
  const h0 = await w.evaluate(() => history.length);
  for (let i = 0; i < 5; i++) { await w.locator('.try-cell').nth(i).click(); await w.waitForTimeout(250); }
  const state = () => w.evaluate(() => { const s = document.getElementById('pair-sheet'), a = document.activeElement; return { open: s.classList.contains('is-open'), width: s.offsetWidth, modal: s.getAttribute('aria-modal'), steps: history.length, on: a.className + a.textContent.trim().slice(0, 2), inside: s.contains(a), scroll: getComputedStyle(document.body).overflowY }; });
  r = await state();
  check('side panel: five presses, one step, page live', r.open && r.width === 380 && r.modal === null && r.steps === h0 + 1 && r.on === 'try-cell5' && r.scroll !== 'hidden', r);
  await w.keyboard.press('Tab'); r = await state(); check('side panel: Tab goes in', r.inside, r.on);
  await w.keyboard.press('Shift+Tab'); r = await state(); check('side panel: and back to the cell', r.on === 'try-cell5', r.on);
  await w.goBack(); await w.waitForTimeout(500); r = await state();
  check('side panel: one Back closes it, focus on the last cell', !r.open && r.on === 'try-cell5', r);
  // A press on nothing closes it too; a press on text or a control does not.
  await w.evaluate(() => { const b = document.createElement('div'); b.id = 'try-air'; b.style.order = -1; b.innerHTML = '<p style="margin:0;height:20px;width:600px">Words to read</p><div style="height:60px;width:600px"></div>'; document.querySelector('main').prepend(b); });
  await w.locator('.try-cell').nth(1).click(); await w.waitForTimeout(400);
  await w.locator('#try-air p').click({ position: { x: 20, y: 10 } }); await w.waitForTimeout(300); r = await state();
  check('side panel: a press on text leaves it open', r.open, r);
  await w.locator('.try-cell').nth(2).click(); await w.waitForTimeout(300); r = await state();
  check('side panel: another cell swaps it', r.open && r.on === 'try-cell3', r);
  const y0 = await w.evaluate(() => scrollY);
  await w.locator('#try-air div').click({ position: { x: 300, y: 30 } }); await w.waitForTimeout(500); r = await state();
  const y1 = await w.evaluate(() => scrollY);
  check('side panel: a press on an empty part closes it', !r.open && r.on === 'try-cell3' && y0 === y1, Object.assign({ from: y0, to: y1 }, r));
  check('search by words', await w.evaluate(() => { const u = MetaScope.ui; return u.matchesWords("N's Zoroark", 'ns zoro') && u.matchesWords('Ana Garc\u00eda', 'garcia') && u.matchesWords('x', '') && !u.matchesWords('Dragapult', 'blaziken'); }));
  check('no script errors', !errors.length, errors);
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
