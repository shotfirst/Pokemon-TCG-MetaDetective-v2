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
    modeBarButtonsToRemove: [
      'zoom2d','pan2d','select2d','lasso2d','zoomIn2d','zoomOut2d','autoScale2d','resetScale2d',
      'hoverClosestCartesian','hoverCompareCartesian','toggleSpikelines',
    ],
  };

  function colorFor(score) {
    // map 0..100 to gradient
    const t = Math.max(0, Math.min(1, score / 100));
    if (t > 0.7) return PALETTE.success;
    if (t > 0.45) return PALETTE.primary;
    if (t > 0.3) return PALETTE.warning;
    return PALETTE.danger;
  }

  function quadrantShapes(usageMid, wrMid) {
    return [
      { type: 'line', x0: usageMid, x1: usageMid, y0: 0, y1: 100, line: { color: PALETTE.border, width: 1, dash: 'dot' } },
      { type: 'line', x0: 0, x1: 100, y0: wrMid, y1: wrMid, line: { color: PALETTE.border, width: 1, dash: 'dot' } },
    ];
  }

  function quadrantAnnotations(usageMid, wrMid, xMax, yMax) {
    return [
      { x: xMax, y: yMax, text: 'Meta Staple', showarrow: false, xanchor: 'right', yanchor: 'top',
        font: { size: 11, color: PALETTE.muted } },
      { x: 0, y: yMax, text: 'Sleeper', showarrow: false, xanchor: 'left', yanchor: 'top',
        font: { size: 11, color: PALETTE.muted } },
      { x: xMax, y: 0, text: 'Overplayed', showarrow: false, xanchor: 'right', yanchor: 'bottom',
        font: { size: 11, color: PALETTE.muted } },
      { x: 0, y: 0, text: 'Fringe', showarrow: false, xanchor: 'left', yanchor: 'bottom',
        font: { size: 11, color: PALETTE.muted } },
    ];
  }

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
    // Label only the top-N by usage to avoid overlap; in fullscreen show more.
    const labelTopN = opts.labelTopN != null
      ? opts.labelTopN
      : (fullscreen ? 12 : 6);

    const indexed = stats.map((s, i) => ({ s, i }));
    const sortedByUsage = indexed.slice().sort((a, b) => b.s.usage_share - a.s.usage_share);
    const labelSet = new Set(sortedByUsage.slice(0, labelTopN).map(x => x.i));
    if (highlight) {
      stats.forEach((s, i) => {
        if ((s.archetype || '').toLowerCase().includes(highlight)) labelSet.add(i);
      });
    }

    const xs = stats.map(s => s.usage_share);
    const ys = stats.map(s => s.win_rate);
    const sizeBoost = fullscreen ? 1.3 : 1;
    const sizes = stats.map(s => Math.max(12, Math.min(80, Math.sqrt(s.player_count) * 8 * sizeBoost)));
    const colors = stats.map((s, i) => {
      if (highlight && (s.archetype || '').toLowerCase().includes(highlight)) return PALETTE.secondary;
      return colorFor(s.consistency_score);
    });
    const opacities = stats.map((s, i) => {
      if (!highlight) return 0.78;
      return (s.archetype || '').toLowerCase().includes(highlight) ? 0.95 : 0.25;
    });
    const labels = stats.map(s => s.archetype);
    const visibleLabels = stats.map((s, i) => labelSet.has(i) ? s.archetype : '');
    const text = stats.map(s =>
      '<b>' + s.archetype + '</b><br>' +
      'Players: ' + s.player_count + '<br>' +
      'Usage: ' + s.usage_share.toFixed(1) + '%<br>' +
      'Win rate: ' + s.win_rate.toFixed(1) + '%<br>' +
      'Avg place: ' + (s.avg_placing != null ? s.avg_placing.toFixed(1) : '—') + '<br>' +
      'Day 2: ' + s.day2_conversion.toFixed(0) + '%<br>' +
      'Consistency: ' + s.consistency_score.toFixed(0) +
      (s.variant_count && s.variant_count > 1 ? '<br>Variants merged: ' + s.variant_count : '')
    );
    const xMax = Math.max(20, Math.max.apply(null, xs) * 1.2);
    const yMax = Math.max(70, Math.max.apply(null, ys) * 1.1);
    const usageMid = xMax * 0.4;
    const wrMid = 50;

    const trace = {
      x: xs, y: ys, mode: 'markers+text', type: 'scatter',
      text: visibleLabels, textposition: 'top center',
      textfont: { size: fullscreen ? 12 : 10, color: PALETTE.text, family: 'Inter' },
      hovertext: text, hovertemplate: '%{hovertext}<extra></extra>',
      marker: {
        size: sizes,
        color: colors,
        opacity: opacities,
        line: { color: '#fff', width: 1.5 },
      },
      customdata: labels,
    };

    const layout = {
      margin: { l: fullscreen ? 70 : 50, r: 20, t: 20, b: fullscreen ? 60 : 48 },
      paper_bgcolor: 'rgba(0,0,0,0)',
      plot_bgcolor: 'rgba(0,0,0,0)',
      xaxis: {
        title: { text: 'Usage share (%)', font: { size: fullscreen ? 14 : 12, color: PALETTE.muted } },
        gridcolor: PALETTE.border, zerolinecolor: PALETTE.border, range: [0, xMax],
        tickfont: { color: PALETTE.muted, size: fullscreen ? 13 : 11 },
      },
      yaxis: {
        title: { text: 'Win rate (%)', font: { size: fullscreen ? 14 : 12, color: PALETTE.muted } },
        gridcolor: PALETTE.border, zerolinecolor: PALETTE.border, range: [0, yMax],
        tickfont: { color: PALETTE.muted, size: fullscreen ? 13 : 11 },
      },
      hoverlabel: { bgcolor: '#fff', bordercolor: PALETTE.border, font: { family: 'Inter' } },
      shapes: quadrantShapes(usageMid, wrMid),
      annotations: quadrantAnnotations(usageMid, wrMid, xMax, yMax),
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
    if (!data || !data.archetypes || !data.archetypes.length) {
      host.innerHTML = '<div class="muted" style="padding:14px">Not enough match data yet for a matchup matrix.</div>';
      return;
    }
    const arches = data.archetypes;
    const cols = arches.length;
    const grid = document.createElement('div');
    grid.className = 'matrix-grid';
    grid.style.gridTemplateColumns = '160px repeat(' + cols + ', minmax(56px, 1fr))';

    // Header row: empty + col labels
    grid.appendChild(emptyCell());
    arches.forEach(a => {
      const c = document.createElement('div');
      c.className = 'matrix-col-label';
      c.textContent = a;
      c.title = a;
      grid.appendChild(c);
    });

    arches.forEach((row, i) => {
      const lab = document.createElement('div');
      lab.className = 'matrix-axis-label';
      lab.textContent = row;
      lab.title = row;
      grid.appendChild(lab);
      arches.forEach((col, j) => {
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
          cell.title = row + ' vs ' + col + ': ' + m.win_rate.toFixed(1) + '% (' + m.games + ' games)';
          cell.addEventListener('click', () => {
            if (window.MetaScope && MetaScope.dashboard && MetaScope.dashboard.openMatchupModal) {
              MetaScope.dashboard.openMatchupModal(row, col);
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
    Pokemon: '#3B82F6',   // blue
    Trainer: '#F97316',   // orange
    Energy:  '#EAB308',   // yellow
    Other:   '#9CA3AF',   // gray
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
    // Highlight Top-8 with success color, "Unranked" muted, others primary.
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
