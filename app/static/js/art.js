/* art.js: card art as a place (direction A). Parts: colour, scene, strip, thumb, glow. Use: art/dir-a.md.
   It reads pictures the page already has (the app's own loader put them there) or asks
   /api/archetype-images once, after the first numbers. It never blocks a tap and moves only transform and opacity. */
(function () {
  'use strict';
  const root = document.documentElement;
  const MetaArt = window.MetaArt = {};
  const rm = matchMedia('(prefers-reduced-motion: reduce)');
  const still = () => rm.matches || root.classList.contains('md-restoring');
  const store = { get(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* private mode */ } } };

  /* ---------- Deck colour ---------- */
  // At once: a hue from the name, so nothing waits. Then the picture's own colour, if the picture lets us read it.
  function hueOf(name) { let h = 0; for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0; return h % 360; }
  function paint(el, h, s) { el.style.setProperty('--deck-h', String(Math.round(h))); el.style.setProperty('--deck-s', Math.round(s) + '%'); }
  // The deck's colour is its energy type. The card site lets no script read a picture (no CORS), so never from pixels.
  // Order of trust: data-art-type on the element (the server should send it), then this short list, then a hue from the name.
  // Hue and saturation of each type: the same hues as the grounds of art.css section A, so a scene, its strips and the page's world agree.
  const TYPES = { grass: [146, 56], fire: [8, 74], water: [206, 78], lightning: [46, 90], psychic: [284, 56], fighting: [18, 70], darkness: [196, 54], metal: [214, 26], dragon: [186, 70], fairy: [330, 68], colorless: [224, 24] };
  const DECKS = [[/dragapult|rayquaza|dragonite|regidrago|raging bolt|garchomp|dialga/i, 'dragon'], [/alakazam|slowking|gardevoir|mew\b|mewtwo|espathra|dusknoir|starmie|chandelure|clefairy|dhelmise/i, 'psychic'], [/zoroark|absol|grimmsnarl|roaring moon|tyranitar|honchkrow/i, 'darkness'], [/ogerpon|crustle|festival|meganium|venusaur|beedrill|dipplin|hydrapple|sceptile/i, 'grass'], [/lucario|hariyama|annihilape|excadrill|gallade|marshadow/i, 'fighting'], [/blaziken|ceruledge|charizard|flareon|typhlosion|magmortar|emboar/i, 'fire'], [/greninja|palkia|kyogre|milotic|kingdra|feraligatr|baxcalibur/i, 'water'], [/pikachu|raichu|miraidon|joltik|electivire|magneton|zeraora/i, 'lightning'], [/gholdengo|archaludon|metagross|scizor|bronzong/i, 'metal'], [/lopunny|kangaskhan|snorlax|pidgeot|toucannon|basic box|dudunsparce|noctowl/i, 'colorless']];
  function typeOf(name) { for (const [re, t] of DECKS) if (re.test(name)) return t; return ''; }
  function colour(el, name, type) {
    type = type || el.getAttribute('data-art-type') || (name ? typeOf(name) : '');
    // data-type picks the ground, glow and tint from the fixed table in art.css; unknown decks stand on the neutral ground.
    el.setAttribute('data-type', TYPES[type] ? type : 'colorless');
    if (TYPES[type]) return paint(el, TYPES[type][0], TYPES[type][1]);
    if (name && !el.style.getPropertyValue('--deck-h')) paint(el, hueOf(name), 38);
  }

  /* ---------- The right file for the place ---------- */
  // The card site keeps four sizes of every card: _XS 136, _SM 274, _LG 460 wide and the plain scan, 736.
  // px = the width the whole card is drawn at, in CSS px. A picture the page already holds is used as it is: that costs nothing.
  // The rule stands in _page_art.html, because the first pictures are asked for before this file is here.
  const artUrl = (url, px) => (window.mdArtUrl ? window.mdArtUrl(url, px) : url);

  // artUrl(url, px) is the one helper for picture sizes; a sized file that is missing falls back to the plain file once.
  MetaArt.artUrl = artUrl;
  MetaArt.sized = function (img, url, px) {
    const u = artUrl(url, px); img.src = u;
    if (u !== url) img.addEventListener('error', function once() { img.removeEventListener('error', once); img.src = url; });
    return img;
  };
  /* ---------- The face stays in the frame ----------
     window.MD_FACES (card_faces.py): where the face is on each card. face(el, url) writes it as custom properties; art.css section K crops by them.
     Every picture that loads passes here once, so a row, tile, slice or scene written anywhere is right without knowing of it. */
  const BOX = '.art, .scene-art, .run-strip, .field-strip';
  function face(el, url) {
    const m = /\/([^/]+)_0*(\d+)_R_/.exec(url || ''), f = m && (window.MD_FACES || {})[m[1] + '_' + m[2].padStart(3, '0')], st = el.style;
    if (el._face === url) return; el._face = url;
    if (f) { st.setProperty('--fx', f[0] / 100); st.setProperty('--fy', f[1] / 100); if (f[2]) st.setProperty('--ft', f[2] / 100); else st.removeProperty('--ft'); }
    else ['--fx', '--fy', '--ft'].forEach(k => st.removeProperty(k));
    el.toggleAttribute('data-face', !!f);
  }
  MetaArt.face = face;
  // A scene draws the card larger than the light file: the light one stands at once, the full scan takes its place when it is there.
  function sharpen(img) {
    const src = img.getAttribute('src') || '', m = /^(.*)_(?:XS|SM|LG)\.png$/.exec(src);
    if (!m || img._sharp || navigator.connection && navigator.connection.saveData) return;
    if (img.getBoundingClientRect().width * Math.min(devicePixelRatio || 1, 1.5) < img.naturalWidth * 1.35) return;
    img._sharp = true;
    const big = new Image(); big.onload = () => { if (img.getAttribute('src') === src) img.src = big.src; }; big.src = m[1] + '.png';
  }
  const passes = img => { if (img.tagName !== 'IMG' || !img.closest(BOX)) return; face(img, img.getAttribute('src')); if (img.parentNode.classList.contains('scene-art')) setTimeout(() => sharpen(img), 600); };
  document.addEventListener('load', e => passes(e.target), true);
  document.querySelectorAll('img').forEach(i => { if (i.complete && i.naturalWidth) passes(i); });

  MetaArt.typeOf = typeOf; MetaArt.colour = colour;

  /* ---------- copy.json: every heading template, written once ---------- */
  // MetaCopy.ready.then(c => c.say('dash.field', { deck: 'Dragapult' }, 'What you will face')). A missing key or file gives the fallback.
  const MetaCopy = window.MetaCopy = { all: {}, say(key, vars, fallback) {
    let t = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), this.all);
    if (t && typeof t === 'object') t = t.text || t.template;
    if (typeof t !== 'string') t = fallback || '';
    return t.replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? vars[k] : ''));
  } };
  MetaCopy.ready = Promise.resolve(MetaCopy);   // headings are written where they are made; nothing to fetch
  MetaCopy.ready.then(c => document.querySelectorAll('[data-copy]').forEach(el => { const t = c.say(el.getAttribute('data-copy'), null, ''); if (t) el.textContent = t; }));

  /* ---------- Where a picture comes from ---------- */
  let names = null;
  function byName(name) {                       // { url } of a deck, from the app's own list; asked once, when the page is quiet
    if (window.mdArt) {   // they came with the page; a family without its own takes its shortest-named version
      const w = ' ' + name.toLowerCase() + ' ', kin = Object.keys(window.mdArt).filter(k => (' ' + k.toLowerCase() + ' ').includes(w)).sort((a, b) => a.length - b.length)[0];
      return Promise.resolve((window.mdArt[name] || window.mdArt[kin] || {}).card_image_url || null);
    }
    if (!names) names = new Promise(done => {
      const ask = () => {
        fetch('/api/archetype-images').then(r => r.ok ? r.json() : {})   // a plain request: no timeout of its own, no error card
          .then(r => done((r && r.data) || r || {})).catch(() => done({}));
      };
      (window.requestIdleCallback || (f => setTimeout(f, 600)))(ask, { timeout: 2500 });
    });
    return names.then(all => { const a = all[name]; return a && a.card_image_url ? a.card_image_url : null; });
  }
  const srcOf = img => { const s = img && (img.currentSrc || img.getAttribute('src') || ''); return s && !/^data:/.test(s) && !img.classList.contains('img-failed') ? s : ''; };
  // source: '#id' or a selector (a picture, or a box with a background picture), a deck name, or nothing (first card picture inside).
  function find(host, source) {
    let el = null;
    if (!source) el = host.querySelector('img[data-card-image], img.arch-thumb, img.ds-art');
    else if (/^[#.\[]/.test(source)) el = document.querySelector(source);
    else return { name: source, wait: byName(source) };
    if (!el) return { wait: Promise.resolve(null) };
    const now = el.tagName === 'IMG' ? srcOf(el) : (/url\(["']?([^"')]+)/.exec(el.style.backgroundImage || '') || [])[1];
    if (now) return { url: now, el };
    return { el, wait: new Promise(done => {
      const mo = new MutationObserver(() => { const s = el.tagName === 'IMG' ? srcOf(el) : (/url\(["']?([^"')]+)/.exec(el.style.backgroundImage || '') || [])[1]; if (s) { mo.disconnect(); done(s); } });
      mo.observe(el, { attributes: true, attributeFilter: ['src', 'style', 'class'] });
    }) };
  }

  /* ---------- Scene ---------- */
  const scenes = new Set();
  function scene(host, opts) {
    if (host._art) return host._art;
    opts = opts || {};
    const source = opts.source != null ? opts.source : host.getAttribute('data-art-scene');
    const name = opts.name || host.getAttribute('data-art-name') || (source && !/^[#.\[]/.test(source) ? source : '');
    const box = document.createElement('span'); box.className = 'art-scene' + (host.hasAttribute('data-art-bleed') ? ' art-scene--bleed' : '') + (host.hasAttribute('data-art-tile') ? ' art-scene--tile' : ''); box.setAttribute('aria-hidden', 'true');
    box.innerHTML = '<i class="art-scene-glow"></i><img class="art-scene-img" alt="" decoding="async"><i class="art-scene-scrim"></i>';
    const img = box.children[1];
    host.classList.add('art-host'); host.insertBefore(box, host.firstChild);
    const st = host._art = { host, box, img, url: '' };
    if (name) colour(box, name);
    host.classList.add('has-scene');                       // the deck's colour stands at once; the picture arrives on it
    const show = url => {
      if (!url || url === st.url || !host.isConnected) return;
      st.url = url;
      if (still()) box.classList.add('is-still');
      face(img, url); img.onload = () => { box.classList.add('is-in'); if (!still()) setTimeout(() => box.classList.add('is-still'), 500); };
      img.onerror = () => { box.classList.remove('is-in'); };   // no picture: the colour and the name remain
      img.src = url;
      if (opts.remember) store.set('mdArt:' + opts.remember, url);
    };
    const early = opts.remember && store.get('mdArt:' + opts.remember);
    if (early) show(early);
    const f = find(host, source);
    if (f.url) show(f.url); else if (f.wait) f.wait.then(show);
    // A source picture that changes (another version of the deck) changes the scene.
    if (f.el && f.el.tagName === 'IMG') f.el.addEventListener('load', () => show(srcOf(f.el)));
    if (host.hasAttribute('data-art-bleed')) { scenes.add(st); edges(); }
    if (!host.hasAttribute('data-art-fixed')) scenes.add(st);
    return st;
  }
  // The bleed reaches the window's edges whatever the page's padding is.
  function edges() {
    const vw = root.clientWidth;
    scenes.forEach(s => { if (!s.host.hasAttribute('data-art-bleed')) return; const r = s.host.getBoundingClientRect(); s.box.style.setProperty('--art-l', Math.max(0, r.left) + 'px'); s.box.style.setProperty('--art-r', Math.max(0, vw - r.right) + 'px'); });
  }
  // A few px with the scroll, and with the pointer where there is one. One frame at most, only for scenes on screen.
  let tick = 0, px = 0, py = 0;
  function drift() {
    tick = 0; if (still()) return;
    const vh = innerHeight;
    scenes.forEach(s => {
      const r = s.host.getBoundingClientRect(); if (r.bottom < 0 || r.top > vh) return;
      const t = Math.max(-1, Math.min(1, (r.top + r.height / 2 - vh / 2) / vh));
      s.img.style.setProperty('--art-py', (t * -10 + py * 4).toFixed(1) + 'px'); s.img.style.setProperty('--art-px', (px * -5).toFixed(1) + 'px');
    });
  }
  const ask = () => { if (!tick) tick = requestAnimationFrame(drift); };
  addEventListener('scroll', ask, { passive: true });
  addEventListener('resize', () => { edges(); ask(); }, { passive: true });
  if (matchMedia('(hover: hover) and (pointer: fine)').matches) addEventListener('pointermove', e => { px = e.clientX / innerWidth - .5; py = e.clientY / innerHeight - .5; ask(); }, { passive: true });

  /* ---------- Strip ---------- */
  function strip(row, source) {
    if (row._strip) return;
    source = source != null ? source : row.getAttribute('data-art-strip');
    const f = find(row, source);
    if (!f.el && !f.name) return;
    row._strip = true;
    const i = document.createElement('i'); i.className = 'art-strip'; i.setAttribute('aria-hidden', 'true');
    row.classList.add('art-row'); row.insertBefore(i, row.firstChild);
    if (f.el && row.contains(f.el)) f.el.classList.add('art-strip-src');
    colour(i, f.name || row.getAttribute('data-art-name') || (row.textContent || '').trim().slice(0, 40));
    const show = url => { if (!url || !i.isConnected) return; if (f.name) url = artUrl(url, 320); i.style.setProperty('--art', 'url("' + url.replace(/"/g, '%22') + '")'); const probe = new Image(); probe.onload = () => i.classList.add('is-in'); probe.src = url; };
    if (f.url) show(f.url); else f.wait.then(u => { if (u) show(u); else if (f.el) f.el.classList.remove('art-strip-src'); });
  }

  /* ---------- Thumb ---------- */
  function thumb(el) {
    if (el._thumb) return; el._thumb = true;
    const source = el.getAttribute('data-art-thumb'); const f = find(el, source);
    el.classList.add('art-thumb'); el.innerHTML = '<i></i>' + (f.name ? '<b></b>' : ''); if (f.name) { el.lastChild.textContent = f.name; colour(el, f.name); }
    const show = url => { if (!url) return; url = artUrl(url, 76); el.style.setProperty('--art', 'url("' + url.replace(/"/g, '%22') + '")'); const probe = new Image(); probe.onload = () => el.classList.add('is-in'); probe.src = url; };
    if (f.url) show(f.url); else f.wait.then(show);
  }

  /* ---------- The world: one scene colour for the whole page (css/world.css) ----------
     The page's deck decides: 4 the deck of a deck page, 3 the lead scene, 2 the first deck in sight, 1 what this address showed last time
     (or the most played deck's, kept by the dashboard). A higher rank may take over, a lower one never does. */
  const lstore = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* closed */ } } };
  let worldRank = 0;
  function world(type, rank, name) {
    if (rank <= worldRank) return;
    let hs = TYPES[type];
    if (!hs || type === 'colorless') { if (rank < 4) return; hs = name && !TYPES[type] ? [hueOf(name), 38] : TYPES.colorless; type = TYPES[type] ? type : 'own'; }
    worldRank = rank; root.style.setProperty('--world-h', hs[0]); root.style.setProperty('--world-s', hs[1] + '%'); root.dataset.world = type;
    if (rank > 1) { lstore.set('mdWorld:' + location.pathname, type); if (rank === 3 && location.pathname === '/') lstore.set('mdWorldTop', type); }
  }
  world(lstore.get('mdWorld:' + location.pathname) || lstore.get('mdWorldTop') || '', 1);
  function findWorld() {
    if (worldRank >= 4) return;
    const main = document.getElementById('main') || document.body;
    const deck = main.querySelector('.ref-scene[data-art-name]');
    if (deck) return world(typeOf(deck.getAttribute('data-art-name')), 4, deck.getAttribute('data-art-name'));
    const lead = worldRank < 3 && main.querySelector('.scene[data-type]:not([data-type="colorless"])');
    if (lead) return world(lead.getAttribute('data-type'), 3);
    const any = worldRank < 2 && main.querySelector('[data-type]:not([data-type="colorless"])');
    if (any) world(any.getAttribute('data-type'), 2);
  }

  /* ---------- The bar that stays: the deck in hand once its picture has scrolled away ---------- */
  function stick() {
    const hero = document.querySelector('.ref-scene[data-art-name]'), copy = document.getElementById('da-copy');
    if (!hero || !copy || hero._stick || !window.IntersectionObserver) return; hero._stick = true;
    const name = hero.getAttribute('data-art-name'), num = document.getElementById('ref-num'), lab = document.getElementById('ref-num-lab'), pic = document.getElementById('dvh-card-img');
    const bar = document.createElement('div'); bar.className = 'world-stick'; bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', name + ', in hand'); bar.setAttribute('data-object', 'deck:' + name);
    bar.innerHTML = '<span class="art" aria-hidden="true"><img alt="" decoding="async"></span><span class="world-stick-name"></span><span class="world-stick-num"><b></b> <span></span></span><button type="button" class="btn btn-primary btn-lg" data-does="copy"><span data-text>Copy best list</span></button>';
    const img = bar.querySelector('img'), nameEl = bar.children[1], numEl = bar.querySelector('b'), labEl = numEl.nextElementSibling, btn = bar.lastChild;
    colour(bar.firstChild, name); nameEl.textContent = name;
    const fill = () => {
      const u = srcOf(pic); if (u && img.getAttribute('src') !== u) { img.src = u; img.classList.add('is-in'); }
      numEl.textContent = num ? num.textContent : ''; labEl.textContent = lab ? lab.textContent : '';
      btn.disabled = copy.disabled; const t = copy.querySelector('[data-text]'); if (t) btn.firstChild.textContent = t.textContent;
    };
    btn.addEventListener('click', () => { copy.click(); setTimeout(fill, 60); setTimeout(fill, 2200); });
    document.body.appendChild(bar);
    // the page's own bars above it: the top bar tells its height itself (it hides and comes back); the scope bar counts where it stays
    const under = () => { const f = document.getElementById('filters-bar'); bar.style.setProperty('--under', (f && /sticky|fixed/.test(getComputedStyle(f).position) ? f.offsetHeight : 0) + 'px'); };
    addEventListener('resize', under, { passive: true });
    const set = on => { if (on) { fill(); under(); } bar.classList.toggle('is-stuck', on); bar.toggleAttribute('inert', !on); };
    set(false);
    // gone above the bars and still part of the page (a sub view hides the head: then the slim scene of the view leads)
    new IntersectionObserver(es => { const e = es[es.length - 1]; set(!e.isIntersecting && e.boundingClientRect.bottom < 140 && hero.getClientRects().length > 0); }, { rootMargin: '-124px 0px 0px 0px' }).observe(hero);
  }

  /* ---------- Glow: once on arriving ---------- */
  function arrive(el) { if (still()) return; el.classList.add('is-arriving'); setTimeout(() => el.classList.remove('is-arriving'), 900); }

  /* ---------- Markup the app prints by script: which part goes where ---------- */
  // A page that writes its own HTML uses the attributes. These rows come out of main.js, which this file leaves alone.
  const WIRED = [
    ['.cv-row', el => strip(el, '')],
    ['.bar-row', el => strip(el, '')],
    ['.mx-rowlink', el => strip(el, '')],
    ['a.ds-tile.pick', el => strip(el, '')],
    ['.signal-row', el => { const n = el.querySelector('.signal-name-text'); if (n) strip(el, n.textContent.trim()); }],
    ['.best-round', el => { const n = el.querySelector('.best-opplink, .best-opp'); if (n && n.textContent.trim()) strip(el, n.textContent.trim()); }],
    ['.insight-slide[data-archetype]', el => {
      if (el._art) return; el._art = true; el.classList.add('art-host', 'has-art'); colour(el, el.getAttribute('data-archetype'));
    }],
    ['.deck-nav-card', el => { const lab = el.querySelector('.dnc-name'), im = el.querySelector('.dnc-thumb'); if (!lab || !lab.textContent.trim() || !im || !srcOf(im)) return; el.setAttribute('data-art-fixed', ''); scene(el, { source: '#' + im.id, name: lab.textContent.trim() }); store.set('mdArt:' + lab.textContent.trim(), srcOf(im)); }],
  ];
  function scan(node) {
    node = node && node.querySelectorAll ? node : document;
    node.querySelectorAll('[data-art-scene]').forEach(el => scene(el, { remember: el.getAttribute('data-art-remember') || '' }));
    node.querySelectorAll('[data-art-strip]').forEach(el => strip(el));
    node.querySelectorAll('[data-art-thumb]').forEach(thumb);
    node.querySelectorAll('[data-art-colour]').forEach(el => colour(el, el.getAttribute('data-art-colour')));
    for (const [sel, fn] of WIRED) node.querySelectorAll(sel).forEach(fn);
    findWorld(); stick();
  }

  /* ---------- The next room ---------- */
  // Which way we walk: told to the page we leave and to the one we enter (base.html reads it before the first frame).
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('#deck-prev-btn, #deck-next-btn'); if (!b) return;
    const dir = b.id === 'deck-prev-btn' ? 'prev' : 'next'; root.dataset.artDir = dir; store.set('mdArtDir', dir);
  }, true);
  addEventListener('pageshow', e => { if (e.persisted) delete root.dataset.artDir; });

  let queued = 0;
  const later = () => { if (!queued) queued = requestAnimationFrame(() => { queued = 0; scan(document); }); };
  function start() {
    scan(document);
    new MutationObserver(later).observe(document.getElementById('main') || document.body, { childList: true, subtree: true });
    document.addEventListener('load', e => { const t = e.target; if (t && t.tagName === 'IMG' && (t.id === 'deck-prev-thumb' || t.id === 'deck-next-thumb')) later(); }, true);
    ask();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  Object.assign(MetaArt, { world, scan, scene, strip, thumb, colour, arrive, artUrl, typeOf });
})();
