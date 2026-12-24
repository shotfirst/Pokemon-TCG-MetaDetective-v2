/* Deterministic UI contracts using the real page module; no browser/network. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app/static/js/main.js', 'utf8');
const start = source.indexOf('MetaScope.deckDetail = {');
const end = source.indexOf('// ---------- Players page ----------', start);
assert(start > 0 && end > start);
const elements = new Map(), copies = [], downloads = [], drawnText = [], errors = [];
class Element {
  constructor(id = '', tag = '') {
    this.id = id; this.tagName = tag; this.value = ''; this.children = [];
    this.hidden = false; this.disabled = false; this.listeners = {};
    this.classList = {add() {}, remove() {}, toggle() {}};
    this.isConnected = true;
  }
  set innerHTML(value) { this.html = value; this.children = []; }
  get innerHTML() { return this.html || ''; }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  appendChild(child) { this.children.push(child); }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  click() { downloads.push({name: this.download, href: this.href}); }
}
function el(id) {
  if (!elements.has(id)) elements.set(id, new Element(id));
  return elements.get(id);
}
const draw = new Proxy({
  fillText(text) { drawnText.push(text); },
  measureText(text) { return {width: text.length * 10}; },
}, {get(target, key) { return key in target ? target[key] : () => {}; }});
let apiHandler;
const toggles = {};
const context = {
  // The shared loading service and its one-batch-per-view signal.
  MetaScope: {loads: {start() {}, done() {}, fail() {}, forget() {}, has: () => false}},
  batch: () => new AbortController().signal, _scopeWord: () => 'Masters',
  document: {
    getElementById: el,
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement(tag) {
      const element = new Element('', tag);
      if (tag === 'canvas') {
        element.getContext = () => draw;
        element.toDataURL = () => 'data:image/jpeg;base64,checked';
      }
      return element;
    },
  },
  window: {matchMedia: () => ({matches: false}), location: {href: 'https://fixture.invalid/'}},
  navigator: {clipboard: {writeText: async text => copies.push(text)}},
  Image: class {
    set src(value) { Promise.resolve().then(() => this.onload && this.onload()); }
  },
  escapeHtml: value => String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]),
  api: (...args) => apiHandler(...args),
  initDivisionTabs: async () => {},
  // The motion layer, standing still: every call just makes its change.
  motion: {swap: (host, render) => render(), bars: (el, change) => change(), size: (el, change) => change(),
    fold(box, open) { if (box) box.hidden = !open; }, number(el, text) { if (el) el.textContent = text; }, still: () => true, stay() {}, tint() {}, land() {}, say() {}},
  foldsShareRow() {}, // layout only: two folds of one row
  initSegToggle: (selector, mode, callback) => { toggles[selector] = callback; },
  makeSortable() {}, getDivision: () => 'masters', fadeInImages() {},
  toast: message => errors.push(message),
  setTimeout() {}, clearTimeout() {}, console, URLSearchParams, URL,
};
vm.createContext(context);
vm.runInContext(source.slice(start, end), context);
const page = context.MetaScope.deckDetail;
page._cardHover = {attach() {}};
const cards = (name, quantity) => [
  {card_name: name, quantity, card_type: 'Pokemon', set_code: 'TEST', card_number: '12'},
  {card_name: 'Basic Energy', quantity: 60 - quantity, card_type: 'Energy', set_code: 'TEST', card_number: '13'},
];
const result = (name, quantity) => ({player: {name}, decklist: cards(name, quantity)});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
};

(async () => {
  el('archetype-data').value = 'Deck';
  const originalLoad = page.load;
  page.load = async () => {};
  await page.init(); // Wire the real copy, image, and view-toggle handlers.
  page.load = originalLoad;
  page.state.detail = {players: [
    {id: 2, name: 'Second', final_standing: 2, day2_flag: 1},
    {id: 1, name: 'First', final_standing: 1, day2_flag: 1},
    {id: 3, name: 'Day One', final_standing: 1, day2_flag: '0'},
  ]};
  page.renderPlayerSelect();
  assert(el('player-select').innerHTML.indexOf('First') < el('player-select').innerHTML.indexOf('Second'));
  assert(!el('player-select').innerHTML.includes('Day One'));
  assert(!el('individual-list').innerHTML.includes('First'));
  const a = deferred(), b = deferred();
  apiHandler = path => path.endsWith('/1') ? a.promise : b.promise;
  el('player-select').value = '1';
  const first = el('player-select').onchange();
  el('player-select').value = '2';
  const second = el('player-select').onchange();
  b.resolve(result('Second', 3)); await second;
  a.resolve(result('First', 4)); await first;
  assert.equal(page._individualPlayerName, 'Second');
  assert(el('individual-list').innerHTML.includes('Second'));
  assert(!el('individual-list-actions').hidden);
  assert(!el('download-individual-btn').hidden);
  await el('copy-individual-btn').listeners.click();
  assert(copies.at(-1).includes('3 Second TEST 12'));
  assert(copies.at(-1).includes('57 Basic Energy TEST 13'));
  assert(!copies.at(-1).includes('First'));
  page._fetchThumbUrl = async () => 'https://fixture.invalid/card.png';
  el('download-individual-btn').listeners.click();
  await new Promise(setImmediate);
  assert(downloads.at(-1).name.includes('Second'));
  assert(drawnText.includes('×3') && drawnText.includes('×57'));
  toggles['#individual-view-toggle']('gallery');
  assert(!el('download-individual-btn').hidden);
  await el('copy-individual-btn').listeners.click();
  assert.equal(copies.at(-1), copies.at(-2));
  // A failed image load or resolver must not silently export placeholders.
  const previousDownloads = downloads.length;
  page._fetchThumbUrl = async () => null;
  await page._downloadDeckGallery(page._individualCards, 'Deck', 'Second', el('download-individual-btn'));
  assert.equal(downloads.length, previousDownloads);
  assert(errors.at(-1).includes('could not load or blocked cross-origin access'));
  page._fetchThumbUrl = async () => { throw new Error('network unavailable'); };
  await page._downloadDeckGallery(page._individualCards, 'Deck', 'Second', el('download-individual-btn'));
  assert.equal(downloads.length, previousDownloads);
  assert(errors.at(-1).includes('could not load or blocked cross-origin access'));

  const late = deferred();
  apiHandler = () => late.promise;
  el('player-select').value = '1';
  const pending = el('player-select').onchange();
  page.state.detail = {players: []};
  page.renderPlayerSelect();
  late.resolve(result('Wrong old list', 4)); await pending;
  assert.equal(page._individualCards.length, 0);
  assert(el('individual-list-actions').hidden);
  assert(el('player-select').disabled);

  page.state.detail = {players: [{id: 1, name: 'Partial', final_standing: 1, day2_flag: 1}]};
  page.renderPlayerSelect();
  apiHandler = async () => ({player: {name: 'Partial'}, decklist: cards('Partial', 4).slice(0, 1)});
  el('player-select').value = '1'; await el('player-select').onchange();
  assert.equal(page._individualCards.length, 0);
  assert(el('individual-list').innerHTML.includes('incomplete'));
  assert(el('copy-individual-btn').disabled);

  page.state.detail = {
    consensus: [{...cards('Shared', 3)[0], frequency: 100}],
    consensus_summary: {total_lists: 4, baseline_card_count: 3, flex_slots: 57, agreement_threshold: 80},
    core: {threshold: 80, locked_cards: 3, flex_slots: 57, complete_lists: 4, total_players: 5,
      coverage_pct: 80, baseline: [], flex: Array.from({length: 8}, (_, i) => ({
        card_name: i === 0 ? 'Optional' : 'Flex ' + i, card_type: 'Trainer', frequency: 25,
        baseline_quantity: 0, max_quantity: 1, slot_cost: 1, variation_frequency: 25,
      }))},
    consensus_variations: [],
  };
  page.renderConsensus();
  const host = el('consensus-list');
  assert(host.innerHTML.includes('id="flex-more"'));
  assert(host.innerHTML.includes('The core \u00b7 3 cards'));
  assert(!host.innerHTML.includes('slots are settled'));
  assert(host.innerHTML.includes('Show 1 more flex choices'));
  assert(!host.innerHTML.includes('deck-variations'));
  await el('copy-consensus-btn').listeners.click();
  assert(copies.at(-1).includes('3 Shared TEST 12'));
  assert(!copies.at(-1).includes('Optional'));
  assert(!el('download-consensus-btn').hidden);
  page.state.detail = {consensus: [], consensus_summary: {total_lists: 4}, consensus_variations: []};
  page.renderConsensus();
  assert(host.innerHTML.includes('80%'));
  assert(!host.innerHTML.includes('No complete decklists'));

  // A filter reload invalidates BOTH exports immediately, before requests finish.
  const delayedFilter = deferred();
  apiHandler = () => delayedFilter.promise;
  page.state.detail = {consensus: cards('Old scope', 4)};
  const reload = page.load();
  assert.equal(page._baselineCards().length, 0);
  assert(el('copy-consensus-btn').disabled);
  assert(el('download-consensus-btn').hidden);
  assert(el('copy-individual-btn').disabled);
  ++page._loadGen; // Simulate a newer filter request taking ownership.
  delayedFilter.resolve({}); await reload;
  console.log('PASS: selector eligibility/order, one-list display, stale response protection, empty/incomplete states, exact clipboard, image identity/quantities, both view modes, baseline-only export, flex slots and core headline.');
})().catch(error => { console.error(error); process.exitCode = 1; });
