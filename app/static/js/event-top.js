/* The best lists of one deck at one event. Prototype, branch top5-event.
   One page object on MetaScope, like the others. Motion and loading only
   through the shared layer: no time, timer, retry or toast of its own. */
(function () {
  const MS = window.MetaScope, esc = s => MS.utils.escapeHtml(String(s == null ? '' : s));
  const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const TYPES = [['Pokemon', 'Pokémon'], ['Trainer', 'Trainer'], ['Energy', 'Energy'], ['Other', 'Other']];

  const WIDE = '(min-width: 1024px)', ROWS = 12, CUTS = [8, 16, 32, 64, 128];

  MS.eventTop = {
    state: { t: null, division: 'masters', cut: null,   // no cut chosen: the server takes the one that fits the division
      deck: '', n: 5, change: false, all: false },
    data: null, _gen: 0, _had: {},

    init() {
      const q = new URL(window.location.href).searchParams, s = this.state;
      s.division = MS.utils.getDivision() === 'all' ? 'masters' : MS.utils.getDivision();
      s.t = /^\d+$/.test(q.get('t') || '') ? Number(q.get('t')) : null;
      // 3, 5 or 8, the cut and the event are remembered for the visit; the address wins.
      const kept = MS.deckBest.kept();
      s.cut = [q.get('cut'), kept.cut].map(Number).find(c => CUTS.includes(c)) || null;
      s.n = [3, 5, 8].includes(Number(q.get('n'))) ? Number(q.get('n')) : [3, 5, 8].includes(Number(kept.size)) ? Number(kept.size) : 5;
      if (s.t == null && /^\d+$/.test(String(kept.event || ''))) s.t = Number(kept.event);
      // The pinned deck is the default, so a parent lands on the table without a tap.
      const pin = MS.ui.myDeck.get();
      s.deck = q.get('deck') || (pin ? (pin.family || pin.archetype) : '');
      const was = MS.views.start({ show: m => this._comeBack(m), more: () => this._view(), address: () => { if (this.data) this._url(); } });
      if (was && was.more) Object.assign(s, was.more);
      this._skDecks = document.getElementById('et-deck-list').innerHTML;
      MS.deckBest.init({ page: 'top', onSize: n => { s.n = n; this.load(); }, onMode: m => { s.mode = m; this.load(); } });
      MS.deckBest.state.size = s.n; MS.deckBest._pills();
      this._wire();
      this.load().then(() => { MS.views.land(); });
    },
    // A view of this page is the event, the cut and the deck, with what is open in it. The division is the scope.
    _view() { const { t, cut, deck, n, mode, all, change } = this.state; return { t, cut, deck, n, mode, all, change }; },
    _key() { const { division, t, cut, deck, n, mode } = this.state; return [division, t, cut, deck, n, mode === 'alike'].join('|'); },
    _comeBack(m) {
      const s = this.state, q = new URL(window.location.href).searchParams;
      Object.assign(s, m || { t: Number(q.get('t')) || s.t, cut: Number(q.get('cut')) || null, deck: q.get('deck') || '' });
      MS.deckBest.keep({ event: s.t, cut: s.cut });
      return this.load();
    },

    _wire() {
      const s = this.state, on = (id, fn) => document.getElementById(id).addEventListener('click', fn);
      document.getElementById('et-event').addEventListener('change', e => { const t = Number(e.target.value); MS.views.step(() => { s.t = t; MS.deckBest.keep({ event: s.t }); this.load(); }); });
      on('et-division', e => {
        const b = e.target.closest('[data-division]'); if (!b) return;
        s.division = b.dataset.division;
        try { localStorage.setItem('mdDivision', s.division); sessionStorage.setItem('mdDivision', s.division); } catch (err) { /* private mode */ }
        this.load();
      });
      on('et-cut', e => { const b = e.target.closest('[data-cut]'); if (b && Number(b.dataset.cut) !== (s.cut || (this.data || {}).cut)) MS.views.step(() => { s.cut = Number(b.dataset.cut); MS.deckBest.keep({ cut: s.cut }); this.load(); }); });
      on('et-deck-list', e => {
        if (e.target.closest('[data-more]')) { this._more(); return; }
        const b = e.target.closest('[data-deck]'); if (!b) return;
        if (b.dataset.deck === s.deck) { if (s.change) { s.change = false; this._fold(); } return; }
        MS.views.step(() => {
          this._pick(b.dataset.deck);   // the row answers at once, its lists follow
          s.deck = b.dataset.deck; s.change = false; s.shared = false; this.load();
        });
      });
      on('et-picked', () => { s.change = !s.change; this._fold(); });
      on('et-none', e => { const b = e.target.closest('[data-act="open"]'); if (b) MS.views.step(() => { s.t = Number(b.dataset.t); this.load(); }); });
    },

    // The row of a deck: in the cut, or the picked one outside it.
    _row(deck) {
      const d = this.data;
      return d.decks.find(x => x.archetype === deck) || (d.picked && d.picked.archetype === deck ? d.picked : null);
    },
    _pick(deck) {
      document.querySelectorAll('#et-deck-list .et-deck').forEach(x => { const on = x.dataset.deck === deck; x.classList.toggle('is-selected', on); x.setAttribute('aria-pressed', on); });
    },
    _more() {
      this.state.all = !this.state.all;
      this._renderDecks();
      const b = document.querySelector('#et-deck-list [data-more]'); if (b) b.focus({ preventScroll: true });
    },
    _url() {
      const s = this.state, u = new URL(window.location.href), set = (k, v, d) => { if (v == null || v === d || v === '') u.searchParams.delete(k); else u.searchParams.set(k, v); };
      set('t', s.t); set('division', s.division); set('deck', s.deck); set('cut', this.data && this.data.cut !== s.cut ? null : s.cut); set('n', s.n, 5);
      if (u.href !== window.location.href) history.replaceState(history.state, '', u);
    },

    async load(retry) {
      const s = this.state, gen = ++this._gen, signal = MS.batch('eventTop'), ui = MS.ui, loads = MS.loads;
      const blocks = retry === 'first' ? ['#best-lists'] : ['#et-deck-list', '#best-body', '#best-run'];
      if (!retry) {
        loads.forget('eventTop');
        if (this.data) ui.stale(blocks, true);
        else document.getElementById('et-deck-list').innerHTML = this._skDecks;
      }
      this._asking = true; this._segs(); this._asking = false;   // the pressed switch answers at once
      loads.start('eventTop');
      try {
        const q = new URLSearchParams({ division: s.division, n: s.n });
        if (s.cut) q.set('cut', s.cut);
        if (s.t) q.set('t', s.t);
        if (s.deck) q.set('deck', s.deck);
        if (s.mode === 'alike') q.set('mode', 'alike');
        // The way back shows the answer that was there: its first question may not have named the event yet.
        const data = (MS.views.back && this._had[this._key()]) || await MS.utils.api('/api/event-top?' + q, { timeoutMs: 45000, signal });
        if (gen !== this._gen) return;
        loads.done('eventTop');
        this.data = data;
        s.t = (data.event || {}).id || s.t;
        this._had[this._key()] = data;
        if (s.deck && !(data.best && data.best.lists.length) && data.has_lists) s.deck = '';   // the pinned deck was not played here
        // A wide screen shows the lists beside the decks: with no deck chosen the first one opens.
        const first = !s.deck && data.has_lists && window.matchMedia(WIDE).matches && data.decks.find(x => x.archetype !== 'Unknown');
        if (first) { s.deck = first.archetype; this.render(); return this.load('first'); }
        this._url();
        document.getElementById('et-grid').classList.remove('is-opening');
        this.render();
        ui.land(blocks);
      } catch (e) {
        if (gen !== this._gen) return;
        ui.stale(blocks, false);
        this.data = null;
        document.getElementById('et-grid').classList.remove('is-opening');
        document.getElementById('best-lists').hidden = true; document.getElementById('best-run').hidden = true;
        loads.fail('eventTop', e, { what: 'the top lists for ' + s.division, hosts: ['#et-deck-list'], retry: () => this.load(true) });
      }
    },

    _segs() {
      const s = this.state, mark = (id, attr, v) => document.querySelectorAll('#' + id + ' .seg-btn').forEach(b => {
        const on = b.dataset[attr] === String(v); b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on);
      });
      mark('et-division', 'division', s.division); 
      // The chosen cut, or the one the answer took; only those the division has players for.
      const cuts = this.data && this.data.cuts;
      mark('et-cut', 'cut', this._asking ? s.cut || (this.data || {}).cut : (this.data || {}).cut);
      if (cuts) document.querySelectorAll('#et-cut .seg-btn').forEach(b => { b.hidden = !cuts.includes(Number(b.dataset.cut)); });
    },

    render() {
      const d = this.data, s = this.state, ev = d.event || {};
      const sel = document.getElementById('et-event');
      sel.innerHTML = d.events.map(e => '<option value="' + e.id + '"' + (e.id === ev.id ? ' selected' : '') + '>' +
        esc(e.short) + ' · ' + this._date(e.date) + (e.lists ? '' : ' · no lists yet') + '</option>').join('');
      document.getElementById('et-title').textContent = 'Top ' + d.cut + (d.field ? ' of ' + d.field.toLocaleString('en') : '');
      document.getElementById('et-sub').textContent = (ev.short ? ev.short + ' · ' : '') + this._cap(d.division) + ' · ' + this._date(ev.date);
      this._segs();
      this._renderDecks();
      this._renderDeck();
    },

    // ---- 1. who made the cut ----
    _renderDecks() {
      const d = this.data, s = this.state, host = document.getElementById('et-deck-list'), note = document.getElementById('et-decks-note');
      const head = document.getElementById('et-decks-head');
      document.getElementById('et-decks-eyebrow').textContent = 'Who made top ' + d.cut;
      if (!d.has_places || !d.decks.length) {
        const next = d.events.find(e => e.lists && e.id !== (d.event || {}).id);
        head.hidden = false; head.textContent = d.has_places ? 'No lists yet for this event.' : 'No final places yet for ' + this._cap(d.division) + '.';
        document.getElementById('et-lead').hidden = true;
        host.innerHTML = '<p class="et-empty">Places and lists show here once the event publishes them.</p>';
        note.hidden = true; document.getElementById('et-picked').hidden = true;
        return;
      }
      // No lists: one bar "No list published" is not a chart. The message and the way on stay.
      if (!d.has_lists) {
        head.hidden = false; head.textContent = 'Decklists for this event are not out yet.';
        document.getElementById('et-lead').hidden = true;
        host.innerHTML = '<p class="et-empty">Which decks made the cut shows here once the event publishes its lists.</p>';
        note.hidden = true; document.getElementById('et-picked').hidden = true;
        return;
      }
      const all = d.decks.concat(d.picked && d.picked.archetype === s.deck ? d.picked : []);
      const max = Math.max.apply(null, all.map(x => Math.max(x.in_cut, x.by_share)));
      const more = d.decks.filter(x => x.more);
      head.hidden = false;
      head.textContent = more.length
        ? more.slice(0, 2).map(x => x.name).join(' and ') + ' took more places than ' + (more.length > 1 ? 'their' : 'its') + ' share of the field gives.'
        : 'No deck clearly beat its share: the gaps could be chance.';
      // The answer as a number, before the sentence that explains it.
      const lead = document.getElementById('et-lead');
      lead.hidden = !more.length;
      lead.innerHTML = '<b>' + more.slice(0, 2).reduce((n, x) => n + x.in_cut, 0) + '</b><small>of ' + d.cut + '</small>';
      // Twelve decks, then the rest on request. The picked one is always among them.
      const cutIt = d.decks.length > ROWS + 2 && !s.all, rows = d.decks.slice(0, cutIt ? ROWS : undefined);
      const own = this._row(s.deck);
      if (own && own === d.picked) rows.push(own);   // outside the cut: the last row says so
      else if (own && !rows.includes(own)) rows[ROWS - 1] = own;
      document.getElementById('et-decks').classList.toggle('is-all', d.decks.length > ROWS + 2 && s.all);
      const paint = () => {
        host.innerHTML = '<ul class="ds-list et-decklist">' + rows.map(x =>
          '<li data-key="' + esc(x.archetype) + '"><button type="button" class="ds-row et-deck' + (x.archetype === s.deck ? ' is-selected' : '') + '" data-deck="' + esc(x.archetype) + '" aria-pressed="' + (x.archetype === s.deck) + '"' +
          (x.archetype === 'Unknown' ? ' disabled' : '') + '>' +
          '<span class="ds-art et-art">' + this._art(x.archetype) + '</span>' +
          '<span class="et-deck-name">' + esc(x.archetype === 'Unknown' ? 'No list published' : x.name) + '</span>' +
          '<span class="et-deck-n"><b>' + x.in_cut + '</b> of ' + d.cut_size + '</span>' +
          '<span class="ds-track has-tick et-track" aria-hidden="true"><i class="' + (x.more ? '' : 'is-quiet') + '" style="width:' + (x.in_cut / max * 100).toFixed(1) + '%"></i>' +
          '<u style="left:' + (x.by_share / max * 100).toFixed(1) + '%"></u></span>' +
          '<span class="et-deck-sub">' + x.players + ' players, ' + x.share.toFixed(1) + '%</span>' +
          '<span class="et-deck-gives">' + (x.more ? '<b class="et-more">More than its share</b>, ' + x.by_share.toFixed(1) : 'Share gives ' + x.by_share.toFixed(1)) + '</span></button></li>').join('') + '</ul>' +
          (d.decks.length > ROWS + 2 ? '<button type="button" class="btn ds-more et-all" data-more aria-expanded="' + s.all + '">' + (s.all ? 'Show ' + ROWS + ' decks' : 'Show all ' + d.decks.length + ' decks') + '</button>' : '');
      };
      MS.motion.swap(host, paint, '.et-decklist > li', 'data-key');
      MS.utils.fadeInImages(host);
      if (!this._arts) this._pictures();
      note.hidden = false;
      note.textContent = 'The % is a deck\u2019s share of all ' + d.field.toLocaleString('en') + ' players. The line is how many places that share would give. Blue: more places than luck would give.';
      this._fold();
    },

    // The pictures come after the numbers; a server that is still warming up is asked again, unseen.
    async _pictures() {
      const all = await MS.deck.arts(), loads = MS.loads;
      if (!Object.keys(all || {}).length) { loads.fail('eventTopArt', new Error('pictures'), { keep: true, retry: () => this._pictures() }); return; }
      loads.done('eventTopArt');
      this._arts = all;
      const host = document.getElementById('et-deck-list');
      host.querySelectorAll('.et-deck').forEach(b => { b.querySelector('.et-art').innerHTML = this._art(b.dataset.deck); });
      MS.utils.fadeInImages(host);
    },

    // On a phone a picked deck folds the list to one line; from 1024 px it stays open beside the lists.
    _fold() {
      const d = this.data, s = this.state, picked = document.getElementById('et-picked'), list = document.getElementById('et-deck-list');
      const row = this._row(s.deck), wide = window.matchMedia(WIDE).matches;
      const folded = !!row && !!d.best && !wide && !s.change;
      picked.hidden = !row || !d.best || wide;
      if (row) picked.innerHTML = '<span><b>' + esc(row.name) + '</b> · ' + row.in_cut + ' of top ' + d.cut + '</span><span class="et-change">' + (s.change ? 'Close' : 'Change deck') + '</span>';
      picked.setAttribute('aria-expanded', String(!folded));
      // The answer stays above the folded list; only the note goes with the rows.
      document.getElementById('et-decks-note').hidden = folded;
      // The first time the page comes up folded; after that the list closes and opens in view.
      if (this._seen) MS.motion.fold(list, !folded); else { list.hidden = folded; this._seen = true; }
    },

    // ---- 2. the picked deck: the table is the same component as on the deck page ----
    _renderDeck() {
      const d = this.data, s = this.state, box = document.getElementById('best-lists'), none = document.getElementById('et-none');
      const next = d.events.find(e => e.lists && e.id !== (d.event || {}).id);
      const dead = !d.has_places || !d.decks.length || !d.has_lists;
      none.hidden = !(dead && next);
      if (dead && next) none.innerHTML = '<div class="ds-empty"><strong>Nothing to compare yet</strong><p>The newest event with lists is ' + esc(next.short) + '.</p><button type="button" class="btn btn-primary" data-act="open" data-t="' + next.id + '">Open ' + esc(next.short) + '</button></div>';
      if (dead || !d.best || !s.deck) { box.hidden = !document.getElementById('et-grid').classList.contains('is-opening') || dead; document.getElementById('best-run').hidden = true; return; }
      const row = this._row(s.deck);
      box.hidden = false;
      MS.deckBest.setData(d.best, s.deck, row ? row.name : s.deck);
    },
    // The deck's picture; an empty box of the same size until it is known.
    _art(name) {
      const m = name === 'Unknown' ? null : MS.deck.artOf(this._arts, name);
      return m && m.card_hint ? '<img class="arch-thumb arch-thumb-ph" width="245" height="342" alt="" loading="lazy"' + MS.utils.cardImageAttrs(m.card_hint, m.card_image_url) + '>' : '';
    },
    _cap(s) { return s ? s[0].toUpperCase() + s.slice(1) : ''; },
    _date(iso) { const d = new Date(iso + 'T12:00:00'); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); },
  };
})();
