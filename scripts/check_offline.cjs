// The copy for a weak network (app/offline.py, static/js/sw.js).
//   node scripts/check_offline.cjs <base> [<base of the same app with MD_OFFLINE=0>]
// A small proxy stands between the browser and the site: the worker's own calls go
// through it too, so it can be slow, cut the line, or play a new release.
const http = require('node:http');
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://localhost:5000', offBase = process.argv[3] || '';
let failed = 0;
const check = (name, ok, got) => { if (!ok) failed++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  [' + JSON.stringify(got) + ']')); };
const net = { up: base, down: false, slow: null, delay: 0, stamp: null, edit: null, log: [] };
const NEW = 'feedc0de01';
const proxy = http.createServer((req, res) => {
  net.log.push(req.method + ' ' + req.url);
  if (net.down) { req.socket.destroy(); return; }
  const go = () => {
    const url = new URL((net.stamp ? req.url.replaceAll(NEW, net.stamp) : req.url), net.up);
    const headers = { ...req.headers, host: url.host, 'accept-encoding': 'identity' };
    const up = http.request(url, { method: req.method, headers }, r => {
      const parts = [];
      r.on('data', d => parts.push(d));
      r.on('end', () => {
        if (net.down) { req.socket.destroy(); return; }
        let body = Buffer.concat(parts); const h = { ...r.headers };
        if (net.stamp && /html|javascript/.test(h['content-type'] || '')) body = Buffer.from(body.toString().replaceAll(net.stamp, NEW));
        if (net.edit && net.edit.path.test(req.url)) { body = Buffer.from(net.edit.run(body.toString())); h['cache-control'] = 'no-cache'; }
        delete h['transfer-encoding']; h['content-length'] = body.length;
        res.writeHead(r.statusCode, h); res.end(body);
      });
    });
    up.on('error', () => req.socket.destroy());
    req.pipe(up);
  };
  if (net.slow && net.slow.test(req.url)) setTimeout(go, net.delay); else go();
});
const box = page => page.evaluate(async () => {
  const c = await caches.open('md-saved'), out = [];
  for (const r of await c.keys()) { const x = await c.match(r); out.push({ path: r.url.replace(location.origin, ''), at: Number(x.headers.get('X-MD-Saved')), type: x.headers.get('Content-Type') }); }
  return { saved: out, files: (await caches.keys()).filter(n => n.startsWith('md-files-')) };
});
const line = page => page.evaluate(() => (document.querySelector('#md-status.is-on') || {}).textContent || '');
const still = page => page.waitForFunction(() => window.MetaScope && MetaScope.loads && !MetaScope.loads._open.size && !document.querySelector('main .is-stale') &&
  ![...document.querySelectorAll('main .skel-row, main .skeleton')].some(e => e.offsetHeight && !e.closest('details:not([open])')), null, { timeout: 60000 }).catch(() => {});
const until = async (what, ms = 40000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await what().catch(() => false)) return true; await new Promise(d => setTimeout(d, 250)); } return false; };
const SAID = /^(No connection|Still loading)\. Saved \d{1,2}:\d\d [AP]M\.$/;

