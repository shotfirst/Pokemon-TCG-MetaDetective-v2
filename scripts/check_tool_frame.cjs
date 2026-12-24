/* Settings, quiz and changelog stand in the page frame, and the locked tools stay short.
   node scripts/check_tool_frame.cjs http://localhost:5001      (SETTINGS_PASSWORD: the test server's own) */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001', password = process.env.SETTINGS_PASSWORD || 'local-throwaway-only';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + JSON.stringify(v) + ']' : '')); if (!ok) failures++; };

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const open = async (path, width, before) => {
    const phone = width < 700, context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone });
    const p = await context.newPage(), errors = [];
    p.on('pageerror', e => errors.push(e.message));
    if (before) await before(p);
    await p.goto(base + path); await p.waitForTimeout(1200);
    return { p, errors, close: () => context.close() };
  };
  // The page's cards touch both edges of the header, and the two columns are the wanted size.
  const frame = (p, sel) => p.evaluate(s => {
    const page = document.querySelector('.page'), st = getComputedStyle(page), r = page.getBoundingClientRect();
    const cards = [...document.querySelectorAll(s)].filter(x => x.offsetHeight).map(x => x.getBoundingClientRect());
    return { left: Math.round(Math.min(...cards.map(c => c.left)) - r.left - parseFloat(st.paddingLeft)), right: Math.round(r.right - parseFloat(st.paddingRight) - Math.max(...cards.map(c => c.right))),
      starts: Math.round(Math.max(...cards.map(c => c.top)) - Math.min(...cards.map(c => c.top))), full: cards.every(c => Math.abs(c.width - (r.width - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight))) < 2), wide: document.documentElement.scrollWidth - innerWidth };
  }, sel);
  // What was "cards end level" is now docs/layout-lessons.md 50: "columns start on one line and stacks run from the top", "Pick the split so they end level", no stretching.
  const fits = f => Math.abs(f.left) < 2 && Math.abs(f.right) < 2 && f.wide <= 0;

  for (const width of [1024, 1440]) {
    let o = await open('/settings', width);
    await o.p.waitForSelector('.health-row', { timeout: 60000 }); await o.p.waitForTimeout(400);
    let f = await frame(o.p, '#data-summary-card, #data-health-card, .tools-folds');
    check('settings fills the frame at ' + width, fits(f), f);
    await o.p.locator('#data-health .health-row').first().click(); await o.p.waitForTimeout(500);
    const say = await o.p.evaluate(() => ({ head: document.querySelector('.health-say').textContent.replace(/\s+/g, ' ').trim(), chip: document.getElementById('tm-label').textContent, sub: document.querySelector('#data-health details[open] .row-facts').textContent }));
    check('the headline counts like the scope chip', (say.head.match(/^\d+ of \d+/) || [''])[0] === (say.chip.match(/\d+ of \d+/) || [(say.head.match(/^\d+ of \d+/) || ['-'])[0]])[0] && /^\d+ of \d+ events are in the numbers$/.test(say.head) && /all divisions/.test(say.sub), [say.head, say.chip, say.sub]);
    await o.p.locator('#data-health .health-row').first().click(); await o.p.waitForTimeout(500);
    await o.p.locator('#health-folds details[data-k="full"] > summary').click(); await o.p.waitForTimeout(600);
    const cols = await o.p.evaluate(() => { const left = s => [...new Set([...document.querySelectorAll(s)].filter(x => x.offsetHeight).map(r => Math.round(r.getBoundingClientRect().left)))].length;
      return { wait: left('#data-health .health-row'), waiting: document.querySelectorAll('#data-health .health-row').length, folds: left('.tools-folds #health-folds > details:not([open]), #operator-tools'), wide: document.documentElement.scrollWidth - innerWidth }; });
    // css/pages/tools.css, "Wide screens (wave 3, law 2)": "rows and folds in two columns", from 1024 on.
    check('events in two columns', cols.wait === Math.min(2, cols.waiting) && cols.wide <= 0, cols);
    check('every event is named, full or waiting', await o.p.evaluate(async () => document.querySelectorAll('.health-row').length === (await (await fetch('/api/settings/tournaments')).json()).data.filter(t => t.is_active === 1).length));
    check('settings opens on data health', await o.p.evaluate(() => { scrollTo(0, 0); return document.querySelector('.tools > section').id === 'data-summary-card' && document.getElementById('health-verdict').getBoundingClientRect().bottom < 500; }));
    await o.close();

    o = await open('/quiz', width);
    f = await frame(o.p, '#quiz-intro > .quiz-hero, #quiz-intro .quiz-types');
    check('quiz start fills the frame at ' + width, fits(f) && f.full, f);
    await o.p.click('#quiz-start-btn'); await o.p.waitForSelector('.quiz-option');
    f = await frame(o.p, '#quiz-question .quiz-ask, #quiz-question .quiz-aside');
    check('a question fills the frame at ' + width, fits(f) && f.starts < 2, f);
    for (let i = 0; i < 3; i++) { await o.p.locator('.quiz-option').nth(i).click(); await o.p.waitForTimeout(500); }
    check('your answers stand beside the question', await o.p.locator('#quiz-log button').count() === 3);
    await o.p.locator('#quiz-log button').first().click(); await o.p.waitForTimeout(500);
    check('an earlier answer is a way back', await o.p.evaluate(() => document.getElementById('quiz-step-num').textContent === '1' && !!document.querySelector('.quiz-option.selected')));
    await o.p.click('#quiz-next-btn'); await o.p.waitForTimeout(300);
    check('and Next goes on from there', await o.p.textContent('#quiz-step-num') === '2' && !o.errors.length, o.errors);
    await o.close();

    o = await open('/changelog', width);
    f = await frame(o.p, '.tools > .changelog-entry, .tools > section');
    check('changelog fills the frame at ' + width, fits(f) && f.full, f);
    const lines = await o.p.evaluate(() => {
      const li = document.querySelector('.cl-lead li'), text = li.textContent, node = document.createRange();
      node.selectNodeContents(li);
      const rows = new Set([...node.getClientRects()].map(r => Math.round(r.top / 8))).size;
      return { perLine: Math.round(text.length / rows), width: li.clientWidth };
    });
    check('its lines are 48 to 80 characters', lines.perLine >= 48 && lines.perLine <= 80, lines);
    // The list beside the feed is gone: css/pages/tools.css, "What is new: the release's name left, what it brings right"; an earlier version is a fold that says its number.
    const nav = await o.p.evaluate(() => [...document.querySelectorAll('.changelog-entry')].map(e => { const v = e.querySelector('.item-desc, .t-label'), r = e.getBoundingClientRect(); return !!e.id && !!v && /^v\d+\.\d+/.test(v.textContent.trim()) && r.height > 0; }));
    check('every version is on the page by its number', nav.length > 7 && nav.every(Boolean), nav.length);
    await o.p.goto(base + '/changelog#v3-1'); await o.p.reload(); await o.p.waitForTimeout(1200);
    const at = await o.p.evaluate(() => { const e = document.getElementById('v3-1'), t = e.getBoundingClientRect().top; return { top: Math.round(t), open: e.open, room: Math.round(document.documentElement.scrollHeight - innerHeight - scrollY) }; });
    check('the address of a version opens it under the header', at.open && at.top >= 56 && (at.top < 120 || at.room < 2 && at.top < 700), at);
    await o.close();
  }

  for (const [path, sel] of [['/quiz', '.quiz-aside'], ['/changelog', '.changelog-nav']]) {
    const o = await open(path, 390);
    check(path + ' on a phone stays one card', await o.p.evaluate(s => [...document.querySelectorAll(s)].every(x => !x.offsetHeight) && document.documentElement.scrollWidth <= innerWidth, sel));
    await o.close();
  }

  const tools = ['Refresh data', 'Tournament addresses', 'Card image cache', 'Database backup', 'Data exports'];
  for (const width of [390, 1440]) {
    const o = await open('/settings', width), p = o.p;
    await p.waitForSelector('.health-row', { timeout: 60000 });
    await p.click('#operator-tools > summary'); await p.waitForTimeout(500);
    const shut = await p.evaluate(() => ({ tall: document.getElementById('operator-tools').offsetHeight, names: document.getElementById('operator-locked').textContent,
      off: [...document.querySelectorAll('#operator-tools :is(button, input)')].filter(x => x.offsetHeight && x.disabled).length, wide: document.documentElement.scrollWidth - innerWidth }));
    check('locked tools stay short at ' + width, shut.tall < (width < 700 ? 1900 : 1100) && !shut.off && shut.wide <= 0, shut);
    check('and name every tool', tools.every(t => shut.names.includes(t)));
    check('Log and set codes stand in the fold and work without the password', await p.evaluate(() => ['refresh-log', 'refresh-set-codes'].every(id => { const b = document.getElementById(id); return b && !b.disabled && b.closest('#operator-tools') && !b.closest('#operator-unlocked, #operator-locked'); }) && document.getElementById('refresh-log').offsetHeight > 0));
    // What could be read without the password before stays readable: address, scope, import, checks, image counts.
    const seen = await p.evaluate(() => { const c = document.getElementById('sources-card'), li = [...c.querySelectorAll('li')];
      return { rows: li.length, events: document.querySelectorAll('.health-row').length, ok: li.every(x => x.offsetHeight && x.querySelector('a[href^="http"]') && /active|archived/.test(x.innerText) && /checked \d+ \w{3} 20\d\d, |not checked yet/.test(x.innerText) && /^(Imported|Import failed|Importing|Old card rules|Waiting) /.test(x.querySelector('.t-label').textContent)),
        labs: document.getElementById('sources-labs').textContent, cache: document.getElementById('sources-cache').textContent, buttons: c.querySelectorAll('button').length }; });
    check('locked, the sources can be read at ' + width, seen.rows >= seen.events && seen.rows > 0 && seen.ok && /Limitless Labs/.test(seen.labs) && /^Card images kept: \d/.test(seen.cache) && !seen.buttons, seen);
    await p.click('#settings-unlock-btn'); await p.waitForSelector('#unlock-sheet.is-open');
    await p.fill('#unlock-password', password); await p.click('#unlock-form [type="submit"]');
    await p.waitForSelector('#operator-unlocked:not([hidden])', { timeout: 10000 }); await p.waitForTimeout(800);
    const openTools = await p.evaluate(() => [...document.querySelectorAll('#operator-unlocked h3')].filter(h => h.offsetHeight).map(h => h.textContent.trim()));
    check('unlocked, every tool is there at ' + width, tools.every(t => openTools.includes(t)) && await p.isEnabled('#refresh-all') && await p.isEnabled('#export-corpus-btn') && await p.isHidden('#operator-locked') && await p.isHidden('#sources-card'), openTools);
    if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + '/unlocked-' + width + '.png', fullPage: true });
    await p.click('#settings-unlock-btn'); await p.waitForTimeout(600);
    check('locking puts them away again', await p.evaluate(() => document.getElementById('operator-unlocked').hidden && !document.getElementById('operator-tools').open) && !o.errors.length, o.errors);
    await o.close();
  }
  // Archived events: to look at without the password, in a fold at the end of Events.
  for (const width of [390, 1024, 1440]) for (const n of [0, 3]) {
    const o = await open('/settings', width, p => p.route(/\/api\/settings\/tournaments(\?|$)/, async r => {
      const res = await r.fetch(), j = await res.json();
      j.data.forEach((t, i) => { t.is_active = i >= j.data.length - n ? 0 : 1; });
      await r.fulfill({ response: res, json: j });
    })), p = o.p;
    await p.waitForSelector('.health-row', { timeout: 60000 });
    if (!n) { check('no archived events, no fold at ' + width, await p.locator('#health-folds [data-k="old"]').count() === 0); await o.close(); continue; }
    const shut = await p.evaluate(() => { const d = document.querySelector('#health-folds [data-k="old"]'); return { text: [...d.querySelectorAll('.item-title, .item-desc')].map(x => x.textContent).join(' '), open: d.open, tall: d.offsetHeight }; });
    await p.click('#health-folds [data-k="old"] > summary'); await p.waitForTimeout(600);
    const a = await p.evaluate(() => { const d = document.querySelector('#health-folds [data-k="old"]'), rows = [...d.querySelectorAll('li')];
      return { rows: rows.length, seen: rows.every(x => x.offsetHeight >= 40), links: d.querySelectorAll('li a[href^="http"]').length, buttons: d.querySelectorAll('button').length, first: rows[0].innerText, wide: document.documentElement.scrollWidth - innerWidth, locked: document.getElementById('operator-unlocked').hidden }; });
    check('archived events open without the password at ' + width, shut.text === 'Archived events 3 events' && !shut.open && shut.tall <= 80 /* a fold is one Row M, 72 */ && a.rows === 3 && a.seen && a.links === 3 && !a.buttons && /20\d\d/.test(a.first) && /\blists?\b/.test(a.first) && a.wide <= 0 && a.locked && !o.errors.length, [shut, a]);
    if (width >= 1024) { const f = await frame(p, '#data-summary-card, #data-health-card, .tools-folds'); check('and the page keeps its frame', fits(f), f); }
    if (process.env.SHOTS) await p.locator('#data-health-card').screenshot({ path: process.env.SHOTS + '/archived-' + width + '.png' });
    await o.close();
  }
  await browser.close();
  console.log(failures ? failures + ' failed' : 'all passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
