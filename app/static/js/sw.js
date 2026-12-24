/* A copy for a hall with a weak network. Served at /sw.js by app/offline.py,
 * which puts the stamp of the CSS and JS files in the place of "@STAMP@".
 *
 * 1. The network goes first for every page and answer. A saved copy is given only
 *    when the network fails, or has said nothing for 8 seconds.
 * 2. Kept: the pages and answers named below, and nothing else. Settings, admin,
 *    refresh, health, downloads, the quiz and searches by name pass by untouched.
 * 3. Files with a stamp (?v=) never change, so the kept one goes first.
 * 4. Card art is not kept here: it comes from other hosts, and a browser counts
 *    each such picture as several MB. Its own cache still has many of them. */
const STAMP = '@STAMP@', SAVED = 'md-saved', FILES = 'md-files-', OWN = '/offline';
const MAX = 40, KEEP_MS = 7 * 24 * 3600 * 1000, SLOW_MS = 8000;
const PAGES = /^\/(decks(\/.+)?|players(\/\d+)?|top|matches|compare|changelog)?$/;
const ANSWERS = /^\/api\/(meta|matchup-matrix|matchup-costs|insights|signal-cards|anti-meta|conversion|compare-divisions|field-summary|division-counts|event-top|winners|matches|archetype-images|players(\/countries|\/\d+(\/events)?)?|decks(\/.+)?)$/;
const PASS_BY = /\/export$|passw/i;
// These would fill the 40 places: every letter typed, and the lists fetched ahead for the copy buttons of a table.
const TYPED = ['q', 'name', 'player'], AHEAD = /\/best\?size=/;

const mine = u => u.origin === self.location.origin && !PASS_BY.test(u.pathname + u.search);
const isPage = u => mine(u) && PAGES.test(u.pathname);
const isAnswer = u => mine(u) && ANSWERS.test(u.pathname) && !AHEAD.test(u.pathname + u.search) && !TYPED.some(k => u.searchParams.get(k));
const isFile = u => mine(u) && u.pathname.startsWith('/static/') && !!u.searchParams.get('v');
// A page is the same HTML for every filter in its address; the answers differ.
const keyOf = u => u.origin + u.pathname + (isPage(u) ? '' : u.search);
const timeOf = res => Number(res.headers.get('X-MD-Saved')) || 0;

async function find(key) {
  const hit = await caches.match(key, { cacheName: SAVED, ignoreVary: true });
  return hit && Date.now() - timeOf(hit) < KEEP_MS ? hit : null;
}

// Only a whole, good answer of the right kind is worth keeping.
const worth = (res, page) => res.status === 200 && res.type === 'basic' && !res.redirected &&
  !res.headers.has('Content-Disposition') && !/no-store/.test(res.headers.get('Cache-Control') || '') &&
  (res.headers.get('Content-Type') || '').startsWith(page ? 'text/html' : 'application/json');

