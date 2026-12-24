/* lists-view.js (package P4): the view "Lists from other events and divisions", /decks/<deck>?view=lists. Its own address; the bar leads back to the deck.
   First the lists that differ from each other, then every Day 2 list: search, one Filters button (division, place) and rows of 50, then more.
   A row is a list: its card, the player, where it placed. It opens the list viewer (P7's sheet); Back returns to the row.
   It owns no data: the deck page's answer (featured_lists, roster) is read through MetaScope.deckDetail. Parts: space.css rows, ui-kit.css controls. Placing: css/pages/p4.css. */
(function () {
  'use strict';
  const MS = window.MetaScope = window.MetaScope || {};
  const esc = s => MS.utils.escapeHtml(String(s == null ? '' : s));
  const num = n => Number(n || 0).toLocaleString('en-US');
  const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
  const PAGE = 50;

  MS.listsView = {
    state: { q: '', div: '', top: 0, shown: PAGE },
    init() {
      const host = this.host = document.getElementById('view-lists');
      if (!host || new URLSearchParams(location.search).get('view') !== 'lists') return;
      document.body.dataset.view = 'lists';
      host.hidden = false;
      window.scrollTo(0, 0);
      const s = this.state, dv = (MS.utils.getDivision() || '').toLowerCase();
      s.div = ['masters', 'seniors', 'juniors'].includes(dv) ? dv : '';
      const $ = id => document.getElementById(id);
      $('lv-search').addEventListener('input', e => { s.q = e.target.value.trim().toLowerCase(); s.shown = PAGE; this.paintAll(); });
      $('lv-filters').addEventListener('click', e => MS.sheet.open('lv-sheet', e.currentTarget));
      $('lv-done').addEventListener('click', () => MS.sheet.close());
      $('lv-div').addEventListener('change', e => { s.div = e.target.value; s.shown = PAGE; this.paintAll(); });
      $('lv-top').addEventListener('click', e => { const b = e.target.closest('[data-top]'); if (!b) return; s.top = Number(b.dataset.top); s.shown = PAGE; this.paintAll(); });
      host.addEventListener('click', e => {
        const row = e.target.closest('[data-player-id]');
        if (row) { MS.deckDetail.openPlayerList(row.dataset.playerId, row); return; }
        if (e.target.closest('[data-lv-more]')) { s.shown += PAGE; this.paintAll(); return; }
        if (e.target.closest('[data-lv-clear]')) { s.q = ''; s.div = ''; s.top = 0; s.shown = PAGE; $('lv-search').value = ''; this.paintAll(); }
      });
      // The deck's answer comes first; its player list may follow it.
      let tries = 0;
      const wait = setInterval(() => {
        const dd = MS.deckDetail, d = dd && dd.state && dd.state.detail;
        if (!d && ++tries < 240) return;
        clearInterval(wait);
        if (!d) { $('view-lists-head').textContent = 'The lists did not load'; return; }
        this.paintFeatured();
        this.paintAll();
        if (dd._rosterDue()) dd._needRoster().then(() => this.paintAll(), () => this.paintAll());
      }, 250);
    },
    _img(hint, url) { return hint && hint.card_name ? '<img class="arch-thumb arch-thumb-ph" width="245" height="342" alt="" loading="lazy"' + MS.utils.cardImageAttrs(hint, url || null) + '>' : ''; },
    // One row: the card that sets the list apart with the place on it, the player, one Label line. The row opens the list.
    _row(o) {
      return '<li><button class="item row-m lv-row" type="button" data-does="over" aria-haspopup="dialog" data-player-id="' + esc(o.id) + '" data-object="list:' + esc(o.id) + '" aria-label="' + esc(o.say) + '">' +
        '<span class="item-media art">' + o.art + MS.ui.rowPlace(esc(o.place)) + '</span>' +
        '<span class="item-content"><span class="item-title">' + esc(o.name) + '</span><span class="item-desc">' + esc(o.line) + '</span></span>' +
        '<span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></button></li>';
    },
    // The picture of a list: the card that sets it apart (own_card from the server, or the first card one of the eight adds), else its headline card.
    _own(p) {
      const f = (MS.deckDetail._featuredById || {})[String(p.id)], a = f && ((f.diff || {}).added || [])[0];
      if (p.own_card) return this._img(p.own_card, p.own_card_image_url);
      return a ? this._img({ card_name: a.card_name, card_set: a.set_code, card_number: a.card_number }) : this._img(p.card_hint, p.card_image_url);
    },
    _after(host) { MS.utils.fadeInImages(host); },
    // The lists that differ: what each one adds stands in its line, and its picture is the card it adds.
    paintFeatured() {
      const dd = MS.deckDetail, d = dd.state.detail, host = document.getElementById('lv-featured'), line = document.getElementById('view-lists-line');
      const mine = (MS.utils.getDivision() || '').toLowerCase(), feats = (d.featured_lists || []).slice();
      if (mine === 'seniors' || mine === 'juniors') feats.sort((a, b) => (b.division === mine) - (a.division === mine));
      dd._featuredById = dd._featuredById || {};
      feats.forEach(f => { dd._featuredById[String(f.player_id)] = f; });
      line.hidden = !feats.length; host.hidden = !feats.length;
      if (!feats.length) { host.textContent = ''; return; }
      line.textContent = feats.length === 1 ? 'First, the one list with all 60 cards on file' : 'First, ' + feats.length + ' that differ from each other';
      const what = f => {
        if (f.version_label) return 'runs ' + f.version_label;
        const diff = f.diff || {}, add = (diff.added || []).map(a => '+' + a.delta + ' ' + a.card_name);
        const cut = (diff.removed || []).map(r => (r.delta === r.baseline_quantity ? 'no ' : r.delta + ' fewer ') + r.card_name);
        return add.concat(cut).join(', ') || 'matches the shared list';
      };
      const art = f => {
        const a = ((f.diff || {}).added || [])[0], list = f.decklist || [];
        const c = (a && list.find(x => x.card_name === a.card_name)) || list.find(x => /^pok/i.test(x.card_type || '')) || null;
        return c ? this._img({ card_name: c.card_name, card_set: c.set_code, card_number: c.card_number }) : '';
      };
      host.innerHTML = feats.map(f => this._row({
        id: f.player_id, name: f.name, place: f.final_standing ? '#' + f.final_standing : '', art: art(f),
        line: dd._shortEvent(f.tournament_name) + ': ' + what(f).split(', ')[0],   // one fact at rest; all of them are read out and stand in the list itself
        say: f.name + ', ' + (f.final_standing ? 'place ' + f.final_standing + ', ' : '') + cap(f.division) + ', ' + dd._shortEvent(f.tournament_name) + ', ' + what(f) + '. Open the list',
      })).join('');
      this._after(host);
    },
    // Every Day 2 list, by place. 50 rows, then more.
    paintAll() {
      const dd = MS.deckDetail, d = dd.state.detail, s = this.state, host = document.getElementById('lv-list');
      const head = document.getElementById('view-lists-head'), count = document.getElementById('lv-count'), fb = document.querySelector('#lv-filters [data-text]');
      const on = (s.div ? 1 : 0) + (s.top ? 1 : 0);
      fb.textContent = on ? 'Filters, ' + on + ' on' : 'Filters';
      document.getElementById('lv-div').value = s.div;
      document.querySelectorAll('#lv-top [data-top]').forEach(b => { const is = Number(b.dataset.top) === s.top; b.setAttribute('aria-pressed', is); b.classList.toggle('is-active', is); });
      const total = Number(d.roster_count != null ? d.roster_count : (d.players || []).filter(p => Number(p.day2_flag) === 1).length);
      head.textContent = total ? num(total) + (total === 1 ? ' list that made Day 2' : ' lists that made Day 2') : 'No Day 2 lists yet';   // copy.json deck.other
      const done = document.querySelector('#lv-done [data-text]');
      if (dd._rosterDue()) {
        count.textContent = d.rosterFailed ? 'The lists did not load.' : '';
        host.innerHTML = d.rosterFailed ? '<div class="empty"><div class="empty-content"><h3 class="empty-title">The lists did not load</h3></div><footer class="empty-foot"><button class="btn btn-primary btn-lg" type="button" data-does="commit" data-lv-retry><span data-text>Try again</span></button></footer></div>'
          : MS.ui.skeleton(6, 72);
        const again = host.querySelector('[data-lv-retry]');
        if (again) again.addEventListener('click', () => { d.rosterFailed = false; this.paintAll(); dd._needRoster().then(() => this.paintAll(), () => this.paintAll()); });
        return;
      }
      const rows = dd._roster().filter(p => {
        if (s.top && !(Number(p.final_standing) > 0 && Number(p.final_standing) <= s.top)) return false;
        if (s.div && p.division !== s.div) return false;
        return !s.q || (String(p.name || '') + ' ' + String(p.tournament_name || '')).toLowerCase().includes(s.q);
      });
      const shown = Math.min(rows.length, s.shown), narrowed = !!(s.q || s.div || s.top);
      if (done) done.textContent = 'Show ' + num(rows.length) + (rows.length === 1 ? ' list' : ' lists');
      count.textContent = !rows.length ? '' : num(rows.length) + (s.div ? ' ' + cap(s.div) : '') + (s.top ? ' top ' + s.top : '') + (rows.length === 1 ? ' list' : ' lists') + (shown < rows.length ? ', first ' + shown + ' shown' : '');
      if (!rows.length) {
        host.innerHTML = '<div class="empty"><div class="empty-content"><h3 class="empty-title">No list matches</h3></div>' +   // copy.json deck.lists.filter
          (narrowed ? '<footer class="empty-foot"><button class="btn btn-primary btn-lg" type="button" data-does="commit" data-lv-clear><span data-text>Clear filters</span></button></footer>' : '') + '</div>';
        return;
      }
      const rec = p => (p.record_wins == null ? '' : ', ' + p.record_wins + '-' + p.record_losses + (Number(p.record_ties) ? '-' + p.record_ties : ''));
      host.innerHTML = '<ul class="item-group rows rows--m lv-rows">' + rows.slice(0, shown).map(p => this._row({
        id: p.id, name: p.name || 'Unknown player', place: p.final_standing ? '#' + p.final_standing : '', art: this._own(p),
        line: cap(p.division) + ', ' + dd._shortEvent(p.tournament_name) + rec(p),
        say: (p.name || 'Unknown player') + ', ' + (p.final_standing ? 'place ' + p.final_standing + ', ' : '') + cap(p.division) + ', ' + dd._shortEvent(p.tournament_name) + '. Open the list',
      })).join('') + '</ul>' +
        (shown < rows.length ? '<button class="btn btn-secondary btn-xl btn-block lv-more" type="button" data-does="more" data-lv-more><span data-text>Show ' + Math.min(PAGE, rows.length - shown) + ' more</span></button>' : '');
      this._after(host);
    },
  };
  window.addEventListener('load', () => MS.listsView.init());
})();
