/* deck-p1.js: the deck page below the first screen, on the ground (space.css, art.css) and the kit (ui-kit.css).
   Package P1 of wave 2. It owns: best and worst matchups (tiles), the five matchup rows, the full views
   ?view=matchups and ?view=rounds, the version rows and The numbers. The numbers themselves come from
   MetaScope.deckDetail (main.js); nothing is counted here. Law: study/COMPONENT-LOGIC.md. */
(function () {
  'use strict';
  const MS = window.MetaScope, D = MS && MS.deckDetail; if (!D) return;
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = v => Number(v || 0).toLocaleString('en-US');
  const one = v => Number(v).toFixed(1);
  const href = name => '/decks/' + encodeURIComponent(name);
  const typeOf = name => (window.MetaArt && MetaArt.typeOf(name)) || 'colorless';

  /* ---------- Pictures: every row and tile that carries a deck shows its art ---------- */
  // The deck's own answer names the picture of every deck in its rows (detail.pictures), so nothing waits for a second request.
  // Only a name that answer does not hold (a round row of another scope) asks the deck list of this division, once.
  const pics = {}; let asked = null;
  function askPics() {
    if (!asked) asked = fetch('/api/decks?division=' + encodeURIComponent((MS.utils && MS.utils.getDivision && MS.utils.getDivision()) || 'masters') + '&merge=family')
      .then(r => (r.ok ? r.json() : {})).then(j => { ((j && j.data) || []).forEach(r => { if (r.card_image_url) pics[r.archetype] = r.card_image_url; }); }).catch(() => {});
    return asked;
  }
  function picOf(name) {
    const own = (D.state.detail || {}).pictures || {};
    if (own[name]) return own[name];
    if (name === D.state.archetype && ((D.state.detail || {}).summary || {}).card_image_url) return D.state.detail.summary.card_image_url;
    return pics[name] || '';
  }
  // The art box of a row or a tile. The whole card file; the part crops to the artwork window.
  const artBox = (name, cls) => '<span class="' + cls + ' art" data-type="' + typeOf(name) + '" data-p1-art="' + esc(name) + '"><span class="art-name">' + esc(name) + '</span></span>';
  function fillArt(host, px) {
    if (!host) return;
    const put = late => { let missing = false; host.querySelectorAll('[data-p1-art]').forEach(box => {
      if (box._asked) return;
      const url = picOf(box.getAttribute('data-p1-art')); if (!url) { missing = true; return; }
      box._asked = true;
      const img = new Image(); img.alt = ''; img.decoding = 'async';
      img.onload = () => { box.textContent = ''; box.appendChild(img); img.classList.add('is-in'); };
      if (window.MetaArt) MetaArt.sized(img, url, px || 96); else img.src = url;
    }); if (missing && !late) askPics().then(() => put(true)); };
    put(false);
  }
  // The art of one card (a version's deciding card), by the app's own card loader.
  function fillCards(host) {
    if (!host || !MS.loadCardImage) return;
    host.querySelectorAll('[data-p1-card]').forEach(box => {
      let hint; try { hint = JSON.parse(box.getAttribute('data-p1-card')); } catch (e) { return; }
      MS.loadCardImage(hint, null).then(res => {
        if (!res || !res.url || box.querySelector('img')) return;
        const img = new Image(); img.alt = ''; img.decoding = 'async';
        img.onload = () => { box.textContent = ''; box.appendChild(img); img.classList.add('is-in'); };
        if (window.MetaArt) MetaArt.sized(img, res.url, 96); else img.src = res.url;
      });
    });
  }

  /* ---------- One matchup as Row M: picture, name, bar, one number; opens in place ---------- */
  const tone = r => (r.mirror || !r.eligible ? 'even' : r.bucket === 'favorable' ? 'win' : r.bucket === 'unfavorable' ? 'lose' : 'even');
  function matchupRow(r, o) {
    o = o || {};
    const name = r.mirror && o.mirrorWord ? 'Mirror' : r.display_name || r.opponent, t = o.tone || tone(r), rate = r.mirror && r.wins == null ? 50 : Number(r.win_rate);
    const few = !r.mirror && !r.eligible, lift = (D.state.detail || {}).card_lift_available;
    // Wins, losses and ties are one bar with its words on it; the rounds are nine marks with their sentence (space.css, the fact part).
    const meets = (o.faces != null ? MS.ui.faces(o.faces).replace('~', '') : MS.ui.faces(D._faces(r)).replace('~', '')) + ' of ' + (o.rounds || D._rounds()) + ' rounds';
    const facts = (r.wins != null ? MS.ui.recordBar(r.wins, r.losses, r.ties) : MS.ui.factGrid([['Games', num(r.games)]].concat(r.mirror && r.ties != null ? [['Ties', num(r.ties)]] : []))) + MS.ui.roundMarks(meets);
    return '<li><details class="row-m" data-type="' + typeOf(r.opponent) + '" data-object="matchup:' + esc(r.opponent) + '" data-opp="' + esc(r.opponent) + '">' +
      '<summary class="item" data-does="fold">' + artBox(r.opponent, 'item-media') +
      '<span class="item-content' + (o.line || few ? ' item-content--fact' : '') + '"><span class="item-title">' + esc(name) + '</span>' +
      (o.line || few ? '<span class="item-desc">' + esc(o.line || 'few games') + '</span>' : '') + ('<span class="bar bar--' + t + '"><i style="width:' + Math.max(2, Math.min(100, rate)).toFixed(1) + '%"></i><u style="left:50%"></u></span>') + '</span>' +
      '<span class="item-actions"><span class="row-num' + (few || o.plain ? '' : t === 'win' ? ' t-win' : t === 'lose' ? ' t-lose' : '') + '">' + (o.whole ? Math.round(rate) : one(rate)) + '%' + (o.line || few ? MS.ui.rowUnit('won') : '') + '</span><i class="row-chev" aria-hidden="true"></i></span></summary>' +
      '<div class="row-more">' + facts +
      '<div class="p1-halves"><a class="btn btn-secondary btn-lg" data-does="go" href="' + href(r.opponent) + '"><span class="t-clip" aria-hidden="true">Open deck</span><span class="sr-only">Open ' + esc(r.mirror ? D._name() : name) + '</span></a>' +
      (lift ? '<button class="btn btn-secondary btn-lg" type="button" data-does="over" aria-haspopup="dialog" data-p1-cards="' + esc(r.opponent) + '">Cards</button>' : '<button class="btn btn-secondary btn-lg" type="button" data-does="over" aria-haspopup="dialog" data-p1-games="' + esc(r.opponent) + '">Games</button>') +
      '</div></div></details></li>';
  }
  // One row open at a time in a list; the two buttons of the opened row.
  function wireRows(host, grain) {
    if (!host || host._p1) return; host._p1 = true;
    host.addEventListener('toggle', e => { const d = e.target; if (d.open && d.matches && d.matches('details.row-m')) host.querySelectorAll('details.row-m[open]').forEach(x => { if (x !== d) x.open = false; }); }, true);
    host.addEventListener('click', e => {
      const c = e.target.closest('[data-p1-cards]'), g = e.target.closest('[data-p1-games]');
      if (c) D.openCardSheet(null, c, c.getAttribute('data-p1-cards'), grain && grain());
      else if (g) D.openPair(g.getAttribute('data-p1-games'), g, null, grain && grain());
    });
  }

  /* ---------- 3 Best and worst matchups: two tiles a side ---------- */
  const FOUR = window.matchMedia('(min-width: 1024px)');
  FOUR.addEventListener('change', () => { if (D.state.detail) renderPairs(); });
  function renderPairs() {
    const host = $('ref-pairs'), sec = $('ref-beats'), h = $('ref-beats-h'); if (!host || !sec) return;
    const sg = D._isUnknown() || !D._namedMatchups().length ? {} : D._signals('family');
    const top = rows => (rows || []).filter(r => r.clear).slice(0, 2), win = top(sg.favorable), lose = top(sg.unfavorable);
    sec.hidden = !win.length && !lose.length; if (sec.hidden) { host.textContent = ''; return; }
    const nm = r => r.display_name || r.opponent;
    if (h) h.textContent = win.length && lose.length ? 'Beats ' + nm(win[0]) + '. Loses to ' + nm(lose[0]) + '.' : win.length ? 'Beats ' + nm(win[0]) + '.' : 'Loses to ' + nm(lose[0]) + '.';
    const tile = (r, word, cls) => '<a class="tile lit" href="' + href(r.opponent) + '" data-type="' + typeOf(r.opponent) + '" data-object="matchup:' + esc(r.opponent) + '" data-does="over" aria-haspopup="dialog" data-opp="' + esc(r.opponent) + '">' +
      artBox(r.opponent, '') + '<span class="tile-text"><span class="t-label">' + word + '</span><span class="tile-name"><span class="t-clip">' + esc(nm(r)) + '</span><i class="row-chev row-chev--go" aria-hidden="true"></i></span><span class="tile-num ' + cls + '">' + Math.round(r.win_rate) + '%</span></span></a>';
    // Two columns: what it beats at the left, what beats it at the right. Wide, four in one line: the order of the eye is the order of the Tab key.
    const out = [], four = FOUR.matches;
    if (four) {
      const put = html => out.push(html.replace(/^<(a|span) /, '<$1 style="order:0" ')), gap = '<span class="p1-gap" aria-hidden="true"></span>';
      win.forEach(r => put(tile(r, 'Beats', 't-win'))); if (win.length === 1 && lose.length) put(gap);
      lose.forEach(r => put(tile(r, 'Loses to', 't-lose')));
    }
    else for (let i = 0; i < 2; i++) { if (win[i]) out.push(tile(win[i], 'Beats', 't-win')); else if (lose[i] && win.length) out.push('<span class="p1-gap" aria-hidden="true"></span>'); if (lose[i]) out.push(tile(lose[i], 'Loses to', 't-lose')); }
    host.innerHTML = out.join('');
    host.onclick = e => { if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; const a = e.target.closest('a.tile[data-opp]'); if (!a) return; e.preventDefault(); D.openPair(a.dataset.opp, a, null, 'family'); };
    fillArt(host, 180);
  }

  /* ---------- 5 Matchups: five rows, then the full view ---------- */
  const origSignals = D._renderSignals;
  D._fitSignals = function () {};
  D._renderSignals = function () {
    const body = $('signals-body'), all = this._namedMatchups(), h = $('ref-matchups-h');
    renderPairs();
    if (!body || !all.length || this._isUnknown()) { if (h) h.textContent = 'Matchups'; return origSignals.call(this); }
    const cols = document.querySelector('.deck-columns'); if (cols) cols.classList.toggle('is-nocall', this._nothingToCall());
    const sg = this._signals(), lose = (sg.unfavorable || []), win = (sg.favorable || []);
    const n = win.filter(r => r.clear).length, m = lose.filter(r => r.clear).length;
    const ws = (k, good) => k + ' clear ' + (good ? 'good' : 'bad') + (k === 1 ? ' matchup' : ' matchups');
    if (h) h.textContent = n && m ? n + ' clear good ' + (n === 1 ? 'matchup' : 'matchups') + ', ' + m + ' clear bad ' + (m === 1 ? 'one' : 'ones') : n ? ws(n, true) : m ? ws(m, false) : 'No clear matchup yet';
    const arrive = this._p1Arrived ? '' : ' is-arriving'; this._p1Arrived = true;   // the entrance plays once, not at every new answer
    // Phone: five at rest, what costs most first, then what helps most. Wide: two columns, five a side.
    // Without a clear one on either side: the most met, in one list.
    const quota = { hard: Math.min(3, lose.length), good: 0 }; quota.good = Math.min(win.length, 5 - quota.hard); quota.hard = Math.min(lose.length, 5 - quota.good);
    const side = (key, word, rows, none) => '<div class="c6 p1-side p1-side--' + key + '"><h3 class="t-strong p1-wide">' + word + '</h3>' +
      (rows.length ? '<ul class="item-group rows rows--m' + arrive + '">' + rows.slice(0, 5).map((r, i) => matchupRow(r).replace('<li>', i >= quota[key] ? '<li class="p1-wide">' : '<li>')).join('') + '</ul>'
        : '<p class="t-body p1-wide p1-none">' + none + '</p>') + '</div>';
    const most = all.filter(r => !r.mirror).slice(0, 5);
    body.innerHTML = (lose.length || win.length
      ? '<div class="g12 p1-sides">' + side('hard', 'Hard for it', lose, 'No deck beats it often enough to call yet.') + side('good', 'Good for it', win, 'No clear good matchup yet.') + '</div>'
      : '<ul class="item-group rows rows--m' + arrive + ' p1-most">' + most.map(r => matchupRow(r)).join('') + '</ul>') +
      '<a class="btn btn-secondary btn-xl btn-block see-all" id="matchups-see-all" data-does="go" data-p1-view="matchups" href="' + viewUrl('matchups') + '">See all ' + all.length + ' matchups</a>';
    wireRows(body, () => this._grain());
    fillArt(body, 96);
    if (view() === 'matchups') renderMatchupView();
  };
  // The old table of the sheet is gone: the view draws the same rows.
  D.renderMatchupTable = function () { if (view() === 'matchups') renderMatchupView(); };
  D.openMatchupSheet = function (opener, filter) { const s = $('matchup-search'); if (filter && s) s.value = ''; this.state.matchupFilter = filter || this.state.matchupFilter || 'signals'; go('matchups'); };

  /* ---------- Full views with an address: ?view=matchups, ?view=rounds. Back returns to the page. ---------- */
  const VIEWS = ['matchups', 'rounds'];
  function view() { try { const v = new URL(location.href).searchParams.get('view'); return VIEWS.indexOf(v) >= 0 ? v : ''; } catch (e) { return ''; } }
  function viewUrl(v) { const u = new URL(location.href); if (v) u.searchParams.set('view', v); else u.searchParams.delete('view'); u.searchParams.delete('open'); return u.pathname + u.search; }
  let keepY = 0;
  function go(v) {
    if (view() === v) return show();
    if (v) { keepY = window.scrollY; history.pushState({ p1View: v }, '', viewUrl(v)); }
    else if ((history.state || {}).p1View) return history.back();       // Back closes the view
    else history.replaceState(history.state, '', viewUrl(''));
    show();
  }
  function show() {
    const v = view(), main = $('main'); if (!main) return;
    if (v) main.setAttribute('data-p1-view', v); else main.removeAttribute('data-p1-view');
    VIEWS.forEach(k => { const s = $('view-' + k); if (s) s.hidden = k !== v; });
    document.querySelectorAll('[data-p1-back]').forEach(b => { const t = b.querySelector('[data-text]'); if (t) t.textContent = D._name(); b.setAttribute('href', viewUrl('')); });
    if (v === 'matchups' && D.state.detail) { if (D.state.matchupSort === undefined) D.state.matchupSort = 'faced'; D.state.matchupFilter = D.state.matchupFilter || 'signals'; renderMatchupView(); }
    if (v === 'rounds' && D.state.detail) openRounds();
    window.scrollTo(0, v ? 0 : keepY);
  }
  addEventListener('popstate', show);
  document.addEventListener('click', e => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest('a[data-p1-view], button[data-p1-view], [data-p1-back]'); if (!a) return;   // <main> wears data-p1-view too while a view is open: it is no door
    e.preventDefault(); go(a.hasAttribute('data-p1-back') ? '' : a.getAttribute('data-p1-view'));
  });

  /* ---------- ?view=matchups: search, filter, sort, families or versions; every row opens in place ---------- */
  const FILTERS = [['signals', 'Key matchups'], ['wins', 'Wins'], ['struggles', 'Losses'], ['even', 'Even'], ['thin', 'Few games'], ['all', 'All']];
  let shown = 25;
  function renderMatchupView() {
    const host = $('vm-rows'); if (!host || !D.state.detail) return;
    const st = D.state, ui = MS.ui, all = D._oneMirror(D._namedMatchups());
    const sg = Object.assign({ favorable: [], unfavorable: [] }, D._signals(), { all });
    const filter = st.matchupFilter || 'signals', q = (($('matchup-search') || {}).value || '').trim();
    let rows = filter === 'signals' ? (sg.favorable || []).slice(0, 12).concat((sg.unfavorable || []).slice(0, 6)) : filter === 'wins' ? sg.favorable || [] : filter === 'struggles' ? sg.unfavorable || []
      : filter === 'even' ? all.filter(r => r.bucket === 'even' && !r.mirror) : filter === 'thin' ? all.filter(r => r.games < ui.THIN_GAMES && !r.mirror) : all;
    if (q) rows = all.filter(r => ui.matchesWords(r.opponent + ' ' + (r.display_name || '') + (r.mirror ? ' mirror ' + (r.names || '') : ''), q));
    const mode = st.matchupSort, by = (f, d) => (a, b) => d * (f(a) - f(b)) || b.games - a.games;
    if (mode === 'faced') rows = rows.slice().sort(by(r => r.opp_share, -1));
    else if (mode === 'rate') rows = rows.slice().sort(by(r => r.win_rate, filter === 'struggles' ? 1 : -1));
    else if (mode === 'swing') rows = rows.slice().sort(by(r => r.opp_share * Math.abs(r.win_rate - 50), -1));
    else { const key = st.sortKey || 'games', dir = st.sortDir === 'asc' ? 1 : -1; rows = rows.slice().sort(key === 'opponent' ? (a, b) => dir * String(a.opponent).localeCompare(String(b.opponent)) : by(r => (key === 'rounds_of_9' ? D._faces(r) : Number(r[key]) || 0), dir)); }
    // A rate sort ranks what has the games behind it; the rest follow.
    if (mode === 'rate' || mode === 'swing' || (!mode && st.sortKey === 'win_rate')) rows = rows.filter(r => r.eligible || r.mirror).concat(rows.filter(r => !r.eligible && !r.mirror));
    const fsel = $('vm-filter'), ssel = $('matchup-sort-one');
    if (fsel) fsel.value = filter; if (ssel) ssel.value = mode || (st.sortKey || 'games') + ':' + (st.sortDir || 'desc');
    const h = $('vm-h'); if (h) h.textContent = !rows.length ? 'No games in this view' : filter === 'all' && !q ? D._name() + ' against ' + rows.length + ' decks' : rows.length + (rows.length === 1 ? ' matchup shown' : ' matchups shown');
    const note = $('matchup-note'); if (note) { note.hidden = !rows.some(r => !r.eligible && !r.mirror); note.textContent = '"few games" means under ' + sg.floor_games + ' games: a hint, not a call.'; }
    if (!rows.length) {
      host.innerHTML = '<div class="empty"><div class="empty-content"><p class="empty-title" id="matchup-none">' + (q ? 'No games against \u201c' + esc(q) + '\u201d in this scope.' : 'No matchup fits this filter') + '</p></div>' +
        (q ? '' : '<div class="empty-foot"><button class="btn btn-primary btn-xl" type="button" data-does="filter" data-p1-all>Show all matchups</button></div>') + '</div>';
      if (q) D._noGames(q);
      return;
    }
    const part = rows.slice(0, shown), left = rows.length - part.length;
    host.innerHTML = '<ul class="item-group rows rows--m">' + part.map(r => matchupRow(r, { mirrorWord: true })).join('') + '</ul>' +
      (left > 0 ? '<button class="btn btn-secondary btn-xl btn-block p1-more" type="button" data-does="more" data-p1-more>Show ' + Math.min(25, left) + ' more</button>' : '');
    wireRows(host, () => D._grain());
    fillArt(host, 96);
  }
  function wireMatchupView() {
    const fsel = $('vm-filter'), ssel = $('matchup-sort-one'), search = $('matchup-search'), host = $('vm-rows');
    if (fsel) { fsel.innerHTML = FILTERS.map(f => '<option value="' + f[0] + '">' + f[1] + '</option>').join(''); fsel.addEventListener('change', () => { D.state.matchupFilter = fsel.value; shown = 25; renderMatchupView(); }); }
    if (ssel) ssel.addEventListener('change', () => { shown = 25; });   // main.js sets the sort and asks for the rows again
    if (search) search.addEventListener('input', () => { shown = 25; renderMatchupView(); });
    if (host) host.addEventListener('click', e => {
      if (e.target.closest('[data-p1-more]')) { shown += 25; renderMatchupView(); }
      if (e.target.closest('[data-p1-all]')) { D.state.matchupFilter = 'all'; renderMatchupView(); }
    });
  }

  /* ---------- ?view=rounds: who you will meet. Expected day or real rounds; Day 1 or Day 2 field; the event ---------- */
  function openRounds() {
    const st = D.state;
    st.roundField = st.roundField || 1; st.roundEvent = st.roundEvent || 'avg';
    if (!D._roundWired) {
      D._roundWired = true;
      $('round-field').addEventListener('click', e => { const b = e.target.closest('[data-field]'); if (!b) return; st.roundField = parseInt(b.dataset.field, 10); D.loadRound(); });
      $('round-event-size').addEventListener('change', e => { st.roundEvent = e.target.value; D.loadRound(); });
    }
    if (MS.deckStory && MS.deckStory.roundTabs) MS.deckStory.roundTabs(D);
    D.loadRound();
  }
  D.openRoundSheet = function () { go('rounds'); };
  D.loadRound = async function () {
    const st = this.state, rows = $('round-rows'); if (!rows) return;
    const seq = (this._roundSeq = (this._roundSeq || 0) + 1);
    document.querySelectorAll('#round-field [data-field]').forEach(b => { const on = parseInt(b.dataset.field, 10) === st.roundField; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', String(on)); });
    $('round-note').hidden = st.roundField !== 2;
    const est = $('round-est'); if (est) est.hidden = true;
    rows.innerHTML = MS.ui.skeleton(8, 72);
    let d;
    try { d = await MS.utils.api(this._roundUrl(st.roundField, st.roundEvent), { timeoutMs: 30000 }); }
    catch (e) { if (seq === this._roundSeq) MS.ui.errorState(rows, 'the round projection', () => this.loadRound()); return; }
    if (seq !== this._roundSeq) return;
    const top = d.rows.filter(r => !r.mirror)[0], h = $('vr-h');
    if (h) h.textContent = !top ? 'No rounds on file for this deck' : top.expected_faces >= 1 ? 'Expect ' + (top.display_name || top.opponent) + ' in about ' + one(top.expected_faces) + ' of ' + d.rounds + ' rounds' : 'No ' + ((d.rows || []).some(r => (r.mirror || r.is_mirror || r.opponent === d.archetype) && r.expected_faces > 1) ? 'other ' : '') + 'deck is met in more than one of ' + d.rounds + ' rounds';
    $('round-summary').textContent = 'Expected ' + one(d.expected_wins) + ' wins of ' + d.rounds + ' in ' + d.event.label + (d.event.id === 'avg' && d.event.players ? ' of ' + num(d.event.players) + ' players' : '') + '.' +
      (d.likely_low == null ? '' : ' Most runs land ' + (d.likely_low === d.likely_high ? 'on ' + d.likely_low : 'between ' + d.likely_low + ' and ' + d.likely_high) + '.');
    const sel = $('round-event-size'), cur = String(st.roundEvent);
    sel.innerHTML = '<option value="avg">Average</option>' + (d.events || []).map(e => '<option value="' + e.id + '">' + esc(this._shortEvent(e.name)) + ' (' + e.players + ' players)</option>').join('');
    sel.value = cur;
    const ee = d.everyone_else;
    rows.innerHTML = '<ul class="item-group rows rows--m">' + d.rows.map(r => matchupRow(Object.assign({}, r, { eligible: !r.estimated, bucket: this._roundBucket(r) }), {
      mirrorWord: true, faces: r.expected_faces, rounds: d.rounds, tone: r.mirror || r.estimated ? 'even' : undefined, plain: r.mirror || r.estimated,
      line: (r.estimated && !r.mirror ? 'estimate \u00b7 ' : '') + this._facesText(r.expected_faces) })).join('') + '</ul>' +
      (ee ? '<p class="t-label mod-line">Everyone else is ' + one(ee.share) + '% of the field: ' + this._facesText(ee.expected_faces) + ', ' + one(ee.win_rate) + '% won.</p>' : '');
    if (est) { est.hidden = !d.rows.some(r => r.estimated && !r.mirror); est.textContent = '"estimate" means fewer than ' + d.floor_games + ' games, so the deck\u2019s rate against the whole field stands in.'; }
    wireRows(rows, () => 'family');
    fillArt(rows, 96);
  };

  /* ---------- 8 Versions: up to three rows with the deciding card's art; a row opens in place ---------- */
  const origVersion = D.renderVersion;
  D.renderVersion = function () {
    const d = this.state.detail || {}, body = $('version-body'), sec = $('version-section');
    if (!body || !sec || !d.choices_computed || !(d.version_choices || []).length) {
      const r = origVersion.apply(this, arguments);
      const mb = $('masters-versions'); if (mb) { mb.className = 'btn btn-secondary btn-xl btn-block'; mb.dataset.does = 'more'; }
      const note = body && body.querySelector('.note-quiet');
      if (note) note.outerHTML = '<h2 class="t-heading">Versions are counted for Masters only</h2><p class="t-label mod-line">They cover Masters and All, the current meta and the last 6 weeks.</p>';
      return r;
    }
    sec.hidden = false;
    const rows = d.version_choices.slice(0, 3);
    body.innerHTML = '<ul class="item-group rows rows--m">' + rows.map((v, i) => {
      const m = String(v.with_label || v.card_name).match(/^(.*?)\s\((\d+%)\)$/), gap = Math.abs(Number(v.with_wr) - Number(v.without_wr)).toFixed(1);
      const line = v.clear ? '+' + gap + ' points ' + (v.delta_wr > 0 ? 'with it' : 'without it') : 'not clear yet';
      const facts = [['Win rate with it', one(v.with_wr) + '%'], ['Win rate without it', one(v.without_wr) + '%'], ['Players with it', num(v.with_players)], ['Players without it', num(v.without_players)], ['Share of lists', one(v.adoption) + '%']];
      return '<li><details class="row-m" data-object="version:' + esc(v.card_key) + '" data-key="' + esc(v.card_key) + '"><summary class="item" data-does="fold">' +
        '<span class="item-media art" data-p1-card="' + esc(JSON.stringify({ card_name: v.card_name, card_set: v.set_code || null, card_number: v.card_number || null })) + '"><span class="art-name">' + esc(v.card_name) + '</span></span>' +
        '<span class="item-content item-content--fact"><span class="item-title">' + esc(m ? m[1] : v.with_label || v.card_name) + '</span><span class="item-desc">' + line + '</span><span class="bar bar--' + (!v.clear ? 'even' : v.delta_wr > 0 ? 'win' : 'lose') + '" aria-hidden="true"><i style="width:' + Math.max(2, Math.min(100, Number(v.with_wr) || 0)).toFixed(1) + '%"></i><u style="left:50%"></u></span></span>' +
        '<span class="item-actions"><span class="row-num">' + one(v.with_wr) + '%' + MS.ui.rowUnit('win rate') + '</span><i class="row-chev" aria-hidden="true"></i></span></summary>' +
        '<div class="row-more"><dl class="row-facts">' + facts.map(f => '<div><dt>' + f[0] + '</dt><dd>' + f[1] + '</dd></div>').join('') + '</dl>' +
        '<button class="btn btn-secondary btn-lg btn-block" type="button" data-does="over" aria-haspopup="dialog" data-version="' + i + '">See the lists</button></div></details></li>';
    }).join('') + '</ul>' + (this._wideNote(d) ? '<p class="t-label mod-line">' + this._wideNote(d) + '</p>' : '');
    body.onclick = e => { const b = e.target.closest('[data-version]'); if (b) this.openVersion(Number(b.dataset.version), b); };
    body.addEventListener('toggle', e => { const x = e.target; if (x.open) body.querySelectorAll('details.row-m[open]').forEach(o => { if (o !== x) o.open = false; }); }, true);
    fillCards(body);
  };

  /* ---------- All versions of the deck (sheet): one row a version, with its picture; a row goes to that version's page ---------- */
  const origVers = D._renderVersions;
  D._renderVersions = function (drop) {
    const r = origVers.apply(this, arguments);
    const chips = $('deck-version-chips'); if (chips) chips.hidden = true;        // one way to the versions: the button and its sheet
    const list = $('versions-list'), v = list && list.firstChild && this._versions ? this._versions() : null; if (!v) return r;
    const name = $('deck-versions-name'), sub = $('deck-versions-sub');
    if (name) name.textContent = 'See all ' + v.rows.length + ' versions'; if (sub) sub.hidden = true;
    const share = x => (Number(x) < 0.05 ? 'under 0.1%' : one(x) + '%');
    const row = (x, label, o) => {
      if (x.card_image_url) pics[x.archetype] = pics[x.archetype] || x.card_image_url;
      const ok = MS.ui.rankable(x) && x.field_rate != null;
      const inner = artBox(x.archetype, 'item-media') + '<span class="item-content"><span class="item-title">' + esc(label) + '</span><span class="item-desc">' +
        (o.note || share(x.usage_share) + ' share, ' + num(x.player_count) + (x.player_count === 1 ? ' player' : ' players')) + '</span></span>' +
        '<span class="item-actions"><span class="row-num">' + (ok ? one(x.field_rate) + '%' + MS.ui.rowUnit('win rate') : 'few' + MS.ui.rowUnit('games')) + '</span>' + (o.href ? '<i class="row-chev row-chev--go" aria-hidden="true"></i>' : '') + '</span>';
      return o.href ? '<a class="item row-m" data-does="go" data-type="' + typeOf(x.archetype) + '" href="' + o.href + '">' + inner + '</a>' : '<div class="item row-m" data-type="' + typeOf(x.archetype) + '"' + (o.current ? ' aria-current="page"' : '') + '>' + inner + '</div>';
    };
    list.innerHTML = '<div class="item-group rows rows--m">' +
      row(v.fam, 'All versions together', v.fam.is_current ? { current: true, note: 'this page' } : { href: href(v.fam.archetype) }) +
      v.rows.map(x => x.plain ? row(x, v.name + ', plain', { note: share(x.usage_share) + ' share, no page of its own' })
        : row(x, x.full, x.is_current ? { current: true, note: 'this page, ' + share(x.usage_share) + ' share' } : { href: href(x.archetype) })).join('') + '</div>';
    const lead = document.querySelector('#versions-sheet .ver-lead'); if (lead) { lead.className = 't-label ver-lead'; lead.textContent = 'The number is the expected win rate against this field.'; }
    fillArt(list, 96);
    return r;
  };

  /* ---------- 5 Your rounds, wide: three facts under the bar, and beside it the decks met most as short rows ---------- */
  function renderMeet() {
    const facts = $('p1-round-facts'), host = $('p1-meet'), d = D.state.detail || {}, pr = d.projection;
    if (facts) {
      const f = [];
      if (pr && !D._blind) { f.push([one(pr.expected_wins), 'wins expected in ' + pr.rounds + ' rounds']); if (pr.likely_low != null) f.push([pr.likely_low === pr.likely_high ? String(pr.likely_low) : pr.likely_low + ' to ' + pr.likely_high, 'wins in most runs']); }
      const top = D._namedMatchups().filter(r => !r.mirror).sort((a, b) => D._faces(b) - D._faces(a))[0];
      if (top) f.push([MS.ui.faces(D._faces(top)).replace('~', ''), 'rounds against ' + (top.display_name || top.opponent)]);
      facts.innerHTML = f.map(x => '<div class="fact"><dt class="fact-num">' + esc(x[0]) + '</dt><dd class="fact-lab">' + esc(x[1]) + '</dd></div>').join('');
      facts.hidden = !f.length;
    }
    if (host) {
      const rows = (D._signals('family').all || []).filter(r => !MS.ui.isUnknown(r.opponent) && D._faces(r) > 0).sort((a, b) => D._faces(b) - D._faces(a)).slice(0, 4);
      host.innerHTML = rows.length ? '<h3 class="t-strong">You meet most in ' + D._rounds() + ' rounds</h3><ul class="item-group rows rows--m rows--flat">' + rows.map(r => '<li><div class="item row-m" data-type="' + typeOf(r.opponent) + '">' + artBox(r.opponent, 'item-media') +
        '<span class="item-content item-content--fact"><span class="item-title">' + esc(r.mirror ? 'Mirror' : r.display_name || r.opponent) + '</span><span class="item-desc">' + (r.mirror ? 'the same deck as yours' : !r.eligible ? 'few games' : one(r.win_rate) + '% won') + '</span><span class="bar" aria-hidden="true"><i style="width:' + Math.max(2, D._faces(r) / D._faces(rows[0]) * 100).toFixed(1) + '%"></i></span></span>' +
        '<span class="item-actions"><span class="row-num">' + MS.ui.faces(D._faces(r)).replace('~', '') + MS.ui.rowUnit('rounds') + '</span></span></div></li>').join('') + '</ul>' : '';
      fillArt(host, 96);
    }
  }
  const origRounds = D._renderRounds;
  // The bar is a picture of the day, not a row of small buttons: its blocks are plain, the one i opens how the wins spread.
  function plainBar() {
    const strip = $('rounds-strip'), why = $('p1-rounds-why'); if (!strip) return;
    strip.querySelectorAll('button.rseg').forEach(b => { const sp = document.createElement('span'); sp.className = b.className; sp.style.cssText = b.style.cssText; sp.title = b.title; sp.innerHTML = b.innerHTML; b.replaceWith(sp); });
    const all = strip.querySelector('.rounds-all'); if (all) all.remove();
    const bar = strip.querySelector('.rounds-bar'); if (bar) { bar.setAttribute('role', 'img'); }
    if (why) { why.hidden = !strip.querySelector('.wins-line'); why.onclick = () => { const w = strip.querySelector('.wins-line'); if (w) w.click(); }; }
  }
  D._renderRounds = function () { const r = origRounds.apply(this, arguments); try { plainBar(); renderMeet(); } catch (e) { /* the bar stands */ } return r; };

  /* ---------- What Day 2 players changed: flat rows with the card's art ---------- */
  D.renderDay2Delta = function () {
    const d = (this.state.detail || {}).day2_delta || {}, body = $('day2-delta-body'); if (!body) return;
    const gained = d.gained || [], lost = d.lost || [];
    if (d.reason === 'too_few') { body.innerHTML = '<p class="t-body p1-none">Fewer than 20 Day 2 lists so far. This shows once there are enough.</p>'; placeDay2(); return; }
    if (!gained.length && !lost.length) { body.innerHTML = '<p class="t-body p1-none">No card moved by much on Day 2. Day 2 lists look like everyone else\u2019s.</p>'; placeDay2(); return; }
    const row = c => '<li><div class="item row-m"><span class="item-media art" data-p1-card="' + esc(JSON.stringify({ card_name: c.card_name, card_set: c.set_code || c.card_set || null, card_number: c.card_number || null })) + '"><span class="art-name">' + esc(c.card_name) + '</span></span>' +
      '<span class="item-content"><span class="item-title">' + esc(c.card_name) + '</span><span class="item-desc">' + Math.round(c.day2_freq) + '% of Day 2 lists, ' + Math.round(c.all_freq) + '% of all</span></span>' +
      '<span class="item-actions"><span class="row-num ' + (c.delta > 0 ? 't-win' : 't-lose') + '">' + (c.delta > 0 ? '+' : '') + Math.round(c.delta) + MS.ui.rowUnit(Math.abs(Math.round(c.delta)) === 1 ? 'point' : 'points') + '</span></span></div></li>';
    body.innerHTML = '<ul class="item-group rows rows--m rows--flat">' + gained.concat(lost).slice(0, 6).map(row).join('') + '</ul><p class="t-label mod-line">Points gained or lost among lists that made Day 2.</p>';
    fillCards(body); placeDay2();
  };
  // Wide: the block stands beside the versions. Phone: inside The numbers. One node, moved when the width changes.
  const wideQ = window.matchMedia('(min-width: 1024px)');
  function placeDay2() {
    const node = $('day2-delta'), wideHome = $('p1-day2-home'), back = $('p1-day2-back'); if (!node || !wideHome || !back) return;
    // One sentence is no column (law 2): then the block stays in The numbers and the versions take the row.
    const lone = !!node.querySelector('.p1-none'), slot = $('p1-day2-slot'), pair = slot && slot.parentNode; if (pair) pair.classList.toggle('is-lone', lone);
    const to = wideQ.matches && !lone ? wideHome : back; if (node.parentNode !== to) to.appendChild(node);
  }

  /* ---------- 10 The numbers: every fact that explains or proves. Three groups of facts, divisions, where it finishes ---------- */
  function renderNumbers() {
    const host = $('p1-numbers'), d = D.state.detail || {}, s = d.summary || {}; if (!host || !d.summary) return;
    const v = D.state.viz || {}, t = s.trend || {}, txt = id => (($(id) || {}).textContent || '').trim();
    const games = Number(s.games) || 0, G = { won: [], field: [], far: [] };
    const add = (g, k, val) => { if (val && val !== '\u2014') G[g].push([k, val]); };
    add('won', 'Expected win rate', s.field_rate != null ? one(s.field_rate) + '%' : '');
    // Under the floor (30 players, 100 games) a rate says how far it can be trusted.
    const iv = games > 0 && !D._isUnknown() && !MS.ui.rankable(s) && MS.ui.interval(s.win_rate, s.games);
    add('won', 'Raw win rate', s.win_rate != null ? one(s.win_rate) + '%' + (iv ? ', likely ' + Math.round(iv.lo) + ' to ' + Math.round(iv.hi) + '%' : '') : '');
    add('won', 'Games tied', games ? Math.round((s.ties || 0) / games * 100) + '%' : '');
    add('won', 'Tier', txt('verdict-tier'));
    add('field', 'Share of the field', s.usage_share != null ? one(s.usage_share) + '%' : '');
    add('field', 'Share, last 3 events', txt('verdict-trend') + (t.baseline_share != null ? ', before that ' + one(t.baseline_share) + '%' : ''));
    add('field', 'Players', s.player_count ? num(s.player_count) : '');
    add('field', 'Sample', txt('deck-sample'));
    const types = (v.card_type_breakdown || []).filter(x => x.quantity > 0), sum = types.reduce((n, x) => n + Number(x.quantity), 0);
    add('field', 'The average 60 cards', sum ? types.map(x => one(Number(x.quantity) * 60 / sum) + ' ' + x.type).join(', ') : '');
    add('far', 'Made Day 2', s.day2_conversion != null ? one(s.day2_conversion) + '% (' + num(s.day2_count) + ' players)' : '');
    add('far', 'Top cut', s.cut_slots != null ? num(s.cut_slots) + ' places at ' + num(s.cut_events) + ' events' + (s.cut_index != null ? ', ' + Number(s.cut_index).toFixed(2) + 'x its share' : '') : '');
    add('far', 'Average place', s.avg_placing ? num(Math.round(s.avg_placing)) : '');
    const at = document.querySelector('#best-lists .best-field'); add('far', 'At the event of the best lists', at ? at.textContent.trim() : '');
    // A value of a few words stands over its label; a value that is a sentence takes the whole line under its label (.is-long).
    const col = (word, rows, first) => rows.length ? '<div class="c4"><h3 class="t-strong">' + word + '</h3>' + (first || '') + '<dl class="numbers">' + rows.slice().sort((a, b) => (String(a[1]).length > 18) - (String(b[1]).length > 18)).map(r => '<div' + (String(r[1]).length > 18 ? ' class="is-long"' : '') + '><dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd></div>').join('') + '</dl></div>' : '';
    const html = col('How it wins', G.won, games ? MS.ui.recordBar(s.wins, s.losses, s.ties) : '') + col('How much it is played', G.field) + col('How far it goes', G.far);
    if (host._html !== html) { host._html = html; host.innerHTML = html; }
    renderDivisions(); renderFinish();
  }
  // By division: three facts, and one segment that shows this page for that division.
  function renderDivisions() {
    const dl = $('p1-division-facts'), d = D.state.detail || {}; if (!dl) return;
    const word = { masters: 'Masters', seniors: 'Seniors', juniors: 'Juniors' };
    dl.innerHTML = (d.divisions || []).map(x => {
      const games = Number(x.games) || 0, few = x.players == null ? games < 30 : !MS.ui.rankable(x);
      return '<div class="fact"><dt class="fact-num">' + (!games ? '\u2014' : few ? D._recordText(x) : one(x.win_rate) + '%') + '</dt><dd class="fact-lab">' + word[x.division] + (!games ? ', no lists' : few ? ', ' + (x.players == null ? 'record' : num(x.players) + (Number(x.players) === 1 ? ' player' : ' players')) : '') + '</dd></div>';
    }).join('');
    const line = $('p1-division-line'), shares = (d.divisions || []).filter(x => Number(x.games) > 0 && x.usage_share != null);
    if (line) { line.hidden = !shares.length; line.textContent = 'Raw win rate. Share of the field: ' + shares.map(x => word[x.division] + ' ' + one(x.usage_share) + '%').join(', ') + '.'; }
  }
  // Where it finishes: one flat row a band, the bar is this deck's share of all finishes in that band. Table: the same numbers in the kit's table.
  let finishView = 'bar';
  function renderFinish() {
    const host = $('p1-finish-rows'), sec = $('p1-finish'); if (!host || !sec) return;
    const bands = D._bands ? D._bands() : [], total = bands.reduce((n, b) => n + b.count, 0) || 1, share = Number(((D.state.detail || {}).summary || {}).usage_share) || 0;
    sec.hidden = !bands.length; if (!bands.length) return;
    const known = bands.some(b => b.share != null), max = Math.max(share, ...bands.map(b => b.share || 0)) * 1.15 || 1;
    // The rule of the Day 2 bars: a gap to the line inside 1.96 standard errors could be chance, so it gets no colour.
    const luck = b => share > 0 && b.slots > 0 && Math.abs(b.share - share) < 1.96 * Math.sqrt(share * (100 - share) / b.slots);
    document.querySelectorAll('#p1-finish-view [data-mode]').forEach(b => { const on = b.dataset.mode === finishView; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', String(on)); });
    if (finishView === 'table') {
      host.innerHTML = '<div class="table-card"><table class="table"><thead><tr><th scope="col">Place</th><th scope="col">Players</th><th scope="col">Of this deck</th>' + (known ? '<th scope="col">Of all finishes</th>' : '') + '</tr></thead><tbody>' +
        bands.map(b => '<tr><td>' + esc(b.label) + '</td><td>' + num(b.count) + '</td><td>' + one(b.count * 100 / total) + '%</td>' + (known ? '<td>' + (b.share == null ? '\u2014' : one(b.share) + '%') + '</td>' : '') + '</tr>').join('') + '</tbody></table></div>';
    } else {
      host.innerHTML = '<ul class="item-group rows rows--m rows--flat">' + bands.map(b => '<li><div class="item row-m"><span class="item-content"><span class="item-title">' + esc(b.label) + '</span>' +
        (b.share != null ? '<span class="bar ' + (luck(b) ? 'bar--even' : b.share >= share ? 'bar--win' : 'bar--lose') + '"><i style="width:' + Math.max(2, Math.min(100, b.share * 100 / max)).toFixed(1) + '%"></i><u style="left:' + (share * 100 / max).toFixed(1) + '%"></u></span>' : '') + '</span>' +
        '<span class="item-actions"><span class="row-num">' + (b.share != null ? one(b.share) + '%' : num(b.count)) + '</span></span></div></li>').join('') + '</ul>';
    }
    const note = $('p1-finish-note'); if (note) note.textContent = known ? 'Of everyone who finished in each band, the share who played this deck. The line is its share of the field, ' + one(share) + '%. Grey: the gap could be chance.' : 'Players of this deck in each band.';
  }
  ['renderVerdict', 'renderRecord', 'renderViz'].forEach(k => { const f = D[k]; if (typeof f !== 'function') return; D[k] = function () { const r = f.apply(this, arguments); try { renderNumbers(); setTimeout(renderNumbers, 400); } catch (e) { /* the old parts stand */ } return r; }; });

  function start() {
    wireMatchupView();
    const fold = $('ref-numbers');
    if (fold) fold.addEventListener('toggle', () => { if (fold.open) renderNumbers(); });
    const fv = $('p1-finish-view'); if (fv) fv.addEventListener('click', e => { const b = e.target.closest('[data-mode]'); if (!b) return; finishView = b.dataset.mode; renderFinish(); });
    // The picked division: main.js marks the cell, the segment says it.
    document.querySelectorAll('#division-strip .division-cell').forEach(c => { const say = () => { const on = c.classList.contains('active'); c.classList.toggle('is-active', on); c.setAttribute('aria-pressed', String(on)); }; say(); new MutationObserver(say).observe(c, { attributes: true, attributeFilter: ['class'] }); });
    placeDay2(); if (wideQ.addEventListener) wideQ.addEventListener('change', placeDay2);
    if (view()) show();
    // The numbers arrive after the page: a view asked for by its address opens when they are there.
    const body = $('signals-body'); if (body && view()) { const mo = new MutationObserver(() => { if (D.state.detail) { mo.disconnect(); show(); } }); mo.observe(body, { childList: true }); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
