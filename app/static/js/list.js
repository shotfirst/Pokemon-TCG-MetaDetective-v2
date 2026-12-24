/* list.js: a list as an object with its actions on it (study/PLAN-v3-ADDENDUM.md C). Anatomy: shadcn card and item; buttons and tiles: Untitled UI; all looks from css/ui-kit.css (study/KIT.md). Placing: css/list.css, css/controls.css.
   MetaScope.listObject.group(o) -> HTML of the group of five; .hydrate(root) puts the card pictures in.
   It owns no data and no presses: the caller names its actions with data attributes and listens on its own block. */
(function () {
  'use strict';
  const MS = window.MetaScope = window.MetaScope || {};
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ICON = {
    edit: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/>',
    cards: '<rect x="3" y="6" width="11" height="15" rx="2"/><path d="M8 3h9a2 2 0 0 1 2 2v12"/>',
    rounds: '<path d="M4 6h16M4 12h16M4 18h10"/><circle cx="19" cy="18" r="1.5"/>',
    lists: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
    pin: '<path d="M9 4h6l-1 6 3 3H7l3-3z"/><path d="M12 13v7"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    share: '<path d="M12 15V4M8 8l4-4 4 4"/><path d="M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/>',
    image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="M21 16l-5-5-8 8"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  };
  const icon = (k, cls) => '<svg' + (cls ? ' class="' + cls + '"' : '') + ' viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICON[k] + '</svg>';
  const attrs = c => ' data-card-name="' + esc(c.name) + '"' + (c.set ? ' data-card-set="' + esc(c.set) + '"' : '') + (c.number ? ' data-card-number="' + esc(c.number) + '"' : '');

  // One action tile (kit .act-tile): the whole tile is the raised face, icon above its word. o: { icon, label, does, attrs (string), href }
  function tile(o) {
    const inner = icon(o.icon) + '<span data-label>' + esc(o.label) + '</span>', a = ' data-does="' + (o.does || 'over') + '"' + (o.attrs || '');
    return o.href ? '<a class="act-tile" href="' + esc(o.href) + '"' + a + '>' + inner + '</a>' : '<button class="act-tile" type="button"' + a + '>' + inner + '</button>';
  }
  // The foot of an object (COMPONENT-LOGIC 2): its one primary, full width, and right under it its tiles: 2, 3, or 4 as two by two.
  function foot(lead, tiles) {
    return '<div class="card-footer" data-slot="card-footer"><div class="acts acts--1" role="group" aria-label="This list">' + (lead || '') +
      (tiles.length ? '<div class="act-tiles">' + tiles.map(tile).join('') + '</div>' : '') + '</div></div>';
  }
  const head = (o, tag) => '<' + tag + ' class="card-header" data-slot="card-header"><span class="card-title" data-slot="card-title">' + esc(o.place) + ' ' + esc(o.name) + '</span>' +
    '<span class="card-desc" data-slot="card-description">' + esc(o.record) + (o.event ? ' \u00b7 ' + esc(o.event) : '') + '</span></' + tag + '>';
  // The picked list, on shadcn's card anatomy: it comes forward and only it shows its foot.
  // o: { i, place, name, record, event, keys: [{name,set,number}], own: [{name,set,number,n}], ownHead, lead (HTML), tiles: [] }
  function card(o) {
    return '<article class="card listcard is-selected" data-slot="card" data-object="list:' + esc(String(o.place).replace('#', '')) + '"' + (o.id ? ' id="' + esc(o.id) + '"' : '') + ' role="radio" aria-checked="true" tabindex="0" aria-label="' + esc(o.place + ' ' + o.name + ', ' + o.record) + '">' +
      head(o, 'header') +
      '<div class="card-content" data-slot="card-content">' +
      (o.keys && o.keys.length ? '<div class="listcard-fan" data-list-fan aria-hidden="true">' + o.keys.map(c => '<i' + attrs(c) + '></i>').join('') + '</div>' : '') +
      '<div class="listcard-own"><p class="card-desc">' + esc(o.ownHead || '') + '</p>' +
      (o.own && o.own.length ? '<ul class="listcard-cards wall--sm">' + o.own.map(c => '<li' + (c.n ? '' : ' class="is-none"') + '><span class="wall-card"' + attrs(c) + '><span class="qty-badge">' + c.n + '</span></span><span class="card-desc listcard-cap">' + esc(c.name) + '</span></li>').join('') + '</ul>' : '') +
      '</div></div>' + foot(o.lead, o.tiles || []) + '</article>';
  }
  // A list among the five: the card itself is the pick, it carries no button. o: { i, place, name, record, keys: two cards }
  function mini(o) {
    return '<button class="card listcard listcard--mini" data-slot="card" type="button" role="radio" aria-checked="false" data-pick="' + o.i + '" data-does="pick" data-object="list:' + esc(String(o.place).replace('#', '')) + '" aria-label="' + esc(o.place + ' ' + o.name + ', ' + o.record) + '">' +
      head(o, 'span') + (o.keys && o.keys.length ? '<span class="card-content listcard-two" data-slot="card-content" aria-hidden="true">' + o.keys.slice(0, 2).map(c => '<span class="wall-card"' + attrs(c) + '></span>').join('') + '</span>' : '') + '</button>';
  }
  // The group: the lists side by side in their order. Phone: one row to swipe, the next one shows 40. Desktop: the picked one beside a column of the others.
  // o: { label, lists: [{..., picked}], picked: card..., all: HTML of what belongs to all of them }
  function group(o) {
    return '<div class="listgroup" role="radiogroup" data-object="group:lists" aria-label="' + esc(o.label || 'The lists') + '">' + o.lists.map(l => l.picked ? card(Object.assign({}, l, o.picked)) : mini(l)).join('') + '</div>' +
      (o.all ? '<div class="listgroup-all acts acts--' + (o.allN || 2) + '" role="group" aria-label="All of these lists">' + o.all + '</div>' : '');
  }
  // Pictures: whole cards, the count already stands in its badge.
  function hydrate(root) {
    const art = MS.art; if (!art || !root) return;
    const wide = window.matchMedia('(min-width: 1024px)').matches;
    const hint = el => ({ card_name: el.dataset.cardName || '', card_set: el.dataset.cardSet || null, card_number: el.dataset.cardNumber || null });
    root.querySelectorAll('[data-list-fan]:not([data-done])').forEach(box => {
      box.dataset.done = '1';
      const cards = [...box.children].map(i => art.card({ hint: hint(i), name: i.dataset.cardName, w: wide ? 96 : 68, lazy: false }));
      box.textContent = ''; if (cards.length) { const f = art.fan(cards, { spread: 8 }); f.classList.remove('art-deal'); box.appendChild(f); }
    });
    root.querySelectorAll('.wall-card[data-card-name]:not([data-done])').forEach(el => {
      el.dataset.done = '1'; el.insertBefore(art.card({ hint: hint(el), name: el.dataset.cardName, w: 72 }), el.firstChild);
    });
    // The picked one stands in sight in its row.
    const on = root.querySelector('.listgroup > [aria-checked="true"]'), rail = on && on.parentNode;
    if (rail && rail.scrollWidth > rail.clientWidth + 1) rail.scrollLeft = Math.max(0, on.offsetLeft - rail.offsetLeft - parseFloat(getComputedStyle(rail).paddingLeft || 0));
  }
  MS.listObject = { card, mini, group, foot, tile, icon, hydrate };
})();