(async () => {
  await new Promise(d => proxy.listen(0, '127.0.0.1', d));
  const site = 'http://localhost:' + proxy.address().port;
  // Nothing outside is needed; a rule on every call (route) would switch the browser's own cache off.
  const browser = await chromium.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost'] });
  const fresh = async (width = 390) => {
    const ctx = await browser.newContext({ serviceWorkers: 'allow', viewport: { width, height: width < 700 ? 844 : 900 } });
    await ctx.unrouteAll();
    await ctx.addInitScript(() => {
      if (!navigator.serviceWorker) return;
      const real = navigator.serviceWorker.register.bind(navigator.serviceWorker);
      navigator.serviceWorker.register = (...a) => { window.__brought = { open: window.MetaScope.loads._open.size, shapes: document.querySelectorAll('main .is-stale').length, url: a[0] }; return real(...a); };
    });
    const page = await ctx.newPage(); page.errors = []; page.on('pageerror', e => page.errors.push(String(e)));
    return { ctx, page };
  };
  const cut = async (ctx, on) => { net.down = on; await ctx.setOffline(on); };
  const go = async (page, path) => { await page.goto(site + path, { waitUntil: 'domcontentloaded' }); await still(page); };
  // Kept, with its answers: the worker writes after the page has them.
  const isKept = (page, path, like) => until(async () => { const b = await box(page); return b.saved.some(x => x.path === path) && (!like || b.saved.some(x => like.test(x.path))); });

  // 0. The switch and the headers
  const head = await fetch(site + '/sw.js');
  check('/sw.js: no-cache, a script', head.headers.get('cache-control') === 'no-cache' && /javascript/.test(head.headers.get('content-type')), [...head.headers]);

  // 1. It comes in after the numbers, and the first page is kept without a second visit
  let { ctx, page } = await fresh();
  await go(page, '/decks');
  await page.waitForFunction(() => window.__brought, null, { timeout: 30000 });
  const brought = await page.evaluate(() => window.__brought);
  check('the worker comes in after the numbers', brought.open === 0 && brought.shapes === 0 && brought.url === '/sw.js', brought);
  check('the first page is kept, with its answers', await isKept(page, '/decks', /^\/api\/decks\?/), await box(page));

  // 2. Online nothing changes: the newest answer is shown, never the copy
  net.edit = { path: /^\/api\/decks\?/, run: t => { const d = JSON.parse(t); d.data[0].display_name = 'Brand New Name'; d.data[0].label = 'Brand New Name'; return JSON.stringify(d); } };
  await page.evaluate(async () => { const c = await caches.open('md-saved'); for (const r of await c.keys()) if (/api\/decks\?/.test(r.url)) { const x = await c.match(r); const h = new Headers(x.headers); h.set('X-MD-Saved', String(Date.now() - 3600000)); h.set('Date', 'x'); await c.put(r, new Response(await x.text(), { headers: h })); } });
  net.log = [];
  const cdp = await ctx.newCDPSession(page); await cdp.send('Network.clearBrowserCache');
  await go(page, '/decks');
  check('online: page and answers come from the network', net.log.includes('GET /decks') && net.log.some(x => /GET \/api\/decks\?/.test(x)), net.log.slice(0, 12));
  check('online: no line, the worker is on', !(await line(page)) && await page.evaluate(() => !!navigator.serviceWorker.controller));
  check('online: the answer on screen is the new one', await page.evaluate(() => MetaScope.decksList.state.stats.some(s => s.display_name === 'Brand New Name')));
  net.edit = null;
  check('kept files are not asked for again', !net.log.some(x => /\/static\//.test(x)), net.log.filter(x => /static/.test(x)));

  // 3. What is never kept
  await go(page, '/settings'); await page.waitForTimeout(1500);
  await page.evaluate(() => Promise.all(['/api/health', '/api/healthz', '/api/settings/tournaments-list', '/api/scrape/status', '/api/admin/status', '/api/decks/Dragapult/export', '/api/players?name=ann', '/api/decks?password=x'].map(p => fetch(p).then(r => r.text()).catch(() => {}))));
  await go(page, '/'); await isKept(page, '/', /^\/api\/meta/);
  await go(page, '/decks/Dragapult'); await isKept(page, '/decks/Dragapult', /^\/api\/decks\/Dragapult\?/);
  await go(page, '/compare'); await isKept(page, '/compare', /compare-divisions/); await page.waitForTimeout(2500);
  let b = await box(page);
  check('Settings, admin, refresh, health, export and searches are never kept', !b.saved.some(x => /settings|admin|scrape|health|export|name=|best\?size|passw|sw\.js|offline/i.test(x.path)), b.saved.map(x => x.path));
  check('40 at most', b.saved.length <= 40, b.saved.length);

  // 4. No network at all
  await cut(ctx, true);
  for (const [path, seen] of [['/', '#scatter-bar-list'], ['/decks', '#decks-table .deck-row'], ['/decks/Dragapult', '#ref-answer'], ['/compare', '#compare-m-body']]) {
    await go(page, path); await page.waitForTimeout(700);
    const s = await page.evaluate(q => ({ text: (document.querySelector(q) || {}).innerText || '', cards: [...document.querySelectorAll('.state-card--error')].filter(e => e.offsetHeight).map(e => e.innerText) }), seen);
    const said = await line(page);
    check('offline: ' + path + ' opens with its numbers and one line', /\d/.test(s.text) && SAID.test(said) && /^No connection/.test(said) && !s.cards.length, { s, said });
  }
  await page.goto(site + '/players/2', { waitUntil: 'load' }); await page.waitForTimeout(800);
  const ownPage = await page.evaluate(() => ({ h: document.querySelector('h1').textContent, links: [...document.querySelectorAll('#off-list a')].map(a => a.getAttribute('href') + ' ' + a.innerText.replace(/\s+/g, ' ')), at: location.pathname }));
  // The words are those of study/copy.json ("You are offline"), as in app/test_offline.py.
  check('no copy: our own page, with links to the saved ones', ownPage.h === 'You are offline' && ownPage.at === '/players/2' && ['/', '/decks', '/decks/Dragapult', '/compare'].every(p => ownPage.links.some(l => l.startsWith(p + ' '))) && !(await line(page)), ownPage);
  await cut(ctx, false);
  check('and it opens the page itself when the network returns', await until(() => page.evaluate(() => !!document.getElementById('player-page'))));

  // 5. The line goes and the numbers are asked for again, in place
  // An answer of the last minute is the browser's own and is not old (max-age=60): without this there may be nothing to ask again.
  await cdp.send('Network.clearBrowserCache');
  await cut(ctx, true); await go(page, '/decks'); await page.waitForTimeout(500);
  await page.evaluate(() => { window.__same = 1; }); net.log = [];
  await cut(ctx, false);
  check('back online: the line goes', await until(async () => !(await line(page))));
  check('back online: the numbers are asked for again, without a new page', await until(async () => net.log.some(x => /GET \/api\/decks\?/.test(x))) && await page.evaluate(() => window.__same === 1), net.log);
  // A page that cannot ask again in place loads itself once more.
  await go(page, '/top'); await isKept(page, '/top', /event-top/); await page.waitForTimeout(1000);
  await cdp.send('Network.clearBrowserCache'); await cut(ctx, true); await go(page, '/top'); await page.waitForTimeout(500); net.log = [];
  const topLine = await line(page); await cut(ctx, false);
  check('back online: every page asks again', SAID.test(topLine) && await until(async () => net.log.some(x => /GET \/api\/event-top/.test(x)) && !(await line(page))), { topLine, log: net.log });
  await go(page, '/decks');
  // Wi-Fi that leads nowhere: the browser thinks it is online.
  net.down = true; await go(page, '/decks'); await page.waitForTimeout(500);
  check('Wi-Fi without internet says the same', SAID.test(await line(page)), await line(page));
  net.down = false;
  check('and heals by itself', await until(async () => !(await line(page))));

  // 6. Slow: the copy after 8 seconds, then the real one
  await page.waitForTimeout(1500); await cdp.send('Network.clearBrowserCache');
  net.slow = /^\/api\/(decks\?|field-summary)/; net.delay = 13000;
  await page.evaluate(() => sessionStorage.clear());
  let t0 = Date.now();
  await page.goto(site + '/decks', { waitUntil: 'domcontentloaded' });
  const came = await until(async () => /Still loading\. Saved/.test(await line(page)), 14000), took = Date.now() - t0;
  check('slow: the copy after 8 seconds, with its time', came && took > 7500 && took < 13000 && SAID.test(await line(page)), { took, l: await line(page) });
  check('slow: the line goes when the answer is in', await until(async () => !(await line(page)), 30000), await line(page));
  net.slow = /^\/players$/; net.delay = 9500; t0 = Date.now();
  await page.goto(site + '/players', { waitUntil: 'domcontentloaded' });
  check('slow without a copy: it waits as before', Date.now() - t0 > 9000 && await page.evaluate(() => !!document.getElementById('people')));
  net.slow = /^\/compare$/; net.delay = 12000; t0 = Date.now();
  await page.goto(site + '/compare', { waitUntil: 'domcontentloaded' }); const pageTook = Date.now() - t0;
  check('a slow page: its copy after 8 seconds', pageTook > 7500 && pageTook < 11800, pageTook);
  net.slow = null; await page.waitForTimeout(4500);

  // 7. Families and Versions
  // On Compare the switch stands in the sheet "Sort and show" (study/checks-to-change.md, check_release2_compare 30 to 33).
  for (const [path, seg, opener, name] of [['/decks', '.seg-toggle[data-decks-mode]', '', 'decksList'], ['/compare', '#compare-view-sheet [data-compare-mode]', '#compare-view', 'compare']]) {
    const wide = await fresh(1440), p = wide.page;
    await go(p, path); await p.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 30000 }); await p.waitForTimeout(1500);
    const on = () => p.evaluate(s => document.querySelector(s + ' .seg-btn.is-active').dataset.mode, seg);
    const was = await on(); await cut(wide.ctx, true);
    if (opener) { await p.click(opener); await p.waitForSelector('#compare-view-sheet.is-open'); }
    await p.click(seg + ' [data-mode="variant"]');
    const back = await until(async () => /Versions opens when it is back/.test(await line(p)), 15000);
    check(name + ': no connection, the switch goes back and the line says why', back && await on() === was && was === 'family' && await p.evaluate(() => ![...document.querySelectorAll('.state-card--error')].some(e => e.offsetHeight)), { l: await line(p), on: await on() });
    await p.evaluate(() => window.dispatchEvent(new Event('online'))); await p.waitForTimeout(700);
    check(name + ': a connection that only blinks changes nothing', await on() === 'family' && await p.evaluate(m => MetaScope[m].state.mode === 'family', name), await on());
    await cut(wide.ctx, false);
    check(name + ': it finishes by itself', await until(async () => await on() === 'variant' && !(await line(p)) && await p.evaluate(m => MetaScope[m].state.mode === 'variant' && !MetaScope.loads._open.size, name)), { l: await line(p), on: await on() });
    check(name + ': nothing left open', await p.evaluate(() => !MetaScope.loads._open.size && !MetaScope.loads._failed.size));
    check(name + ': no script error', !p.errors.length, p.errors);
    await wide.ctx.close();
  }

  // 8. The cap: 40, the oldest out, 7 days
  await go(page, '/decks');
  await page.evaluate(async () => {
    const c = await caches.open('md-saved');
    for (let i = 0; i < 60; i++) await c.put('/api/players?old=' + i, new Response('{}', { headers: { 'Content-Type': 'application/json', 'X-MD-Saved': String(Date.now() - 86400000 - i * 1000) } }));
    await c.put('/api/players?week=1', new Response('{}', { headers: { 'Content-Type': 'application/json', 'X-MD-Saved': String(Date.now() - 8 * 86400000) } }));
  });
  await cdp.send('Network.clearBrowserCache'); await go(page, '/players');
  const capped = await until(async () => (await box(page)).saved.length <= 40, 20000); b = await box(page);
  check('40 at most, the oldest out, none over 7 days', capped && b.saved.some(x => x.path === '/players') && !b.saved.some(x => /week=|old=59/.test(x.path)), b.saved.length);
  await page.evaluate(async () => { const c = await caches.open('md-saved'); for (const r of await c.keys()) if (/old=/.test(r.url)) await c.delete(r); });

  // 9. A new release: other stamp, new files on the next load, old ones gone
  const old = (await box(page)).files, stamp = old[0].slice(9);
  net.stamp = stamp; net.log = [];
  await go(page, '/decks');
  const asks = await page.evaluate(() => [...document.querySelectorAll('script[src*="/static/"], link[rel=stylesheet][href*="/static/"]')].map(e => e.src || e.href));
  check('a new release: the next load has the new files', asks.length > 2 && asks.every(a => a.includes(NEW)) && net.log.some(x => x.includes('/static/') && x.includes(NEW)), asks);
  check('its worker takes over', await until(async () => (await box(page)).files.includes('md-files-' + NEW) && await page.evaluate(n => caches.match('/offline', { cacheName: 'md-files-' + n }).then(Boolean), NEW)), (await box(page)).files);
  const left = (await box(page)).saved.filter(x => /html/.test(x.type)).map(x => x.path).filter(x => x !== '/decks');
  for (const p of left) await go(page, p);
  check('the old files are gone once no saved page needs them', await until(async () => { const f = (await box(page)).files; return f.length === 1 && f[0] === 'md-files-' + NEW; }, 20000), { left, f: (await box(page)).files });
  check('no script error', !page.errors.length, page.errors);
  net.stamp = null;

  // 10. The switch
  if (offBase) {
    net.up = offBase;
    await go(page, '/decks');
    const gone = () => page.evaluate(async () => ({ regs: (await navigator.serviceWorker.getRegistrations()).length, boxes: (await caches.keys()).filter(n => n.startsWith('md-')) }));
    check('MD_OFFLINE=0: the worker goes and takes its copies along', await until(async () => { const g = await gone(); return !g.regs && !g.boxes.length; }), await gone());
    await go(page, '/decks'); await page.waitForTimeout(5000);
    check('MD_OFFLINE=0: no page brings it back', !(await page.evaluate(() => window.__brought || navigator.serviceWorker.controller)) && !(await gone()).regs, await gone());
  } else console.log('SKIP the switch: give a second address with MD_OFFLINE=0');
  await browser.close(); proxy.close();
  console.log(failed ? failed + ' check(s) failed' : 'all offline checks passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
