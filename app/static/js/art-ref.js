/* art-ref.js: the deck page as the reference screen. It adds no data of its own: it shows what main.js has written,
   in the order and the size study/SPACE-RULES-v0.md asks for, and every press goes to the control main.js owns. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const watch = (el, run) => { if (!el) return; run(); new MutationObserver(run).observe(el, { childList: true, characterData: true, subtree: true }); };

  /* 1 The one number on the scene: the field win rate, whole per cent. The exact value stays in The numbers. */
  function answer() {
    const src = $('verdict-field'), lab = $('verdict-field-label'), num = $('ref-num'), say = $('ref-num-lab'); if (!src || !num) return;
    const t = (src.textContent || '').trim(), m = /^(\d+(?:\.\d+)?)%$/.exec(t);
    num.textContent = m ? Math.round(Number(m[1])) + '%' : t || '\u2014';
    num.classList.toggle('is-record', /^\d+-\d+/.test(t));   // under the floor: won, lost and tied, whole on one line
    const raw = lab ? (lab.textContent || '').trim() : '';
    say.textContent = !m && raw ? raw : /raw/.test(raw) ? 'wins, raw rate' : 'wins against the field';
  }
  /* 4 The heading of the rounds is the finding: "About 4.6 wins in 9 rounds". */
  function rounds() {
    const strip = $('rounds-strip'), h = $('ref-rounds-h'); if (!strip || !h) return;
    const head = strip.querySelector('.rounds-head'), wins = head && head.querySelector('b'), n = head && /(\d+)/.exec((head.querySelector('h3') || {}).textContent || '');
    const t = wins && n ? 'About ' + wins.textContent.trim() + ' in ' + n[1] + ' rounds' : n ? 'Your ' + n[1] + ' rounds' : 'Your rounds';
    if (h.textContent !== t) h.textContent = t;
  }
  function toggle(btn, host, cls, open, shut) {
    if (!btn || !host) return;
    btn.addEventListener('click', () => { const on = !host.classList.contains(cls); host.classList.toggle(cls, on); btn.setAttribute(btn.hasAttribute('aria-pressed') ? 'aria-pressed' : 'aria-expanded', String(on)); two(btn, on ? shut : open()); });
    two(btn, open());
  }
  /* The word of a button. "Head|rest": a tile says the head and carries the whole as its name; a button says the whole. Icons stay. */
  function two(btn, t) {
    if (btn.dataset.t === t) return; btn.dataset.t = t; const [a, b] = t.split('|'), all = b ? a + ' ' + b : a, lab = btn.querySelector('[data-label]');
    if (!lab) { btn.textContent = all; return; }
    lab.textContent = btn.classList.contains('act-tile') ? a : all; if (btn.classList.contains('act-tile')) btn.setAttribute('aria-label', all);
  }
  /* 6 "11 slots are yours": the count comes from the builder's own line. */
  const slots = () => { const t = document.querySelector('#build-section .bd-togo'), n = t && /(\d+)/.exec(t.textContent || ''); return n ? 'Edit|your ' + n[1] + ' open slots' : 'Edit|the list'; };
  function build() { const b = $('ref-build'), host = $('build-section'); if (b && host && !host.classList.contains('is-building')) two(b, slots()); }
  /* 2 Three facts in one group: tier, share of the field, Day 2. A press opens what that number means. */
  function facts() {
    const put = (id, t) => { const e = $(id); if (e && t && e.textContent !== t) e.textContent = t; };
    put('ref-fact-tier', (($('verdict-tier') || {}).textContent || '').trim());
    const m = /([\d.]+%) of field/.exec(($('deck-summary') || {}).textContent || ''); put('ref-fact-share', m ? m[1] : '\u2014');   // no share of another division when an answer fails
    put('ref-fact-day2', (($('verdict-day2') || {}).textContent || '').trim());
  }
  /* 7 The wall shows the Pokemon line, eight at most; one button shows every card. */
  function wall() {
    const b = $('ref-wall-more'), host = $('build-section'); if (!b || !host) return;
    const cards = [...host.querySelectorAll('.wall > .wall-card')]; if (!cards.length) { b.hidden = true; return; }
    cards.forEach((c, i) => c.classList.toggle('p1-row2', i >= 8 && i < 16));   // wide screens show two rows of eight at rest (pages/p1.css)
    const n = cards.reduce((t, c) => t + (parseInt((c.querySelector('.qty') || {}).textContent, 10) || 0), 0), heads = host.querySelectorAll('.wall > .wall-h').length;
    const first = host.querySelector('.wall > .wall-h ~ .wall-h'), line = first ? cards.filter(c => c.compareDocumentPosition(first) & 4).length : cards.length;
    b.hidden = host.classList.contains('is-building') || (heads < 2 && line <= 8);
    two(b, host.classList.contains('is-all') ? 'Show fewer cards' : 'See all ' + n + ' cards');
  }
  /* The ground under the words of the scene starts where the words start, however many lines they take. */
  function foot() { const say = document.querySelector('.ref-scene-say'), sc = document.querySelector('.ref-scene'); if (say && sc && say.offsetHeight) sc.style.setProperty('--say-h', say.offsetHeight + 'px'); }
  function start() {
    foot(); if (window.ResizeObserver && document.querySelector('.ref-scene-say')) new ResizeObserver(foot).observe(document.querySelector('.ref-scene-say'));
    watch($('verdict-field'), answer); watch($('verdict-field-label'), answer); watch($('rounds-strip'), rounds); watch($('consensus-list'), () => { build(); wall(); });
    watch($('verdict-strip'), facts); watch($('deck-summary'), facts);
    toggle($('ref-build'), $('build-section'), 'is-building', slots, 'Done|editing your list');
    const more = $('ref-wall-more'), sec = $('build-section');
    if (more && sec) more.addEventListener('click', () => { const on = sec.classList.toggle('is-all'); more.setAttribute('aria-expanded', on); wall(); });
    if (sec) new MutationObserver(wall).observe(sec, { attributes: true, attributeFilter: ['class'] });
    const why = $('ref-facts-why'); if (why) why.addEventListener('click', () => { const D = window.MetaScope && MetaScope.deckDetail; if (D && D.openExplain) D.openExplain('tier', why); });   // the pressed i is the opener: the focus comes back to it
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
