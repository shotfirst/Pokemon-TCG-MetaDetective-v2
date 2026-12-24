// Best lists: the best 3, 5 or 8 lists of one deck at one event, as one table.
// One component for two ways in: the deck page (it loads its own answer) and
// /top (the page hands it the answer). Server: app/deck_best.py.
// Motion and loading only through MetaScope.motion, MetaScope.loads, MetaScope.batch.
(function () {
  'use strict';
  const MS = window.MetaScope = window.MetaScope || {};
  const esc = s => MS.utils.escapeHtml(String(s == null ? '' : s));
  const num = n => Number(n || 0).toLocaleString('en-US');
  const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const word = n => WORDS[n] || String(n);
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  const DIV = { masters: 'Masters', seniors: 'Seniors', juniors: 'Juniors' };
  const KEEP = 'mdBest:v1', HAND = 'mdBestStart:v1';
  // The width of the block decides, not the window: 900 px and more puts the picked list
  // beside the table (deck page), 480 px above it (/top), under that it follows (phone).
  const room = () => { const b = document.getElementById('best-body'); return b ? b.clientWidth : 0; };
  const SPLIT = 900, MID = 480;
  // Rows before "Show all": 14 beside the picked list (the deck page stays under 3,000 px), every
  // differing card on /top; the phone deck page may not pass 3,600 px.
  const fold = () => (room() >= SPLIT ? 14 : room() >= MID ? 99 : MS.ui.isPhone() ? 3 : 6);
  const LANES = '<i class="best-lane best-lane--hot" aria-hidden="true"></i><i class="best-lane best-lane--pick" aria-hidden="true"></i>';
  const kept = () => { try { return JSON.parse(sessionStorage.getItem(KEEP) || '{}') || {}; } catch (e) { return {}; } };
  const keep = o => { try { sessionStorage.setItem(KEEP, JSON.stringify(Object.assign(kept(), o))); } catch (e) { /* private mode */ } };

  MS.deckBest = {
    state: { division: 'masters', event: null, size: 5, mode: 'placed', view: 'cards', pick: 0, shared: null, all: false, allRounds: false, copied: '' },
    data: null, _gen: 0, _skel: '', page: 'deck', kept, keep,

    // Deck page: init(). /top: init({ page: 'top', onSize }) and then setData().
    init(opts) {
      const box = this.box = document.getElementById('best-lists');
      if (!box) return;
      opts = opts || {};
      this.page = opts.page || 'deck'; this.onSize = opts.onSize; this.onMode = opts.onMode;
      this.body = document.getElementById('best-body');
      this._skel = this.body.innerHTML;
      const s = this.state, q = new URLSearchParams(location.search), k = kept();
      if ([3, 5, 8].includes(Number(k.size))) s.size = Number(k.size);
      box.addEventListener('click', e => this._click(e));
      // How many, which, and of which event: one button, one sheet (COMPONENT-LOGIC: no second set of controls).
      const sheet = document.getElementById('best-choose-sheet'), choose = document.getElementById('best-choose'), done = document.getElementById('best-choose-done');
      if (sheet) sheet.addEventListener('click', e => this._click(e));
      if (choose) choose.addEventListener('click', () => MS.sheet.open('best-choose-sheet', choose));
      if (done) done.addEventListener('click', () => MS.sheet.close());
      // The column under the pointer lights up: a press anywhere in it picks that list.
      box.addEventListener('pointerover', e => { const c = e.pointerType === 'mouse' && e.target.closest('.best-grid [data-col]'); this._lane('hot', c ? Number(c.dataset.col) : -1); });
      box.addEventListener('pointerleave', () => this._lane('hot', -1));
      if (window.ResizeObserver) this._ro = new ResizeObserver(() => { this._lane('pick'); this._fit(); });
      // A turned tablet or a dragged window: heads, pictures and switches fit again.
      let was = innerWidth, wait;
      window.addEventListener('resize', () => { clearTimeout(wait); wait = setTimeout(() => { if (innerWidth !== was && this.data) { was = innerWidth; this.render(); } }, 160); });
      if (this.page !== 'deck') return;
      this.deck = box.dataset.deck; this.name = box.dataset.name || this.deck;
      const div = (MS.utils.getDivision() || '').toLowerCase();
      s.division = DIV[div] ? div : 'masters';
      if (/^\d+$/.test(String(k.event || ''))) s.event = Number(k.event);
      // One address for every door: /decks/<deck>?division=..&best_event=<event>#best-lists. best_event is the event of the lists alone; t is the scope of the page
      if (/^\d+$/.test(q.get('best_event') || q.get('t') || '')) this.asked = s.event = Number(q.get('best_event') || q.get('t'));
      if (['3', '5', '8'].includes(q.get('best_size'))) s.size = Number(q.get('best_size'));
      this._pills();
      document.getElementById('best-event').addEventListener('change', e => {
        s.event = Number(e.target.value) || null; keep({ event: s.event }); this._reset(); this.load();
      });
      this._handoff();
      this._otherLists();
      this._actionsInit();
      if (location.hash === '#best-lists') this._land(box);   // from the first frame: the blocks above fill before this one
      this.load().then(() => {
        if (location.hash === '#best-lists') MS.motion.tint(box);
        this._actionsFill();
        // ?view=compare is P7's view. Where no such view stands on the page, the comparison of this block opens in its place, so the address always answers.
        if (q.get('view') === 'compare' && this.data && !MS.listCompare && !document.getElementById('view-compare') && document.body.dataset.view !== 'compare') {
          box.classList.add('is-comparing'); this.render(); box.scrollIntoView({ block: 'start' });
        }
      });
    },
    // Opened at this block: it stays at the top while the blocks above it fill, until the person moves.
    _land(box) {
      const go = () => box.scrollIntoView({ block: 'start' });
      go();
      if (!window.ResizeObserver) return;
      // The browser holds this block still by itself once nothing above it may be its anchor.
      const above = document.querySelectorAll('.deck-top, #record-block, #matchup-signals, #build-section');
      const ro = new ResizeObserver(go), moves = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
      const stop = () => { ro.disconnect(); above.forEach(e => { e.style.overflowAnchor = ''; }); moves.forEach(m => window.removeEventListener(m, stop)); };
      moves.forEach(m => window.addEventListener(m, stop, { passive: true }));
      above.forEach(e => { e.style.overflowAnchor = 'none'; ro.observe(e); });
    },
    // The line under the lists says how many lists the view holds (js/lists-view.js draws the view, /decks/<deck>?view=lists).
    _otherLists() {
      const dd = MS.deckDetail, sub = document.getElementById('best-other-sub');
      if (!sub || !dd) return;
      let tries = 0;
      const wait = setInterval(() => {
        const d = dd.state && dd.state.detail;
        if (!d && ++tries < 120) return;
        clearInterval(wait);
        const n = d ? Number(d.roster_count != null ? d.roster_count : (d.players || []).length) : 0;
        if (n) sub.textContent = num(n) + ' lists, all divisions';   // copy.json folds_and_sheets: Lists from other events
      }, 250);
    },
    _reset() { Object.assign(this.state, { pick: 0, shared: null, all: false, allRounds: false, copied: '' }); },
    _pills() {
      const s = this.state, mark = (sel, attr, v) => document.querySelectorAll(sel).forEach(b => {
        const on = b.dataset[attr] === String(v); b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on);
      });
      mark('#best-size [data-size]', 'size', s.size); mark('#best-slot [data-mode]', 'mode', s.mode); mark('#best-view [data-view]', 'view', s.view);
      const done = document.querySelector('#best-choose-done [data-text]'); if (done) done.textContent = 'Show ' + s.size + ' lists';
    },

    async load(retry) {
      const gen = ++this._gen, signal = MS.batch('best'), loads = MS.loads, s = this.state;
      if (!retry) {
        loads.forget('best');
        if (this.data) MS.ui.stale([this.body], true); else this.body.innerHTML = this._skel;
      }
      loads.start('best');
      const url = '/api/decks/' + encodeURIComponent(this.deck) + '/best?division=' + s.division +
        '&size=' + s.size + (s.event ? '&t=' + s.event : '') + (s.mode === 'alike' ? '&mode=alike' : '');
      try {
        const data = await MS.utils.api(url, { signal, timeoutMs: 45000 });
        if (gen !== this._gen) return;
        loads.done('best');
        this.data = data; this.failed = false;
        this._events();
        this.render();
        MS.ui.land([this.body]);
      } catch (e) {
        if (gen !== this._gen) return;
        MS.ui.stale([this.body], false);
        this.data = null; this.failed = true; this.body.innerHTML = '';
        loads.fail('best', e, { what: 'the best lists for ' + DIV[s.division], hosts: ['#best-body'], retry: () => this.load(true).then(() => this._actionsFill()) });
      }
    },
    // /top hands over the answer it already holds.
    setData(best, deck, name) {
      const fresh = this.deck !== deck || !this.data || (this.data.event || {}).id !== (best.event || {}).id || this.data.division !== best.division;
      this.deck = deck; this.name = name || deck; this.data = best;
      this.state.division = best.division; this.state.size = best.size; this.state.mode = best.mode;
      if (fresh) this._reset();
      this._pills(); this.render();
    },

    _day(iso) { const t = new Date(iso + 'T00:00:00'); return isNaN(t) ? '' : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).replace('Sept', 'Sep'); },
    _events() {
      const d = this.data, sel = document.getElementById('best-event');
      const none = (d.newer_without_lists || []).filter(e => !d.events.some(x => x.id === e.id)).map(e =>
        '<option disabled>' + esc(e.city || e.name) + ' \u00b7 ' + this._day(e.date) + ' \u00b7 no lists yet</option>').join('');
      sel.innerHTML = d.events.length ? none + d.events.map(e =>
        '<option value="' + e.id + '"' + (d.event && e.id === d.event.id ? ' selected' : '') + (e.lists ? '' : ' disabled') + '>' +
        esc(e.city || e.name) + ' \u00b7 ' + this._day(e.date) + ' \u00b7 ' + (e.lists ? num(e.lists) + (MS.ui.isPhone() ? '' : e.lists === 1 ? ' list' : ' lists') : 'no lists') + '</option>').join('')
        : '<option>No event with this deck</option>';
      sel.disabled = d.events.length < 2;
    },

    // ----- words -----
    _place(l) { return l.place ? '#' + l.place : 'no place'; },
    _initials(name) { const p = String(name || '').trim().split(/\s+/); return (p[0].charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : '')).toUpperCase(); },
    _surname(name) { return String(name || '').trim().split(/\s+/).pop(); },
    _city() { const e = this.data.event || {}; return e.city || e.name || ''; },
    _best(n) { return n === 2 ? 'The two lists' : 'The best ' + word(n); },
