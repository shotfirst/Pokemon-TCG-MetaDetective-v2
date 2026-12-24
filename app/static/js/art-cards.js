/* art.js: the card table. Small parts on MetaScope.art, and where they stand on the dashboard and the deck page.
   Parts: card, fan, wall (CSS), stack (CSS), sheen, glow (CSS), deal in (CSS + --i), deck colour (tint).
   How to use each, image sizes and cost: art/dir-b.md. Styles: css/art.css.
   Everything here runs after the page's own first paint and never holds a number back. */
(function () {
  'use strict';
  const MS = window.MetaScope = window.MetaScope || {};
  const rm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const phone = () => window.matchMedia('(max-width: 640px)').matches;
  const still = () => rm.matches;

  // ---------- picture addresses -------------------------------------------
  // artUrl(url, px): the smallest file of the card site that still fills a box px wide on a 2x screen.
  // Files (checked on the card site): _XS 136 x 189, _SM 274 x 381, _LG 460 x 640, plain 736 x 1024. No webp.
  // The one rule stands in _page_art.html.
  const artUrl = (url, px) => (window.mdArtUrl ? window.mdArtUrl(url, px) : url);
  const src = artUrl;

  let _arts = null;
  function arts() {   // deck name -> picture address, from the app's own list
    if (!_arts && window.mdArt && Object.keys(window.mdArt).length) _arts = Promise.resolve(window.mdArt);   // they came with the page
    if (!_arts) {
      const get = MS.utils && MS.utils.api ? MS.utils.api('/api/archetype-images', { retry: false })
        : fetch('/api/archetype-images').then(r => r.json()).then(j => j.data || j);
      _arts = Promise.resolve(get).then(m => (m && m.data) || m || {}).catch(() => { _arts = null; return {}; });
    }
    return _arts;
  }
  const _pic = v => !v ? null : typeof v === 'string' ? v : v.card_image_url || null;
  // A family ("Ogerpon") has no entry of its own in the list: it takes the picture of its shortest-named version.
  function urlOf(map, name) {
    if (!map || !name) return null; if (_pic(map[name])) return _pic(map[name]);
    const w = ' ' + name.toLowerCase() + ' '; let best = null;
    for (const k in map) if ((' ' + k.toLowerCase() + ' ').includes(w) && _pic(map[k]) && (!best || k.length < best.length)) best = k;
    return best ? _pic(map[best]) : null;
  }

  const _near = window.IntersectionObserver ? new IntersectionObserver(seen => seen.forEach(e => {
    if (!e.isIntersecting) return; const go = e.target._artGo; _near.unobserve(e.target); if (go) { e.target._artGo = null; go(); }
  }), { rootMargin: '400px 0px' }) : null;
  function near(el, run) { if (!_near) return run(); el._artGo = run; _near.observe(el); }

  // ---------- deck colour ---------------------------------------------------
  function hsl(h, s, l) { const a = s * Math.min(l, 1 - l), f = n => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); }; return [f(0), f(8), f(4)]; }
  function hashTint(name) { let h = 0; for (const c of String(name || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0; return hsl(h % 360, 0.55, 0.5); }
  // The card site sends no CORS headers, so a picture can not be read: the colour comes from the
  // deck's energy type (its list), and from the name where no list is at hand. Never crossOrigin.
  const TYPES = { grass: [58, 158, 78], fire: [226, 88, 46], water: [44, 142, 214], lightning: [226, 172, 22], psychic: [150, 84, 190], fighting: [190, 104, 52],
    darkness: [56, 82, 104], metal: [124, 138, 152], dragon: [176, 142, 40], fairy: [222, 96, 150], colorless: [136, 140, 150] };
  function typeOf(names) {   // [[card name, copies]] -> the type most of the energy is
    const n = {}; let best = null;
    names.forEach(([name, q]) => { const m = /(grass|fire|water|lightning|psychic|fighting|darkness|metal|dragon|fairy)/i.exec(name); if (m) { const k = m[1].toLowerCase(); n[k] = (n[k] || 0) + (q || 1); if (!best || n[k] > n[best]) best = k; } });
    return best;
  }
  // tint(el, type or null, name): sets --deck ("r g b") on el.
  function tint(el, type, name) {
    if (!el) return;
    el.style.setProperty('--deck', (TYPES[String(type || '').toLowerCase()] || hashTint(name)).join(' '));
  }

  // ---------- card ----------------------------------------------------------
  // card({ url | hint | deck, name, w, stack, cls, lazy, sheen, tilt }) -> <span class="art-card">
  function card(o) {
    const s = document.createElement('span'); s.className = 'art-card' + (o.cls ? ' ' + o.cls : ''); s.dataset.artBuilt = '1';
    if (o.w) s.style.setProperty('--art-w', o.w + 'px');
    if (o.stack > 1) s.dataset.artStack = String(Math.min(4, o.stack));
    if (o.tilt) s.dataset.artTilt = '1';
    const img = new Image(); img.alt = ''; img.decoding = 'async'; img.width = 245; img.height = 342;
    const miss = () => { if (s.classList.contains('is-missing')) return; s.classList.add('is-missing'); img.remove(); s.style.setProperty('--deck', hashTint(o.name).join(' ')); if (o.name) { const b = document.createElement('b'); b.textContent = o.name; s.appendChild(b); } };
    img.onload = () => { s.classList.add('is-in'); _seen.add(img.src); }; img.onerror = () => { const plain = img.dataset.plain; if (plain && img.src !== plain) { img.dataset.plain = ''; img.src = plain; } else miss(); };
    s.appendChild(img);
    if (o.sheen) s.appendChild(sheenEl());
    const put = u => {
      if (!u) return miss();
      const go = () => { img.dataset.plain = u; img.src = artUrl(u, o.w || s.getBoundingClientRect().width || 60); };
      // Shown before on this page: there in the same frame, no blink when a list is drawn again.
      if (o.w && _seen.has(artUrl(u, o.w))) { s.classList.add('is-in'); return go(); }
      if (o.lazy === false) go(); else near(s, go);   // else the picture is asked for when its box comes near the screen
    };
    if (o.url) put(o.url);
    else if (o.deck) arts().then(m => put(urlOf(m, o.deck)));
    else if (o.hint && MS.loadCardImage) near(s, () => ask(o.hint).then(r => put(r && r.url), miss));
    else miss();
    return s;
  }
  const _seen = new Set(), _asked = new Map();
  function ask(hint) {   // one question per card and page, however many boxes show it
    const k = [hint.card_name, hint.card_set || '', hint.card_number || ''].join('|');
    if (!_asked.has(k)) _asked.set(k, MS.loadCardImage(hint));
    return _asked.get(k);
  }
  function sheenEl() { const i = document.createElement('i'); i.className = 'art-sheen'; i.setAttribute('aria-hidden', 'true'); return i; }
  function glowEl() { const i = document.createElement('i'); i.className = 'card-glow'; i.setAttribute('aria-hidden', 'true'); return i; }

  // ---------- fan -----------------------------------------------------------
  // fan(cards, { lead: index, spread: degrees }) -> <span class="art-fan art-deal">; the lead stands in front.
  function fan(cards, o) {
    o = o || {}; const f = document.createElement('span'); f.className = 'art-fan art-deal'; f.dataset.artBuilt = '1';
    const mid = (cards.length - 1) / 2, step = o.spread || 7;
    f.appendChild(glowEl());
    cards.forEach((c, i) => {
      const k = i - mid; c.style.setProperty('--art-rot', (k * step).toFixed(1) + 'deg'); c.style.setProperty('--art-y', Math.round(k * k * 3) + 'px');
      c.style.setProperty('--i', Math.abs(k) * 2 + (k > 0 ? 1 : 0)); if (i === (o.lead == null ? Math.round(mid) : o.lead)) c.classList.add('is-lead');
      f.appendChild(c);
    });
    return f;
  }

  // ---------- sheen under the pointer or the finger -------------------------
  let _under = null, _raf = 0, _ev = null;
  function track(e) {
    _ev = e; if (_raf) return;
    _raf = requestAnimationFrame(() => {
      _raf = 0; const t = _ev.target && _ev.target.closest ? _ev.target.closest('.art-card, [data-art-sheen]') : null;
      if (_under && _under !== t) { _under.classList.remove('is-under'); _under = null; }
      if (!t || !t.querySelector(':scope > .art-sheen')) return;
      const r = t.getBoundingClientRect(); t.style.setProperty('--px', ((_ev.clientX - r.left) / r.width).toFixed(3)); t.style.setProperty('--py', ((_ev.clientY - r.top) / r.height).toFixed(3));
      t.classList.add('is-under'); _under = t;
    });
  }
  function sweep(el) { if (still() || !el) return; el.classList.remove('is-swept'); void el.offsetWidth; el.classList.add('is-swept'); setTimeout(() => el.classList.remove('is-swept'), 460); }
  function listen() {
    if (still()) return;
    document.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') track(e); }, { passive: true });
    document.addEventListener('pointerdown', e => { const t = e.target.closest && e.target.closest('.art-card, [data-art-sheen]'); if (t && t.querySelector(':scope > .art-sheen')) sweep(t); }, { passive: true });
    document.addEventListener('pointerleave', () => { if (_under) { _under.classList.remove('is-under'); _under = null; } }, true);
    // Tilt of the phone moves the light on the fan in the head, only while it is on screen.
    if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission !== 'function' && phone()) {
      let last = 0;
      window.addEventListener('deviceorientation', e => {
        const now = Date.now(); if (now - last < 80 || e.gamma == null) return; last = now;
        const f = document.querySelector('.art-fan'); if (!f) return; const r = f.getBoundingClientRect(); if (r.bottom < 0 || r.top > innerHeight) return;
        const px = Math.max(0, Math.min(1, 0.5 + e.gamma / 50));
        f.querySelectorAll('.art-card').forEach(c => { c.style.setProperty('--px', px.toFixed(2)); c.classList.add('is-under'); });
      }, { passive: true });
    }
  }

  // ---------- declarative use: one class or data attribute ------------------
  function declared(root) {
    root.querySelectorAll('[data-art-card]:not([data-art-done])').forEach(el => { el.dataset.artDone = '1'; el.appendChild(card({ deck: el.dataset.artCard, name: el.dataset.artCard, w: +el.dataset.artW || 0, stack: +el.dataset.artStack || 0, sheen: true })); });
    root.querySelectorAll('[data-art-fan]:not([data-art-done])').forEach(el => { el.dataset.artDone = '1'; const names = el.dataset.artFan.split('|').filter(Boolean); el.appendChild(fan(names.map(n => card({ deck: n, name: n, sheen: true })))); tint(el, el.dataset.artType, names[0]); });
    root.querySelectorAll('[data-art-tint]:not([data-art-done])').forEach(el => { el.dataset.artDone = '1'; tint(el, el.dataset.artType, el.dataset.artTint); });
    root.querySelectorAll('[data-art-sheen]').forEach(el => { if (!el.querySelector(':scope > .art-sheen')) el.appendChild(sheenEl()); });
    root.querySelectorAll('.art-deal, [data-art-deal]').forEach(el => { if (el.dataset.artDealt) return; el.dataset.artDealt = '1'; el.classList.add('art-deal'); [...el.children].forEach((c, i) => { if (!c.style.getPropertyValue('--i')) c.style.setProperty('--i', Math.min(i, 24)); }); });
  }

  // ---------- deck page -----------------------------------------------------
  const hintOf = el => ({ card_name: el.dataset.cardName || '', card_set: el.dataset.cardSet || null, card_number: el.dataset.cardNumber || null });

  function deckHead() {
    const left = document.querySelector('.dvh-left'), lead = document.getElementById('dvh-card-img');
    if (!left || !lead || left.querySelector('.art-fan') || !lead.getAttribute('src') || lead.parentNode !== left) return;
    const rows = [...document.querySelectorAll('.core-grid .core-row[data-card-type="Pokemon"]')];
    if (!rows.length) return;
    const leadKey = (lead.src.match(/\/([A-Z0-9]+)_0*(\d+[a-z]?)_R_/) || []).slice(1).join('|');
    const seen = new Set(); const picks = rows.map(r => ({ r, q: parseInt((r.querySelector('.qty') || {}).textContent, 10) || 1, n: r.dataset.cardName || '' }))
      .filter(x => x.r.dataset.cardSet && (x.r.dataset.cardSet + '|' + String(x.r.dataset.cardNumber).replace(/^0+/, '')) !== leadKey && !seen.has(x.n) && seen.add(x.n))
      .sort((a, b) => (/ ex$| V$|^Mega /.test(b.n) - /ex$| V$|^Mega /.test(a.n)) || b.q - a.q).slice(0, phone() ? 2 : 4);
    const name = (document.getElementById('deck-title') || {}).textContent || '';
    const others = picks.map(x => card({ hint: hintOf(x.r), name: x.n, lazy: false, sheen: true, tilt: true, w: phone() ? 56 : 104 }));
    const first = card({ name, lazy: false, sheen: true, tilt: true }); first.classList.remove('is-missing'); first.textContent = ''; first.style.removeProperty('--deck'); first.appendChild(lead); first.appendChild(sheenEl()); first.classList.add('is-in');
    const half = Math.ceil(others.length / 2); const f = fan([...others.slice(0, half), first, ...others.slice(half)], { lead: half, spread: phone() ? 9 : 7 });
    left.appendChild(f);
    const energy = [...document.querySelectorAll('.core-grid .core-row[data-card-type="Energy"]')].map(r => [r.dataset.cardName || '', parseInt((r.querySelector('.qty') || {}).textContent, 10) || 1]);
    tint(document.querySelector('.ds-ent') || left, typeOf(energy), name);
    setTimeout(() => sweep(first), 520);
  }

  function coreWall() {
    document.querySelectorAll('.core-grid').forEach(g => {
      if (!g.classList.contains('art-wall')) g.classList.add('art-wall', 'art-deal');
      let i = 0;
      g.querySelectorAll(':scope > .core-row').forEach(r => {
        const q = parseInt((r.querySelector('.qty') || {}).textContent, 10) || 0; let c = r.querySelector(':scope > .art-card');
        if (!c) { c = card({ hint: hintOf(r), name: r.dataset.cardName, w: 0 }); r.insertBefore(c, r.firstChild); r.style.setProperty('--i', i); }
        if (q > 1) { const v = String(Math.min(4, q)); if (c.dataset.artStack !== v) c.dataset.artStack = v; } else if (c.dataset.artStack) delete c.dataset.artStack;
        i++;
      });
    });
  }

  function shelf() {
    const strip = document.getElementById('rounds-strip'); if (!strip) return;
    const segs = [...strip.querySelectorAll('.rounds-bar .rseg')]; if (!segs.length) return;
    const sig = segs.map(s => s.title).join('|') + (phone() ? 'p' : 'd'); let host = strip.querySelector('.art-shelf-box');
    if (host && host.dataset.sig === sig) return; if (host) host.remove();
    const rows = segs.map(s => { const m = /^(.*), about ([\d.]+) rounds?, ([\d.]+)% win rate/.exec(s.title || ''); return m && { s, name: m[1], rounds: +m[2], rate: +m[3], k: /rseg--(\w+)/.exec(s.className)[1], soft: s.classList.contains('is-soft') }; })
      .filter(x => x && x.k !== 'mirror' && x.k !== 'guess').sort((a, b) => b.rounds - a.rounds).slice(0, phone() ? 5 : 8);
    if (rows.length < 2) return;
    const max = rows[0].rounds || 1, lo = phone() ? 40 : 46, hi = phone() ? 84 : 104;
    host = document.createElement('div'); host.className = 'art-shelf-box'; host.dataset.sig = sig; host.dataset.artBuilt = '1';
    const sh = document.createElement('div'); sh.className = 'art-shelf' + (strip.dataset.artShelf ? '' : ' art-deal'); strip.dataset.artShelf = '1';   // dealt in once, then it just stands sh.setAttribute('role', 'group'); sh.setAttribute('aria-label', 'The decks you meet most, as cards: a bigger card is met more often');
    rows.forEach((x, i) => {
      const cls = x.k === 'favorable' ? 'is-win' : x.k === 'unfavorable' ? 'is-lose' : 'is-even';
      const b = document.createElement('button'); b.type = 'button'; b.className = 'art-stand ' + cls + (x.soft ? ' is-soft' : ''); b.style.setProperty('--i', i);
      b.setAttribute('aria-label', x.s.title); b.title = x.s.title;
      const w = Math.round(lo + (hi - lo) * Math.sqrt(x.rounds / max));
      b.appendChild(card({ deck: x.name, name: x.name, w, sheen: true }));
      const l = document.createElement('i'); l.className = 'art-light'; l.setAttribute('aria-hidden', 'true'); b.appendChild(l);
      const n = document.createElement('span'); n.className = 'art-stand-name'; n.textContent = x.name; n.style.maxWidth = Math.max(w, 56) + 'px'; b.appendChild(n);
      const r = document.createElement('span'); r.className = 'art-stand-rate'; r.textContent = (cls === 'is-win' ? '\u25B2 ' : cls === 'is-lose' ? '\u25BC ' : '') + x.rate.toFixed(1) + '%'; b.appendChild(r);
      b.addEventListener('click', () => x.s.click());
      sh.appendChild(b);
    });
    host.appendChild(sh);
    const note = document.createElement('p'); note.className = 'art-shelf-note'; note.textContent = 'Card size: how often you meet it. Light: blue you win, orange you lose, grey even.'; host.appendChild(note);
    strip.appendChild(host);
  }

  function rowArt() {
    const sig = [...document.querySelectorAll('.signal-row')].filter(r => !r.querySelector('.art-card'));
    if (sig.length) arts().then(m => sig.forEach(r => {
      const box = r.querySelector('.signal-name'), t = r.querySelector('.signal-name-text'); if (!box || !t || box.querySelector('.art-card')) return;
      const name = t.textContent.trim(); box.insertBefore(card({ url: urlOf(m, name), name, cls: 'art-card--row', w: phone() ? 20 : 28 }), box.firstChild);
    }));
    document.querySelectorAll('.flex-row .bd-open[data-card-name]').forEach(r => {
      const box = r.querySelector('.bd-name'); if (!box || box.querySelector('.art-card')) return;
      box.insertBefore(card({ hint: hintOf(r), name: r.dataset.cardName, cls: 'art-card--row', w: 28 }), box.firstChild);
    });
  }

  // ---------- dashboard -----------------------------------------------------
  function insights() {
    const track = document.getElementById('insights-carousel'); if (!track) return;
    const slides = track.querySelectorAll('.insight-slide[data-archetype]'); if (!slides.length) return;
    if (!track.classList.contains('art-deal')) track.classList.add('art-deal');
    slides.forEach((s, i) => {
      if (s.dataset.artDone) return; const bg = s.querySelector('.insight-slide-bg'), face = s.querySelector('.insight-face-front'); if (!bg || !face) return;
      s.dataset.artDone = '1'; s.style.setProperty('--i', i);
      bg.dataset.artSheen = '1'; if (!bg.querySelector(':scope > .art-sheen')) bg.appendChild(sheenEl());
      if (!phone()) face.insertBefore(glowEl(), face.firstChild);
      tint(s, null, s.dataset.archetype);
      if (i === 0) setTimeout(() => sweep(bg), 500);
    });
  }

  // ---------- run -----------------------------------------------------------
  let _busy = false, _again = 0;
  function apply() {
    if (_busy) return; _busy = true;
    try { declared(document); deckHead(); coreWall(); shelf(); rowArt(); insights(); } catch (e) { if (window.console) console.warn('art', e); }
    _busy = false;
  }
  function later() { if (!_again) _again = requestAnimationFrame(() => { _again = 0; apply(); }); }
  function start() {
    apply(); listen();
    const main = document.querySelector('main') || document.body;
    new MutationObserver(list => { for (const m of list) { const t = m.target.nodeType === 1 ? m.target : m.target.parentElement; if (t && !(t.closest && t.closest('[data-art-built]'))) return later(); } })
      .observe(main, { childList: true, subtree: true });
  }
  MS.art = { card, fan, tint, typeOf, sweep, apply, artUrl, arts };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
