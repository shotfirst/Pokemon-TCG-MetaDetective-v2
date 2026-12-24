/* MetaScope charts — Plotly + matchup matrix builder */
(function () {
  'use strict';

  const PALETTE = {
    primary: '#3B82F6',
    secondary: '#F97316',
    success: '#22C55E',
    warning: '#EAB308',
    danger: '#EF4444',
    text: '#111827',
    muted: '#6B7280',
    border: '#E5E7EB',
  };

  const PLOTLY_CONFIG = {
    displaylogo: false,
    responsive: true,
    scrollZoom: false,
    modeBarButtonsToRemove: [
      'zoom2d','pan2d','select2d','lasso2d','zoomIn2d','zoomOut2d','autoScale2d','resetScale2d',
      'hoverClosestCartesian','hoverCompareCartesian','toggleSpikelines',
    ],
  };

  // ---------- The map: share against win rate ----------
  // One drawing for the dashboard module, the full view and the fold on Decks. Plain HTML over one SVG, no chart library.
  // Left to right: share of players on a scale that doubles. Bottom to top: the rate against this field where a deck has
  // it (as its tile and its page say), else its plain win rate. The question it answers: "Which decks that many people
  // play also win more than half?" Those decks are lit: full colour, named, their rate written at the mark.
  // The law of places: the centre of every picture stands at its own share and rate. To clear another mark it may step
  // aside by at most MAP_NUDGE px, and then a hairline with a dot shows the true place, on top of everything.
  // Lit decks are placed first and largest (44 to 72 wide by share); a quiet one shrinks, down to 28, or becomes a dot.
  const _scatter = {};          // divId -> {stats, opts, width}
  const MAP_NUDGE = 28;
  const _CONSIST = ['#93C5FD', '#3B82F6', '#1E3A8A'];
  const _consistColor = v => (v == null ? '#9CA3AF' : v > 70 ? _CONSIST[2] : v >= 45 ? _CONSIST[1] : _CONSIST[0]);
  const _measure = (() => {
    const g = document.createElement('canvas').getContext('2d');
    return (t, bold) => { g.font = (bold ? '600' : '400') + ' 14px Inter, system-ui, sans-serif'; return g.measureText(t).width; };
  })();
  const _touch = window.matchMedia('(hover: none)');
  const _named = s => !/^(unknown|other|n\/a)$/i.test(String(s.archetype || '').trim());

  // One measure on the map, at the marks, for the lit choice and the heading: the rate against this field where the
  // server has it for 60% or more of the field (the tiles and the deck page say the same number), else the plain win rate.
  const mapFielded = s => s.field_rate != null && (s.field_coverage == null || s.field_coverage >= 60);
  const mapRate = s => (mapFielded(s) ? Number(s.field_rate) : Number(s.win_rate));
  // The decks the map lights and its heading counts: popular (over 2% of players) and their likely range stands above 50%.
  function mapLit(stats) {
    const ui = window.MetaScope && MetaScope.ui;
    return (stats || []).filter(s => _named(s) && s.usage_share > 2 && ui && (ui.interval(mapRate(s), s.games || 0) || {}).lo > 50);
  }
  function mapTitle(stats) {
    const n = mapLit(stats).length;
    return n > 1 ? n + ' popular decks win more than half' : n === 1 ? '1 popular deck wins more than half' : 'No popular deck clearly wins more';
  }

  function scatter(divId, stats, opts) {
    opts = opts || {};
    const host = document.getElementById(divId);
    if (!host) return;
    _scatter[divId] = { stats, opts, width: host.clientWidth, height: host.clientHeight };
    const row3 = host.closest('.dash-row-3');
    const clear = msg => { host.classList.add('is-empty'); host.classList.remove('map'); host.style.height = ''; if (row3) row3.style.removeProperty('--map-h'); host._map = null; host.innerHTML = '<div class="muted chart-empty">' + msg + '</div>'; };
    const known = (stats || []).filter(_named);
    const fullscreen = !!opts.fullscreen, module = !!opts.art && !fullscreen;
    const name = s => s.display_name || s.archetype;
    const all = known.filter(s => (s.games || 0) >= 10);
    const rows = (opts.showAll ? all : all.filter(s => (s.games || 0) >= 100))
      .slice().sort((a, b) => b.usage_share - a.usage_share);
    if (opts.onRender) opts.onRender({ all: all.length, shown: rows.length, rows });
    if (!known.length) return clear('No deck data yet.');
    if (!rows.length) return clear('Not enough match data yet.');
    if (!host.clientWidth) return;   // hidden; drawn when it shows

    const q = (opts.highlight || '').toLowerCase();
    const isMatch = s => !!q && (name(s) + ' ' + s.archetype).toLowerCase().includes(q);
    const isMine = s => s.archetype === opts.pinned;
    const maxShare = rows[0].usage_share || 1, minShare = Math.max(0.01, rows[rows.length - 1].usage_share || 0.01);
    const W = host.clientWidth, narrow = W < 560;
    // The box of the dashboard module has its height from the page; the full view and a narrow screen set their own. Any of them grows when the decks need the room.
    host.style.height = ''; if (row3) row3.style.removeProperty('--map-h');
    const own = fullscreen || narrow || host.clientHeight < 300;
    const H0 = own ? (narrow ? 540 : fullscreen ? 560 : 440) : host.clientHeight;
    // Words grow with the reader's text size (130% and more): every measure of words follows it.
    const fz = (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16, tw = (t, bold) => _measure(t, bold) * fz;
    const m = { l: 4, r: 4, t: 28 * fz, b: 50 * fz };
    const pw = W - m.l - m.r;

    const wordOf = new Map((opts.picks || []).map(p => [p.archetype, p.word]));
    const lit = q ? [] : mapLit(rows);
    // Room for true places: the dashboard module starts at 1% of players, and so does every map on a narrow screen,
    // unless somebody looks for a deck or asks for all of them. The smaller decks are counted in words.
    const from1 = module || (narrow && !q && !opts.showAll);
    const drawn = from1 ? rows.filter(s => s.usage_share >= 0.995) : rows;
    const k0 = s => Math.sqrt((s.usage_share || 0) / maxShare);
    // The scale ends so far right of the most played deck that its picture stands whole at its true place.
    const lo = from1 ? Math.log10(0.9) : Math.log10(Math.min(0.1, minShare) * 0.85);
    const hi = lo + (Math.log10(maxShare) - lo) * pw / (pw - 42);
    const xOf = v => m.l + (Math.log10(Math.max(0.01, v)) - lo) / (hi - lo) * pw;
    // Who stands how. 3: lit, named, its rate at the mark. 2: named but quiet (a highlighted deck). 1: a quiet picture. 0: a dot.
    const tier = s => (isMine(s) || isMatch(s) || lit.includes(s)) ? 3 : (!q && wordOf.has(s.archetype)) ? 2 : s.usage_share > 2 ? 1 : 0;
    // The height runs over every picture's rate, 42 to 58 at least (38 to 62 in the full view); a dot outside stands on the edge as an arrow.
    const pics = drawn.filter(s => tier(s) > 0).map(mapRate);
    const wide = fullscreen && !narrow;
    const yLo = Math.min(wide ? 38 : 42, Math.floor(Math.min(...pics, 99) - 0.5)), yHi = Math.max(wide ? 62 : 58, Math.ceil(Math.max(...pics, 0) + 0.5));
    const clampY = v => Math.max(yLo, Math.min(yHi, v));
    const areaW = (narrow ? 84 : 150) * fz, areaH = (narrow ? 22 : 42) * fz, band = areaH + 10;
    const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const what = s => (mapFielded(s) ? 'wins against this field' : 'of its games won');
    const said = s => name(s) + ': ' + s.usage_share.toFixed(1) + '% of players, ' + mapRate(s).toFixed(1) + '% ' + what(s);
    const halfSays = narrow ? '50%: wins half' : '50%: wins half its games', halfW = tw(halfSays);
    const offs = [[0, 0]];
    [10, 19, MAP_NUDGE].forEach(r => { for (let a = 0; a < 8; a++) offs.push([Math.round(Math.cos(a * Math.PI / 4) * r), Math.round(Math.sin(a * Math.PI / 4) * r)]); });
    const hit = (a, b, g) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 + g && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + g;

    // One try at a height: every picture at its true place or within the nudge, or the answer that the lit ones do not fit.
    const build = H => {
      const ph = H - m.t - m.b;
      const yOf = v => m.t + band + (yHi - v) / (yHi - yLo) * (ph - 2 * band);
      const at = s => ({ ax: xOf(s.usage_share), ay: yOf(clampY(mapRate(s))) });
      const mk = (s, t, w) => Object.assign({ s, t, w, h: Math.round(w * 0.75) }, at(s));
      const dots = drawn.filter(s => tier(s) === 0).map(s => Object.assign({ s, d: Math.round(8 + k0(s) * 14) }, at(s)));
      const dotBox = d => ({ x: d.ax, y: d.ay, w: d.d + 2, h: d.d + 2 });
      const walls = [
        { x: m.l + areaW / 2, y: m.t + areaH / 2, w: areaW, h: areaH }, { x: W - m.r - areaW / 2, y: m.t + areaH / 2, w: areaW, h: areaH },
        { x: m.l + areaW / 2, y: m.t + ph - areaH / 2, w: areaW, h: areaH }, { x: W - m.r - areaW / 2, y: m.t + ph - areaH / 2, w: areaW, h: areaH },
        { x: m.l + 2 + halfW / 2, y: yOf(50), w: halfW + 6, h: 20 * fz },
      ];
      const inside = k => k.x - k.w / 2 >= m.l && k.x + k.w / 2 <= W - m.r && k.y - k.h / 2 >= m.t && k.y + k.h / 2 <= m.t + ph;
      const placed = [];
      // The true places of the quiet decks: a picture keeps off them while it can, so no dot ends up on a picture.
      const spots0 = drawn.filter(s => tier(s) === 1 || tier(s) === 2).map(s => Object.assign({ s, w: 12, h: 12, seated: false }, at(s))).map(a => Object.assign(a, { x: a.ax, y: a.ay }));
      const clearOf = (k, g, words, soft) => inside(k) && !placed.some(p => hit(k, p, g)) && !dots.some(d => hit(k, dotBox(d), 1)) && !(words && walls.some(f => hit(k, f, 0))) &&
        !(soft && spots0.some(a => a.s !== k.s && !a.seated && hit(k, a, 0)));   // a lit deck may stand on words of the map: they give way
      // The lit ones together, largest first: the first set of places, nearest first, in which none covers another. Sizes step down to 44 if they must.
      const top = drawn.filter(s => tier(s) === 3);
      let ok = !top.length, budget = 0;
      const seat = (list, i, soft) => {
        if (i === list.length) return true;
        const k = list[i];
        for (const [dx, dy] of offs) {
          if (++budget > 40000) return false;
          k.x = k.ax + dx; k.y = k.ay + dy;
          if (!clearOf(k, 5, false, soft)) continue;
          placed.push(k);
          if (seat(list, i + 1, soft)) return true;
          placed.pop();
        }
        return false;
      };
      let marks = [];
      for (const [f, soft] of [[1, true], [0.6, true], [1, false], [0.6, false], [0.3, true], [0, true], [0.3, false], [0, false]]) {
        if (ok) break;
        placed.length = 0; budget = 0;
        marks = top.map(s => mk(s, 3, Math.round(44 + k0(s) * 28 * f)));
        ok = seat(marks, 0, soft);
      }
      if (!ok) { marks.forEach(k => { k.x = k.ax; k.y = k.ay; }); placed.length = 0; marks.forEach(k => placed.push(k)); }
      // The quiet ones after them, by share: its size by share, then smaller, then 28; none of them fits: a dot.
      drawn.filter(s => tier(s) === 1 || tier(s) === 2).forEach(s => {
        const t = tier(s), by = Math.round(36 + k0(s) * 20), own = spots0.find(a => a.s === s);
        for (const soft of [true, false]) for (const w of [by, 32, 28]) {
          const k = mk(s, t, w);
          for (const [dx, dy] of offs) {
            k.x = k.ax + dx; k.y = k.ay + dy;
            if (clearOf(k, 5, true, soft)) { placed.push(k); marks.push(k); own.seated = true; return; }
          }
        }
        own.seated = true;
        dots.push(Object.assign({ s, d: Math.round(8 + k0(s) * 14), was: true }, at(s)));
      });
      // Name and rate of the decks that matter: beside the picture, in the first free place round it.
      const says = [];
      marks.filter(k => k.t > 1).forEach(k => {
        const nm = name(k.s), rt = mapRate(k.s).toFixed(1) + '%';
        const w2 = Math.ceil(Math.max(tw(nm, true), tw(rt, true))) + 4, w1 = Math.ceil(tw(nm, true) + tw(rt, true)) + 10;
        const spots = [];
        // Round the picture, nearest first: under, over, right, left, then the same a step up or down, then further out (from 22 px a hairline joins them).
        [0, 10, 22, 36, 50].forEach(e => [2, 1].forEach(n => {
          const w = n === 2 ? w2 : w1, hh = (n === 2 ? 20 : 10) * fz, sx = k.w / 2 + 6 + e + w / 2, sy = k.h / 2 + 4 + e + hh;
          spots.push(['below', n, 0, sy, e], ['above', n, 0, -sy, e], ['right', n, sx, 0, e], ['left', n, -sx, 0, e],
            ['right', n, sx, k.h / 2, e], ['left', n, -sx, k.h / 2, e], ['right', n, sx, -k.h / 2, e], ['left', n, -sx, -k.h / 2, e],
            ['below', n, k.w / 2, sy, e], ['below', n, -k.w / 2, sy, e], ['above', n, k.w / 2, -sy, e], ['above', n, -k.w / 2, -sy, e]);
        }));
        for (const [side, lines, dx, dy, far] of spots) {
          const b = { x: k.x + dx, y: k.y + dy, w: lines === 2 ? w2 : w1, h: (lines === 2 ? 40 : 20) * fz };
          if (b.x - b.w / 2 < 0 || b.x + b.w / 2 > W || b.y - b.h / 2 < m.t || b.y + b.h / 2 > m.t + ph) continue;
          if (marks.some(p => hit(b, p, 2)) || dots.some(d => hit(b, dotBox(d), 1)) || says.some(p => hit(b, p, 3)) || walls.some(f => hit(b, f, 0))) continue;
          // the true place of a nudged deck stays free of words too
          if (marks.some(p => (p.x !== p.ax || p.y !== p.ay) && hit(b, { x: p.ax, y: p.ay, w: 8, h: 8 }, 0))) continue;
          k.say = Object.assign(b, { side, lines, nm, rt, far: far >= 22 }); says.push(b);
          break;
        }
      });
      // What is still missing at this height: lit decks that do not fit or have no room for their name weigh most, a picture that became a dot less.
      const lack = (ok ? 0 : 100) + marks.filter(k => k.t === 3 && !k.say).length * 10 + dots.filter(d => d.was).length;
      return { ok, lack, H, ph, yOf, marks, dots, walls };
    };
    // Height as needed: the first height at which nothing is missing, else the one with the least missing.
    let L = null;
    for (const more of [0, 60, 120, 180]) { const t = build(H0 + more); if (!L || t.lack < L.lack) L = t; if (!L.lack) break; }
    const H = L.H, ph = L.ph, yOf = L.yOf, marks = L.marks, dots = L.dots;
    host.style.height = own || H !== H0 ? H + 'px' : '';
    if (row3 && H !== H0) row3.style.setProperty('--map-h', H + 'px');   // the decks beside the map keep its height
    _scatter[divId].height = H;

    // ---- the drawing
    const ticksX = [0.1, 0.5, 1, 2, 5, 10, 25, 50].filter(t => Math.log10(t) >= lo + 0.02 && Math.log10(t) <= hi - 0.04);
    const ticksY = []; for (let v = Math.ceil(yLo / 5) * 5; v <= yHi; v += 5) ticksY.push(v);
    const ln = (x1, y1, x2, y2, cls) => '<line class="' + cls + '" x1="' + x1.toFixed(1) + '" y1="' + y1.toFixed(1) + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) + '"/>';
    const grid = ticksX.map(t => ln(xOf(t), m.t, xOf(t), m.t + ph, t === 2 ? 'map-split' : 'map-rule')).join('') +
      ticksY.map(v => ln(v === 50 ? m.l + halfW + 10 : m.l, yOf(v), W - m.r, yOf(v), v === 50 ? 'map-half' : 'map-rule')).join('');
    // The true place of a deck that stepped aside: a hairline and a dot, over the pictures, so it always shows.
    const joins = marks.filter(k => k.say && k.say.far).map(k => ln(k.x, k.y, k.say.x, k.say.y, 'map-join')).join('');
    const moved = marks.filter(k => k.x !== k.ax || k.y !== k.ay);
    const trues = moved.map(k => ln(k.ax, k.ay, k.x, k.y, 'map-lead') + '<circle class="map-true" cx="' + k.ax.toFixed(1) + '" cy="' + k.ay.toFixed(1) + '" r="3.5"/>').join('');
    const areas = [['tl', 'Sleeper', 'few play it, it wins'], ['tr', 'Sweet Spot', 'many play it, it wins'], ['bl', 'Fringe', 'few play it, it loses'], ['br', 'Overplayed', 'many play it, it loses']];
    const pos = (x, y) => 'left:' + x.toFixed(1) + 'px;top:' + y.toFixed(1) + 'px';
    const covered = f => marks.some(k => hit(k, f, 0) || (k.say && hit(k.say, f, 0))) || dots.some(d => hit({ x: d.ax, y: d.ay, w: d.d, h: d.d }, f, 0));
    const rest = all.length - drawn.length;
    const html = '<svg class="map-grid" width="' + W + '" height="' + H + '" aria-hidden="true">' + grid + joins + '</svg>' +
      '<span class="map-end map-end--y t-label" aria-hidden="true">\u2191 wins more</span><span class="map-end map-end--x t-label" aria-hidden="true" style="top:' + (H - 22 * fz) + 'px">played more \u2192</span>' +
      (from1 && rest > 0 ? '<span class="map-more t-label" style="top:' + (H - 22 * fz) + 'px">' + rest + (narrow ? ' smaller' + (module ? ': full chart' : fullscreen ? ': Show all' : ' in the list') : (rest === 1 ? ' smaller deck is' : ' smaller decks are') + ' in the full chart') + '</span>' : '') +
      areas.filter((a, i) => !covered(L.walls[i])).map(a => '<span class="map-area map-area--' + a[0] + ' t-label" aria-hidden="true" style="top:' + (a[0][0] === 't' ? m.t + 2 : m.t + ph - areaH - 2) + 'px"><b>' + a[1] + '</b>' + (narrow ? '' : '<span>' + a[2] + '</span>') + '</span>').join('') +
      ticksX.map(t => '<span class="map-tick map-tick--x t-label" aria-hidden="true" style="' + pos(xOf(t), m.t + ph + 6) + '">' + t + '%</span>').join('') +
      ticksY.filter(v => v === 50 ? !covered(L.walls[4]) : !covered({ x: m.l + 22 * fz, y: yOf(v) - 11 * fz, w: 44 * fz, h: 20 * fz })).map(v => '<span class="map-tick map-tick--y t-label' + (v === 50 ? ' map-tick--half' : '') + '" aria-hidden="true" style="' + pos(m.l + 2, yOf(v) - (v === 50 ? 10 : 21) * fz) + '">' + (v === 50 ? halfSays : v + '%') + '</span>').join('') +
      marks.map((k, i) => {
        const cls = k.t === 3 ? ' is-lit' + (isMine(k.s) || isMatch(k.s) ? ' is-mine' : '') : k.t === 2 ? ' is-named' : ' is-quiet';
        const y = k.say;
        return '<a class="map-mark lit' + cls + '" data-m="' + i + '" href="/decks/' + encodeURIComponent(k.s.archetype) + '" data-vt="deck" data-does="go" data-art-colour="' + esc(k.s.archetype) + '" aria-label="' + esc(said(k.s)) + '" style="' + pos(k.x - k.w / 2, k.y - k.h / 2) + ';width:' + k.w + 'px;height:' + k.h + 'px' +
          (opts.colorBy ? ';--ring:' + _consistColor(k.s.consistency_score) : '') + '">' +
          '<span class="art">' + (k.s.card_image_url ? '<img alt="" loading="lazy">' : '<span class="art-name">' + esc(name(k.s)) + '</span>') + '</span>' +
          (y ? '<span class="map-says map-says--' + y.side + (y.lines === 1 ? ' map-says--line' : '') + ' t-label" style="' + pos(y.x - y.w / 2 - (k.x - k.w / 2), y.y - y.h / 2 - (k.y - k.h / 2)) + ';width:' + y.w + 'px;height:' + y.h + 'px"><span class="map-mark-name">' + esc(y.nm) + '</span><span class="map-mark-num ' + (k.t === 3 ? (mapRate(k.s) >= 50 ? 't-win' : 't-lose') : '') + '">' + y.rt + '</span></span>' : '') + '</a>';
      }).join('') +
      dots.map((d, i) => { const r = mapRate(d.s); return '<a class="map-dot' + (r > yHi ? ' is-up' : r < yLo ? ' is-down' : '') + '" data-i="' + i + '" data-does="go" href="/decks/' + encodeURIComponent(d.s.archetype) + '" aria-label="' + esc(said(d.s)) + '" style="' + pos(d.ax, d.ay) + ';--d:' + d.d + 'px' +
        (opts.colorBy ? ';--dot:' + _consistColor(d.s.consistency_score) : '') + (q ? ';opacity:.4' : '') + '"></a>'; }).join('') +
      '<svg class="map-trues" width="' + W + '" height="' + H + '" aria-hidden="true">' + trues + '</svg><div class="map-tip" hidden></div>';
    host.classList.remove('is-empty'); host.classList.add('map');
    host.setAttribute('role', 'group');
    host.innerHTML = html;
    // For the checks and for whoever asks: every picture with its true and its drawn place.
    host._map = { fits: L.ok, height: H, marks: marks.map(k => ({ deck: name(k.s), share: k.s.usage_share, rate: mapRate(k.s), fielded: mapFielded(k.s), kind: k.t === 3 ? 'lit' : k.t === 2 ? 'named' : 'quiet', width: k.w,
      trueX: Math.round(k.ax), trueY: Math.round(k.ay), x: Math.round(k.x), y: Math.round(k.y), nudge: Math.round(Math.hypot(k.x - k.ax, k.y - k.ay)), says: k.say ? k.say.side : (k.t > 1 ? 'none' : '') })),
      dots: dots.length, wasPicture: dots.filter(d => d.was).map(d => name(d.s)) };
    host.querySelectorAll('.map-mark').forEach((el, i) => {
      const img = el.querySelector('img'), url = marks[i].s.card_image_url;
      if (!img || !url) return;
      img.onload = () => img.classList.add('is-in');
      if (window.MetaArt && MetaArt.sized) MetaArt.sized(img, url, 274); else img.src = url;
      if (img.complete && img.naturalWidth) img.classList.add('is-in');
    });

    // A dot or a picture answers with its name and numbers: hover and focus show them, a finger's first tap on a dot shows them with the way on.
    const tip = host.querySelector('.map-tip');
    let tipFor = null;
    const show = (el, s, held) => {
      tipFor = held ? el : null;
      tip.innerHTML = '<b class="t-strong">' + esc(name(s)) + '</b><span class="t-label">' + s.usage_share.toFixed(1) + '% of players</span><span class="t-label">' + mapRate(s).toFixed(1) + '% ' + what(s) + '</span>' +
        (held ? '<a class="btn btn-secondary btn-md" data-does="go" href="/decks/' + encodeURIComponent(s.archetype) + '">Open ' + esc(name(s)) + '</a>' : '');
      tip.classList.toggle('is-held', !!held);
      tip.hidden = false;
      const r = el.getBoundingClientRect(), h = host.getBoundingClientRect(), tw = tip.offsetWidth, th = tip.offsetHeight;
      let y = r.top - h.top - th - 8;
      if (y < 0) y = r.bottom - h.top + 8;
      tip.style.left = Math.max(0, Math.min(W - tw, r.left - h.left + r.width / 2 - tw / 2)) + 'px'; tip.style.top = y + 'px';
    };
    const hide = () => { tip.hidden = true; tipFor = null; };
    const deckOf = el => (el.dataset.i != null ? dots[+el.dataset.i].s : marks[+el.dataset.m].s);
    const asks = e => e.target.closest && e.target.closest('.map-dot, .map-mark');
    host.onmouseover = host.onfocusin = e => { const el = asks(e); if (el && tipFor !== el) show(el, deckOf(el), false); };
    host.onmouseout = host.onfocusout = e => { if (asks(e) && !tipFor) hide(); };
    host.onclick = e => {
      const dot = e.target.closest && e.target.closest('.map-dot');
      if (!dot) { if (!(e.target.closest && e.target.closest('.map-tip'))) hide(); return; }
      const s = deckOf(dot);
      if (opts.onPick) { e.preventDefault(); show(dot, s, false); tipFor = dot; opts.onPick(s.archetype); return; }
      if (_touch.matches && tipFor !== dot) { e.preventDefault(); show(dot, s, true); }
    };
  }

  // Label positions depend on the width, so redraw when it changes.
  let _scatterResize;
  window.addEventListener('resize', () => {
    clearTimeout(_scatterResize);
    _scatterResize = setTimeout(() => {
      Object.keys(_scatter).forEach(id => {
        const el = document.getElementById(id), r = _scatter[id];
        if (el && r && el.clientWidth && (el.clientWidth !== r.width || (!r.opts.fullscreen && Math.abs(el.clientHeight - r.height) > 8))) scatter(id, r.stats, r.opts);
      });
    }, 160);
  }, { passive: true });

  // ---------- Head-to-head matrix (dashboard) ----------
  // One button per pair. Fill comes from MetaScope.ui.step, so blue, orange and
  // grey mean the same thing here as on every other page.
  let _mxTip = null;
  let _mxBound = false;
  // Under MX_RATE games a cell shows only its count; under MX_BAND it shows a
  // grey rate with no band colour.
  const MX_RATE = 10, MX_BAND = 20;
  // From this width the grid is the field board: the field list and the matrix
  // in one table. Under it the grid is the matrix alone.
  const MX_WIDE = window.matchMedia('(min-width: 641px)');   // the board from tablet width; under it the phone has its list
  let _mxRow = null;       // deck whose line is open under its row, kept across repaints
  let _mxData = null, _mxId = '';

  function mxEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function mxHideTip() { if (_mxTip) _mxTip.hidden = true; }

  function mxShowTip(cell, info) {
    if (!_mxTip) {
      _mxTip = mxEl('div', 'mx-tip');
      _mxTip.setAttribute('aria-hidden', 'true'); // the cell's label says the same
      document.body.appendChild(_mxTip);
    }
    const ui = MetaScope.ui;
    _mxTip.textContent = '';
    _mxTip.appendChild(mxEl('div', 'mx-tip-title', info.a + ' vs ' + info.b));
    if (info.rate == null || info.games < MX_RATE) {
      _mxTip.appendChild(mxEl('div', 'mx-tip-line', ui.num(info.games) + ' games. A rate needs ' + MX_RATE + '.'));
    } else {
      _mxTip.appendChild(mxEl('div', 'mx-tip-rate mx-tip-rate--' + ui.bucket(info.rate), info.rate.toFixed(1) + '% win rate'));
      _mxTip.appendChild(mxEl('div', 'mx-tip-line', ui.num(info.wins) + 'W ' + ui.num(info.losses) + 'L ' +
        ui.num(info.ties) + 'T, ' + ui.num(info.games) + ' games'));
      const iv = ui.interval(info.rate, info.games);
      if (iv) _mxTip.appendChild(mxEl('div', 'mx-tip-quiet', 'Likely between ' + iv.lo.toFixed(0) + '% and ' + iv.hi.toFixed(0) + '%' +
        (info.games < ui.THIN_GAMES ? '. Few games.' : '')));
    }
    _mxTip.hidden = false;
    const r = cell.getBoundingClientRect(), t = _mxTip.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    let x = r.left + r.width / 2 - t.width / 2;
    let y = r.top - t.height - 8;
    if (y < 8) y = r.bottom + 8;
    x = Math.max(8, Math.min(vw - t.width - 8, x));
    _mxTip.style.left = x + 'px';
    _mxTip.style.top = y + 'px';
  }

  function matrixThumb(a, cls) {
    let el;
    if (a.card_image_url) {
      el = mxEl('img', 'arch-thumb ' + cls);
      el.alt = '';
      el.width = 245; el.height = 342;   // the card's shape; the CSS sizes it
      el.loading = 'lazy';
      el.onload = () => el.classList.add('loaded');
      el.onerror = () => el.classList.add('loaded');
      if (window.MetaArt && MetaArt.sized) MetaArt.sized(el, a.card_image_url, 60); else el.src = a.card_image_url;
      if (el.complete && el.naturalWidth) el.classList.add('loaded');
    } else {
      el = mxEl('div', 'arch-thumb arch-thumb-ph ' + cls);
    }
    return el;
  }

  // The board's picture: the kit's art part (art.css), the card file in an <img>.
  function mxArt(a, cls, px) {
    const box = mxEl('span', 'art ' + cls);
    box.dataset.artColour = a.name;
    if (a.card_image_url) {
      const img = mxEl('img');
      img.alt = ''; img.loading = 'lazy';
      img.onload = () => img.classList.add('is-in');
      if (window.MetaArt && MetaArt.sized) MetaArt.sized(img, a.card_image_url, px); else img.src = a.card_image_url;
      if (img.complete && img.naturalWidth) img.classList.add('is-in');
      box.appendChild(img);
    } else box.appendChild(mxEl('span', 'art-name', a.display_name || a.name));
    return box;
  }

  function matrixCatBadge(category) {
    if (!category) return null;
    const known = { trainer: 'trainer', energy: 'energy', item: 'item' };
    return mxEl('span', 'arch-cat-badge badge-cat-' + (known[category.toLowerCase()] || 'other'), category);
  }

  const mxNames = list => (list.length < 2 ? list.join('') : list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1]);

  // The pinned deck as the board names it: the family, when a version is pinned.
  const mxPinned = () => {
    const my = MetaScope.ui.myDeck, st = (MetaScope.dashboard && MetaScope.dashboard.state) || {};
    return my.nameIn(st.stats) || (my.get() || {}).archetype;
  };

  // One sentence over the board: the pinned deck, else the most played one, and
  // the opponents that cost it the most. The server picks and orders them
  // (matchup_calls), the same way as for the deck page's own headline.
  function mxHeadline(arches) {
    const ui = MetaScope.ui;
    const a = arches.find(x => x.name === mxPinned()) || arches[0];
    if (!a || a.opp_share == null || !a.calls) return '';
    if (MX_WIDE.matches && _mxData) {
      // The board's heading: how many of the others this deck clearly beats.
      const names = arches.map(x => x.name), all = (_mxData.archetypes || []).map(x => (x && x.name) || x), i = all.indexOf(a.name);
      const won = names.filter(n => { const c = n !== a.name && i >= 0 && (_mxData.matrix[i] || [])[all.indexOf(n)]; return c && c.win_rate != null && c.games >= MX_BAND && /^w/.test(ui.step(Math.round(c.win_rate))); }).length;
      return (a.display_name || a.name) + ' beats ' + won + ' of the ' + (names.length - 1) + ' most played';
    }
    const share = a.opp_share >= 1 ? Math.round(a.opp_share) : a.opp_share.toFixed(1);
    const lost = a.calls.losses || [];
    const head = (a.display_name || a.name) + ' is ' + share + '% of the field';
    if (lost.length) return head + '. Costs it most: ' + mxNames(lost.map(l => l.display_name || l.name)) + '.';
    // An orange cell in this row is not sure yet, but the sentence may not hide it.
    const weak = ui.looksWeak(_mxData, a.name);
    return weak ? head + '. Looks weak to ' + weak.name + ' (' + weak.rate.toFixed(0) + '%), ' + weak.why + '.'
      : head + ' and has no clear losing matchup here.';
  }

  function mxAllLabel() {
    // The count waits for the deck numbers of the same scope.
    const dash = MetaScope.dashboard;
    const s = (dash && dash._has.meta === dash._scopeKey() && dash.state.stats) || [];
    const n = MetaScope.ui.splitKnown(s).known.length;
    return n ? 'See all ' + n + ' decks' : 'See all decks';
  }

  function mxEmpty(host, note) {
    const ui = window.MetaScope && MetaScope.ui;
    host.innerHTML = ui && MetaScope.dashboard && MetaScope.dashboard._noLists()
      ? '<div class="mx-empty">' + ui.unpublishedState('Matchups appear here once lists are published.') + '</div>'
      : '<p class="muted mx-empty">No matchups with ' + MX_BAND + ' games in this scope.</p>' +
        (note ? '<p class="muted mx-hidden-note">' + note + '</p>' : '');
  }

  // The deck numbers come by their own call, often after the grid. They fill
  // places that are already there, so nothing moves.
  function mxStats() {
    const dash = window.MetaScope && MetaScope.dashboard, host = document.getElementById(_mxId);
    if (!dash || !host || !_mxData) return;
    if (host.querySelector('.mx-empty')) { if (dash._noLists()) mxEmpty(host); return; }
    const all = host.querySelector('[data-mx-all]');
    if (all) all.textContent = mxAllLabel();
    // Never the deck numbers of one scope beside the matchups of another.
    if (dash._has.meta !== dash._has.matrix) return;
    const ui = MetaScope.ui, by = new Map((dash.state.stats || []).map(r => [r.archetype, r]));
    host.querySelectorAll('.mx-row[data-deck]').forEach(row => {
      const r = by.get(row.dataset.deck), move = row.querySelector('.mx-trend'), wr = row.querySelector('.mx-stat--wr');
      if (!r || !move || !wr) return;
      const t = r.trend;
      // The share's move in the last events: an arrow and its points. A trend needs two events: with one it only repeats the share.
      if (t && t.recent_events >= 2 && t.recent_share != null) {
        const d = t.delta != null ? Number(t.delta) : t.recent_share - r.usage_share, flat = t.direction === 'none' || Math.abs(d) < 0.05;
        move.className = 'mx-trend mx-trend--' + (flat ? 'flat' : d > 0 ? 'up' : 'down');
        move.textContent = flat ? 'steady' : (d > 0 ? '\u25B2 +' : '\u25BC \u2212') + Math.abs(d).toFixed(1);
        const says = flat ? 'Share steady in the last ' + t.recent_events + ' events' : 'Share ' + (d > 0 ? 'up ' : 'down ') + Math.abs(d).toFixed(1) + ' points in the last ' + t.recent_events + ' events, now ' + t.recent_share.toFixed(1) + '%';
        move.title = says; move.setAttribute('aria-label', says);
        const head = host.querySelector('.mx-stat-head--share .mx-head-move');
        if (head) head.textContent = 'last ' + t.recent_events + ' events';
      }
      const few = !ui.rankable(r);
      wr.classList.toggle('is-few', few);
      wr.querySelector('small').textContent = few ? 'few' : '';
      wr.title = few ? 'Few: under 30 players or 100 games' : '';
    });
  }

  // The cell of the pair in the side panel keeps a ring, and both names stay lit.
  function mxMark() {
    const host = document.getElementById(_mxId), sheet = document.getElementById('pair-sheet');
    if (!host) return;
    host.querySelectorAll('.is-pair').forEach(e => e.classList.remove('is-pair'));
    if (!sheet) return;
    if (!sheet._mxSeen) {
      sheet._mxSeen = true;
      new MutationObserver(mxMark).observe(sheet, { attributes: true, attributeFilter: ['class', 'hidden'] });
    }
    const o = MetaScope.pairSheet._o;
    if (!o || sheet.hidden || !sheet.classList.contains('is-open')) return;
    const row = host.querySelector('.mx-row[data-deck="' + CSS.escape(o.deck) + '"]');
    const col = host.querySelector('[data-col][data-name="' + CSS.escape(o.opponent) + '"]');
    if (!row || !col) return;
    const cell = row.querySelector('.matrix-cell[data-j="' + col.dataset.col + '"]');
    if (!cell) return;
    cell.classList.add('is-pair');
    col.classList.add('is-pair');
    row.querySelector('.matrix-axis-label').classList.add('is-pair');
  }

  function matrix(divId, data) {
    const host = document.getElementById(divId);
    if (!host) return;
    mxHideTip();
    const ui = window.MetaScope && MetaScope.ui;
    const board = MX_WIDE.matches;
    const fresh = !!_mxData && data !== _mxData;
    _mxId = divId;
    _mxData = data;
    const all = ((data && data.archetypes) || []).map((a, i) => ({
      a: (a && typeof a === 'object') ? a : { name: a }, i,
    }));
    const kept = ui ? all.filter(x => !ui.isUnknown(x.a.name)) : all;
    if (ui) ui.stale(host, false);
    const headline = document.getElementById('mx-headline');
    if (headline) headline.textContent = '';
    // A deck with no matchup of MX_BAND games has nothing to compare.
    const solid = kept.filter(r => kept.some(c => c.i !== r.i && ((data.matrix[r.i][c.i] || {}).games || 0) >= MX_BAND));
    const hidden = kept.length - solid.length;
    const note = hidden ? hidden + (hidden === 1 ? ' deck is' : ' decks are') + ' hidden: no matchup with ' + MX_BAND + ' games yet.' : '';
    if (!solid.length) {
      mxEmpty(host, note);
      if (window.MetaScope && MetaScope.sheet && MetaScope.sheet.isLive(document.getElementById('pair-sheet')) && fresh) MetaScope.sheet.close();
      return;
    }
    const arches = solid.map(x => x.a);
    const cells = solid.map(r => solid.map(c => data.matrix[r.i][c.i]));
    const n = arches.length;
    const label = a => a.display_name || a.name;
    const pin = mxPinned(), pinned = a => a.name === pin;
    const state = (window.MetaScope && MetaScope.dashboard && MetaScope.dashboard.state) || {};
    const most = Math.max(...arches.map(a => a.opp_share || 0));
    let focused = -1;
    if (headline) headline.textContent = mxHeadline(arches);

    const scroll = mxEl('div', 'mx-scroll');
    const grid = mxEl('div', 'matrix-grid' + (board ? ' mx-board' : ''));
    grid.style.setProperty('--mx-n', n);
    grid.setAttribute('role', 'grid');
    grid.setAttribute('aria-label', 'Row deck win rate against column deck');
    if (board) grid.setAttribute('aria-describedby', 'mx-key');   // the one key under the board says what the colours mean
    const panel = mxEl('div', 'mx-focus');
    panel.hidden = true;

    const row = () => { const r = mxEl('div', 'mx-row'); r.setAttribute('role', 'row'); grid.appendChild(r); return r; };

    const headRow = row();
    const corner = mxEl('div', 'mx-corner');
    corner.setAttribute('role', 'columnheader');
    corner.innerHTML = board ? '<span>Deck</span>' : '<span>Row deck</span><span>against column</span>';
    headRow.appendChild(corner);
    if (board) {
      [['share', 'Share'], ['wr', 'Win rate']].forEach(([cls, text]) => {
        const h = mxEl('div', 'mx-stat-head mx-stat-head--' + cls);
        h.setAttribute('role', 'columnheader');
        // Share: the bar and its number, then how the share moved. Win rate: the number, and where 50% is on the small bar under it.
        h.innerHTML = cls === 'share' ? '<span class="mx-head-share">Share</span><span class="mx-head-move">last 3 events</span>' : '<span>Win rate</span>';
        headRow.appendChild(h);
      });
    }
    arches.forEach((a, j) => {
      const wrap = mxEl('div', 'matrix-col-label-wrap');
      wrap.setAttribute('role', 'columnheader');
      wrap.dataset.col = j;
      wrap.dataset.name = a.name;
      wrap.title = label(a);
      if (board) {
        // The picture and the name open the deck; the mark under them sorts.
        // One target: the picture sorts the rows by this deck; the arrow under it says so at rest. The row opens the deck.
        const b = mxEl('button', 'btn btn-tertiary mx-colbtn mx-colsort lit');
        b.type = 'button';
        b.dataset.does = 'sort';
        b.appendChild(mxArt(a, 'mx-col-art', 274));
        const mark = mxEl('span', 'mx-sortmark');
        mark.setAttribute('aria-hidden', 'true');
        mark.innerHTML = MetaScope.icon ? MetaScope.icon('arrow-down', 16) : '\u2193';
        b.appendChild(mark);
        b.title = label(a) + ': sort by win rate against it';
        b.setAttribute('aria-label', 'Sort decks by win rate against ' + label(a));
        b.addEventListener('click', () => sortBy(j));
        wrap.append(b);
      } else {
        wrap.appendChild(matrixThumb(a, 'matrix-col-thumb'));
        wrap.appendChild(mxEl('span', 'matrix-col-text', label(a)));
        const share = mxEl('span', 'mx-col-share', a.opp_share != null ? a.opp_share.toFixed(1) + '%' : '');
        share.title = 'Share of the field';
        wrap.appendChild(share);
        const badge = matrixCatBadge(a.card_category);
        if (badge) wrap.appendChild(badge);
      }
      headRow.appendChild(wrap);
    });

    const info = (i, j) => {
      const m = cells[i][j] || {};
      return { a: label(arches[i]), b: label(arches[j]), rate: m.win_rate, games: m.games || 0,
        wins: m.wins || 0, losses: m.losses || 0, ties: m.ties || 0 };
    };
    const openPair = (i, j, from) => {
      if (window.MetaScope && MetaScope.dashboard && MetaScope.dashboard.openMatchupModal) {
        MetaScope.dashboard.openMatchupModal(arches[i].name, arches[j].name, from);
      }
    };

    const rowEls = [];
    arches.forEach((a, i) => {
      const r = row();
      r.dataset.deck = a.name;
      r.dataset.i = i;
      rowEls.push(r);
      const head = mxEl('div', 'matrix-axis-label');
      head.setAttribute('role', 'rowheader');
      head.dataset.row = i;
      // The picture and the name open the deck; the arrow opens the row's own line.
      const btn = mxEl('button', (board ? 'item ' : '') + 'mx-rowbtn mx-rowmore');
      btn.type = 'button';
      btn.dataset.does = 'fold';
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-label', label(a) + ': what it beats and loses to');
      const names = mxEl('span', 'mx-row-names');
      names.appendChild(mxEl('span', 'matrix-row-text', label(a)));
      if (pinned(a)) names.appendChild(mxEl('span', 'my-deck-tag', 'My deck'));
      if (board) {
        btn.append(mxArt(a, 'mx-row-art', 274), names, mxEl('i', 'row-chev'));
        btn.lastChild.setAttribute('aria-hidden', 'true');
        head.dataset.object = 'deck:' + a.name;
        head.append(btn);
      } else {
        const go = mxEl('a', 'mx-rowlink');
        go.href = MetaScope.deck.url(a.name);
        btn.appendChild(mxEl('span', 'mx-rowmark', '\u25B8'));
        btn.lastChild.setAttribute('aria-hidden', 'true');
        go.appendChild(matrixThumb(a, 'mx-row-thumb'));
        const badge = matrixCatBadge(a.card_category);
        if (badge) names.appendChild(badge);
        go.appendChild(names);
        head.append(go, btn);
      }
      btn.addEventListener('click', () => setFocus(focused === i ? -1 : i, true));
      r.appendChild(head);

      if (board) {
        const share = mxEl('div', 'mx-stat mx-stat--share');
        share.setAttribute('role', 'gridcell');
        share.dataset.artColour = a.name;
        // The bar is as long as the share and its number stands at its end; beside it the move of the last events.
        share.innerHTML = '<span class="mx-share"><i aria-hidden="true" style="--k:' +
          (most ? ((a.opp_share || 0) / most).toFixed(3) : 0) + '"></i>' +
          '<b>' + (a.opp_share != null ? a.opp_share.toFixed(1) + '%' : '') + '</b></span><span class="mx-trend"></span>';
        const wr = mxEl('div', 'mx-stat mx-stat--wr');
        wr.setAttribute('role', 'gridcell');
        // The number, and under it a small bar that starts at the 50% mark: right and blue above it, left and orange below.
        const off = a.win_rate != null ? Math.max(-50, Math.min(50, (a.win_rate - 50) / 8 * 50)) : 0;
        wr.innerHTML = '<b>' + (a.win_rate != null ? a.win_rate.toFixed(1) + '%' : '') + '</b><small></small>' +
          (a.win_rate != null ? '<span class="bar mx-half bar--' + (Math.abs(a.win_rate - 50) < 0.5 ? 'even' : off > 0 ? 'win' : 'lose') + '" aria-hidden="true"><i style="left:' + (off >= 0 ? 50 : 50 + off).toFixed(1) + '%;width:' + Math.max(4, Math.abs(off)).toFixed(1) + '%"></i><u style="left:50%"></u></span>' : '');
        r.append(share, wr);
      }

      arches.forEach((b, j) => {
        const gc = mxEl('div', 'mx-gc');
        gc.setAttribute('role', 'gridcell');
        r.appendChild(gc);
        if (i === j) {
          const d = mxEl('div', 'matrix-cell diag', '—');
          d.dataset.i = i; d.dataset.j = j;
          d.setAttribute('aria-label', label(a) + ' mirror match');
          gc.appendChild(d);
          return;
        }
        const x = info(i, j);
        const c = mxEl('button', 'matrix-cell');
        c.type = 'button';
        c.dataset.does = 'over';
        c.dataset.i = i; c.dataset.j = j;
        c.tabIndex = -1;
        if (x.rate == null || x.games < MX_RATE) {
          c.classList.add('empty');
          c.setAttribute('aria-disabled', 'true');
          c.setAttribute('aria-label', x.a + ' against ' + x.b + ': not enough games, ' + x.games + ' played');
          c.appendChild(mxEl('span', 'rec', 'n=' + x.games));
        } else if (x.games < MX_BAND) {
          c.classList.add('matrix-cell--low');
          c.appendChild(mxEl('span', 'wr', x.rate.toFixed(0) + '%'));
          c.appendChild(mxEl('span', 'rec', 'n=' + x.games));
          c.setAttribute('aria-label', x.a + ' against ' + x.b + ': ' + x.rate.toFixed(1) + '% win rate from only ' + x.games + ' games. Show matches.');
          c.addEventListener('click', () => { mxHideTip(); openPair(i, j, c); });
        } else {
          const thin = x.games < ui.THIN_GAMES;
          const step = ui.step(Math.round(x.rate)); // the colour follows the number shown
          c.classList.add('mx-' + step);
          if (thin) c.classList.add('matrix-cell--thin');
          // Fading sits on this layer only, never on the text above it.
          c.appendChild(mxEl('span', 'matrix-fill' + (thin ? ' matrix-cell-thin' : '')));
          c.appendChild(mxEl('span', 'wr', x.rate.toFixed(0) + '%'));
          if (thin) c.appendChild(mxEl('span', 'rec', 'n=' + x.games));
          c.setAttribute('aria-label', x.a + ' against ' + x.b + ': ' + x.rate.toFixed(1) + '% win rate, ' +
            x.wins + ' wins, ' + x.losses + ' losses, ' + x.ties + ' ties, ' + x.games + ' games. Show matches.');
          c.addEventListener('click', () => { mxHideTip(); openPair(i, j, c); });
        }
        // Only when the mouse moved: the board narrows beside the panel, and a cell
        // that slides under a resting mouse was not asked for.
        c.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse' && (e.movementX || e.movementY)) { light(i, j); mxShowTip(c, x); } });
        c.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') { light(-1, -1); mxHideTip(); } });
        c.addEventListener('focus', () => {
          grid.querySelectorAll('button.matrix-cell[tabindex="0"]').forEach(o => { o.tabIndex = -1; });
          c.tabIndex = 0;
          if (c.matches(':focus-visible')) { light(i, j); mxShowTip(c, x); }
        });
        c.addEventListener('blur', () => { light(-1, -1); mxHideTip(); });
        gc.appendChild(c);
      });
      // The pinned deck stands first, under its own line.
      if (board && pinned(a)) r.appendChild(mxEl('div', 'mx-pinline'));
    });

    function light(i, j) {
      grid.querySelectorAll('.is-lit').forEach(e => e.classList.remove('is-lit'));
      if (i < 0 && j < 0) return;
      grid.querySelectorAll('.matrix-cell').forEach(e => {
        if (+e.dataset.i === i || +e.dataset.j === j) e.classList.add('is-lit');
      });
      const rh = grid.querySelector('[data-row="' + i + '"]');
      const ch = grid.querySelector('[data-col="' + j + '"]');
      if (rh) rh.classList.add('is-lit');
      if (ch) ch.classList.add('is-lit');
    }

    // Board rows: pinned first, then share order, or best first against the
    // column whose head was pressed. Thin samples never lead; the deck itself
    // has no rate against itself and closes the list. Columns never move.
    function order(scope) {
      const list = arches.map((_, i) => i);
      const j = board ? arches.findIndex(a => a.name === state.mxSort) : -1;
      if (j >= 0) {
        const tier = i => {
          const c = cells[i][j] || {};
          return i === j ? 3 : c.win_rate == null || c.games < MX_RATE ? 2 : c.games < ui.FEW_GAMES ? 1 : 0;
        };
        list.sort((p, q) => tier(p) - tier(q) || (tier(p) < 2 ? cells[q][j].win_rate - cells[p][j].win_rate : 0));
      }
      const pin = board ? list.findIndex(i => pinned(arches[i])) : -1;
      if (pin > 0) list.unshift(list.splice(pin, 1)[0]);
      list.forEach(i => scope.appendChild(rowEls[i]));
      grid.querySelectorAll('[data-col]').forEach(h => {
        const on = +h.dataset.col === j;
        h.classList.toggle('is-sorted', on);
        if (on) h.setAttribute('aria-sort', 'descending'); else h.removeAttribute('aria-sort');
        const b = h.querySelector('.mx-colbtn');
        if (b) b.setAttribute('aria-pressed', String(on));
      });
      grid.querySelectorAll('.matrix-cell').forEach(c => c.classList.toggle('is-colsort', +c.dataset.j === j));
      // One cell takes Tab: the first of the first row.
      grid.querySelectorAll('button.matrix-cell[tabindex="0"]').forEach(o => { o.tabIndex = -1; });
      const first = rowEls[list[0]].querySelector('button.matrix-cell');
      if (first) first.tabIndex = 0;
    }

    function sortBy(j) {
      const name = arches[j].name;
      state.mxSort = state.mxSort === name ? null : name;
      const move = () => order(grid);
      mxHideTip();
      if (MetaScope.motion) MetaScope.motion.flip(grid, move, '.matrix-axis-label, .mx-stat, .mx-gc > *, .mx-line, .mx-pinline');
      else move();
    }

    // What the deck beats and loses to, biggest effect on its results first:
    // the server's pick, so the headline, this line and the deck page agree.
    const ends = i => [['Beats', (arches[i].calls || {}).wins || []], ['Costs it most:', (arches[i].calls || {}).losses || []]];
    const openCall = (i, o, btn) => {
      const j = arches.findIndex(x => x.name === o.name);
      if (j >= 0) openPair(i, j, btn); else MetaScope.dashboard._openCallSheet(arches[i], o, btn);
    };
    const NO_CALL = 'No clear win or loss yet.';
    const facts = a => (a.opp_share != null ? a.opp_share.toFixed(1) + '% of the field' : '') +
      (a.win_rate != null ? ', ' + a.win_rate.toFixed(1) + '% win rate' : '');
    function clearFocus(i) {
      setFocus(-1);
      grid.querySelector('[data-row="' + i + '"] button').focus();
    }

    // Board: one line under the row.
    function line(i) {
      const a = arches[i], calls = ends(i);
      const box = mxEl('div', 'mx-line');
      box.setAttribute('role', 'gridcell');
      const text = mxEl('p', 'mx-line-text', facts(a) + '. ');
      calls.forEach(([title, list]) => {
        if (!list.length) return;
        text.append(title + ' ');
        list.forEach((o, k) => {
          const name = o.display_name || o.name, onBoard = arches.some(x => x.name === o.name);
          const b = mxEl(onBoard ? 'span' : 'button', onBoard ? 'mx-line-opp' : 'btn btn-link mx-line-opp');
          if (!onBoard) b.dataset.does = 'over';
          b.append(name + ' ', mxEl('b', 'is-' + ui.bucket(o.rate), o.rate.toFixed(0) + '%'));
          if (!onBoard) {
            b.type = 'button';
            b.setAttribute('aria-label', name + ', ' + o.rate.toFixed(1) + '% win rate, ' + ui.num(o.games) + ' games. Show matches.');
            b.addEventListener('click', () => { mxHideTip(); openCall(i, o, b); });
          }
          // The mark stays with its word: a line never starts with a comma.
          const one = mxEl('span', 'mx-line-one');
          one.append(b, k < list.length - 1 ? ',' : '.');
          text.append(one, ' ');
        });
      });
      const weak = calls[1][1].length ? null : ui.looksWeak(_mxData, a.name);
      if (weak) text.append('Looks weak to ' + weak.name + ' (' + weak.rate.toFixed(0) + '%), ' + weak.why + '.');
      else if (!calls.some(c => c[1].length)) text.append(NO_CALL);
      const open = mxEl('a', 'btn btn-secondary btn-md', 'Open ' + label(a));
      open.href = MetaScope.deck.url(a.name);
      open.dataset.does = 'go'; open.dataset.vt = 'deck';
      box.append(text, open);
      return box;
    }

    // Narrower: the panel under the grid.
    function fillPanel(i) {
      const a = arches[i];
      const top = mxEl('div', 'mx-focus-head');
      top.appendChild(mxEl('h3', null, label(a)));
      top.appendChild(mxEl('span', 'mx-focus-meta', facts(a)));
      const open = mxEl('a', 'btn btn-ghost', 'Open deck');
      open.href = MetaScope.deck.url(a.name);
      const clear = mxEl('button', 'btn btn-ghost', 'Clear focus');
      clear.type = 'button';
      clear.addEventListener('click', () => clearFocus(i));
      top.appendChild(open);
      top.appendChild(clear);
      panel.appendChild(top);
      const calls = ends(i), any = calls.some(c => c[1].length);
      const cols = mxEl('div', 'mx-focus-cols');
      calls.forEach(([title, list]) => {
        if (!list.length) return;
        const col = mxEl('div');
        col.appendChild(mxEl('h4', null, title));
        list.forEach(o => {
          const b = mxEl('button', 'mx-focus-row');
          b.type = 'button';
          b.appendChild(mxEl('span', 'mx-sw mx-' + ui.step(Math.round(o.rate)), o.rate.toFixed(0) + '%'));
          b.appendChild(mxEl('span', 'mx-focus-name', o.display_name || o.name));
          b.appendChild(mxEl('span', 'mx-focus-games', ui.num(o.games) + ' games'));
          b.addEventListener('click', () => openCall(i, o, b));
          col.appendChild(b);
        });
        cols.appendChild(col);
      });
      if (!any) cols.appendChild(mxEl('p', 'muted', NO_CALL));
      panel.appendChild(cols);
      if (any) panel.appendChild(mxEl('p', 'mx-focus-note', 'Biggest effect on results first: how often it comes up times how far from 50%.'));
    }

    function setFocus(i, scrollTo, quiet) {
      focused = i;
      _mxRow = i < 0 ? null : arches[i].name;
      grid.classList.toggle('has-focus', i >= 0);
      grid.querySelectorAll('.matrix-cell').forEach(e => e.classList.toggle('is-dim', i >= 0 && +e.dataset.i !== i));
      grid.querySelectorAll('.mx-stat').forEach(e => e.classList.toggle('is-dim', i >= 0 && +e.closest('.mx-row').dataset.i !== i));
      grid.querySelectorAll('.matrix-axis-label').forEach(e => {
        const on = +e.dataset.row === i;
        e.classList.toggle('is-focus', on);
        e.classList.toggle('is-dim', i >= 0 && !on);
        const b = e.querySelector('button');
        b.setAttribute(board ? 'aria-expanded' : 'aria-pressed', String(on));
        if (!board) b.title = (on ? 'Clear focus on ' : 'Focus ') + label(arches[+e.dataset.row]);
      });
      const mo = window.MetaScope && MetaScope.motion;
      if (board) {
        // The old line folds away while the new one opens.
        grid.querySelectorAll('.mx-line').forEach(el => {
          if (el.dataset.gone) return;
          el.dataset.gone = '1';
          if (mo && !quiet) mo.fold(el, false, () => el.remove()); else el.remove();
        });
        if (i < 0) return;
        const box = line(i);
        const at = rowEls[i];
        at.insertBefore(box, at.querySelector('.mx-pinline'));
        const see = () => { if (scrollTo && box.getBoundingClientRect().bottom > window.innerHeight) box.scrollIntoView({ block: 'nearest' }); };
        if (mo && !quiet) { box.hidden = true; mo.fold(box, true, see); } else see();
        return;
      }
      panel.textContent = '';
      panel.hidden = i < 0;
      if (i < 0) return;
      fillPanel(i);
      if (scrollTo && panel.scrollIntoView) {
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        panel.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
      }
    }

    // Arrow keys walk the grid as it stands on screen; Left from the first
    // column reaches the deck name, Up from the first row the column head.
    grid.addEventListener('keydown', e => {
      const step = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key];
      if (!step) return;
      const cell = e.target.closest('button.matrix-cell');
      const rowBtn = e.target.closest('.mx-rowbtn');
      const colBtn = e.target.closest('.mx-colbtn');
      if (!cell && !rowBtn && !colBtn) return;
      e.preventDefault();
      const rows = Array.from(grid.querySelectorAll('.mx-row[data-deck]'));
      let at = colBtn ? -1 : rows.indexOf(e.target.closest('.mx-row'));
      let j = cell ? +cell.dataset.j : colBtn ? +colBtn.parentNode.dataset.col : -1;
      for (;;) {
        at += step[0]; j += step[1];
        if (at >= rows.length || j >= n || j < (at < 0 ? 0 : -1) || at < -1) return;
        const next = at < 0 ? grid.querySelector('[data-col="' + j + '"] .mx-colbtn')
          : j < 0 ? rows[at].querySelector('.mx-rowbtn') : rows[at].querySelector('button.matrix-cell[data-j="' + j + '"]');
        if (next) { next.focus(); return; }
        if (at < 0) return;
      }
    });
    host.onkeydown = e => {
      if (e.key !== 'Escape') return;
      if (_mxTip && !_mxTip.hidden) { mxHideTip(); if (!document.querySelector('#pair-sheet.is-open')) return; }
      // The side panel is the last thing opened: Escape is its turn first.
      if (document.querySelector('#pair-sheet.is-open')) return;
      if (focused >= 0) clearFocus(focused);
    };

    order(grid);
    scroll.appendChild(grid);
    host.textContent = '';
    host.appendChild(scroll);
    host.appendChild(panel);
    if (board) {
      const foot = mxEl('div', 'mx-foot');
      const words = mxEl('div', 'mx-foot-words');
      const key = mxEl('p', 'mx-key t-label');
      key.id = 'mx-key';
      key.setAttribute('role', 'img');
      key.setAttribute('aria-label', 'Colour key, from the row deck loses to the row deck wins: orange under 47 percent, grey even, blue from 53 percent');
      key.innerHTML = '<span>Loses</span>' + ['l3', 'l2', 'l1', 'e', 'w1', 'w2', 'w3'].map(k => '<i class="mx-sw mx-' + k + '"></i>').join('') + '<span>Wins</span>';
      words.appendChild(key);
      if (note) words.appendChild(mxEl('p', 'mx-hidden-note t-label', note));
      const more = mxEl('button', 'btn btn-secondary btn-xl see-all', mxAllLabel());
      more.type = 'button';
      more.dataset.mxAll = '1';
      more.dataset.does = 'go';
      more.addEventListener('click', () => MetaScope.dashboard.openArchetypeModal());
      foot.append(words, more);
      host.appendChild(foot);
    } else if (note) host.appendChild(mxEl('p', 'muted mx-hidden-note', note));
    const was = arches.findIndex(a => a.name === _mxRow);
    if (was >= 0) setFocus(was, false, true);
    queueMicrotask(mxStats);
    // A panel beside the board never keeps the numbers of an older answer.
    const sheet = document.getElementById('pair-sheet'), o = window.MetaScope && MetaScope.pairSheet && MetaScope.pairSheet._o;
    if (fresh && o && sheet && sheet.classList.contains('is-open') && MetaScope.sheet.isLive(sheet)) {
      const i = arches.findIndex(a => a.name === o.deck), j = arches.findIndex(a => a.name === o.opponent);
      if (i >= 0 && j >= 0 && cells[i][j] && cells[i][j].win_rate != null) openPair(i, j, rowEls[i].querySelector('.matrix-cell[data-j="' + j + '"]'));
      else MetaScope.sheet.close();
    }
    mxMark();
    if (!_mxBound) {
      _mxBound = true;
      window.addEventListener('scroll', mxHideTip, { passive: true, capture: true });
      document.addEventListener('md:mydeck', () => {
        const s = window.MetaScope && MetaScope.dashboard && MetaScope.dashboard.state;
        if (s && s.matrix) { matrix(divId, s.matrix); MetaScope.dashboard.renderMobileMatchupList(); }
      });
      MX_WIDE.addEventListener('change', () => {
        const at = document.getElementById(_mxId);
        if (!at || !at.querySelector('.matrix-grid')) return;
        const old = at.classList.contains('is-stale');
        matrix(_mxId, _mxData);
        if (old) MetaScope.ui.stale(at, true);
      });
    }
  }
  matrix.stats = mxStats;
  matrix.mark = mxMark;

  // ---------- One average 60-card deck as a bar (deck page) ----------
  // items: [{label, value}] summed over every list; the bar shows the split.
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function donut(divId, items) {
    const host = document.getElementById(divId);
    if (!host) return;
    const total = (items || []).reduce((s, i) => s + i.value, 0);
    if (!total) { host.innerHTML = '<p class="viz-empty">No decklist data yet.</p>'; return; }
    const name = l => (l === 'Pokemon' ? 'Pok\u00e9mon' : l);
    const parts = items.map(i => ({ label: name(i.label), key: String(i.label).toLowerCase(), pct: i.value * 100 / total, cards: i.value * 60 / total }));
    host.innerHTML =
      '<div class="sixty-bar" role="img" aria-label="' + esc(parts.map(p => p.label + ' ' + p.cards.toFixed(1) + ' of 60 cards').join(', ')) + '">' +
        parts.map(p => '<span class="sixty-seg sixty-seg--' + esc(p.key) + '" style="width:' + p.pct.toFixed(2) + '%"></span>').join('') + '</div>' +
      '<ul class="sixty-key">' + parts.map(p =>
        '<li><i class="sixty-seg--' + esc(p.key) + '"></i><span>' + esc(p.label) + '</span><b>' + p.cards.toFixed(1) + ' cards</b><small>' + p.pct.toFixed(1) + '%</small></li>').join('') + '</ul>';
  }

  // ---------- Share of the finishes in each band, against field share ----------
  // rows: [{label, count, slots, share}] (slots = all finishes in that band, share = percent of all finishes in that band,
  // null when the number of finishes is unknown). opts.field = field share.
  function standingsBar(divId, rows, opts) {
    opts = opts || {};
    const host = document.getElementById(divId);
    if (!host) return;
    if (!rows || !rows.length) { host.innerHTML = '<p class="viz-empty">No standings data yet.</p>'; return; }
    const field = Number(opts.field) || 0;
    const top = Math.max(field, ...rows.map(r => r.share || 0)) * 1.12 || 1;
    const at = v => Math.min(100, v / top * 100).toFixed(2);
    // The rule of the Day 2 bars: a gap to the line inside 1.96 standard errors could be chance.
    const luck = r => field > 0 && r.slots > 0 && Math.abs(r.share - field) < 1.96 * Math.sqrt(field * (100 - field) / r.slots);
    host.innerHTML = '<div class="bands">' +
      (field ? '<div class="band-row band-row--axis"><span></span><span class="band-track"><em style="left:' + at(field) + '%">its share of the field, ' + field.toFixed(1) + '%</em></span><span></span></div>' : '') +
      rows.map(r => '<div class="band-row"><span class="band-name">' + esc(r.label) + '</span>' +
        '<span class="band-track">' + (r.share == null ? '' : '<i class="' + [r.share >= field ? 'is-over' : '', luck(r) ? 'is-chance' : ''].join(' ').trim() + '" style="width:' + at(r.share) + '%"></i>') +
          (field ? '<u style="left:' + at(field) + '%"></u>' : '') + '</span>' +
        '<span class="band-val"><b>' + (r.share == null ? '\u2014' : r.share.toFixed(1) + '%') + '</b><small>' + Number(r.count || 0).toLocaleString('en-US') + ' players</small></span></div>').join('') + '</div>';
  }

  window.MetaScopeCharts = { scatter, mapLit, mapTitle, mapRate, mapFielded, matrix, donut, standingsBar };
})();
