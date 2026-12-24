/* p7-compare.js: compare two lists card by card, as a view with its own address: /decks/<deck>?view=compare (study/feature-map.md, decision 1).
   Two lists stand side by side as cards. First only what differs: each card as a card in both lists, at the same place, its count inside the
   picture's corner (0 where a list does not run it). The cards both run the same stand behind one fold. Data: the lists deck-best.js has loaded.
   Looks: kit card, select, fold, wall and quantity badge; placing: css/pages/p7.css. */
(function () {
  'use strict';
  const MS = window.MetaScope = window.MetaScope || {};
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const group = t => /^pok/i.test(t || '') ? 0 : /^energy/i.test(t || '') ? 2 : 1;
  const attrs = c => ' data-card-name="' + esc(c.name) + '"' + (c.type ? ' data-card-type="' + esc(c.type) + '"' : '') + (c.set ? ' data-card-set="' + esc(c.set) + '"' : '') + (c.number ? ' data-card-number="' + esc(c.number) + '"' : '');
  // One card of one list: the picture is the raised face that opens the card; the count is part of the picture.
  const cell = (c, n, who) => '<li class="wall-card' + (n ? '' : ' is-none') + '" data-object="card:' + esc(c.name) + '"' + attrs(c) + '>' +
    '<button type="button" class="card wall-open card-hoverable" data-does="over" aria-haspopup="dialog" aria-label="' + esc(n + ' ' + c.name + (who ? ' in ' + who : '') + ', show the card') + '"' + attrs(c) + '></button>' +
    '<span class="qty-badge" aria-hidden="true">' + n + '</span></li>';

  MS.listCompare = {
    a: null, b: null,
    on() { return /(?:^|[?&])view=compare(?:&|$)/.test(window.location.search); },
    _counts(l) {
      const m = new Map();
      (l.cards || []).forEach(c => {
        const k = c.card_name + '|' + (c.card_type || '');
        const e = m.get(k) || { key: k, name: c.card_name, type: c.card_type, set: c.set_code, number: c.card_number, n: 0 };
        e.n += Number(c.quantity) || 0; m.set(k, e);
      });
      return m;
    },
    render(best) {
      const d = best.data, cols = d.columns, host = best.body, head = document.getElementById('best-headline');
      this._best = best;
      if (cols.length < 2) {
        head.textContent = 'Only one list, nothing to compare';
        host.innerHTML = '<div class="empty"><p class="t-body">Only one list of this deck is published here.</p></div>';
        return;
      }
      if (this.a == null || this.a >= cols.length) this.a = Math.min(best.state.pick || 0, cols.length - 1);
      if (this.b == null || this.b >= cols.length || this.b === this.a) this.b = this.a === 0 ? 1 : 0;
      const list = i => d.lists[cols[i].players[0]], name = l => best._place(l) + ' ' + l.name;
      const A = list(this.a), B = list(this.b), ma = this._counts(A), mb = this._counts(B);
      const all = new Map([...ma, ...mb]), diff = [], same = [];
      all.forEach((c, k) => { const x = (ma.get(k) || {}).n || 0, y = (mb.get(k) || {}).n || 0; (x === y ? same : diff).push({ c, x, y }); });
      const order = (p, q) => group(p.c.type) - group(q.c.type) || Math.max(q.x, q.y) - Math.max(p.x, p.y) || String(p.c.name).localeCompare(String(q.c.name));
      diff.sort(order); same.sort(order);
      const sameN = same.reduce((t, r) => t + r.x, 0);
      head.textContent = !diff.length ? 'Both lists are the same 60 cards' : diff.length === 1 ? '1 card differs' : diff.length + ' cards differ';
      head.hidden = false;
      const options = at => cols.map((c, i) => '<option value="' + i + '"' + (i === at ? ' selected' : '') + '>' + esc(name(list(i))) + '</option>').join('');
      const card = (l, which, at, pick) => '<article class="card listcard p7-cmp-list" data-slot="card" data-object="list:' + which + '" aria-label="' + esc(name(l)) + '">' +
        '<header class="card-header" data-slot="card-header"><select class="select" data-does="pick" data-cmp-pick="' + which + '" aria-label="' + (which === 'a' ? 'First list' : 'Second list') + '">' + options(at) + '</select>' +
        '<span class="card-desc" data-slot="card-description">' + esc(l.record.join('-')) + (best._city() ? ' \u00b7 ' + esc(best._city()) : '') + '</span></header>' +
        (diff.length ? '<div class="card-content" data-slot="card-content"><ul class="wall p7-cmp-wall" aria-label="Cards that differ, in ' + esc(name(l)) + '">' + diff.map(r => cell(r.c, pick(r), name(l))).join('') + '</ul></div>' : '') +
        '<div class="card-footer" data-slot="card-footer"><div class="acts acts--1" role="group" aria-label="This list"><button class="btn btn-secondary btn-lg btn-block" type="button" data-does="copy" data-cmp-copy="' + which + '">Copy list</button></div></div></article>';
      host.innerHTML = '<div class="p7-cmp" data-object="group:compare">' +
        '<div class="p7-cmp-lists">' + card(A, 'a', this.a, r => r.x) + card(B, 'b', this.b, r => r.y) + '</div>' +
        (same.length ? '<div class="item-group rows folds"><details class="fold" id="p7-cmp-same"><summary class="item" data-does="fold"><span class="item-content"><span class="item-title">' +
          (sameN === 1 ? '1 card is the same' : sameN + ' cards are the same') + '</span><span class="item-desc">Same count in both lists</span></span><span class="item-actions"><i class="row-chev" aria-hidden="true"></i></span></summary>' +
          '<div class="fold-body"><ul class="wall p7-cmp-samewall" aria-label="Cards both lists run the same">' + same.map(r => cell(r.c, r.x, '')).join('') + '</ul></div></details></div>' : '') +
        '</div>';
      if (MS.listObject) MS.listObject.hydrate(host);
      if (MS.deckDetail && MS.deckDetail._cardHover) MS.deckDetail._cardHover.attach(host);
      if (!this._bound) {
        this._bound = true;
        host.addEventListener('change', e => {
          const s = e.target.closest('[data-cmp-pick]'); if (!s) return;
          const v = Number(s.value), mine = s.dataset.cmpPick, other = mine === 'a' ? 'b' : 'a';
          if (v === this[other]) this[other] = this[mine];   // the two change places
          this[mine] = v; this.render(this._best);
          const again = host.querySelector('[data-cmp-pick="' + mine + '"]'); if (again) again.focus({ preventScroll: true });
        });
        host.addEventListener('click', e => {
          const open = e.target.closest('.p7-cmp .wall-open'), copy = e.target.closest('[data-cmp-copy]');
          if (open && MS.cardSheet) MS.cardSheet.fromRow(open.parentNode, open);
          if (copy) {
            const b = this._best, dd = b.data, l = dd.lists[dd.columns[this[copy.dataset.cmpCopy]].players[0]];
            MS.copyList(b.text(l.cards), l.cards.reduce((t, c) => t + (Number(c.quantity) || 0), 0), copy);
          }
        });
      }
    },
  };
})();
