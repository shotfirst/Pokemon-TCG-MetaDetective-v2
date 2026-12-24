/* The first calls of a page (templates/_first_calls.html): each is one the page asks
   for itself, once, in the scope on screen; and api() treats it like any other call.
   node scripts/check_first_calls.cjs http://localhost:5001 */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let bad = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (ok || v === undefined ? '' : ' ' + JSON.stringify(v))); if (!ok) bad++; };

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  // o.store: { session, local } before the page; o.rules(page): its own answers.
  async function open(path, o = {}) {
    const context = await browser.newContext(o.wide ? { viewport: { width: 1440, height: 900 } } : { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const p = await context.newPage(), calls = [], errors = [];
    p.on('request', r => { const u = r.url(); if (u.startsWith(base + '/api/')) calls.push(u.slice(base.length)); });
    p.on('pageerror', e => errors.push(String(e)));
    if (o.store) await context.addInitScript(s => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      Object.entries(s.session || {}).forEach(([k, v]) => sessionStorage.setItem(k, v));
      Object.entries(s.local || {}).forEach(([k, v]) => localStorage.setItem(k, v));
    }, o.store);
    // What had left before main.js was there.
    await context.addInitScript(() => addEventListener('DOMContentLoaded', () => { window.__early = Object.keys(window.mdFirst || {}); }, { capture: true, once: true }));
    if (o.rules) await o.rules(p);
    await p.goto(base + path);
    await p.waitForTimeout(o.wait || 2500);
    return { p, calls, errors, early: await p.evaluate(() => window.__early || []), left: await p.evaluate(() => Object.keys(window.mdFirst || {})), end: () => context.close() };
  }
  const list = await (await fetch(base + '/api/settings/tournaments-list')).json();
  const events = list.data.filter(t => t.is_meta_current && t.lists !== 'none'), id = (events[1] || events[0]).id;
  const pages = ['/', '/decks', '/decks/Dragapult', '/compare', '/players'];
  const scopes = [
    ['plain', '', null], ['juniors in the address', '?division=juniors', null], ['all divisions', '?division=all', null],
    ['one event in the address', '?t=' + id, null],
    ['event over a stored one', '?t=' + id, { session: { mdTournamentIds: '[' + list.data[0].id + ']' } }, 1],
    ['Current Meta over a stored event', '?t=all', { session: { mdTournamentIds: '[' + id + ']' } }],
    ['stored on the device', '', { local: { mdDivision: 'seniors', mdTournamentIds: '[' + id + ']' } }],
    ['stored day', '', { session: { mdDay: '2' } }], ['last 6 weeks', '', { session: { mdScope: 'last6w' } }],
    ['last 6 weeks in the address', '?t=last6w', null],
  ];
  for (const path of pages) for (const [name, query, store] of scopes) {
    const o = await open(path + query, { store });
    const twice = o.calls.filter((u, i) => o.calls.indexOf(u) !== i);
    check(path + ' ' + name + ': ' + o.early.length + ' early calls, none twice, none left over, no error',
      o.early.length > 0 && !twice.length && !o.left.length && !o.errors.length, { early: o.early.length, twice, left: o.left, errors: o.errors });
    await o.end();
  }
  for (const [path, store] of [['/decks?view=variants', null], ['/decks', { session: { mdDecksView: '{"qs":"view=variants"}' } }],
    ['/compare', { session: { compare_view: '{"mode":"variant"}' } }], ['/players?q=a', null], ['/players?view=matches', null], ['/players', { session: { mdPeopleAll: '1' } }],
    ['/decks/Dragapult?best_size=8', null], ['/decks/Dragapult', { session: { 'mdBest:v1': '{"size":3}' } }], ["/decks/N's%20Zoroark", null], ['/?day=2', null], ['/decks?day=2', null]]) {
    const o = await open(path, { store });
    const twice = o.calls.filter((u, i) => o.calls.indexOf(u) !== i);
    check(path + (store ? ' ' + JSON.stringify(store.session) : '') + ': none twice, none left over', !twice.length && !o.left.length && !o.errors.length, { twice, left: o.left, errors: o.errors });
    await o.end();
  }

  // The rules of api(): busy, broken and lost calls are tried again and heal.
  for (const [name, answer] of [['503 with Retry-After', r => r.fulfill({ status: 503, headers: { 'Retry-After': '1' }, body: '{}' })],
    ['500', r => r.fulfill({ status: 500, body: '{}' })], ['connection lost', r => r.abort('connectionreset')]]) {
    let n = 0;
    const o = await open('/', { wait: 5000, rules: p => p.route('**/api/meta?**', r => (++n === 1 ? answer(r) : r.continue())) });
    const seen = await o.p.evaluate(() => /\d%/.test(document.querySelector('#scatter-bar-list').textContent));
    check('first call answers ' + name + ': asked once more, numbers stand', n === 2 && seen, { n, seen });
    await o.end();
  }
  {
    const o = await open('/decks', { wait: 1500, rules: p => p.route('**/api/decks?**', r => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"no"}' })) });
    check('first call answers 404: not asked again at once', o.calls.filter(u => u.startsWith('/api/decks?')).length === 1);
    await o.end();
  }
  // Another division while the first call hangs: it is dropped, its answer never lands.
  {
    let stopped = 0;
    const o = await open('/decks', { wide: true, wait: 1200, rules: async p => {
      p.on('requestfailed', r => { if (r.url().includes('/api/decks?division=masters')) stopped++; });
      await p.route('**/api/decks?division=masters**', async r => { await new Promise(d => setTimeout(d, 4000)); r.continue().catch(() => {}); });
    } });
    await o.p.click('#division-bar [data-division="juniors"]');
    await o.p.waitForTimeout(1500);
    const now = await o.p.evaluate(() => document.querySelector('#decks-table tbody').innerText);
    await o.p.waitForTimeout(3500);
    const later = await o.p.evaluate(() => document.querySelector('#decks-table tbody').innerText);
    check('another division drops the first call', stopped === 1 && /\d%/.test(now) && now === later, { stopped, same: now === later });
    await o.end();
  }
  await browser.close();
  console.log(bad ? bad + ' failed' : 'all pass');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
