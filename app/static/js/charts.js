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

  // ---------- Share against win rate ----------
  // X = share of players on a log scale, so 25% and 6% sit far apart and the
  // long tail stays readable. Y = win rate, fixed 35 to 65; a deck outside it
  // sits on the edge as an arrow with its true value in the tooltip.
  // Dot size = share. Blue; orange = your deck or a search match. Consistency
  // colour is an option the reader turns on.
  const _scatter = {};          // divId -> {stats, opts, width}
  const _CONSIST = ['#93C5FD', '#3B82F6', '#1E3A8A'];
  const _consistColor = v => (v == null ? '#9CA3AF' : v > 70 ? _CONSIST[2] : v >= 45 ? _CONSIST[1] : _CONSIST[0]);
  const _measure = (() => {
    const g = document.createElement('canvas').getContext('2d');
    return t => { g.font = '500 12px Inter, system-ui, sans-serif'; return g.measureText(t).width; };
  })();

  // Greedy label placement in pixels. Spots are tried nearest first, all round
  // the dot and further out, so a crowded band spreads into the open plot above
  // and below it. A spot is kept when its label covers no label, dot or leader
  // line, and its own line crosses neither. Failing that, only labels and
  // labelled dots count; with no spot at all the name is left to the tooltip.
  // `blocked` are boxes that hold words already (the four corner names).
  function _placeLabels(want, dots, plotW, plotH, blocked) {
    const boxOf = p => ({ x0: p.px - p.r, x1: p.px + p.r, y0: p.py - p.r, y1: p.py + p.r });
    const taken = want.map(boxOf).concat(blocked || []), others = dots.map(boxOf), lines = [];
    const hits = (t, b) => b.x0 < t.x1 && b.x1 > t.x0 && b.y0 < t.y1 && b.y1 > t.y0;
    const touches = (list, b) => list.some(t => hits(t, b));
    // Does the line from a to b pass through the box? Sampled every 3 px or so.
    const through = (l, b) => {
      const steps = Math.ceil(Math.hypot(l.bx - l.ax, l.by - l.ay) / 3) || 1;
      for (let i = 0; i <= steps; i++) {
        const x = l.ax + (l.bx - l.ax) * i / steps, y = l.ay + (l.by - l.ay) * i / steps;
        if (x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1) return true;
      }
      return false;
    };
    const side = (ax, ay, bx, by, x, y) => Math.sign((bx - ax) * (y - ay) - (by - ay) * (x - ax));
    const cross = (a, b) => side(a.ax, a.ay, a.bx, a.by, b.ax, b.ay) !== side(a.ax, a.ay, a.bx, a.by, b.bx, b.by) &&
      side(b.ax, b.ay, b.bx, b.by, a.ax, a.ay) !== side(b.ax, b.ay, b.bx, b.by, a.bx, a.by);
    const out = [];
    want.forEach((p, n) => {
      const w = _measure(p.text) + (p.bold ? 12 : 6), h = 16;
      const spots = [];
      [8, 24, 44, 66, 90, 116, 144, 176].forEach(d => {
        [-90, 90, 0, 180, -45, -135, 45, 135].forEach(deg => {
          const c = Math.cos(deg * Math.PI / 180), v = Math.sin(deg * Math.PI / 180);
          const reach = p.r + d;
          spots.push([Math.round(c * reach + Math.sign(Math.round(c * 10)) * w / 2),
                      Math.round(v * reach + Math.sign(Math.round(v * 10)) * h / 2)]);
        });
      });
      const ownDots = want.filter((_, i) => i !== n).map(boxOf);
      // 2: clear of everything. 1: the name covers no dot, its line may cross. 0: names only.
      // A short line with a crossing beats a long clean one: near spots go first.
      const near = spots.slice(0, 40);
      for (const [level, list] of [[2, near], [1, near], [2, spots], [1, spots], [0, spots]]) {
        let line = null, box = null;
        const found = list.find(([dx, dy]) => {
          const x = p.px + dx, y = p.py + dy;
          box = { x0: x - w / 2, x1: x + w / 2, y0: y - h / 2, y1: y + h / 2 };
          const air = { x0: box.x0 - 3, x1: box.x1 + 3, y0: box.y0 - 2, y1: box.y1 + 2 };
          if (box.x0 < 0 || box.x1 > plotW || box.y0 < 0 || box.y1 > plotH) return false;
          if (touches(taken, air)) return false;
          line = { ax: p.px, ay: p.py, bx: x, by: y };
          if (!level) return true;
          if (touches(others, box)) return false;
          if (level === 1) return true;
          if (lines.some(l => through(l, air) || cross(l, line))) return false;
          // Its own line must not run over another name or another labelled dot.
          return !taken.slice(want.length + (blocked || []).length).concat(ownDots.filter(t => !hits(t, boxOf(p))))
            .some(t => through(line, t));
        });
        if (found) {
          taken.push(box);
          lines.push(line);
          out.push({ p, dx: found[0], dy: found[1] });
          break;
        }
      }
    });
    return out;
  }

  function scatter(divId, stats, opts) {
    opts = opts || {};
    const host = document.getElementById(divId);
    if (!host) return;
    const rec = _scatter[divId] = { stats, opts, width: host.clientWidth, height: host.clientHeight };
    if (!window.Plotly) {
      // Only the newest request may draw once Plotly arrives.
      setTimeout(() => { if (_scatter[divId] === rec) scatter(divId, stats, opts); }, 200);
      return;
    }
    // An empty chart gives up its height instead of framing one sentence.
    const clear = msg => { window.Plotly.purge(host); host.classList.add('is-empty'); host.innerHTML = '<div class="muted chart-empty">' + msg + '</div>'; };
    const known = (stats || []).filter(s => !/^(unknown|other|n\/a)$/i.test(String(s.archetype || '').trim()));
    const fullscreen = !!opts.fullscreen;
    const name = s => s.display_name || s.archetype;
    const floorAll = 10;
    const all = known.filter(s => (s.games || 0) >= floorAll);
    const rows = (opts.showAll ? all : all.filter(s => (s.games || 0) >= 100))
      .slice().sort((a, b) => b.usage_share - a.usage_share);
    if (opts.onRender) opts.onRender({ all: all.length, shown: rows.length, rows });
    if (!known.length) return clear('No deck data yet.');
    if (!rows.length) return clear('Not enough match data yet.');
    if (!host.clientWidth) return;   // hidden on phones; drawn when it shows

    const q = (opts.highlight || '').toLowerCase();
    const isMatch = s => !!q && (name(s) + ' ' + s.archetype).toLowerCase().includes(q);
    const isMine = s => s.archetype === opts.pinned;
    const n = rows.length;
    const rank = new Map(rows.map((s, i) => [s, i + 1]));
    const maxShare = rows[0].usage_share || 1;
    const minShare = Math.max(0.01, rows[n - 1].usage_share || 0.01);

    const width = host.clientWidth;
    const height = fullscreen ? 520 : Math.max(320, host.clientHeight || 420);   // the box fills its card
    const m = { l: 46, r: 16, t: 8, b: 44 };
    const plotW = width - m.l - m.r, plotH = height - m.t - m.b;
    const lo = Math.log10(Math.min(0.1, minShare) * 0.85);
    const hi = Math.log10(Math.max(30, maxShare * 1.35));
    // Scale 35 to 65, with headroom above and below for the quadrant names.
    const yLo = 35, yHi = 65, yMin = plotW < 460 ? 31 : 32.5, yMax = plotW < 460 ? 69 : 67.5;
    const clampY = v => Math.max(yLo, Math.min(yHi, v));
    const size = s => 8 + Math.sqrt((s.usage_share || 0) / maxShare) * 16;

    // Matches and your deck are drawn last, so they sit on top.
    const drawn = rows.slice().sort((a, b) => (isMatch(a) || isMine(a)) - (isMatch(b) || isMine(b)));
    const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const num = v => Number(v || 0).toLocaleString('en-US');
    const hover = s => '<b>' + esc(name(s)) + '</b><br>' +
      'Popularity rank: #' + rank.get(s) + ' of ' + n + '<br>' +
      'Share: ' + s.usage_share.toFixed(1) + '%<br>' +
      'Win rate: ' + s.win_rate.toFixed(1) + '%<br>' +
      'Players: ' + num(s.player_count) + ' (' + num(s.games) + ' games)<br>' +
      'Average place: ' + (s.avg_placing != null ? MetaScope.ui.place(s.avg_placing) : '—') + '<br>' +
      (window.MetaScope && MetaScope.getDay() === '2' ? '' : 'Day 2 rate: ' + (s.day2_conversion != null ? s.day2_conversion.toFixed(0) + '%' : '—') + '<br>') +
      'Consistency: ' + (s.consistency_score != null ? s.consistency_score.toFixed(0) + '/100' : '—') +
      (s.variant_count && s.variant_count > 1 ? '<br>Versions merged: ' + s.variant_count : '');

    const trace = {
      x: drawn.map(s => Math.max(0.01, s.usage_share)),
      y: drawn.map(s => clampY(s.win_rate)),
      mode: 'markers', type: 'scatter',
      hovertext: drawn.map(hover),
      hovertemplate: '%{hovertext}<extra></extra>',
      customdata: drawn.map(s => s.archetype),
      cliponaxis: false,
      marker: {
        size: drawn.map(size),
        symbol: drawn.map(s => (s.win_rate > yHi ? 'triangle-up' : s.win_rate < yLo ? 'triangle-down' : 'circle')),
        color: drawn.map(s => (isMatch(s) || isMine(s)) ? PALETTE.secondary
          : opts.colorBy ? _consistColor(s.consistency_score) : PALETTE.primary),
        opacity: drawn.map(s => (!q ? 0.9 : isMatch(s) ? 1 : 0.18)),
        line: { color: '#fff', width: 1.5 },
      },
    };

    // The picks of the cards under the chart, ringed and named with their word.
    const wordOf = new Map((opts.picks || []).map(p => [p.archetype, p.word]));
    const picked = q ? [] : rows.filter(s => wordOf.has(s.archetype));

    // Labels: matches and your deck first, then the picks, then the most played:
    // the first labelTopN, or with labelOver every deck above that share.
    const labelled = [];
    rows.filter(s => isMine(s) || isMatch(s)).slice(0, 12).forEach(s => labelled.push(s));
    picked.forEach(s => { if (!labelled.includes(s)) labelled.push(s); });
    const wanted = opts.labelOver != null ? rows.filter(s => s.usage_share > opts.labelOver)
      : rows.slice(0, opts.labelTopN != null ? opts.labelTopN : 8);
    if (!q) wanted.forEach(s => { if (!labelled.includes(s)) labelled.push(s); });
    const px = s => (Math.log10(Math.max(0.01, s.usage_share)) - lo) / (hi - lo) * plotW;
    const py = s => (yMax - clampY(s.win_rate)) / (yMax - yMin) * plotH;
    const ringed = s => picked.includes(s);
    const dot = s => {
      const word = !q && wordOf.get(s.archetype);
      return { s, text: (word ? word + ': ' : '') + name(s), html: (word ? '<b>' + esc(word) + ':</b> ' : '') + esc(name(s)),
        bold: !!word, px: px(s), py: py(s), r: size(s) / 2 + (ringed(s) ? 5 : 0) };
    };

    const corner = (x, y, xa, ya, text) => ({ xref: 'paper', yref: 'paper', x, y, xanchor: xa, yanchor: ya, align: xa,
      text, showarrow: false, font: { size: 12, color: PALETTE.muted } });
    // A narrow plot has no room for two of them side by side on one line.
    const brk = plotW < 460 ? ':<br>' : ': ';
    const corners = [
      corner(0.008, 0.99, 'left', 'top', 'Sleeper' + brk + 'rarely played, winning'),
      corner(0.992, 0.99, 'right', 'top', 'Meta Staple' + brk + 'popular, winning'),
      corner(0.008, 0.01, 'left', 'bottom', 'Fringe' + brk + 'rarely played, losing'),
      corner(0.992, 0.01, 'right', 'bottom', 'Overplayed' + brk + 'popular, losing'),
    ];
    // Deck names keep clear of the corner names.
    const blocked = corners.map(c => {
      const lines = c.text.split('<br>'), w = Math.max(...lines.map(l => _measure(l))) + 8, h = 2 + 16 * lines.length, x = c.x * plotW, y = (1 - c.y) * plotH;
      return { x0: c.xanchor === 'left' ? x : x - w, x1: c.xanchor === 'left' ? x + w : x,
        y0: c.yanchor === 'top' ? y : y - h, y1: c.yanchor === 'top' ? y + h : y };
    });
    const placed = _placeLabels(labelled.map(dot), rows.filter(s => !labelled.includes(s)).map(dot), plotW, plotH, blocked);
    const annotations = corners.concat(placed.map(l => ({
      captureevents: true,
      x: Math.log10(Math.max(0.01, l.p.s.usage_share)), y: clampY(l.p.s.win_rate), text: l.p.html,
      ax: l.dx, ay: l.dy, showarrow: true, arrowhead: 0, arrowwidth: 1, arrowcolor: '#9CA3AF',
      standoff: l.p.r + 1, font: { size: 12, color: PALETTE.text }, borderpad: 1,
    })));

    const ticks = [0.02, 0.05, 0.1, 0.5, 1, 2, 5, 10, 25, 50].filter(t => Math.log10(t) >= lo && Math.log10(t) <= hi);
    const layout = {
      height, margin: m,
      paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: 'rgba(0,0,0,0)',
      xaxis: {
        type: 'log', range: [lo, hi], tickvals: ticks, ticktext: ticks.map(t => t + '%'),
        title: { text: 'Share of players', font: { size: 12, color: PALETTE.muted }, standoff: 8 },
        tickfont: { color: PALETTE.muted, size: 12 }, gridcolor: '#F3F4F6', zeroline: false, fixedrange: true,
      },
      yaxis: {
        range: [yMin, yMax], tick0: yLo, dtick: 5, ticksuffix: '%', fixedrange: true,
        title: { text: 'Win rate', font: { size: 12, color: PALETTE.muted }, standoff: 4 },
        tickfont: { color: PALETTE.muted, size: 12 }, gridcolor: '#F3F4F6', zeroline: false,
      },
      shapes: [
        { type: 'line', xref: 'x', yref: 'y', x0: 2, x1: 2, y0: yMin, y1: yMax, line: { color: '#9CA3AF', width: 1, dash: 'dash' } },
        { type: 'line', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 50, y1: 50, line: { color: '#9CA3AF', width: 1, dash: 'dash' } },
      ],
      annotations,
      hoverlabel: { bgcolor: '#fff', bordercolor: PALETTE.border, font: { family: 'Inter', size: 13, color: '#111827' } },
      showlegend: false, font: { family: 'Inter' }, dragmode: false,
    };

    const rings = {
      x: picked.map(s => Math.max(0.01, s.usage_share)), y: picked.map(s => clampY(s.win_rate)),
      mode: 'markers', type: 'scatter', hoverinfo: 'skip', cliponaxis: false,
      marker: { symbol: 'circle-open', size: picked.map(s => size(s) + 10), color: '#111827', line: { width: 2 } },
    };

    // Drop a loading placeholder, but keep a live plot so newPlot can reuse it.
    host.classList.remove('is-empty');
    if (!host.classList.contains('js-plotly-plot')) host.innerHTML = '';
    window.Plotly.newPlot(host, [rings, trace], layout, Object.assign({}, PLOTLY_CONFIG, { displayModeBar: false }));
    if (host.removeAllListeners) host.removeAllListeners('plotly_click');
    host.on && host.on('plotly_click', (ev) => {
      const pt = ev.points && ev.points[0];
      if (pt && pt.customdata) {
        window.MetaScope.go('/decks/' + encodeURIComponent(pt.customdata));
      }
    });
    // A deck's name on the chart opens it too.
    if (host.removeAllListeners) host.removeAllListeners('plotly_clickannotation');
    host.on && host.on('plotly_clickannotation', (ev) => {
      const l = placed[ev.index - corners.length];
      if (l) window.MetaScope.go('/decks/' + encodeURIComponent(l.p.s.archetype));
    });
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
  const MX_WIDE = window.matchMedia('(min-width: 1024px)');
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
      el.src = a.card_image_url;
      if (el.complete && el.naturalWidth) el.classList.add('loaded');
    } else {
      el = mxEl('div', 'arch-thumb arch-thumb-ph ' + cls);
    }
    return el;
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
    const share = a.opp_share >= 1 ? Math.round(a.opp_share) : a.opp_share.toFixed(1);
    const lost = a.calls.losses || [];
    const head = (a.display_name || a.name) + ' is ' + share + '% of the field';
    return lost.length ? head + '. It loses most to ' + mxNames(lost.map(l => l.display_name || l.name)) + '.'
      : head + ' and has no clear losing matchup here.';
  }

  function mxAllLabel() {
    // The count waits for the deck numbers of the same scope.
    const dash = MetaScope.dashboard;
    const s = (dash && dash._has.meta === dash._scopeKey() && dash.state.stats) || [];
    const n = MetaScope.ui.splitKnown(s).known.length;
    return n ? 'All ' + n + ' decks' : 'All decks';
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
      const r = by.get(row.dataset.deck), tick = row.querySelector('.mx-share u'), wr = row.querySelector('.mx-stat--wr');
      if (!r || !tick || !wr) return;
      const t = r.trend, max = Number(tick.dataset.max);
      // A trend needs two events: with one it only repeats the share.
      if (t && t.recent_events >= 2 && t.recent_share != null && max) {
        tick.style.left = Math.min(100, t.recent_share / max * 100).toFixed(1) + '%';
        tick.hidden = false;
        tick.parentNode.parentNode.title = t.recent_share.toFixed(1) + '% share in the last 3 events';
      }
      const few = !ui.rankable(r);
      wr.classList.toggle('is-few', few);
      wr.querySelector('small').textContent = few ? 'few' : '';
      wr.title = few ? 'Few: under 30 players or 100 games' : '';
    });
    const word = host.querySelector('.mx-howtick');
    if (word) word.hidden = !host.querySelector('.mx-share u:not([hidden])');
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
        const h = mxEl('div', 'mx-stat-head mx-stat-head--' + cls, text);
        h.setAttribute('role', 'columnheader');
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
        const go = mxEl('a', 'mx-collink');
        go.href = MetaScope.deck.url(a.name);
        go.appendChild(matrixThumb(a, 'matrix-col-thumb'));
        go.appendChild(mxEl('span', 'mx-colname', label(a)));
        const b = mxEl('button', 'mx-colbtn mx-colsort');
        b.type = 'button';
        b.appendChild(mxEl('span', 'mx-sortmark', '\u25BE'));
        b.lastChild.setAttribute('aria-hidden', 'true');
        b.title = 'Sort by win rate against ' + label(a);
        b.setAttribute('aria-label', 'Sort decks by win rate against ' + label(a));
        b.addEventListener('click', () => sortBy(j));
        wrap.append(go, b);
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
      const go = mxEl('a', 'mx-rowlink');
      go.href = MetaScope.deck.url(a.name);
      const btn = mxEl('button', 'mx-rowbtn mx-rowmore');
      btn.type = 'button';
      btn.title = 'Focus ' + label(a);
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-label', 'What ' + label(a) + ' beats and loses to');
      btn.appendChild(mxEl('span', 'mx-rowmark', '\u25B8'));
      btn.lastChild.setAttribute('aria-hidden', 'true');
      go.appendChild(matrixThumb(a, 'mx-row-thumb'));
      const names = mxEl('span', 'mx-row-names');
      names.appendChild(mxEl('span', 'matrix-row-text', label(a)));
      if (pinned(a)) names.appendChild(mxEl('span', 'my-deck-tag', 'My deck'));
      const badge = matrixCatBadge(a.card_category);
      if (badge) names.appendChild(badge);
      go.appendChild(names);
      btn.addEventListener('click', () => setFocus(focused === i ? -1 : i, true));
      head.append(go, btn);
      r.appendChild(head);

      if (board) {
        const share = mxEl('div', 'mx-stat mx-stat--share');
        share.setAttribute('role', 'gridcell');
        share.innerHTML = '<span class="mx-share" aria-hidden="true"><i style="width:' +
          (most ? ((a.opp_share || 0) / most * 100).toFixed(1) : 0) + '%"></i><u data-max="' + most + '" hidden></u></span>' +
          '<b>' + (a.opp_share != null ? a.opp_share.toFixed(1) + '%' : '') + '</b>';
        const wr = mxEl('div', 'mx-stat mx-stat--wr');
        wr.setAttribute('role', 'gridcell');
        wr.innerHTML = '<b>' + (a.win_rate != null ? a.win_rate.toFixed(1) + '%' : '') + '</b><small></small>';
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
    const ends = i => [['Beats', (arches[i].calls || {}).wins || []], ['Loses most to', (arches[i].calls || {}).losses || []]];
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
          const name = o.display_name || o.name, b = mxEl('button', 'mx-line-opp');
          b.type = 'button';
          b.append(name + ' ', mxEl('b', 'is-' + ui.bucket(o.rate), o.rate.toFixed(0) + '%'));
          b.setAttribute('aria-label', name + ', ' + o.rate.toFixed(1) + '% win rate, ' + ui.num(o.games) + ' games. Show matches.');
          b.addEventListener('click', () => { mxHideTip(); openCall(i, o, b); });
          text.append(b, k < list.length - 1 ? ', ' : '. ');
        });
      });
      if (!calls.some(c => c[1].length)) text.append(NO_CALL);
      const open = mxEl('a', 'btn btn-ghost', 'Open deck');
      open.href = MetaScope.deck.url(a.name);
      const clear = mxEl('button', 'btn btn-ghost', 'Clear');
      clear.type = 'button';
      clear.addEventListener('click', () => clearFocus(i));
      const acts = mxEl('span', 'mx-line-acts');
      acts.innerHTML = MetaScope.deck.actions(a.name);
      box.append(text, acts, open, clear);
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
        b.setAttribute('aria-pressed', String(on));
        b.title = (on ? 'Clear focus on ' : 'Focus ') + label(arches[+e.dataset.row]);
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
      words.appendChild(mxEl('p', 'mx-howto', 'Row deck’s win rate against the column deck. Colour starts at ' + MX_BAND +
        ' games; dashed cells have under ' + ui.THIN_GAMES + '. Press a cell for its matches, a deck name or picture to open the deck, the arrow beside a name for what it beats and loses to, the mark under a column to sort.'));
      // Said only once a tick is drawn: some scopes have no trend to mark.
      const tickWord = mxEl('span', 'mx-howtick', ' Share tick: the last 3 events.');
      tickWord.hidden = true;
      words.lastChild.appendChild(tickWord);
      if (note) words.appendChild(mxEl('p', 'mx-hidden-note', note));
      const more = mxEl('button', 'btn btn-secondary', mxAllLabel());
      more.type = 'button';
      more.dataset.mxAll = '1';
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
  // rows: [{label, count, share}] (share = percent of all finishes in that band,
  // null when the number of finishes is unknown). opts.field = field share.
  function standingsBar(divId, rows, opts) {
    opts = opts || {};
    const host = document.getElementById(divId);
    if (!host) return;
    if (!rows || !rows.length) { host.innerHTML = '<p class="viz-empty">No standings data yet.</p>'; return; }
    const field = Number(opts.field) || 0;
    const top = Math.max(field, ...rows.map(r => r.share || 0)) * 1.12 || 1;
    const at = v => Math.min(100, v / top * 100).toFixed(2);
    host.innerHTML = '<div class="bands">' +
      (field ? '<div class="band-row band-row--axis"><span></span><span class="band-track"><em style="left:' + at(field) + '%">its share of the field, ' + field.toFixed(1) + '%</em></span><span></span></div>' : '') +
      rows.map(r => '<div class="band-row"><span class="band-name">' + esc(r.label) + '</span>' +
        '<span class="band-track">' + (r.share == null ? '' : '<i class="' + (r.share >= field ? 'is-over' : '') + '" style="width:' + at(r.share) + '%"></i>') +
          (field ? '<u style="left:' + at(field) + '%"></u>' : '') + '</span>' +
        '<span class="band-val"><b>' + (r.share == null ? '\u2014' : r.share.toFixed(1) + '%') + '</b><small>' + Number(r.count || 0).toLocaleString('en-US') + ' players</small></span></div>').join('') + '</div>';
  }

  window.MetaScopeCharts = { scatter, matrix, donut, standingsBar };
})();
