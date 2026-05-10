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

  function colorFor(score) {
    const t = Math.max(0, Math.min(1, score / 100));
    if (t > 0.7) return PALETTE.success;
    if (t > 0.45) return PALETTE.primary;
    if (t > 0.3) return PALETTE.warning;
    return PALETTE.danger;
  }

  // ---------- Usage-rank scatter ----------
  // X-axis = popularity rank (1 = most played), so archetypes always spread evenly
  // regardless of how skewed usage_share is.
  // Bubble size = usage_share (communicates meta footprint).
  // Bubble color = consistency score (green = consistent, red = high-variance).
  // Y-axis = win rate.
  // Quadrants: Meta Staple / Sleeper / Overplayed / Fringe.
  function scatter(divId, stats, opts) {
    opts = opts || {};
    const host = document.getElementById(divId);
    if (!host) return;
    if (!window.Plotly) {
      setTimeout(() => scatter(divId, stats, opts), 200);
      return;
    }
    if (!stats || !stats.length) {
      host.innerHTML = '<div class="muted" style="padding:14px">No archetype data yet.</div>';
      return;
    }

    const fullscreen = !!opts.fullscreen;
    const highlight = (opts.highlight || '').toLowerCase();

    // Only show archetypes with enough games for a meaningful win rate.
    // Compact = tighter threshold (dashboard real estate is limited),
    // fullscreen = looser so curious players can explore more of the field.
    const minGames = opts.minGames != null ? opts.minGames : (fullscreen ? 10 : 20);
    const eligible = stats.filter(s => (s.games || 0) >= minGames);
    if (!eligible.length) {
      host.innerHTML = '<div class="muted" style="padding:14px">Not enough match data yet.</div>';
      return;
    }

    // Sort by usage descending → assign rank 1..n
    const sorted = eligible.slice().sort((a, b) => b.usage_share - a.usage_share);
    const n = sorted.length;

    const xs = sorted.map((_, i) => i + 1);
    const ys = sorted.map(s => s.win_rate);

    // Bubble size proportional to usage_share — gives instant sense of meta footprint
    const sizeBoost = fullscreen ? 1.4 : 1;
    const sizes = sorted.map(s =>
      Math.max(9, Math.min(58, Math.sqrt(s.usage_share) * 13 * sizeBoost))
    );

    const colors = sorted.map(s => {
      if (highlight && (s.archetype || '').toLowerCase().includes(highlight)) return PALETTE.secondary;
      return colorFor(s.consistency_score);
    });
    const opacities = sorted.map(s => {
      if (!highlight) return 0.85;
      return (s.archetype || '').toLowerCase().includes(highlight) ? 0.95 : 0.18;
    });

    // In compact mode: label top-N bubbles with archetype name.
    // In fullscreen: names go on the x-axis ticks — no duplicate bubble text.
    const labelTopN = fullscreen ? 0 : (opts.labelTopN != null ? opts.labelTopN : 8);
    const visibleLabels = sorted.map((s, i) =>
      (!fullscreen && i < labelTopN) ? s.archetype : ''
    );

    const hovertext = sorted.map((s, i) =>
      '<b>' + s.archetype + '</b><br>' +
      'Popularity rank: #' + (i + 1) + ' of ' + n + '<br>' +
      'Usage share: ' + s.usage_share.toFixed(1) + '%<br>' +
      'Win rate: ' + s.win_rate.toFixed(1) + '%<br>' +
      'Players: ' + s.player_count + '   (' + s.games + ' games)<br>' +
      'Avg placing: ' + (s.avg_placing != null ? s.avg_placing.toFixed(1) : '—') + '<br>' +
      'Day 2 rate: ' + s.day2_conversion.toFixed(0) + '%<br>' +
      'Consistency: ' + s.consistency_score.toFixed(0) + '/100' +
      (s.variant_count && s.variant_count > 1 ? '<br>Variants merged: ' + s.variant_count : '')
    );

    const labels = sorted.map(s => s.archetype);

    // Quadrant geometry
    const xMid = (n + 1) / 2;
    const yMid = 50;
    const xMax = n + 0.7;
    const rawMin = Math.min.apply(null, ys);
    const rawMax = Math.max.apply(null, ys);
    const yMin = Math.min(35, rawMin - 3);
    const yMax = Math.max(65, rawMax + 4);

    // X-axis: fullscreen shows archetype names as tick labels (rotated);
    // compact shows rank numbers with a descriptive title.
    let xAxis;
    if (fullscreen) {
      xAxis = {
        title: { text: '← More Popular  ·  Popularity Rank  ·  Less Popular →', font: { size: 13, color: PALETTE.muted } },
        tickvals: sorted.map((_, i) => i + 1),
        ticktext: sorted.map(s => s.archetype),
        tickangle: -42,
        tickfont: { color: PALETTE.muted, size: 11, family: 'Inter' },
        gridcolor: PALETTE.border,
        zerolinecolor: PALETTE.border,
        range: [0.3, xMax],
        fixedrange: true,
      };
    } else {
      xAxis = {
        title: { text: '← More Popular  ·  Rank  ·  Less Popular →', font: { size: 11, color: PALETTE.muted } },
        tickfont: { color: PALETTE.muted, size: 10 },
        gridcolor: PALETTE.border,
        zerolinecolor: PALETTE.border,
        range: [0.3, xMax],
        dtick: n <= 12 ? 1 : (n <= 20 ? 2 : 5),
        fixedrange: true,
      };
    }

    const trace = {
      x: xs, y: ys,
      mode: 'markers+text',
      type: 'scatter',
      text: visibleLabels,
      textposition: 'top center',
      textfont: { size: 10, color: PALETTE.text, family: 'Inter' },
      hovertext: hovertext,
      hovertemplate: '%{hovertext}<extra></extra>',
      marker: {
        size: sizes,
        color: colors,
        opacity: opacities,
        line: { color: '#fff', width: 1.5 },
      },
      customdata: labels,
    };

    // Quadrant labels — positioned in the center of each quadrant
    const qLabelY_top = yMax - (yMax - yMid) * 0.18;
    const qLabelY_bot = yMin + (yMid - yMin) * 0.12;
    const qLabelX_left = xMid * 0.42;
    const qLabelX_right = xMid + (xMax - xMid) * 0.58;

    const quadrantAnnotations = [
      {
        x: qLabelX_left, y: qLabelY_top,
        text: '<b>Meta Staple</b><br><span style="font-size:10px">Popular &amp; winning</span>',
        showarrow: false, xanchor: 'center', yanchor: 'top',
        font: { size: 11, color: PALETTE.success },
        bgcolor: 'rgba(240,253,244,0.85)', borderpad: 4,
        bordercolor: '#BBF7D0', borderwidth: 1,
      },
      {
        x: qLabelX_right, y: qLabelY_top,
        text: '<b>Sleeper</b><br><span style="font-size:10px">Underplayed but winning</span>',
        showarrow: false, xanchor: 'center', yanchor: 'top',
        font: { size: 11, color: PALETTE.primary },
        bgcolor: 'rgba(239,246,255,0.85)', borderpad: 4,
        bordercolor: '#BFDBFE', borderwidth: 1,
      },
      {
        x: qLabelX_left, y: qLabelY_bot,
        text: '<b>Overplayed</b><br><span style="font-size:10px">Popular but struggling</span>',
        showarrow: false, xanchor: 'center', yanchor: 'bottom',
        font: { size: 11, color: '#B45309' },
        bgcolor: 'rgba(255,251,235,0.85)', borderpad: 4,
        bordercolor: '#FDE68A', borderwidth: 1,
      },
      {
        x: qLabelX_right, y: qLabelY_bot,
        text: '<b>Fringe</b><br><span style="font-size:10px">Rare &amp; struggling</span>',
        showarrow: false, xanchor: 'center', yanchor: 'bottom',
        font: { size: 11, color: PALETTE.muted },
        bgcolor: 'rgba(249,250,251,0.85)', borderpad: 4,
        bordercolor: PALETTE.border, borderwidth: 1,
      },
    ];

    const layout = {
      margin: {
        l: fullscreen ? 64 : 52,
        r: 24,
        t: fullscreen ? 16 : 28,
        b: fullscreen ? 180 : 54,
      },
      paper_bgcolor: 'rgba(0,0,0,0)',
      plot_bgcolor: 'rgba(0,0,0,0)',
      xaxis: xAxis,
      yaxis: {
        title: { text: 'Win Rate (%)', font: { size: fullscreen ? 14 : 12, color: PALETTE.muted } },
        gridcolor: PALETTE.border,
        zerolinecolor: PALETTE.border,
        range: [yMin, yMax],
        tickfont: { color: PALETTE.muted, size: fullscreen ? 13 : 11 },
        ticksuffix: '%',
        fixedrange: true,
      },
      hoverlabel: { bgcolor: '#fff', bordercolor: PALETTE.border, font: { family: 'Inter', size: 13, color: '#111827' } },
      shapes: [
        {
          type: 'line', x0: xMid, x1: xMid, y0: yMin, y1: yMax,
          line: { color: '#CBD5E1', width: 1.5, dash: 'dot' },
        },
        {
          type: 'line', x0: 0, x1: xMax, y0: yMid, y1: yMid,
          line: { color: '#CBD5E1', width: 1.5, dash: 'dot' },
        },
      ],
      annotations: quadrantAnnotations,
      showlegend: false,
      font: { family: 'Inter' },
    };

    Plotly.newPlot(host, [trace], layout, PLOTLY_CONFIG);

    host.on && host.on('plotly_click', (ev) => {
      const pt = ev.points && ev.points[0];
      if (pt && pt.customdata) {
        window.location.href = '/decks/' + encodeURIComponent(pt.customdata);
      }
    });
  }

  function matrixCellColor(wr) {
    if (wr == null) return '#F9FAFB';
    if (wr >= 60) return '#16A34A';
    if (wr >= 55) return '#4ADE80';
    if (wr >= 50) return '#A7F3D0';
    if (wr >= 45) return '#E5E7EB';
    if (wr >= 40) return '#FCA5A5';
    return '#EF4444';
  }
  function matrixTextColor(wr) {
    if (wr == null) return '#9CA3AF';
    if (wr >= 55 || wr < 45) return '#0F172A';
    return '#374151';
  }

  function matrix(divId, data) {
    const host = document.getElementById(divId);
    if (!host) return;
    if (!window.Plotly) {
      setTimeout(() => matrix(divId, data), 200);
      return;
    }
    if (!data || !data.archetypes || !data.archetypes.length) {
      host.innerHTML = '<div class="muted" style="padding:14px">Not enough match data yet for a matchup matrix.</div>';
      return;
    }
    const arches = data.archetypes;
    const cols = arches.length;
    const grid = document.createElement('div');
    grid.className = 'matrix-grid';
    grid.style.gridTemplateColumns = '160px repeat(' + cols + ', minmax(56px, 1fr))';

    function archName(a) { return (a && typeof a === 'object') ? a.name : a; }
    function archImg(a)  { return (a && typeof a === 'object') ? (a.card_image_url || null) : null; }
    function archCat(a)  { return (a && typeof a === 'object') ? (a.card_category || null) : null; }
    const CAT_SLUG = { trainer: 'trainer', energy: 'energy', item: 'item' };
    function makeCatBadge(category) {
      if (!category) return null;
      const slug = CAT_SLUG[category.toLowerCase()] || 'other';
      const span = document.createElement('span');
      span.className = 'arch-cat-badge badge-cat-' + slug;
      span.textContent = category;
      return span;
    }

    grid.appendChild(emptyCell());
    arches.forEach(a => {
      const name = archName(a);
      const url  = archImg(a);
      const wrap = document.createElement('div');
      wrap.className = 'matrix-col-label-wrap';
      wrap.title = name;
      if (url) {
        const img = document.createElement('img');
        img.className = 'arch-thumb matrix-col-thumb';
        img.src = url;
        img.alt = '';
        img.loading = 'lazy';
        if (img.complete && img.naturalWidth) {
          img.classList.add('loaded');
        } else {
          img.onload  = () => img.classList.add('loaded');
          img.onerror = () => img.classList.add('loaded');
        }
        wrap.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'arch-thumb arch-thumb-ph matrix-col-thumb';
        wrap.appendChild(ph);
      }
      const txt = document.createElement('span');
      txt.className = 'matrix-col-text';
      txt.textContent = name;
      wrap.appendChild(txt);
      const colBadge = makeCatBadge(archCat(a));
      if (colBadge) wrap.appendChild(colBadge);
      grid.appendChild(wrap);
    });

    arches.forEach((rowArch, i) => {
      const rowName = archName(rowArch);
      const rowUrl  = archImg(rowArch);
      const lab = document.createElement('div');
      lab.className = 'matrix-axis-label';
      lab.title = rowName;
      if (rowUrl) {
        const img = document.createElement('img');
        img.className = 'arch-thumb';
        img.src = rowUrl;
        img.alt = '';
        img.loading = 'lazy';
        if (img.complete && img.naturalWidth) {
          img.classList.add('loaded');
        } else {
          img.onload  = () => img.classList.add('loaded');
          img.onerror = () => img.classList.add('loaded');
        }
        lab.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'arch-thumb arch-thumb-ph';
        lab.appendChild(ph);
      }
      const txt = document.createElement('span');
      txt.className = 'matrix-row-text';
      txt.textContent = rowName;
      lab.appendChild(txt);
      const rowBadge = makeCatBadge(archCat(rowArch));
      if (rowBadge) lab.appendChild(rowBadge);
      grid.appendChild(lab);
      arches.forEach((colArch, j) => {
        const colName = archName(colArch);
        const cell = document.createElement('div');
        const m = data.matrix[i][j];
        if (i === j) {
          cell.className = 'matrix-cell diag';
          cell.textContent = '—';
        } else if (m.win_rate == null) {
          cell.className = 'matrix-cell empty';
          cell.title = 'Insufficient data (' + m.games + ' games)';
          cell.innerHTML = '<span class="wr">—</span><span class="rec">' + m.games + ' games</span>';
        } else {
          cell.className = 'matrix-cell';
          cell.style.background = matrixCellColor(m.win_rate);
          cell.style.color = matrixTextColor(m.win_rate);
          cell.innerHTML = '<span class="wr">' + m.win_rate.toFixed(0) + '%</span>' +
            '<span class="rec">' + m.wins + 'W–' + m.losses + 'L' +
            (m.ties ? '–' + m.ties + 'T' : '') + '</span>';
          cell.title = rowName + ' vs ' + colName + ': ' + m.win_rate.toFixed(1) + '% (' + m.games + ' games)';
          cell.addEventListener('click', () => {
            if (window.MetaScope && MetaScope.dashboard && MetaScope.dashboard.openMatchupModal) {
              MetaScope.dashboard.openMatchupModal(rowName, colName);
            }
          });
        }
        grid.appendChild(cell);
      });
    });

    host.innerHTML = '';
    host.appendChild(grid);
  }

  function emptyCell() {
    const c = document.createElement('div');
    c.style.background = 'transparent';
    return c;
  }

  // ---------- Donut (card-type breakdown) ----------
  const TYPE_COLORS = {
    Pokemon: '#3B82F6',
    Trainer: '#F97316',
    Energy:  '#EAB308',
    Other:   '#9CA3AF',
  };

  function donut(divId, items, opts) {
    opts = opts || {};
    const host = document.getElementById(divId);
    if (!host) return;
    if (!window.Plotly) {
      setTimeout(() => donut(divId, items, opts), 200);
      return;
    }
    if (!items || !items.length) {
      host.innerHTML = '<div class="muted" style="padding:14px">No decklist data yet.</div>';
      return;
    }
    const labels = items.map(i => i.label);
    const values = items.map(i => i.value);
    const total = values.reduce((s, v) => s + v, 0);
    const colors = labels.map(l => TYPE_COLORS[l] || PALETTE.muted);
    const trace = {
      type: 'pie', labels, values, hole: 0.55,
      marker: { colors, line: { color: '#fff', width: 2 } },
      textinfo: 'label+percent',
      textposition: 'outside',
      hovertemplate: '<b>%{label}</b><br>%{value} cards · %{percent}<extra></extra>',
      sort: false,
    };
    const layout = {
      margin: { l: 10, r: 10, t: 10, b: 10 },
      paper_bgcolor: 'rgba(0,0,0,0)',
      showlegend: false,
      height: opts.height || 260,
      annotations: [{
        text: '<b>' + total + '</b><br><span style="font-size:11px;color:#6B7280">total cards</span>',
        showarrow: false, x: 0.5, y: 0.5, font: { size: 18, color: PALETTE.text },
      }],
      font: { family: 'Inter' },
    };
    Plotly.newPlot(host, [trace], layout, PLOTLY_CONFIG);
  }

  // ---------- Standings histogram bar ----------
  function standingsBar(divId, buckets, opts) {
    opts = opts || {};
    const host = document.getElementById(divId);
    if (!host) return;
    if (!window.Plotly) {
      setTimeout(() => standingsBar(divId, buckets, opts), 200);
      return;
    }
    if (!buckets || !buckets.length) {
      host.innerHTML = '<div class="muted" style="padding:14px">No standings data yet.</div>';
      return;
    }
    const xs = buckets.map(b => b.label || b.bucket);
    const ys = buckets.map(b => b.count);
    const colors = buckets.map(b => {
      const lab = b.label || b.bucket || '';
      if (/unranked/i.test(lab)) return PALETTE.muted;
      if (/^1[\u2013-]8$|^Top.?8$/.test(lab)) return PALETTE.success;
      return PALETTE.primary;
    });
    const trace = {
      type: 'bar', x: xs, y: ys, marker: { color: colors, line: { width: 0 } },
      text: ys.map(v => v > 0 ? String(v) : ''),
      textposition: 'outside',
      hovertemplate: '<b>%{x}</b><br>%{y} pilots<extra></extra>',
    };
    const layout = {
      margin: { l: 40, r: 16, t: 20, b: 50 },
      paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: 'rgba(0,0,0,0)',
      height: opts.height || 260,
      xaxis: { tickfont: { color: PALETTE.muted, size: 11 }, fixedrange: true },
      yaxis: { gridcolor: PALETTE.border, tickfont: { color: PALETTE.muted, size: 11 },
               fixedrange: true, rangemode: 'tozero' },
      showlegend: false,
      font: { family: 'Inter' },
    };
    Plotly.newPlot(host, [trace], layout, PLOTLY_CONFIG);
  }

  window.MetaScopeCharts = { scatter, matrix, donut, standingsBar };
})();
