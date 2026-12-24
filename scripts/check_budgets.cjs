/* Speed budgets on a middle phone and bad wifi.
   node scripts/check_budgets.cjs http://localhost:5001
   Run it against a server that has finished warming up. */
const { chromium } = require('playwright');
const http = require('http');
const base = process.argv[2] || 'http://127.0.0.1:5001';
const LIMIT = { jsKB: 140, cssKB: 50, numbersMs: 2500, firstPicKB: 350, pagePicKB: 1536, shift: 0.05, taskMs: 150, answerMs: 300 };
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + JSON.stringify(v) + ']' : '')); if (!ok) failures++; };

// Bytes as they cross the wire: node does not unpack them.
const get = path => new Promise((done, fail) => {
  const t0 = process.hrtime.bigint(), parts = [];
  http.get(new URL(path, base), { headers: { 'Accept-Encoding': 'br, gzip' } }, res => {
    res.on('data', d => parts.push(d));
    res.on('end', () => done({ status: res.statusCode, body: Buffer.concat(parts), ms: Number(process.hrtime.bigint() - t0) / 1e6 }));
  }).on('error', fail);
});

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
  const rel = u => u.slice(new URL(u).origin.length);
  const player = (JSON.parse((await plain('/api/players?division=masters'))).data[0] || {}).id;
  const pages = ['/', '/decks', '/decks/Dragapult', '/players', '/players/' + player, '/matches', '/compare'];

  // 1. Script and style each page asks for, and the answers it waits on.
  const answers = new Set();
  for (const path of pages) {
    const context = await browser.newContext(phone), p = await context.newPage(), files = new Set();
    p.on('request', r => {
      const u = r.url();
      if (!u.startsWith(new URL(base).origin)) return;
      if (/\/static\/.*\.(js|css)(\?|$)/.test(u)) files.add(rel(u));
      if (u.includes('/api/')) answers.add(rel(u));
    });
    await p.goto(base + path); await p.waitForTimeout(3500);
    let js = 0, css = 0;
    for (const f of files) { const n = (await get(f)).body.length; if (/\.js(\?|$)/.test(f)) js += n; else css += n; }
    check(path + ' script on the wire under ' + LIMIT.jsKB + ' KB', js <= LIMIT.jsKB * 1024, Math.round(js / 1024));
    check(path + ' style on the wire under ' + LIMIT.cssKB + ' KB', css <= LIMIT.cssKB * 1024, Math.round(css / 1024));
    await context.close();
  }

  // 1b. Pictures: what the first phone screen shows, and all a page asks for from top to foot.
  for (const path of pages) {
    const context = await browser.newContext(phone), p = await context.newPage(), size = new Map(), reads = [];
    p.on('response', r => {
      if (r.request().resourceType() !== 'image') return;
      reads.push(r.body().then(b => size.set(r.url(), b.length), () => {}));
    });
    await p.goto(base + path); await p.waitForTimeout(3500); await Promise.all(reads);
    const first = await p.evaluate(() => {
      const out = new Set();
      for (const e of document.querySelectorAll('body *')) {
        const r = e.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
        if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        if (e.tagName === 'IMG' && e.currentSrc) out.add(e.currentSrc);
        for (const m of getComputedStyle(e).backgroundImage.matchAll(/url\("([^"]+)"\)/g)) out.add(m[1]);
      }
      return [...out];
    });
    const height = await p.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < Math.min(height, 20000); y += 600) { await p.evaluate(v => window.scrollTo(0, v), y); await p.waitForTimeout(150); }
    await p.waitForTimeout(1500); await Promise.all(reads);
    const kb = list => Math.round(list.reduce((n, u) => n + (size.get(u) || 0), 0) / 1024);
    const all = kb([...size.keys()]);
    if (first.length) check(path + ' pictures can be measured', first.some(u => size.get(u) > 0), first.length);
    check(path + ' pictures on the first phone screen under ' + LIMIT.firstPicKB + ' KB', kb(first) <= LIMIT.firstPicKB, kb(first));
    check(path + ' pictures on the whole page under ' + LIMIT.pagePicKB + ' KB', all <= LIMIT.pagePicKB, all);
    await context.close();
  }

  // 2. First visit to the dashboard on "Fast 3G" with the processor four times slower.
  const context = await browser.newContext(phone), p = await context.newPage();
  const cdp = await context.newCDPSession(p);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 562.5, downloadThroughput: 1.6 * 1024 * 1024 / 8 * 0.9, uploadThroughput: 750 * 1024 / 8 * 0.9 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await p.addInitScript(() => {
    window.__b = { numbers: 0, shift: 0, task: 0 };
    new PerformanceObserver(l => l.getEntries().forEach(e => { if (!e.hadRecentInput) window.__b.shift += e.value; })).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver(l => l.getEntries().forEach(e => { window.__b.task = Math.max(window.__b.task, e.duration); })).observe({ type: 'longtask', buffered: true });
    // The first insight card or field line that carries a percentage.
    const look = () => {
      const hit = [...document.querySelectorAll('#insights-carousel .insight-slide:not(.insight-slide--skeleton), #scatter-bar-list .bar-row, #scatter-bar-list details.row-l > summary')]
        .some(el => /\d%/.test(el.textContent) && el.getClientRects().length);
      if (hit) window.__b.numbers = performance.now();
      else requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await p.goto(base + '/', { timeout: 60000 });
  await p.waitForFunction(() => window.__b.numbers > 0, null, { timeout: 60000 }).catch(() => {});
  await p.waitForTimeout(5000);
  const b = await p.evaluate(() => window.__b);
  check('dashboard shows its first numbers within ' + LIMIT.numbersMs + ' ms', b.numbers > 0 && b.numbers <= LIMIT.numbersMs, Math.round(b.numbers));
  check('dashboard layout shift under ' + LIMIT.shift, b.shift < LIMIT.shift, +b.shift.toFixed(3));
  check('dashboard longest task under ' + LIMIT.taskMs + ' ms', b.task <= LIMIT.taskMs, Math.round(b.task));
  await context.close();

  // 3. The same answers again, now that the server holds them.
  let slowest = { ms: 0 };
  for (const url of answers) {
    await get(url);
    const r = await get(url);
    if (r.status === 200 && r.ms > slowest.ms) slowest = { ms: Math.round(r.ms), url };
  }
  check(answers.size + ' answers come back within ' + LIMIT.answerMs + ' ms once warm', slowest.ms <= LIMIT.answerMs, slowest);

  await browser.close();
  console.log(failures ? failures + ' over budget' : 'all within budget');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });

function plain(path) {
  return new Promise((done, fail) => {
    http.get(new URL(path, base), res => {
      let s = ''; res.setEncoding('utf8');
      res.on('data', d => { s += d; });
      res.on('end', () => done(s));
    }).on('error', fail);
  });
}
