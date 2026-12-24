/* MetaDetective motion layer. Loads BEFORE main.js and changes nothing in it: main.js
 * calls it, through the constant `motion`. Without this file every change is instant.
 *
 * FOR PAGES   (MetaScope.motion, inside main.js just `motion`)
 *
 *   swap(host, render, row, key)  render() repaints host: rows with the same key slide,
 *                                 bars grow, numbers count, new rows fade in, and rows
 *                                 after a skeleton fade in once. host: element or
 *                                 selector. key: attribute name, or el => text
 *   fold(box, open, done)         show or hide one block (its `hidden` attribute)
 *   show(box, change, open)       the same when more than `hidden` changes
 *   size(box, change)             a box follows what change() does to its inside
 *   number(el, text)              new text in, counted from the old number
 *   bars(el, change)              inline % widths and lefts grow to their new value
 *   flip(host, change, row)       rows stay the same elements and slide to a new place
 *   land(el)                      one fade when content takes the place of a skeleton
 *   say(btn, text, ms)            a button answers in its own label; 0 = until unsay(btn)
 *   tint(row)                     "here is the row you came for"
 *   refuse(el)                    a control that cannot do more
 *   MetaScope.go(url, row)        leave the page from code, never location.href
 *
 * FOR THE SHARED PARTS   count wrap leave stay grow drag thumb going still
 *
 * Works by itself, no call needed: every <details>, the pill in .seg-toggle and the
 * division tabs, press, hover, focus, page change, toasts.
 *
 * Popups: MetaScope.sheet.open(id, opener) for any .sheet; class sheet--tall keeps one
 * height; data-scope="none" hides the scope line. One line in layer.reopens(...) in
 * main.js brings a popup back after Back.
 *
 * Rules: the new content is in the page at once and can be tapped. Only what is on
 * screen moves. A second tap turns a movement round from where it stands. Times and
 * curves are the --t and --e tokens in motion.css.
 */