// The heading of the block: study/copy.json deck.best and top.best. Ten words at most; what sets the lists apart stands on the picked card.
    _headline() {
      const d = this.data, n = d.lists.length, cols = d.columns.length, top = this.page === 'top', deck = top ? ' ' + this.name : '';
      if (!d.event || !n) return 'No ' + DIV[d.division] + ' lists of ' + (top ? this.name : 'this deck') + ' yet';
      if (n === 1) return 'One' + deck + ' list at this event';
      if (cols === 1) return top ? 'All ' + word(n) + deck + ' lists are the same' : 'All ' + word(n) + ' ran the same 60 cards';
      if (d.mode === 'alike') return 'These ' + word(cols) + deck + ' lists are the most alike';
      return 'The best ' + word(n) + deck + ' lists share ' + d.shared + (top ? ' cards' : ' of 60 cards');
    },
    _fieldLine() {
      const f = this.data.field, d = this.data;
      if (!f) return '';
      let end;
      if (f.players < 10) end = 'Too few players to say more.';
      else if (f.more) end = 'More than its share.';   // the words of the list of decks on /top
      else if (f.fewer) end = 'Fewer than its share.';
      else end = Math.abs(Number(f.in_cut) - Number(f.expected)) < 1 ? 'About its share.' : 'Could be chance.';
      return '<p class="best-field"><b>' + num(f.players) + '</b> of ' + num(f.field) + ' ' + DIV[d.division] + ' with a known deck played it (' + f.share + '%). <b>' + f.in_cut +
        '</b> made the top ' + f.cut + ', its share gives ' + f.expected + '. ' + end + '</p>';
    },
    _notes() {
      const d = this.data, e = d.event, out = [];
      if (d.mode === 'alike' && d.typical != null) {
        const c = d.columns[d.typical], l = d.lists[c.players[0]];
        out.push(this._place(l) + ' ' + esc(l.name) + ' is closest to the others: ' + c.alike + ' of 60 in common with each, on average.');
        if (d.pool.kind !== 'cut') out.push('Fewer than ' + word(d.size) + ' different lists in the top ' + d.pool.cut + ': taken from ' + (d.pool.kind === 'day2' ? 'every Day 2 list' : 'every list') + ' of the deck here.');
      }
      d.columns.filter(c => c.players.length > 1 && d.columns.length > 1).forEach(c =>
        out.push(c.players.map(i => this._place(d.lists[i])).join(', ').replace(/, ([^,]*)$/, ' and $1') + ' ran the same 60: one column, one opinion.'));
      if (d.no_list.length) out.push(d.no_list.map(p => '#' + p.place + ' ' + esc(p.name)).join(', ') +
        (d.no_list.length === 1 ? ' has' : ' have') + ' no list published and ' + (d.no_list.length === 1 ? 'is' : 'are') + ' not shown.');
      // An event with part of its lists in says how many, for the whole division.
      if (e.field_lists < e.field * 0.95) out.push(num(e.field_lists) + ' of ' + num(e.field) + ' ' + DIV[d.division] + ' lists of ' + esc(this._city()) +
        ' are in. Places are real; a better list of this deck may be missing.');
      if (d.lists.length > 1 && d.lists.length < d.size && !d.no_list.length) out.push('Only ' + word(d.lists.length) + ' lists of this deck here.');
      return out.length ? '<ul class="best-notes">' + out.map(t => '<li>' + t + '</li>').join('') + '</ul>' : '';
    },

    // ----- drawing -----
    render() {
      const d = this.data, s = this.state, head = document.getElementById('best-headline');
      head.textContent = this._headline(); head.hidden = false;
      if (!d.event || !d.lists.length) {
        this.body.innerHTML = '<div class="empty best-empty"><p class="t-body">' + (d.events.length
          ? 'No lists are published for ' + DIV[d.division] + ' at these events. Try another division.'
          : 'Nobody played ' + esc(this.name) + ' in ' + DIV[d.division] + ' at the events on file.') + '</p></div>';
        this._runCard(); this._object(); return;
      }
      if (s.pick >= d.columns.length) s.pick = 0;
      // ?view=compare: two lists card by card (js/p7-compare.js), alone on the screen.
      if (this.page === 'deck' && MS.listCompare && MS.listCompare.on()) { MS.listCompare.render(this); return; }
      // Most alike opens on the list closest to the others.
      const seen = d.mode + d.event.id + d.size + d.division;
      if (d.mode === 'alike' && d.typical != null && s._modeSeen !== seen) s.pick = d.typical;
      s._modeSeen = seen;
      const main = '<div class="best-main">' + this._fieldLine() + this._notes() + this._names() +
        '<div class="best-table' + (d.columns.length > 5 ? ' best-table--wide' : '') + (this._each() < 48 && d.columns.length > 5 ? ' best-table--tight' : '') + (d.columns.length === 1 ? ' best-table--one' : '') + '" id="best-table" style="--cols:' + d.columns.length + '">' +
        (s.view === 'cards' ? this._cards() : this._rounds()) + '</div></div>';
      const side = '<aside class="best-side" id="best-side" aria-label="The picked list">' + this._side() + '</aside>', w = room();
      this.body.innerHTML = '<div class="best-split">' + (w >= MID && w < SPLIT ? side + main : main + side) + '</div>';
      this._runCard();
      this._pictures(); this._watch(); this._object();
    },
    // The lane behind the picked column and the rows of rounds follow the size of the block.
    _watch() {
      if (this._ro) { this._ro.disconnect(); const g = this.box.querySelector('.best-grid'), r = document.querySelector('.best-runlist'); if (g) this._ro.observe(g); if (r) this._ro.observe(r); }
      this._lane('pick'); this._fit();
    },
    _lane(which, col) {
      const grid = this.box.querySelector('.best-grid'), lane = grid && grid.querySelector('.best-lane--' + which);
      if (!lane) return;
      const at = grid.querySelector('.sbs-head [data-col="' + (which === 'pick' ? this.state.pick : col) + '"]'), cell = at && at.closest('.sbs-c');
      if (!cell || (which === 'hot' && col === this.state.pick)) { lane.classList.remove('is-on'); return; }
      // A lane that was not there fades in on its column; only one that stands somewhere slides.
      if (!lane.classList.contains('is-on')) lane.style.transition = 'none';
      lane.style.width = cell.offsetWidth + 'px'; lane.style.translate = cell.offsetLeft + 'px 0';
      void lane.offsetWidth; lane.style.transition = '';
      lane.classList.add('is-on');
    },
    // Whole rounds only: as many as the height holds, the head says how many.
    _fit() {
      const list = document.querySelector('.best-runlist');
      if (!list) return;
      const li = Array.from(list.children), cutIt = getComputedStyle(list).overflowY === 'hidden';
      const n = cutIt ? Math.max(1, Math.floor((list.clientHeight + 1) / (parseFloat(getComputedStyle(list).gridAutoRows.replace(/^minmax\(/, '')) || 40))) : li.length;
      li.forEach((x, i) => { x.hidden = i >= n; });
      const h = document.getElementById('best-runhead');
      if (h) h.textContent = (n >= li.length ? li.length : 'First ' + n + ' of ' + li.length) + ' rounds of ' + this._place(this._picked());
    },
    // Another list is picked: the lane slides, the marks move, only the picked list is drawn again.
    _choose(ci) {
      const s = this.state;
      if (ci === s.pick || !this.data.columns[ci]) return;
      s.pick = ci; s.copied = '';
      this.box.querySelectorAll('.best-grid [data-col]').forEach(e => {
        const on = Number(e.dataset.col) === ci;
        e.classList.toggle('is-picked', on); if (e.matches('button')) e.setAttribute('aria-pressed', on);
      });
      this._lane('hot', -1); this._lane('pick');
      const side = document.getElementById('best-side');
      MS.motion.swap(side, () => { side.innerHTML = this._side(); }, '.best-round', 'data-key');
      this._runCard(); this._watch(); this._object();
    },
    // The deck page shows the lists as objects (js/list.js): the picked one is a card with its own actions,
    // the others stand beside it. What belongs to all of them stands once, under the group.
    _objHost() { return MS.listObject ? document.getElementById('ref-lists') : null; },
    _object() {
      const host = this._objHost(); if (!host) return;
      const d = this.data, s = this.state, L = MS.listObject;
      if (!d || !d.event || !d.lists.length) { host.textContent = ''; host.hidden = true; return; }
      host.hidden = false;
      const m = d.columns.length, l = this._picked(), who = this._place(l), ev = d.event || {};
      const day = ev.date ? new Date(ev.date + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).replace('Sept', 'Sep') : '';
      const keys = l.cards.filter(c => /^pok/i.test(c.card_type || '')).map(c => ({ name: c.card_name, set: c.set_code, number: c.card_number, n: c.quantity }))
        .sort((a, b) => (/ ex$| V$|^Mega /.test(b.name) - / ex$| V$|^Mega /.test(a.name)) || b.n - a.n).slice(0, 5);
      // What sets it apart: a count no other list here runs. A card it alone runs or alone leaves out comes first.
      const own = m < 2 ? [] : d.cards.filter(c => c.kind !== 'same').map(c => { const n = c.counts[s.pick], rest = c.counts.filter((x, i) => i !== s.pick); return { name: c.name, set: c.set_code, number: c.card_number, n, alone: rest.every(x => x !== n), edge: (n > 0) !== rest.some(x => x > 0) || rest.every(x => (x > 0) !== (n > 0)) }; })
        .filter(c => c.alone).sort((a, b) => (b.edge - a.edge) || b.n - a.n);
      // Three across on the phone, four from 1024 on (css/list.css): the line says so when there are more.
      const atMost = window.matchMedia('(min-width: 1024px)').matches ? 4 : 3;
      const rounds = this._roundsAway() ? { icon: 'rounds', label: 'Rounds', does: 'over', attrs: ' data-rounds aria-haspopup="dialog"' } : { icon: 'rounds', label: 'Rounds', does: 'go', href: '/players/' + l.player_id };
      const canShare = m > 1 && d.shared < 60, open = this.box.classList.contains('is-comparing');
      const keysOf = x => x.cards.filter(c => /^pok/i.test(c.card_type || '')).map(c => ({ name: c.card_name, set: c.set_code, number: c.card_number, n: c.quantity }))
        .sort((a, b) => (/ ex$| V$|^Mega /.test(b.name) - / ex$| V$|^Mega /.test(a.name)) || b.n - a.n);
      const html = L.group({
        label: 'The best ' + word(m) + ' lists',
        lists: d.columns.map((c, ci) => { const x = d.lists[c.players[0]]; return { i: ci, place: this._place(x), name: x.name + (c.players.length > 1 ? ' +' + (c.players.length - 1) : ''), record: x.record.join('-'), picked: ci === s.pick, keys: keysOf(x).slice(0, 2) }; }),
        picked: {
          id: 'best-picked', event: [this._city(), day].filter(Boolean).join(', '), keys,
          ownHead: m < 2 ? 'The only list of this deck here' : own.length ? (own.length === 1 ? '1 card sets' : own.length + ' cards set') + ' it apart from the other ' + (m === 2 ? 'list' : word(m - 1)) + (own.length > atMost ? ', ' + atMost + ' shown' : '') : 'No card sets it apart from the other ' + (m === 2 ? 'list' : word(m - 1)),
          own: own.slice(0, atMost),
          lead: '<button class="btn ' + (document.getElementById('da-copy') ? 'btn-secondary' : 'btn-primary') + ' btn-xl btn-block best-copy" type="button" data-does="copy" data-copy><span data-text>Copy list</span></button>',
          tiles: [{ icon: 'edit', label: 'Edit', does: 'edit', attrs: ' data-start="pick" aria-label="Edit ' + esc(who + ' ' + l.name) + ' as your list"' }, { icon: 'cards', label: 'Cards', does: 'over', attrs: ' data-cardview aria-haspopup="dialog"' }, rounds],
        },
        allN: canShare ? 2 : 1,
        all: m < 2 ? '' : (canShare ? '<button class="btn btn-secondary btn-xl best-from" type="button" data-does="edit" data-acts-on="group:lists" data-start="shared" aria-label="Start your list from the ' + d.shared + ' cards ' + (m === 2 ? 'both' : 'all ' + word(m)) + ' share"><span data-text>Start from ' + d.shared + '</span></button>' : '') +
          // Compare cards is a view with its own address (P7 builds it): /decks/<deck>?view=compare, at this event and division.
          '<a class="btn btn-secondary btn-xl" data-does="go" data-acts-on="group:lists" data-compare-view href="/decks/' + encodeURIComponent(this.deck) + '?view=compare&division=' + d.division + '&best_event=' + ev.id + '"><span data-text>Compare cards</span></a>',
      });
      // Desktop: the picked list and the others end on one line. Up to four others stand in one column, more in two (css/pages/p4.css).
      const minis = Math.max(1, m - 1);
      host.style.setProperty('--mini-rows', minis > 4 ? Math.ceil(minis / 2) : minis); host.classList.toggle('is-many', minis > 4);
      if (host.dataset.html !== html) { host.dataset.html = html; host.innerHTML = html; L.hydrate(host); }
    },
    // /top: the rounds stand in their own card under the decks.
    _runCard() {
      const card = document.getElementById('best-run'), d = this.data;
      if (!card) return;
      const html = d && d.event && d.lists.length ? this._run() : '';
      card.hidden = !html;
      MS.motion.swap(card, () => { card.innerHTML = html; }, '.best-round', 'data-key');
    },
    _run(sheet) {
      const d = this.data, p = d.columns[this.state.pick].players[0], out = [];
      d.matchups.forEach(m => (m.cells[p] || []).forEach(x => out.push({ n: x[0], res: x[1], m })));
      if (!out.length) return '';
      out.sort((a, b) => a.n - b.n);
      const res = { w: ['win', 'Won'], l: ['loss', 'Lost'], t: ['tie', 'Tie'] };
      return '<div class="best-runhead"><h3 class="ds-label"' + (sheet ? '' : ' id="best-runhead"') + '>' + out.length + ' rounds' + (sheet ? ', ' + this._picked().record.join('-') : ' of ' + this._place(this._picked())) + '</h3><span class="ds-quiet">' + esc(this.name) + ' win rate here</span></div>' +
        '<ol class="ds-list best-runlist">' + out.map(x => '<li class="best-round" data-key="r' + x.n + '"><span class="best-rn">' + x.n + '</span><span class="best-opp">' +
          (x.m.opponent === 'Unknown' ? 'No list published' : MS.deck.link(x.m.opponent, x.m.name || x.m.opponent, 'best-opplink', { t: (d.event || {}).id, division: d.division })) + '</span>' +
          (x.m.deck_rate == null ? '<span></span>' : '<span class="ds-track has-tick best-odds" aria-hidden="true"><i class="' + (x.m.deck_games < 30 ? 'is-quiet' : { favorable: '', unfavorable: 'is-unfav', even: 'is-even' }[MS.ui.bucket(x.m.deck_rate)]) + '" style="width:' + x.m.deck_rate + '%"></i><u style="left:50%"></u></span>') +
          '<span class="result-pill ' + res[x.res][0] + '">' + res[x.res][1] + '</span><span class="best-rate' + (x.m.deck_games < 30 ? ' is-thin' : '') + '" title="' + num(x.m.deck_games) + ' games">' + (x.m.deck_rate == null ? '' : x.m.deck_rate + '%') + '</span></li>').join('') + '</ol>';
    },
    // The card pictures in the rows, and the large card on hover or press.
    _pictures() {
      const t = document.getElementById('best-table');
      if (!t) return;
      MS.utils.fadeInImages(t);
      MS.deckDetail._cardHover.attach(t);
    },
    // Room of one list's column: full names from 78 px, the place without its # under 48.
    _each() { const w = room(); return ((w >= SPLIT ? w * 2 / 3 : w) - 210) / this.data.columns.length; },
    // Surnames where each of them fits its column (12 px type, 7 px a letter), else initials.
    _surnames() {
      const d = this.data, col = room() < 480 ? (d.columns.length <= 3 ? 52 : 36) : this._each();
      return d.columns.every(c => (this._surname(d.lists[c.players[0]].name).length + (c.players.length > 1 ? 3 : 0)) * 7 <= col - 4);
    },
    // /top on a phone: the heads hold initials, so the names stand above them.
    _names() {
      const d = this.data;
      if (this.page !== 'top' || !MS.ui.isPhone() || this._each() >= 78 || this._surnames()) return '';
      return '<p class="best-names">' + d.lists.map(l => '<span>' + this._place(l) + ' ' + esc(l.name) + '</span>').join(', ') + '</p>';
    },
    _head(last) {
      const d = this.data, s = this.state, each = this._each(), full = each >= 78, tight = each < 48 && (d.columns.length > 5 || d.lists.some(l => l.place > 999));
      // Three digits and a # do not fit 36 px: then no column has the #.
      const bare = tight || (each < 48 && d.columns.length > 3 && d.lists.some(l => l.place > 99)), sur = !full && this._surnames();
      return '<div class="sbs-row sbs-head best-row" role="row"><span role="columnheader" class="sbs-name">' + (s.view === 'cards' ? 'Card' : 'Against') + '</span>' +
        d.columns.map((c, ci) => {
          const l = d.lists[c.players[0]], twins = c.players.length - 1;
          const names = c.players.map(i => this._place(d.lists[i]) + ' ' + d.lists[i].name).join(', ');
          const typical = d.mode === 'alike' && ci === d.typical;
          return '<span role="columnheader" class="sbs-c"><button type="button" class="sbs-list best-col' + (ci === s.pick ? ' is-picked' : '') + (typical ? ' is-typical' : '') + '" data-col="' + ci + '" aria-pressed="' + (ci === s.pick) +
            '" title="' + esc(names) + '" aria-label="' + esc(names + ', ' + l.record.join('-') + (d.mode === 'alike' && c.alike != null ? ', ' + c.alike + ' of 60 in common with the others' + (typical ? ', closest to the others' : '') : '') + '. Pick this list') + '">' +
            '<span class="sbs-place' + (tight && d.lists.some(x => x.place > 999) ? ' is-long' : '') + '">' + ((bare || (each < 48 && l.place > 999)) && l.place ? l.place : this._place(l)) + '</span><span class="best-who">' + esc(full ? l.name : sur ? this._surname(l.name) : this._initials(l.name)) + (twins ? ' +' + twins : '') + '</span>' +
            (d.mode === 'alike' && c.alike != null ? '<span class="best-alike">' + c.alike + '</span>' : '<span class="best-rec">' + l.record.join('-') + '</span>') + '</button></span>';
        }).join('') + '<span role="columnheader" class="best-rest">' + last + '</span></div>';
    },
    _restCell(c) {
      const d = this.data;
      if (c.rest_share == null) return '';
      if (c.kind === 'count') return '<small>usually</small>' + c.rest_usual;
      return d.rest < 20 ? c.rest_run + ' of ' + d.rest : c.rest_share + '%';
    },
    _cardRow(c) {
      const m = this.data.columns.length, d = this.data;
      const sub = c.flag ? '<em class="best-flag">' + c.run + ' of ' + m + ' here, ' + c.rest_share + '% of the other ' + num(d.rest) + '</em>' : '';
      return '<div class="sbs-row best-row' + (c.flag ? ' is-flag' : '') + (c.run ? '' : ' is-out') + '" role="row" data-key="' + esc(c.key) + '">' +
        '<span role="rowheader" class="sbs-name"><span class="best-one card-hoverable"' + MS.deckDetail._hoverAttrs({ card_name: c.name, card_type: c.type, set_code: c.set_code, card_number: c.card_number }) + '>' +
        (room() >= MID ? '<img class="arch-thumb arch-thumb-ph ds-art ds-art--xs best-pic" width="245" height="342" alt="" loading="lazy"' + MS.utils.cardImageAttrs({ card_name: c.name, card_set: c.set_code, card_number: c.card_number }) + '>' : '') +
        '<span class="best-card"><span>' + esc(c.name) + '</span>' + sub + '</span></span></span>' +
        c.counts.map((n, ci) => '<span role="cell" class="sbs-c' + (ci === this.state.pick ? ' is-picked' : '') + (n ? '' : ' is-none') + '" data-col="' + ci + '">' + (n || '\u00b7') + '</span>').join('') +
        '<span role="cell" class="best-rest">' + this._restCell(c) + '</span></div>';
    },
    // A card all lists run in the same number needs its number once.
    _sameRow(c) {
      const rest = c.rest_share == null ? '' : this.data.rest < 20 ? c.rest_run + ' of ' + this.data.rest : c.rest_share + '%';
      return '<div class="best-same" data-key="' + esc(c.key) + '"><span class="best-one card-hoverable"' + MS.deckDetail._hoverAttrs({ card_name: c.name, card_type: c.type, set_code: c.set_code, card_number: c.card_number }) + '>' +
        (room() >= MID ? '<img class="arch-thumb arch-thumb-ph ds-art ds-art--xs best-pic" width="245" height="342" alt="" loading="lazy"' + MS.utils.cardImageAttrs({ card_name: c.name, card_set: c.set_code, card_number: c.card_number }) + '>' : '') +
        '<b>' + c.counts[0] + '</b><span class="best-card"><span>' + esc(c.name) + '</span></span></span><span class="best-rate" title="of the other lists here">' + rest + '</span></div>';
    },
    // Few differences on a wide screen: the shared cards stand open and fill the block.
    _sharedOpen() {
      const d = this.data;
      return this.state.shared != null ? this.state.shared : room() >= MID && d.cards.filter(c => c.kind !== 'same').length < 8;
    },
    _cards() {
      const d = this.data, s = this.state, m = d.columns.length, of = k => d.cards.filter(c => c.kind === k);
      const same = of('same'), sameN = same.reduce((t, c) => t + c.counts[0], 0);
      const all = m === 1 ? 'See the ' + sameN + ' cards of this list' : (m === 2 ? 'Both' : 'All ' + word(m)) + (m === d.lists.length ? '' : ' lists') + ' run these ' + sameN + ' cards, same count';
      const BANDS = [['apart', 'Sets them apart'], ['presence', 'Not in every list'], ['count', 'Same card, other count'], ['left_out', 'Left out by ' + (m === 2 ? 'both' : 'all ' + word(m))]];
      const differ = d.cards.length - same.length;
      let left = s.all ? Infinity : fold();
      const open = this._sharedOpen();
      let html = '<div class="sbs" role="table" aria-label="Cards in the best lists, differences first"><div class="best-grid">' + LANES +
        this._head(d.rest ? '<span>Other</span>' + num(d.rest) : '');
      BANDS.forEach(([kind, label]) => {
        const rows = of(kind), shown = rows.slice(0, Math.max(0, left));
        if (!rows.length || !shown.length) return;
        left -= shown.length;
        // Three rows on a phone need no head: the button under them says what they are.
        if (room() >= MID || s.all) html += '<div class="best-band' + (kind === 'apart' ? ' best-band--apart' : '') + '"><span>' + label + '</span></div>';
        html += shown.map(c => this._cardRow(c)).join('');
      });
      html += '</div>';
      if (differ > fold()) html += '<button class="btn ds-more best-all" type="button" data-all aria-expanded="' + s.all + '">' + (s.all ? 'Show fewer' : 'Show all ' + differ + ' cards that differ') + '</button>';
      if (m > 1 || !differ) html += '<button class="best-fold" type="button" data-shared aria-expanded="' + open + '"><span>' + all + '</span><span class="ds-chev" aria-hidden="true"></span></button>' +
        '<div class="best-shared" id="best-shared"' + (open ? '' : ' hidden') + '>' + same.map(c => this._sameRow(c)).join('') + '</div>';
      html += '</div>';
      if ((d.rest || d.mode === 'alike') && (!MS.ui.isPhone() || s.all || open)) html += '<p class="best-key" id="best-key">Other ' + num(d.rest) + ': how many of the other lists here run the card' + (d.rest < 20 ? '.' : ', or their usual count.') +
        (d.cards.some(c => c.flag) ? ' Blue words: a gap chance rarely makes. It does not show the card won games.' : '') +
        (d.mode === 'alike' ? ' Under each place: cards in common with each other list, on average. Dot: closest to the others.' : '') + '</p>';
      return html;
    },
    _rounds() {
      const d = this.data;
      if (!d.matchups.length) return '<div class="state-card best-empty">No rounds on file for these lists.</div>';
      const dot = r => '<i class="best-dot best-dot--' + r[1] + '" title="Round ' + r[0] + '"></i>';
      const max = fold() + 3;
      return '<div class="sbs" role="table" aria-label="Rounds of the best lists by opponent deck"><div class="best-grid">' + LANES + this._head('<span>Deck</span>here') +
        (this.state.allRounds ? d.matchups : d.matchups.slice(0, max)).map(r => {
          const thin = r.deck_games < 30;
          return '<div class="sbs-row best-row best-row--rounds" role="row"><span role="rowheader" class="sbs-name"><span class="best-card"><span>' + esc(r.name || r.opponent) + '</span>' +
            '<em class="best-recline">' + r.record.join('-') + '<span class="best-of"> in ' + (r.record[0] + r.record[1] + r.record[2]) + '</span></em></span></span>' +
            d.columns.map((c, ci) => {
              const cell = [].concat.apply([], c.players.map(i => r.cells[i]));
              const say = cell.length ? cell.map(x => ({ w: 'won', l: 'lost', t: 'tied' })[x[1]] + ' round ' + x[0]).join(', ') : 'did not meet';
              return '<span role="cell" class="sbs-c best-dots' + (ci === this.state.pick ? ' is-picked' : '') + '" data-col="' + ci + '" aria-label="' + say + '">' + cell.map(dot).join('') + '</span>';
            }).join('') +
            '<span role="cell" class="best-rest' + (thin ? ' is-thin' : '') + '">' + (r.deck_rate == null ? '' : r.deck_rate + '%') + '<small>' + num(r.deck_games) + '</small></span></div>';
        }).join('') + '</div>' + (d.matchups.length > max ? '<button class="btn ds-more best-all" type="button" data-all-rounds aria-expanded="' + !!this.state.allRounds + '">' + (this.state.allRounds ? 'Show fewer' : 'Show all ' + d.matchups.length + ' opponent decks') + '</button>' : '') + '</div>' +
        '<p class="best-key"><i class="best-dot best-dot--w"></i> won <i class="best-dot best-dot--l"></i> lost <i class="best-dot best-dot--t"></i> tied, one dot a round. ' +
        'Deck here: win rate of all ' + num(d.field.players) + ' players of it at this event, games under it, grey under 30. ' +
        'These lists were picked for winning: their record is no forecast.</p>';
    },
    _side() {
      const d = this.data, s = this.state, c = d.columns[s.pick], l = d.lists[c.players[0]], who = this._place(l);
      const canShare = d.columns.length > 1 && d.shared < 60;
      const copied = '<div class="best-copied" id="best-copied"' + (s.copied ? '' : ' hidden') + '><p>Copied. In TCG Live: Decks, Import.</p><pre>' + esc(s.copied) + '</pre></div>';
      if (this._objHost()) return copied;   // the rounds of the picked list open from its own tile, on every width
      return '<div class="best-pickhead"><p class="best-picked"><b>' + who + ' ' + esc(l.name) + '</b> <span>' + l.record.join('-') + '</span></p><span class="ds-quiet">Picked list</span></div>' +
        '<div class="best-actions"><button class="btn btn-primary best-copy" type="button" data-copy>Copy list <span class="btn-sub">' + who + ' for TCG Live</span></button>' +
        (canShare ? '<button class="btn btn-secondary btn-xl best-from" type="button" data-start="shared">Start from <span class="btn-sub">the ' + d.shared + (d.columns.length === 2 ? ' both' : ' all ' + word(d.columns.length)) + ' share</span></button>' : '') +
        '<button class="btn" type="button" data-start="pick">Edit ' + who + '</button>' +
        '<button class="btn" type="button" data-cardview aria-haspopup="dialog">Card view</button>' +
        // Where the rounds do not stand beside the list they open over it, and lead on to the player.
        (this._roundsAway() ? '<button class="btn" type="button" data-rounds aria-haspopup="dialog">Rounds</button>' : '<a class="btn" href="/players/' + l.player_id + '">Rounds</a>') + '</div>' +
        copied +
        (this.page === 'deck' && room() >= SPLIT ? '<div class="best-runbox">' + this._run() + '</div>' : '');
    },

    _roundsAway() { return this.data.matchups.length > 0; },   // Rounds is a tile on the picked list: one way in, a sheet, on every width
    _roundsView(opener) {
      const el = this._sheet('best-rounds-sheet', 'best-rounds-title', '<div class="best-runbox" id="best-rounds-body"></div>', '<a class="btn" id="best-rounds-player"></a>');
      const l = this._picked(), to = el.querySelector('#best-rounds-player');
      el.querySelector('#best-rounds-title').textContent = 'Rounds of ' + this._place(l) + ' ' + l.name + ', ' + this._city();
      el.querySelector('#best-rounds-body').innerHTML = this._run(true) || '<p class="ds-quiet">No rounds on file for this list.</p>';
      to.href = '/players/' + l.player_id; to.textContent = 'Open ' + l.name;
      MS.sheet.open('best-rounds-sheet', opener);
    },

    // ----- the action row under the deck header: one tap to a 60 -----
    _actionsInit() {
      const row = this.row = document.getElementById('deck-actions');
      if (row) row.addEventListener('click', e => this._action(e));
      // The block follows the division of the page (the strip under the header, the scope sheet).
      document.addEventListener('click', e => {
        if (!e.target.closest('#division-strip .division-cell, .scope-apply')) return;
        Promise.resolve().then(() => {
          const div = (MS.utils.getDivision() || '').toLowerCase(), s = this.state;
          if (!DIV[div] || div === s.division) return;
          s.division = div; s.event = null; this._reset();
          this.load().then(() => this._actionsFill());
        });
      });
    },
    async _actionsFill() {
      const row = this.row, s = this.state;
      if (!row) return;
      const copy = row.querySelector('#da-copy'), edit = row.querySelector('#da-edit'), go = row.querySelector('#da-best');
      MS.motion.unsay(copy);
      const label = copy.querySelector('.da-label'), whose = row.querySelector('.da-whose');
      // The best placed list of the event in the address, else of the newest event
      // with lists: the block's own answer when it shows just that, else one more small question.
      let d = this.data, lost = !d && this.failed;
      const want = d && (d.events.find(e => e.lists && e.id === this.asked) || d.events.find(e => e.lists));
      if (d && !(s.mode === 'placed' && d.event && want && want.id === d.event.id)) {
        try { d = await MS.utils.api('/api/decks/' + encodeURIComponent(this.deck) + '/best?division=' + s.division + '&size=3' + (want ? '&t=' + want.id : ''), { signal: MS.batch('bestTop'), timeoutMs: 45000 }); }
        catch (e) { if (e && e.name === 'AbortError') return; d = null; lost = true; }
      }
      const l = d && d.lists && d.lists[0];
      this.top = l ? { list: l, city: (d.event.city || d.event.name) } : null;
      copy.disabled = false; edit.disabled = false;
      (go.querySelector('[data-label]') || go).textContent = 'Best ' + s.size + ' lists';
      if (l) {
        label.textContent = 'Copy best list';
        whose.innerHTML = '<span>' + esc(this._place(l) + ' ' + l.name) + '</span><span>, ' + esc(this.top.city) + '</span>';
        copy.title = 'Copy the 60 of ' + this._place(l) + ' ' + l.name + ', ' + this.top.city + ', ' + DIV[d.division] + ', ' + l.record.join('-') + ', for TCG Live';
        copy.setAttribute('aria-label', copy.title);
      } else if (lost) {
        // The call failed: that says nothing about the lists.
        label.textContent = 'Copy best list'; whose.textContent = 'did not load';
        copy.disabled = true; copy.title = ''; copy.removeAttribute('aria-label');
      } else {
        // No list in this division: the core list stands in, and says so.
        label.textContent = 'Copy list';
        whose.textContent = 'the core, no ' + DIV[s.division] + ' list yet';
        copy.title = 'No ' + DIV[s.division] + ' list of this deck yet. This copies the core of every list in scope.';
        copy.setAttribute('aria-label', copy.title);
      }
    },
    async _action(e) {
      const motion = MS.motion, t = e.target, top = this.top;
      const copy = t.closest('#da-copy'), edit = t.closest('#da-edit'), go = t.closest('#da-best');
      if (go) { e.preventDefault(); this.box.scrollIntoView({ block: 'start' }); motion.tint(this.box); const h = document.getElementById('best-headline'); h.tabIndex = -1; h.focus({ preventScroll: true }); return; }
      if (copy) {
        if (!top) { const core = document.getElementById('copy-consensus-btn'); if (core && !core.disabled) { core.click(); motion.say(copy, 'Copied the core'); } else motion.refuse(copy); return; }
        try { await navigator.clipboard.writeText(this.text(top.list.cards)); motion.say(copy, 'Copied 60'); }
        catch (err) { motion.refuse(copy); MS.utils.toast('Copy is blocked here. Open Best lists and select the text.'); }
        return;
      }
      if (edit) {
        e.preventDefault(); // the editor is a view with its own address: the list goes with it
        if (top) {
          const took = await MS.deckBuild.startFrom(this._rows(top.list.cards), top.list.name, this._place(top.list) + ' ' + top.list.name + ', ' + top.city);
          if (took === false) { motion.refuse(edit); return; }
        }
        MS.deckBuild.toEditor();
      }
    },

    // ----- lists -----
    _picked() { const d = this.data; return d.lists[d.columns[this.state.pick].players[0]]; },
    _rows(cards) { return cards.map(c => Object.assign({}, c)); },
    // The text TCG Live imports: the same writer as every other Copy in the app.
    text(cards) { return MS.deckDetail._toPtcgLiveText(this._rows(cards)); },
    _sharedCards() {
      // The copies every column runs, in the print of the first list.
      const d = this.data, left = {};
      d.cards.forEach(c => { const n = Math.min.apply(null, c.counts); if (n) left[c.key] = n; });
      const out = [];
      d.lists[d.columns[0].players[0]].cards.forEach(r => {
        const k = (r.card_name || '') + '|' + (r.card_type || 'Other'), take = Math.min(left[k] || 0, r.quantity || 0);
        if (take) { out.push(Object.assign({}, r, { quantity: take })); left[k] -= take; }
      });
      return out;
    },
    // The picked list as cards, in a sheet. The gallery is the deck page's own.
    _cardView(opener) {
      const el = this._sheet('best-card-sheet', 'best-card-title', '<div class="deck-gallery" id="best-card-body"></div>', '');
      const l = this._picked();
      el.querySelector('#best-card-title').textContent = this._place(l) + ' ' + l.name + ', ' + this._city();
      MS.deckDetail._renderDeckGallery(el.querySelector('#best-card-body'), this._rows(l.cards));
      MS.sheet.open('best-card-sheet', opener);
    },
    // One sheet of the system, made the first time it is asked for.
    _sheet(id, title, body, foot) {
      let el = document.getElementById(id);
      if (!el) {
        if (!document.getElementById('sheet-backdrop')) {
          const bd = document.createElement('div');
          bd.id = 'sheet-backdrop'; bd.className = 'sheet-backdrop'; bd.hidden = true; document.body.appendChild(bd);
        }
        el = document.createElement('div');
        el.id = id; el.className = 'sheet sheet--tall'; el.hidden = true; el.dataset.scope = 'none';
        el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', title);
        el.innerHTML = '<div class="sheet-head"><span class="sheet-title" id="' + title + '" tabindex="-1"></span><button class="sheet-close" type="button" aria-label="Close">&times;</button></div>' +
          '<div class="sheet-body">' + body + '</div>' + (foot ? '<div class="sheet-footer">' + foot + '</div>' : '');
        document.body.appendChild(el);
      }
      return el;
    },
    // From /top the list travels to the deck page in this visit's storage and
    // lands in your 60 by its name, never as "a list from a link".
    _send(cards, name, label) {
      try { sessionStorage.setItem(HAND, JSON.stringify({ deck: this.deck, cards, name, label })); } catch (e) { return false; }
      MS.go('/decks/' + encodeURIComponent(this.deck) + '?division=' + this.state.division + '#build-section');
      return true;
    },
    _handoff() {
      let h; try { h = JSON.parse(sessionStorage.getItem(HAND) || 'null'); } catch (e) { h = null; }
      if (!h || h.deck !== this.deck) return;
      const host = document.getElementById('consensus-list'), build = MS.deckBuild;
      const ready = () => !!(build.arch && (MS.deckDetail.state.detail || {}).consensus && Object.keys(build.core || {}).length);
      const go = async () => {
        try { sessionStorage.removeItem(HAND); } catch (e) { /* private mode */ }
        await build.startFrom(h.cards, h.name, h.label);
        const sec = document.getElementById('build-section');
        if (sec) { sec.scrollIntoView({ block: 'start' }); MS.motion.tint(sec); }
      };
      if (ready()) { go(); return; }
      const watch = new MutationObserver(() => { if (ready()) { watch.disconnect(); go(); } });
      watch.observe(host, { childList: true, subtree: true });
    },

    async _click(e) {
      const s = this.state, motion = MS.motion, t = e.target;
      const div = t.closest('#best-div .seg-btn'), size = t.closest('#best-size [data-size]');
      if (div || size) {
        if (div) { if (div.dataset.division === s.division) return; s.division = div.dataset.division; s.event = null; }
        else { if (Number(size.dataset.size) === s.size) return; s.size = Number(size.dataset.size); keep({ size: s.size }); }
        this._reset(); this._pills();
        if (this.page === 'top') { if (this.onSize) this.onSize(s.size); } else this.load();
        return;
      }
      if (!this.data) return;
      const mode = t.closest('#best-slot [data-mode]');
      if (mode) {
        if (mode.dataset.mode === s.mode) return;
        s.mode = mode.dataset.mode; this._reset(); this._pills();
        if (this.page === 'top') { if (this.onMode) this.onMode(s.mode); } else this.load();
        return;
      }
      const view = t.closest('#best-view [data-view]');
      if (view) { if (view.dataset.view === s.view) return; s.view = view.dataset.view; this._pills(); motion.size(this.body, () => this.render()); return; }
      const col = t.closest('.best-grid [data-col]');
      if (col) { this._choose(Number(col.dataset.col)); return; }
      const pick = t.closest('[data-pick]');
      if (pick) { this._choose(Number(pick.dataset.pick)); const now = this.box.querySelector('[data-pick][aria-pressed="true"]'); if (now) now.focus({ preventScroll: true }); return; }
      if (t.closest('[data-compare]')) { this.box.classList.toggle('is-comparing'); motion.size(this.body, () => this.render()); return; }
      if (t.closest('[data-shared]')) {
        s.shared = !this._sharedOpen(); t.closest('[data-shared]').setAttribute('aria-expanded', s.shared);
        if (MS.ui.isPhone() && !document.getElementById('best-key')) { motion.size(this.body, () => this.render()); return; }
        motion.fold(document.getElementById('best-shared'), s.shared); return;
      }
      if (t.closest('[data-all]')) { s.all = !s.all; motion.size(document.getElementById('best-table'), () => { document.getElementById('best-table').innerHTML = this._cards(); this._pictures(); this._watch(); }); return; }
      if (t.closest('[data-all-rounds]')) { s.allRounds = !s.allRounds; motion.size(this.body, () => this.render()); return; }
      const cv = t.closest('[data-cardview]');
      if (cv) { this._cardView(cv); return; }
      const rv = t.closest('[data-rounds]');
      if (rv) { this._roundsView(rv); return; }
      const copy = t.closest('[data-copy]');
      if (copy) {
        const text = this.text(this._picked().cards);
        try { await navigator.clipboard.writeText(text); } catch (err) { motion.refuse(copy); MS.utils.toast('Copy is blocked here. Select the text below.'); }
        s.copied = text;
        const box = document.getElementById('best-copied');
        box.querySelector('pre').textContent = text;
        motion.fold(box, true); motion.say(copy, 'Copied 60 cards');
        return;
      }
      const start = t.closest('[data-start]');
      if (start) {
        const d = this.data, l = this._picked(), shared = start.dataset.start === 'shared', city = this._city();
        const cards = shared ? this._sharedCards() : this._rows(l.cards);
        const label = shared ? 'the ' + d.shared + ' cards the best ' + word(d.lists.length) + ' share, ' + city : this._place(l) + ' ' + l.name + ', ' + city;
        if (this.page === 'top') { if (!this._send(cards, shared ? '' : l.name, label)) motion.refuse(start); return; }
        const took = await MS.deckBuild.startFrom(cards, shared ? '' : l.name, label);
        if (took === false) { motion.refuse(start); return; }
        MS.deckBuild.toEditor();
      }
    },
  };
})();