async function keep(key, res, page) {
  const old = await find(key), date = res.headers.get('Date');
  // The browser's own cache gave the same answer again: it is as old as it was.
  if (old && date && old.headers.get('Date') === date) return;
  const body = await res.text(), headers = new Headers(res.headers);
  ['Content-Encoding', 'Content-Length', 'Vary'].forEach(h => headers.delete(h));
  headers.set('X-MD-Saved', String(Date.now()));
  if (page) {
    headers.set('X-MD-Title', encodeURIComponent((body.match(/<title>([^<]*)/) || [])[1] || ''));
    headers.set('X-MD-Stamp', (body.match(/\/static\/[^"]*?\?v=(\w+)/) || [])[1] || '');
  }
  await (await caches.open(SAVED)).put(key, new Response(body, { status: 200, headers }));
  await tidySoon();
}

// 40 at most, 7 days at most, the oldest go first. Files stay while a saved page needs them.
let tidying = null;
function tidySoon() {
  tidying = tidying || new Promise(done => setTimeout(done, 1500)).then(() => { tidying = null; return tidy(); });
  return tidying;
}
async function tidy() {
  const box = await caches.open(SAVED), all = [];
  for (const req of await box.keys()) {
    const res = await box.match(req, { ignoreVary: true });
    if (res) all.push({ req, at: timeOf(res), stamp: res.headers.get('X-MD-Stamp') });
  }
  all.sort((a, b) => b.at - a.at);
  const stay = all.filter((x, i) => i < MAX && Date.now() - x.at < KEEP_MS);
  await Promise.all(all.filter(x => !stay.includes(x)).map(x => box.delete(x.req, { ignoreVary: true })));
  const used = new Set(stay.map(x => x.stamp).concat(STAMP));
  await Promise.all((await caches.keys()).filter(n => n.startsWith(FILES) && !used.has(n.slice(FILES.length))).map(n => caches.delete(n)));
}

async function saved(hit, page, why) {
  const headers = new Headers(hit.headers);
  headers.set('X-MD-Why', why);
  if (!page) return new Response(hit.body, { status: 200, headers });
  const note = '<head><meta name="md-saved" content="' + timeOf(hit) + ' ' + why + '">';
  return new Response((await hit.text()).replace('<head>', note), { status: 200, headers });
}
const own = async () => (await caches.match(OWN, { cacheName: FILES + STAMP, ignoreVary: true })) || null;

// The page that got a saved copy after 8 seconds hears how the call ended.
async function tell(id, path, md) {
  const client = id && await self.clients.get(id);
  if (client) client.postMessage({ md, path });
}

function networkFirst(e, page) {
  const u = new URL(e.request.url), key = keyOf(u), can = page ? isPage(u) : true;
  const id = page ? e.resultingClientId : e.clientId, path = page ? ':page' : u.pathname + u.search;
  let given = false, timer = 0, kept = Promise.resolve();
  const net = Promise.resolve(page ? e.preloadResponse : null).then(early => early || fetch(e.request)).then(res => {
    if (can && worth(res, page)) kept = keep(key, res.clone(), page).catch(() => {});
    return res;
  });
  e.waitUntil(net.then(() => kept).catch(() => {}).then(() => clearTimeout(timer)));
  e.respondWith(new Promise((give, fail) => {
    if (can) timer = setTimeout(async () => {
      const hit = await find(key).catch(() => null);
      if (!hit || given) return;
      given = true;
      give(saved(hit, page, 'slow'));
    }, SLOW_MS);
    net.then(async res => {
      if (!given) { given = true; give(res); return; }
      await kept;
      tell(id, path, res.ok ? 'late' : 'lost');
    }, async err => {
      if (given) { tell(id, path, 'lost'); return; }
      given = true;
      if (e.request.signal && e.request.signal.aborted) { fail(err); return; }
      const hit = can && await find(key).catch(() => null);
      if (hit) { give(saved(hit, page, 'lost')); return; }
      const mineOwn = page && await own().catch(() => null);
      if (mineOwn) give(mineOwn); else fail(err);
    });
  }));
}

async function file(e, u) {
  const name = FILES + u.searchParams.get('v');
  const hit = await caches.match(e.request, { cacheName: name, ignoreVary: true }).catch(() => null);
  if (hit) return hit;
  const res = await fetch(e.request);
  if (res.status === 200 && res.type === 'basic' && /immutable/.test(res.headers.get('Cache-Control') || '')) {
    const copy = res.clone();
    e.waitUntil(caches.open(name).then(c => c.put(e.request.url, copy)).catch(() => {}));
  }
  return res;
}

self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || !mine(u) || r.headers.has('Range') || r.headers.has('X-Settings-Password')) return;
  if (r.mode === 'navigate') {
    // Every page of the site, so that one without a copy still says what is going on.
    if (!/^\/(api|static)\/|^\/sw\.js$/.test(u.pathname)) networkFirst(e, true);
  } else if (isFile(u)) e.respondWith(file(e, u));
  else if (isAnswer(u)) networkFirst(e, false);
});

self.addEventListener('install', e => {
  // Downloads and other calls opened as an address never start the worker.
  if (e.addRoutes) e.waitUntil(e.addRoutes({ condition: { urlPattern: '/api/*', requestMode: 'navigate' }, source: 'network' }).catch(() => {}));
  e.waitUntil((async () => {
    const res = await fetch(OWN, { cache: 'no-store' });
    if (!res.ok) throw new Error('no page for offline');
    const html = await res.text(), box = await caches.open(FILES + STAMP);
    const files = Array.from(html.matchAll(/(?:src|href)="(\/static\/[^"]+\?v=[^"]+)"/g), m => m[1].replace(/&amp;/g, '&'));
    await Promise.all(files.map(async f => {
      const one = await fetch(f);
      if (!one.ok) throw new Error(f);
      await box.put(f, one);
    }));
    await box.put(OWN, new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => e.waitUntil((async () => {
  // The browser asks for the page while the worker wakes up, so waking costs no
  // time. Only where downloads can be kept out of it (addRoutes above).
  if (self.registration.navigationPreload && 'addRoutes' in InstallEvent.prototype) await self.registration.navigationPreload.enable().catch(() => {});
  await tidy();
  await self.clients.claim();
})()));

// The page that brought the worker in was read before it: its files and answers
// come out of the browser's own cache, only its HTML is asked for once more.
self.addEventListener('message', e => {
  const m = e.data || {};
  if (m.md !== 'seed') return;
  const here = p => new URL(p, self.location.origin);
  const page = here(m.page);
  e.waitUntil(Promise.all([
    isPage(page) && fetch(page.href).then(res => worth(res, true) && keep(keyOf(page), res, true)),
  ].concat((m.seen || []).map(here).map(async u => {
    if (!isFile(u) && !isAnswer(u)) return;
    const res = await fetch(u.href, { cache: 'only-if-cached', mode: 'same-origin' });
    if (isFile(u)) { if (res.status === 200) await (await caches.open(FILES + u.searchParams.get('v'))).put(u.href, res); }
    else if (worth(res, false) && !await find(keyOf(u))) await keep(keyOf(u), res, false);
  })).map(p => Promise.resolve(p).catch(() => {}))));
});