(() => {
  const MS = window.MetaScope = window.MetaScope || {}, root = document.documentElement;
  if (!root || !window.matchMedia) return;
  const rm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const TIMES = { press: 80, fast: 140, base: 200, move: 280, data: 420, hold: 1200 };
  const CURVES = { out: 'cubic-bezier(.2,.8,.2,1)', in: 'cubic-bezier(.4,0,1,1)', move: 'cubic-bezier(.4,0,.2,1)' };
  const css = getComputedStyle(root);
  const T = n => { const v = parseFloat(css.getPropertyValue('--t-' + n)); return v >= 0 ? v : TIMES[n]; };
  const still = () => rm.matches || document.hidden || !root.animate || root.classList.contains('md-restoring');
  const vis = r => r.width > 0 && r.bottom > 0 && r.top < innerHeight;
  const wide = () => innerWidth > 1023;
  // Runs `end` once, also when the browser drops the animation.
  const after = (an, ms, end) => {
    let done = false;
    const go = () => { if (!done) { done = true; clearTimeout(t); end(); } };
    const t = setTimeout(go, ms + 120);
    an.onfinish = go;
    return () => { done = true; clearTimeout(t); an.onfinish = null; an.cancel(); };
  };
  const clip = el => { const was = el.style.overflow; el.style.overflow = 'hidden'; el.style.overflow = 'clip'; return () => { el.style.overflow = was; }; };
  // Browsers scroll by themselves to keep a tapped button in place when content is
  // added above it, which pushes the new rows off the screen. Not here. The page
  // scrolls with <html>, yet Chrome may take <body> as the place it holds on to.
  const anchor = v => { [root, document.body].forEach(el => { if (el) el.style.overflowAnchor = v; }); };
  const hold = change => { anchor('none'); change(); return () => requestAnimationFrame(() => requestAnimationFrame(() => anchor(''))); };

  /* ---------- 3 Expand ---------- */
  // One movement of an element's height. A new one starts where the last one stands.
  const roomOf = r => Math.max(0, innerHeight - r.top);
  const settle = el => { const f = el && el._size; if (f) { el._size = null; f(); } };
  function travel(el, from, to, ms, free, end) {
    const open = clip(el);
    const stop = after(el.animate([from, to], { duration: ms, easing: CURVES.move }), ms, () => { el._size = null; open(); free(); if (end) end(); });
    el._size = () => { stop(); open(); free(); };
  }
  function size(el, change) {
    if (!el) { change(); return; }
    const a = el.getBoundingClientRect().height;
    settle(el);
    const free = hold(change);
    if (still()) { free(); return; }
    // Below the fold nothing is seen, so a 5,000 px list costs the same as a 200 px one.
    const r = el.getBoundingClientRect(), room = roomOf(r), from = Math.min(a, room), to = Math.min(r.height, room);
    if (Math.abs(to - from) < 4) { free(); return; }
    travel(el, { height: from + 'px' }, { height: to + 'px' }, T('move'), free);
  }
  function show(box, change, on, done) {
    const end = done || (() => {});
    if (!box) { change(); end(); return; }
    const at = box._size ? box.getBoundingClientRect().height : null;
    settle(box);
    box._show = null;
    if (still()) { hold(change)(); end(); return; }
    const free = on ? hold(change) : () => {};
    const r = box.getBoundingClientRect(), h = Math.min(r.height, roomOf(r));
    if (h < 4) { if (!on) change(); free(); end(); return; }
    const shut = { height: '0px', paddingTop: 0, paddingBottom: 0, opacity: 0 }, full = { height: h + 'px', opacity: 1 };
    const from = at != null ? { height: Math.min(at, h) + 'px', opacity: .6 } : on ? shut : full;
    box._show = on ? 'in' : 'out';
    travel(box, from, on ? full : shut, T(on ? 'move' : 'base'), free, () => { box._show = null; if (!on) change(); end(); });
  }
  function fold(box, open, done) {
    open = !!open;
    if (box && (box._show ? box._show === (open ? 'in' : 'out') : box.hidden === !open)) { if (done) done(); return; }
    show(box, () => { if (box) box.hidden = !open; }, open, done);
  }
  document.addEventListener('click', e => {
    const s = e.target.closest && e.target.closest('summary'), d = s && s.parentElement;
    if (!d || d.tagName !== 'DETAILS' || e.defaultPrevented || still()) return;
    if (e.target.closest('a, button, input, select') && s.contains(e.target.closest('a, button, input, select'))) return;
    e.preventDefault();
    const r = d.getBoundingClientRect(), room = d.hasAttribute('data-whole') ? 1e5 : roomOf(r), h = r.height; // data-whole: grows by its full height, also at the foot of the window
    const opening = !d.open || d.classList.contains('is-closing');
    settle(d);
    const free = hold(() => { d.open = true; d.classList.toggle('is-closing', !opening); });
    const go = (from, to, ms, end) => {
      if (Math.abs(to - from) < 4) { free(); if (end) end(); return; }
      travel(d, { height: from + 'px' }, { height: to + 'px' }, ms, free, end);
    };
    if (opening) { go(h, Math.max(h, Math.min(d.getBoundingClientRect().height, room)), T('move')); return; }
    const cs = getComputedStyle(d), shut = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((n, k) => n + (parseFloat(cs[k]) || 0), s.getBoundingClientRect().height);
    go(Math.min(h, Math.max(room, shut)), shut, T('base'), () => { d.open = false; d.classList.remove('is-closing'); });
  });

  /* ---------- 6 Number ---------- */
  const NUM = /^([^\d]*)(\d[\d,]*)(\.\d+)?([^\d]*)$/;
  function countNode(node, before, after_) {
    const p = NUM.exec(before), q = NUM.exec(after_);
    if (!p || !q || still() || p[4].trim() !== q[4].trim() || /^\s*of\s/.test(after_)) return; // "of 128" is the size of the field, not a value on its way
    const v = m => parseFloat((m[2] + (m[3] || '')).replace(/,/g, '')) * (/[-\u2212]/.test(m[1]) ? -1 : 1);
    const a = v(p), b = v(q), dp = q[3] ? q[3].length - 1 : 0, comma = /,/.test(q[2] + p[2]), ms = T('data');
    // A number that changes sign says so at once.
    if (a === b || !ms || (a < 0) !== (b < 0)) return;
    const t0 = performance.now();
    const run = node._run = (node._run || 0) + 1;
    const step = t => {
      if (!node.isConnected || node._run !== run) return;
      const k = Math.min(1, Math.max(0, (t - t0) / ms)), x = a + (b - a) * (1 - Math.pow(1 - k, 3));
      if (k === 1) { node.data = after_; return; }
      const n = Math.abs(x).toFixed(dp);
      node.data = q[1] + (comma ? Number(n).toLocaleString('en-US', { minimumFractionDigits: dp }) : n) + q[4];
      requestAnimationFrame(step);
    };
    step(t0); // the old number stands from the first frame, the new one never flashes
  }
  const nodesOf = el => { const w = document.createTreeWalker(el, 4), o = []; let n; while ((n = w.nextNode())) if (/\d/.test(n.data)) o.push(n); return o; };
  function count(el, from, to) {
    if (!el) return;
    if (el.nodeType !== 3) { if (to != null) el.textContent = to; el = nodesOf(el)[0]; if (!el) return; }
    countNode(el, String(from), to == null ? el.data : String(to));
  }

  function number(el, text) {
    if (!el) return;
    text = String(text);
    const was = el.textContent, plain = el.childNodes.length === 1 && el.firstChild.nodeType === 3;
    if (was === text) return;
    el.textContent = text;
    if (plain && el.firstChild) countNode(el.firstChild, was, text);
  }

  /* ---------- 7 Bar ---------- */
  const PCT = ['left', 'right', 'width'];
  const barsOf = el => Array.from(el.querySelectorAll('[style*="%"]'));
  const readBars = el => barsOf(el).map(b => PCT.map(k => b.style[k]));
  function moveBars(el, was) {
    const now = barsOf(el);
    if (now.length !== was.length) return;
    now.forEach((b, i) => {
      const a = {}, z = {}; let any = false;
      PCT.forEach((k, j) => { const o = was[i][j], n = b.style[k]; if (o && n && o !== n) { a[k] = o; z[k] = n; any = true; } });
      if (any) b.animate([a, z], { duration: T('data'), easing: CURVES.out });
    });
  }
  function bars(el, change) {
    if (!el || still()) { change(); return; }
    const was = readBars(el); change(); moveBars(el, was);
  }

  /* ---------- 8 List ---------- */
  const solid = el => { for (let p = el; p && p.nodeType === 1; p = p.parentElement) { const c = getComputedStyle(p).backgroundColor; if (c && !/, 0\)$|transparent/.test(c)) return c; } return '#fff'; };
  const fade = (el, from, ms) => el.animate([{ opacity: from }, { opacity: 1 }], { duration: ms, easing: 'linear' });
  const slide = (el, dy, bg) => el.animate([{ transform: 'translateY(' + dy + 'px)', backgroundColor: bg }, { transform: 'none', backgroundColor: bg }], { duration: T('move'), easing: CURVES.move });
  const cap = d => Math.max(-240, Math.min(240, d));
  // One fade when real content takes the place of a skeleton.
  function land(el) { if (el && el.animate && !still()) fade(el, 0, T('fast')); }
  const SKEL = '.skel-row, .skeleton-row, [hidden]', byHref = el => { const a = el.matches('a[href]') ? el : el.querySelector('a[href]'); return a ? a.getAttribute('href') : el.textContent.trim().slice(0, 24); };
  const keyOf = key => typeof key === 'function' ? key : key ? el => el.getAttribute(key) || byHref(el) : byHref;
  function swap(host, render, row, key) {
    if (typeof host === 'string') host = document.querySelector(host);
    if (!host || !row || still()) return render();
    key = keyOf(key);
    const rows = () => Array.from(host.querySelectorAll(row)).filter(el => !el.matches(SKEL)), old = new Map();
    const waiting = !!host.querySelector('.skel-list, .skel-row, .skeleton-row');
    rows().forEach(el => {
      const r = el.getBoundingClientRect(), on = vis(r);
      old.set(key(el), { top: r.top, on, nums: on ? nodesOf(el).map(n => n.data) : [], bars: on ? readBars(el) : [] });
    });
    const out = render();
    if (!old.size) { if (waiting) land(host); return out; }
    const now = rows().map(el => ({ el, r: el.getBoundingClientRect(), was: old.get(key(el)) })).filter(x => vis(x.r));
    if (!now.length) return out;
    const kept = now.filter(x => x.was && x.was.on).length;
    // Most rows are new to the eye: a crowd in motion says nothing, so the list fades.
    if (kept < now.length * .6) { fade(host, .3, T('base')); return out; }
    const bg = solid(now[0].el);
    now.forEach(({ el, r, was }) => {
      if (!was || !was.on) { fade(el, 0, T('base')); return; }
      const dy = cap(was.top - r.top);
      if (Math.abs(dy) > 1) slide(el, dy, bg);
      moveBars(el, was.bars);
      const ns = nodesOf(el);
      if (ns.length === was.nums.length) ns.forEach((n, i) => { if (n.data !== was.nums[i]) countNode(n, was.nums[i], n.data); });
    });
    return out;
  }
  function flip(host, change, row) {
    if (!host || still()) { change(); return; }
    const all = () => Array.from(host.querySelectorAll(row)), was = new Map();
    all().forEach(el => { const r = el.getBoundingClientRect(); if (vis(r)) was.set(el, r.top); });
    const free = hold(change);
    const bg = solid(host);
    all().forEach(el => {
      const r = el.getBoundingClientRect();
      if (!vis(r)) return;
      if (!was.has(el)) { fade(el, 0, T('base')); return; }
      const dy = cap(was.get(el) - r.top);
      if (Math.abs(dy) > 1) slide(el, dy, bg);
    });
    free();
  }
  function wrap(object, method, host, row, key) {
    const fn = object && object[method];
    if (typeof fn !== 'function') return;
    object[method] = function (...a) { return swap(host, () => fn.apply(this, a), row, key); };
  }

  /* ---------- 2 Select ---------- */
  const GROUPS = '.seg-toggle, .division-tabs, .day-tabs', ON = ':scope > .seg-btn.is-active, :scope > .div-tab.active';
  const ro = window.ResizeObserver && new ResizeObserver(l => thumbs(l.map(x => x.target)));
  // Every group is measured first and written after, so the page is laid out once.
  // A group seen for the first time waits for the observer: it answers after the
  // layout the page does anyway, and before that frame is painted.
  function thumbs(segs) {
    const todo = [];
    segs.forEach(seg => {
      if (ro && !seg._seen) { seg._seen = true; ro.observe(seg); return; }
      let on = null;
      try { on = seg.querySelector(ON); } catch (e) { return; }
      if (!on) todo.push([seg]);
      else if (on.offsetWidth) todo.push([seg, on.offsetLeft, on.offsetTop, on.offsetWidth, on.offsetHeight]);
    });
    todo.forEach(([seg, x, y, w, h]) => {
      if (w == null) { seg.classList.remove('has-thumb', 'is-ready'); return; }
      const s = seg.style;
      s.setProperty('--x', x + 'px'); s.setProperty('--y', y + 'px');
      s.setProperty('--w', w + 'px'); s.setProperty('--h', h + 'px');
      if (!seg.classList.contains('has-thumb')) { seg.classList.add('has-thumb'); requestAnimationFrame(() => requestAnimationFrame(() => seg.classList.add('is-ready'))); }
    });
  }
  const thumb = seg => thumbs([seg]);
  const groupsIn = n => n.nodeType !== 1 ? [] : (n.matches(GROUPS) ? [n] : []).concat(n.firstElementChild ? Array.from(n.querySelectorAll(GROUPS)) : []);
  const watch = () => {
    thumbs(groupsIn(document.body));
    new MutationObserver(l => {
      const hit = new Set();
      l.forEach(m => {
        if (m.type === 'childList') { m.addedNodes.forEach(n => groupsIn(n).forEach(g => hit.add(g))); return; }
        const c = m.target.classList;
        if (c.contains('seg-btn') || c.contains('div-tab')) { const p = m.target.closest(GROUPS); if (p) hit.add(p); }
      });
      if (hit.size) thumbs(Array.from(hit));
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  };
  if (window.MutationObserver && document.body) watch();

  /* ---------- 4 Popups ---------- */
  // done() hides it. The way out starts where the finger let go. opts: { from: px, dir: 'down', 'right', 'pop', 'fade' }.
  function leave(el, done, opts) {
    opts = opts || {};
    if (!el) { done(); return; }
    if (el._leave) return;
    if (still()) { done(); return; }
    const card = el.querySelector(':scope > .modal-panel, :scope > .qr-modal-card'), veil = /backdrop/.test(el.className) || opts.dir === 'fade', dir = opts.dir || (!wide() ? 'down' : card || el.matches('.sheet--dialog, .card-view') ? 'pop' : 'right');
    const ms = Math.round(T('base') * .8), box = card || el, dy = opts.from || el._dragged || 0;
    const to = veil ? { opacity: 0 } : dir === 'down' ? { transform: 'translateY(100%)' }
      : dir === 'pop' ? { opacity: 0, transform: 'scale(.98)' } : { transform: 'translateX(100%)' };
    const from = veil ? { opacity: Number(getComputedStyle(el).opacity) } : { opacity: 1, transform: dy ? 'translateY(' + dy + 'px)' : 'none' };
    const an = box.animate([from, to], { duration: ms, easing: veil ? 'linear' : CURVES.in, fill: 'forwards' });
    const under = card && el.firstElementChild !== card ? el.firstElementChild.animate([{ opacity: Number(getComputedStyle(el.firstElementChild).opacity) }, { opacity: 0 }], { duration: ms, easing: 'linear', fill: 'forwards' }) : null;
    el._dragged = 0; box.style.transform = '';
    el.inert = true; el.style.pointerEvents = 'none';
    const tidy = () => { el._leave = null; el.inert = false; el.style.pointerEvents = ''; if (under) under.cancel(); };
    const stop = after(an, ms, () => { tidy(); done(); an.cancel(); });
    el._leave = () => { tidy(); stop(); };
  }
  function stay(el) { if (!el || !el._leave) return false; el._leave(); return true; }
  function grow(el, h0) {
    const h1 = el.offsetHeight;
    if (still() || wide() || !h0 || Math.abs(h1 - h0) < 4) return;
    el.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: T('move'), easing: CURVES.move });
  }
  function drag(el, head, close) {
    head._close = close;
    if (head._drag || !window.PointerEvent) return;
    head._drag = true;
    const box = head.parentElement === el ? el : head.parentElement;
    let y0 = null, dy = 0, t0 = 0;
    // The page behind comes back as the sheet goes down.
    const shade = v => { const b = box !== el ? el.firstElementChild : document.getElementById(el.id === 'scope-sheet' ? 'scope-sheet-backdrop' : 'sheet-backdrop'); if (b) b.style.opacity = v; };
    head.addEventListener('pointerdown', e => {
      if (wide() || e.button || e.target.closest('button, a, input, select, label')) return;
      y0 = e.clientY; dy = 0; t0 = e.timeStamp;
      try { head.setPointerCapture(e.pointerId); } catch (x) { /* ignore */ }
    });
    head.addEventListener('pointermove', e => {
      if (y0 == null) return;
      dy = Math.max(0, e.clientY - y0);
      box.style.transform = dy ? 'translateY(' + dy + 'px)' : '';
      shade(dy ? String(Math.max(.2, 1 - dy / Math.max(1, box.offsetHeight))) : '');
    });
    const up = e => {
      if (y0 == null) return;
      const fast = dy / Math.max(1, e.timeStamp - t0) > .5;
      y0 = null;
      if (e.type === 'pointerup' && (dy > 120 || (dy > 24 && fast))) { el._dragged = dy; head._close(); box.style.transform = ''; shade(''); return; }
      box.style.transform = ''; shade('');
      if (dy && !still()) box.animate([{ transform: 'translateY(' + dy + 'px)' }, { transform: 'none' }], { duration: T('base'), easing: CURVES.out });
    };
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
  }

  /* ---------- 5 Page change ---------- */
  let late = 0;
  // The bar runs and what was pressed stays lit until the next page is there.
  function going(el) {
    if (!document.body) return;
    let b = document.getElementById('m-bar');
    if (!b) { b = document.createElement('div'); b.id = 'm-bar'; b.setAttribute('aria-hidden', 'true'); document.body.appendChild(b); void b.offsetWidth; }
    b.classList.add('is-on');
    clearTimeout(late); late = setTimeout(here, 20000);
    if (!el || !el.classList) return;
    el.classList.add('is-going');
    if (el.matches('.mobile-nav-item, .navlink')) document.querySelectorAll('.mobile-nav-item.active, .navlink.active').forEach(x => { if (x !== el) x.classList.add('is-leaving'); });
  }
  function here() {
    clearTimeout(late);
    const b = document.getElementById('m-bar');
    if (b) b.classList.remove('is-on');
    document.querySelectorAll('.is-going, .is-leaving:not(.toast)').forEach(x => x.classList.remove('is-going', 'is-leaving'));
  }
  // The one way code leaves the page. A row that opens a page passes itself.
  function go(url, el) { going(el); window.location.href = url; }
  document.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target || a.hasAttribute('download') || a.origin !== location.origin) return;
    if (a.pathname === location.pathname && a.search === location.search && a.hash) return;
    going(a.closest('tbody tr') || a);
  });
  window.addEventListener('pageshow', here);
  // A file download answers a click without leaving the page.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) here(); });

  /* ---------- 1 Small answers ---------- */
  // The label changes in place and the button keeps its width.
  function say(btn, text, ms) {
    if (!btn) return;
    if (!btn._said) { btn._said = { html: btn.innerHTML, w: btn.style.minWidth }; btn.style.minWidth = btn.offsetWidth + 'px'; }
    clearTimeout(btn._said.t);
    btn.textContent = text; btn.classList.add('is-said');
    if (ms !== 0) btn._said.t = setTimeout(() => unsay(btn), ms || T('hold'));
  }
  function unsay(btn) {
    const was = btn && btn._said;
    if (!was) return;
    clearTimeout(was.t); btn._said = null;
    btn.innerHTML = was.html; btn.style.minWidth = was.w; btn.classList.remove('is-said');
  }
  function tint(el) {
    if (!el) return;
    clearTimeout(el._tint);
    el.classList.remove('m-tint'); void el.offsetWidth; el.classList.add('m-tint');
    el._tint = setTimeout(() => el.classList.remove('m-tint'), T('hold') + 100);
  }
  function refuse(el) { if (el && el.animate && !still()) el.animate([0, -4, 4, -3, 0].map(x => ({ transform: 'translateX(' + x + 'px)' })), { duration: 160, easing: 'linear' }); }

  /* ---------- A list that fills its card (.ds-fill--rows, system.css): rows that do not fit are out of reach too ---------- */
  function fit(host) {
    const rows = host ? [...host.children] : []; if (!rows.length) return;
    const x = rows[0].offsetLeft;
    rows.forEach(r => { const out = r.offsetLeft > x + 4; if (r.inert !== out) r.inert = out; });
  }
  document.addEventListener('DOMContentLoaded', () => {
    if (!window.ResizeObserver) return;
    document.querySelectorAll('.ds-fill--rows').forEach(h => { new ResizeObserver(() => fit(h)).observe(h); new MutationObserver(() => fit(h)).observe(h, { childList: true }); });
  });

  /* iOS Safari only shows :active when somebody listens for touches. */
  document.addEventListener('touchstart', () => {}, { passive: true });
  try { if (!sessionStorage.getItem('mdHello')) { sessionStorage.setItem('mdHello', '1'); root.classList.add('is-first'); } } catch (e) { /* ignore */ }

  MS.go = go;
  MS.motion = { swap, fold, show, size, number, bars, flip, land, say, unsay, tint, refuse, count, wrap, leave, stay, grow, drag, thumb, going, still, fit };
})();
