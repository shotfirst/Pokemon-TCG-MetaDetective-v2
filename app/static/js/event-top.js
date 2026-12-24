/* The best lists of one deck at one event. Prototype, branch top5-event.
   One page object on MetaScope, like the others. Motion and loading only
   through the shared layer: no time, timer, retry or toast of its own. */
(function () {
  const MS = window.MetaScope, esc = s => MS.utils.escapeHtml(String(s == null ? '' : s));
  const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const TYPES = [['Pokemon', 'Pokémon'], ['Trainer', 'Trainer'], ['Energy', 'Energy'], ['Other', 'Other']];

  const WIDE = '(min-width: 1024px)', CUTS = [8, 16, 32, 64, 128];
  const ROWS = () => (window.matchMedia('(min-width: 768px)').matches ? 8 : 10);   // a page's own list: ten, then all (PLAN-v2 H15). Desktop: eight, so the cut ends level with the podium and its three players beside it
  const ORD = n => n + (n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  const icon = (k, size) => (MS.icon ? MS.icon(k, size || 24) : '');

  MS.eventTop = {
    state: { t: null, division: 'masters', cut: null,   // no cut chosen: the server takes the one that fits the division
      deck: '', n: 5, open: '', all: false },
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
    _view() { const { t, cut, deck, n, mode, all, open } = this.state; return { t, cut, deck, n, mode, all, open }; },
    _key() { const { division, t, cut, deck, n, mode } = this.state; return [division, t, cut, deck, n, mode === 'alike'].join('|'); },
    _comeBack(m) {
      const s = this.state, q = new URL(window.location.href).searchParams;
      Object.assign(s, m || { t: Number(q.get('t')) || s.t, cut: Number(q.get('cut')) || null, deck: q.get('deck') || '' });
      MS.deckBest.keep({ event: s.t, cut: s.cut });
      return this.load();
    },

    _wire() {
      const s = this.state, on = (id, fn) => document.getElementById(id).addEventListener('click', fn);
      on('et-pick', e => MS.sheet.open('et-sheet', e.currentTarget));
      on('et-done', () => MS.sheet.close());
      on('et-why', e => this._why(e.currentTarget));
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
        const go = e.target.closest('[data-act="open"]'); if (go) { MS.views.step(() => { s.t = Number(go.dataset.t); this.load(); }); return; }
        const row = e.target.closest('[data-deck]'); if (!row) return;
        const copy = e.target.closest('[data-rowcopy]'), lists = e.target.closest('[data-lists]');
        if (copy) { this._copyBest(row.dataset.deck, copy); return; }
        if (lists) { this._show(row.dataset.deck); return; }
      });
      // One row open at a time; which one is kept for the way back.
      document.getElementById('et-deck-list').addEventListener('toggle', e => {
        const d = e.target; if (!d.matches || !d.matches('details.et-deck')) return;
        if (d.open) { s.open = d.dataset.deck; document.querySelectorAll('#et-deck-list details.et-deck[open]').forEach(x => { if (x !== d) x.open = false; }); }
        else if (s.open === d.dataset.deck) s.open = '';
      }, true);
    },
    // The best lists of a deck: the part below changes in place and comes into sight.
    _show(deck) {
      const s = this.state, box = document.getElementById('best-lists');
      const land = () => { box.scrollIntoView({ block: 'start', behavior: MS.motion && MS.motion.reduced && MS.motion.reduced() ? 'auto' : 'smooth' }); const h = document.getElementById('best-headline'); if (h) h.focus({ preventScroll: true }); };
      if (deck === s.deck && !box.hidden) { land(); return; }
      MS.views.step(() => { this._pick(deck); s.deck = deck; s.shared = false; this.load().then(land); });
    },
    // Copy the best placed list of a deck at this event, from its row: Top cut, a row, Copy list.
    async _copyBest(deck, btn) {
      const s = this.state, d = this.data, motion = MS.motion;
      try {
        let best = d.best && s.deck === deck && d.best.mode !== 'alike' ? d.best : null;
        if (!best) best = await MS.utils.api('/api/decks/' + encodeURIComponent(deck) + '/best?division=' + s.division + '&size=3&t=' + s.t, { timeoutMs: 45000 });
        const l = best && best.lists && best.lists[0];
        if (!l) { motion.refuse(btn); MS.utils.toast('No list of this deck is published here.'); return; }
        await navigator.clipboard.writeText(MS.deckBest.text(l.cards));
        motion.say(btn.querySelector('[data-label]') || btn, 'Copied');
        MS.utils.toast('Copied the 60 of ' + (l.place ? '#' + l.place + ' ' : '') + l.name + '. In TCG Live: Decks, Import.');
      } catch (err) { motion.refuse(btn); MS.utils.toast('Copy did not work here. Open the best lists and copy there.'); }
    },
    // One i for the section: how the places are held against the share.
    _why(opener) {
      const d = this.data || {}, el = MS.deckBest._sheet('et-why-sheet', 'et-why-title', '<div class="et-why-body sib" id="et-why-body"></div>', '');
      el.querySelector('#et-why-title').textContent = 'How this is counted';
      el.querySelector('#et-why-body').innerHTML = '<p class="t-body">The number in a row is how many of the top ' + esc(d.cut) + ' places the deck took.</p>' +
        '<p class="t-body">The mark on the bar is how many places its share of the ' + Number(d.known || 0).toLocaleString('en') + ' players with a known deck would give.</p>' +
        '<p class="t-body">A blue bar: more places than chance alone would give. It counts places, it gives no reason.</p>';
      MS.sheet.open('et-why-sheet', opener);
    },

    // The row of a deck: in the cut, or the picked one outside it.
    _row(deck) {
      const d = this.data;
      return d.decks.find(x => x.archetype === deck) || (d.picked && d.picked.archetype === deck ? d.picked : null);
    },
    _pick(deck) {
      document.querySelectorAll('#et-deck-list .et-deck').forEach(x => { const on = x.dataset.deck === deck; x.classList.toggle('is-selected', on); if (on) x.setAttribute('aria-current', 'true'); else x.removeAttribute('aria-current'); });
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
      const blocks = retry === 'first' ? ['#best-lists'] : ['#et-deck-list', '#et-podium', '#ref-lists'];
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
        // The best lists of a deck stand under the cut: with no deck chosen the first one comes along.
        q.set('first', 1);
        if (s.mode === 'alike') q.set('mode', 'alike');
        // The way back shows the answer that was there: its first question may not have named the event yet.
        const data = (MS.views.back && this._had[this._key()]) || await MS.utils.api('/api/event-top?' + q, { timeoutMs: 45000, signal });
        if (gen !== this._gen) return;
        loads.done('eventTop');
        this.data = data;
        s.t = (data.event || {}).id || s.t;
        this._had[this._key()] = data;
        if (data.first) { s.deck = data.first; this._had[this._key()] = data; }
        if (s.deck && !(data.best && data.best.lists.length) && data.has_lists) s.deck = '';   // the pinned deck was not played here
        // The deck asked for has no list here: once more, for the first one.
        const first = !s.deck && data.has_lists && data.decks.find(x => x.archetype !== 'Unknown');
        if (first) { s.deck = first.archetype; this.render(); return this.load('first'); }
        this._url();
                this.render();
        ui.land(blocks);
      } catch (e) {
        if (gen !== this._gen) return;
        ui.stale(blocks, false);
        this.data = null;
                document.getElementById('best-lists').hidden = true;
        loads.fail('eventTop', e, { what: 'the top lists for ' + s.division, hosts: ['#et-deck-list'], retry: () => this.load(true) });
      }
    },

    _segs() {
      const s = this.state, mark = (id, attr, v) => document.querySelectorAll('#' + id + ' .seg-item').forEach(b => {
        const on = b.dataset[attr] === String(v); b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on);
      });
      mark('et-division', 'division', s.division);
      // The chosen cut, or the one the answer took; only those the division has players for.
      const cuts = this.data && this.data.cuts;
      mark('et-cut', 'cut', this._asking ? s.cut || (this.data || {}).cut : (this.data || {}).cut);
      if (cuts) document.querySelectorAll('#et-cut .seg-item').forEach(b => { b.hidden = !cuts.includes(Number(b.dataset.cut)); });
    },

    render() {
      const d = this.data, ev = d.event || {}, sel = document.getElementById('et-event');
      sel.innerHTML = d.events.map(e => '<option value="' + e.id + '"' + (e.id === ev.id ? ' selected' : '') + '>' +
        esc(e.short) + ' \u00b7 ' + this._date(e.date) + (e.lists ? '' : ' \u00b7 no lists yet') + '</option>').join('');
      // One line: event, division, size.
      const line = [ev.short, this._cap(d.division), 'Top ' + d.cut + (d.partial ? ' so far' : '')].filter(Boolean).join(' \u00b7 ');
      document.getElementById('et-sub').textContent = line;
      document.getElementById('et-pick').setAttribute('aria-label', line + '. Change event, division or size');
      document.querySelector('#et-done [data-text]').textContent = 'Show the top ' + d.cut;
      document.title = 'Top ' + d.cut + (ev.short ? ' of ' + ev.short : '') + ' \u00b7 MetaDetective';
      this._segs();
      this._people();
      this._renderPodium();
      this._renderDecks();
      this._renderDeck();
    },

    // The way from the cut to its people: this event and division, by place.
    _people() {
      const d = this.data, s = this.state, st = MS.state, go = document.getElementById('et-people');
      const q = new URLSearchParams({ tournament: s.t, division: s.division });
      // A scope without this event would show an empty list: then the event is the scope.
      const ids = st.last6w ? st.last6wIds : Array.from(st.tournamentIds || []);
      if (ids.length && !ids.includes(Number(s.t))) q.set('t', s.t);
      document.querySelectorAll('.et-mode a[data-people]').forEach(a => { a.href = a.dataset.people + '?' + q; });
      go.hidden = !d.has_places || !d.cut_size;
      go.href = '/players?' + q;
      go.querySelector('[data-text]').textContent = 'See the ' + d.cut_size + ' players';   // so far or final: the list says it
    },

    // ---- 0. the podium: who won, and with what. Whole cards, 1st in the middle. ----
    _renderPodium() {
      const d = this.data, s = this.state, host = document.getElementById('et-podium'), head = document.getElementById('et-title');
      const three = (d.podium || []).slice(0, 3), win = three[0];
      const rows = document.getElementById('et-winners');
      if (!win) {
        head.textContent = 'Final places are not out yet';
        host.hidden = true; host.textContent = ''; delete host.dataset.key;
        rows.hidden = true; rows.textContent = '';
        return;
      }
      // Surname only when the line would pass two lines (copy.json top.podium).
      const sur = n => String(n || '').trim().split(/\s+/).pop(), known = win.archetype !== 'Unknown';
      // Results still coming in: the first place is a lead, nobody has won (app/event_top.py, partial).
      const so = d.partial ? ' leads after ' + d.rounds + (d.rounds === 1 ? ' round' : ' rounds') : ' won';
      const say = n => known ? n + so + ' with ' + win.deck : n + so + (d.partial ? '' : ', list not published');
      head.textContent = say(win.name).length > 44 ? say(sur(win.name)) : say(win.name);
      const key = three.map(p => p.player_id).join('|') + '|' + (d.partial ? d.rounds : '') + '|' + d.division + '|' + (this._arts ? 1 : 0);
      // No step has a list: three blank cards say nothing. The players stand as rows, on every width.
      const blank = three.every(p => p.archetype === 'Unknown');
      host.hidden = blank; document.getElementById('et-win').classList.toggle('is-blank', blank);
      if (host.dataset.key === key) return;
      const fresh = (host.dataset.key || '').split('|').slice(0, 3).join('|') !== three.map(p => p.player_id).join('|');
      host.dataset.key = key;
      const q = '?t=' + s.t + '&division=' + s.division;
      host.innerHTML = three.map((p, i) => {
        const has = p.archetype !== 'Unknown', name = has ? p.deck : 'No list published', label = ORD(p.place) + (d.partial ? ' so far' : '') + ', ' + p.name + ', ' + name + ', ' + p.record;
        const inner = '<span class="card-pic lit">' + (has ? this._art(p, true) : '') + '</span><span class="podium-place">' + ORD(p.place) + '</span>' +
          '<span class="podium-name">' + esc(name) + '</span>';
        return has
          ? '<a class="podium-step podium-step--' + (i + 1) + '" href="/decks/' + encodeURIComponent(p.archetype) + q + '" data-does="go" data-vt="deck" data-object="deck:' + esc(p.archetype) + '" data-art-colour="' + esc(p.archetype) + '" aria-label="' + esc(label) + '">' + inner + '</a>'
          : '<span class="podium-step podium-step--' + (i + 1) + '" aria-label="' + esc(label) + '">' + inner + '</span>';
      }).join('');
      // The three players under their cards (wide screens: the phone has them one press away, in See the players).
      rows.hidden = false;
      rows.innerHTML = three.map(p => '<a class="item row-m et-winner" href="/players/' + encodeURIComponent(p.player_id) + '" data-does="go" data-object="player:' + esc(p.player_id) + '"' + (p.archetype !== 'Unknown' ? ' data-art-colour="' + esc(p.archetype) + '"' : '') + ' aria-label="' + esc(ORD(p.place) + (d.partial ? ' so far' : '') + ', ' + p.name + ', ' + p.record) + '">' +
        (p.archetype !== 'Unknown' ? '<span class="item-media art">' + this._art(p) + MS.ui.rowPlace(ORD(p.place)) + '</span>' : '<span class="item-media art">' + MS.ui.rowPlace(ORD(p.place)) + '</span>') +
        '<span class="item-content"><span class="item-title">' + esc(p.name) + '</span><span class="item-desc">' + esc((p.archetype !== 'Unknown' ? p.deck : 'No list published') + ', ' + p.record) + '</span></span>' +
        '<span class="item-actions"><i class="row-chev row-chev--go" aria-hidden="true"></i></span></a>').join('');
      MS.utils.fadeInImages(rows);
      if (window.MetaArt && MetaArt.scan) try { MetaArt.scan(rows); } catch (e) { /* colour is an extra */ }
      if (fresh && !this._rose) { host.classList.add('is-arriving'); this._rose = true; }   // the show piece rises once
      MS.utils.fadeInImages(host);
      // The scene behind the podium wears the winner's deck: the picture of the first card. Another event, another picture.
      const sc = document.getElementById('et-scene');
      if (sc && window.MetaArt && MetaArt.scene) try {
        const want = known ? win.archetype : '';
        if (sc._art && sc.dataset.deck !== want) { sc._art.box.remove(); sc._art = null; sc.classList.remove('has-scene', 'art-host'); }
        sc.dataset.deck = want;
        if (want && !sc._art && host.querySelector('.podium-step--1 img')) MetaArt.scene(sc, { source: '#et-podium .podium-step--1 img', name: want });
      } catch (e) { /* the picture is an extra */ }
      if (window.MetaArt && MetaArt.scan) try { MetaArt.scan(host); } catch (e) { /* colour is an extra */ }
    },

    // No places, or places without one known deck: there is no cut to show by deck.
    _dead() { const d = this.data; return !d.has_places || !d.decks.some(x => x.archetype !== 'Unknown'); },

    // ---- 1. who made the cut ----
    _renderDecks() {
      const d = this.data, s = this.state, host = document.getElementById('et-deck-list'), head = document.getElementById('et-decks-head'), why = document.getElementById('et-why');
      // Nothing to count: no final places yet, or no deck of the cut is known. The way on is the newest event that has lists (copy.json top.places, top.lists).
      if (this._dead()) {
        const ev = d.event || {}, next = d.events.find(e => e.lists && e.id !== ev.id), places = d.has_places && d.decks.length;
        head.textContent = places ? 'Lists are not out yet' : 'Final places are not out yet';
        why.hidden = true;
        host.innerHTML = '<div class="empty et-empty" id="et-none"><div class="empty-content"><p class="empty-desc">' + (places ? 'Which decks made it shows here then.' : 'Places for ' + esc(this._cap(d.division)) + ' at ' + esc(ev.short || 'this event') + ' show here once they are published.') + '</p></div>' +
          (next ? '<footer class="empty-foot"><button type="button" class="btn btn-primary btn-xl" data-does="go" data-act="open" data-t="' + next.id + '"><span data-text>Open ' + esc(next.short) + '</span></button></footer>' : '') + '</div>';
        return;
      }
      const all = d.decks.concat(d.picked && d.picked.archetype === s.deck ? d.picked : []);
      const max = Math.max.apply(null, all.map(x => Math.max(x.in_cut, x.by_share)));
      const more = d.decks.filter(x => x.more);
      // copy.json top.decks: a count, no reason.
      head.textContent = (more.length === 1 ? more[0].name + ' took more than its share' : more.length ? more.length + ' decks took more than their share' : 'No deck clearly beat its share') + (d.partial ? ' so far' : '');
      why.hidden = false;
      const N = ROWS(), cutIt = d.decks.length > N + 2 && !s.all, rows = d.decks.slice(0, cutIt ? N : undefined);
      const own = this._row(s.deck);
      if (own && own === d.picked) rows.push(own);   // outside the cut: the last row says so
      else if (own && !rows.includes(own)) rows[rows.length - 1] = own;
      const q = '?t=' + s.t + '&division=' + s.division;
      const row = x => {
        const none = x.archetype === 'Unknown', name = none ? 'No list published' : x.name, on = x.archetype === s.deck;
        const media = '<span class="item-media art">' + this._art(x) + '</span>';
        const body = '<span class="item-content"><span class="item-title et-deck-name">' + esc(name) + '</span>' +
          '<span class="bar' + (x.more ? ' bar--win' : '') + '" aria-hidden="true"><i style="width:' + Math.max(2, x.in_cut / max * 100).toFixed(1) + '%"></i><u style="left:' + (x.by_share / max * 100).toFixed(1) + '%"></u></span></span>';
        const say = name + ', ' + x.in_cut + ' of the top ' + d.cut + (x.more ? ', more than its share' : '');
        if (none) return '<li data-key="' + esc(x.archetype) + '"><div class="item row-m et-deck et-deck--flat" data-deck="Unknown" aria-label="' + esc(say) + '">' + media + body + '<span class="item-actions"><span class="row-num et-deck-n">' + x.in_cut + '</span></span></div></li>';
        return '<li data-key="' + esc(x.archetype) + '"><details class="row-m et-deck' + (on ? ' is-selected' : '') + '" data-deck="' + esc(x.archetype) + '" data-object="deck:' + esc(x.archetype) + '" data-art-colour="' + esc(x.archetype) + '"' + (on ? ' aria-current="true"' : '') + (s.open === x.archetype ? ' open' : '') + '>' +
          '<summary class="item" data-does="fold" aria-label="' + esc(say) + '">' + media + body +
          '<span class="item-actions"><span class="row-num et-deck-n">' + x.in_cut + '</span><i class="row-chev" aria-hidden="true"></i></span></summary>' +
          '<div class="row-more"><dl class="row-facts">' +
          '<div><dt>Places in the top ' + d.cut + '</dt><dd>' + x.in_cut + ' of ' + d.cut_size + '</dd></div>' +
          '<div><dt>' + (x.more ? 'Places by share alone, so it did better' : 'Places by share alone') + '</dt><dd class="et-deck-gives">' + x.by_share.toFixed(1) + '</dd></div>' +
          '<div><dt>Players</dt><dd>' + Number(x.players).toLocaleString('en') + '</dd></div>' +
          '<div><dt>Share of all players</dt><dd class="et-deck-sub">' + x.share.toFixed(1) + '%</dd></div></dl>' +
          (d.has_lists
            ? '<div class="act-tiles et-acts" role="group" aria-label="' + esc(name) + '">' +
              '<button class="act-tile" type="button" data-does="over" data-lists>' + icon('list') + '<span data-label>Best lists</span></button>' +
              '<button class="act-tile" type="button" data-does="copy" data-rowcopy aria-label="Copy the best ' + esc(name) + ' list">' + icon('copy') + '<span data-label>Copy list</span></button>' +
              '<a class="act-tile" data-does="go" data-vt="deck" href="/decks/' + encodeURIComponent(x.archetype) + q + '">' + icon('arrow-right') + '<span data-label>Open deck</span></a></div>'
            // No list of this division is published: the one way on is the deck itself, and the button names what opens.
            : '<a class="btn btn-secondary btn-lg btn-block et-acts" data-does="go" data-vt="deck" href="/decks/' + encodeURIComponent(x.archetype) + q + '"><span data-text>Open ' + esc(name) + '</span></a>') +
          '</div></details></li>';
      };
      const paint = () => {
        host.innerHTML = '<ul class="item-group rows rows--m et-decklist">' + rows.map(row).join('') + '</ul>' +
          (d.decks.length > N + 2 ? '<button type="button" class="btn btn-secondary btn-xl btn-block et-all" data-does="more" data-more aria-expanded="' + !!s.all + '"><span data-text>' + (s.all ? 'Show ' + N + ' decks' : 'Show all ' + d.decks.length + ' decks') + '</span></button>' : '');
      };
      MS.motion.swap(host, paint, '.et-decklist > li', 'data-key');
      if (!this._rowsCame) { const ul = host.querySelector('.et-decklist'); if (ul) ul.classList.add('is-arriving'); this._rowsCame = true; }
      MS.utils.fadeInImages(host);
      if (MS.ui.tickSays) MS.ui.tickSays(host, 'its share', { head: 'Top ' + d.cut });
      if (window.MetaArt && MetaArt.scan) try { MetaArt.scan(host); } catch (e) { /* colour is an extra */ }
      if (!this._arts && d.decks.some(x => x.archetype !== 'Unknown' && !x.card_hint)) this._pictures();
    },

    // The pictures come after the numbers; a server that is still warming up is asked again, unseen.
    async _pictures() {
      const all = await MS.deck.arts(), loads = MS.loads;
      if (!Object.keys(all || {}).length) { loads.fail('eventTopArt', new Error('pictures'), { keep: true, retry: () => this._pictures() }); return; }
      loads.done('eventTopArt');
      this._arts = all;
      const host = document.getElementById('et-deck-list');
      host.querySelectorAll('.et-deck').forEach(b => { const m = b.querySelector('.item-media'), x = this._row(b.dataset.deck); if (m && !(x && x.card_hint)) m.innerHTML = this._art(b.dataset.deck); });
      MS.utils.fadeInImages(host);
      if (this.data) this._renderPodium();
    },

    // ---- 2. the picked deck: the table is the same component as on the deck page ----
    _renderDeck() {
      const d = this.data, s = this.state, box = document.getElementById('best-lists');
      if (this._dead() || !d.has_lists || !d.best || !s.deck) { box.hidden = true; return; }
      const row = this._row(s.deck);
      box.hidden = false;
      MS.deckBest.setData(d.best, s.deck, row ? row.name : s.deck);
      this._pick(s.deck);
    },
    // The card of the Pokemon that names the deck, as scenes and rows show it: the answer carries it. The picture table is only the fallback.
    _art(x, now) {
      const name = typeof x === 'string' ? x : x.archetype, own = typeof x === 'object' && x.card_hint ? x : null;
      const m = name === 'Unknown' ? null : own || MS.deck.artOf(this._arts, name);
      return m && m.card_hint ? '<img class="arch-thumb arch-thumb-ph" width="245" height="342" alt=""' + (now ? '' : ' loading="lazy"') + MS.utils.cardImageAttrs(m.card_hint, m.card_image_url) + '>' : '';
    },
    _cap(s) { return s ? s[0].toUpperCase() + s.slice(1) : ''; },
    _date(iso) { const d = new Date(iso + 'T12:00:00'); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).replace('Sept', 'Sep'); },
  };
})();
