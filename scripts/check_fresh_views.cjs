/* What a person set must not hide, and what the page says must be true:
 *   the Decks tab opens fresh, a day picked elsewhere is named, short event names,
 *   the last final and versus rows on the first phone screen, the Compare track keeps its width.
 *   CHROMIUM_PATH=... node scripts/check_fresh_views.cjs [base] */
const path = require('node:path');
const base = process.argv[2] || 'http://localhost:5000';
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) {
  ({ chromium } = require(path.join(process.cwd(), 'scripts/node_modules/playwright')));
}
let failures = 0;
const check = (name, ok, detail) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  [' + detail + ']' : ''));
  if (!ok) failures += 1;
};
(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  const open = async (w, url, pin) => {
    const c = await browser.newContext({ viewport: { width: w, height: w < 700 ? 844 : 900 } });
    if (pin) await c.addInitScript(() => localStorage.setItem('mdMyDeck', JSON.stringify({ archetype: 'Dragapult', name: 'Dragapult' })));
    const p = await c.newPage();
    p.on('pageerror', e => check('no page error', false, e));
    await p.goto(base + url, { waitUntil: 'domcontentloaded' });
    return p;
  };
  const rows = p => p.waitForSelector('#decks-table details.deck-row', { timeout: 60000 }).then(() => p.waitForTimeout(500));
  const chip = p => p.evaluate(() => { const e = document.querySelector('[data-decks-chips] [data-chip][aria-pressed="true"], [data-decks-chips] [data-chip][aria-checked="true"], [data-decks-chips] [data-chip].is-active'); return e ? e.dataset.chip : null; });

  // Decks: the tab, Back, a shared address
  let p = await open(390, '/decks?division=masters', true); await rows(p);
  await p.click('#decks-filters'); await p.waitForTimeout(400);
  await p.click('#decks-filter-sheet [data-chip="rising"]'); await p.waitForTimeout(400);
  if (await p.locator('#decks-filter-sheet').isVisible()) { await p.keyboard.press('Escape'); await p.waitForTimeout(400); }
  await p.click('.mobile-nav a[href="/players"]'); await p.waitForURL(/\/players/); await p.waitForTimeout(500);
  await p.click('.mobile-nav a[href="/decks"]'); await p.waitForURL(/\/decks/); await rows(p);
  check('the Decks tab opens fresh', await chip(p) === 'all' && !/chip=/.test(p.url()), p.url());
  await p.goBack(); await p.waitForTimeout(500); await p.goBack(); await rows(p);
  check('Back keeps the chip', await chip(p) === 'rising', p.url());
  await p.goto(base + '/decks?chip=falling'); await rows(p);
  check('an address keeps the chip', await chip(p) === 'falling');
  // Two controls, no row that runs to the side, and Filters says that something is on.
  const bar = await p.evaluate(() => ({ two: ['decks-sort', 'decks-filters'].every(i => document.getElementById(i) && document.getElementById(i).checkVisibility()),
    side: document.documentElement.scrollWidth - innerWidth, loose: [...document.querySelectorAll('main [data-chip]')].filter(e => e.checkVisibility() && !e.closest('[role="dialog"]')).length,
    said: document.getElementById('decks-filters').textContent.replace(/\s+/g, ' ').trim() }));
  check('two controls and no sideways row of chips', bar.two && bar.side <= 0 && bar.loose <= 0, JSON.stringify(bar));
  check('Filters shows its number', /\d/.test(bar.said), bar.said);
  await p.context().close();

  // A day set on the dashboard
  for (const w of [390, 1440]) {
    p = await open(w, '/?division=juniors&day=2'); await p.waitForTimeout(1200);
    await p.click((w < 700 ? '.mobile-nav' : '.topnav') + ' a[href="/decks"]'); await p.waitForURL(/\/decks/); await rows(p);
    const said = await p.evaluate(() => [...document.querySelectorAll('.scope-day-note')].filter(n => n.offsetParent).map(n => n.textContent).join('|'));
    check(w + ': Decks says where Day 2 holds', said === 'All days here. Day 2 is for the dashboard.', said);
    await p.context().close();
  }

  // Matches on a phone. It opens on the last final as a scene of two decks (study/AD-2.md 31, set for wave 4: "pick one hero shape; full bleed on phone ...
  // for all four", matches is one of the four): that is the first match, whole with its two buttons on the first screen, and the rows start under it.
  const still = p => p.waitForFunction(() => { if (document.getAnimations().some(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity)) return false; const h = document.documentElement.scrollHeight, same = window.__h === h; window.__h = h; return same; }, null, { polling: 250, timeout: 20000 });
  p = await open(390, '/matches?division=masters'); await p.waitForSelector('#matches-list details.ma-row', { timeout: 60000 }); await still(p);
  const lead = await p.evaluate(() => { const end = innerHeight - document.querySelector('.mobile-nav').offsetHeight, bottom = e => Math.round(e.getBoundingClientRect().bottom), box = document.getElementById('matches-pick');
    return { end, scene: bottom(box.querySelector('.scene')), acts: [...box.querySelectorAll('a, button')].map(bottom), who: (box.querySelector('.scene-text') || {}).innerText, row: Math.round(document.querySelector('#matches-list details.ma-row').getBoundingClientRect().top) }; });
  check('the last final stands whole with its buttons on the first screen, the rows start on it', / beat /.test(lead.who) && lead.acts.length === 2 && [lead.scene, ...lead.acts].every(y => y <= lead.end) && lead.row < lead.end, JSON.stringify(lead));
  await p.context().close();
  // Without that scene (a round is picked) the rows themselves have the first screen: two of them whole.
  p = await open(390, '/matches?division=masters&round=3'); await p.waitForSelector('#matches-list details.ma-row', { timeout: 60000 }); await still(p);
  const measure = () => p.evaluate(() => {
    const end = innerHeight - document.querySelector('.mobile-nav').offsetHeight, list = document.getElementById('players-matches').getBoundingClientRect().bottom;
    const under = id => { const e = document.getElementById(id); return !e || e.hidden || !!e.closest('details, [role="dialog"]') || e.getBoundingClientRect().top >= list; };
    const whole = [...document.querySelectorAll('#matches-list details.ma-row')].filter(r => r.getBoundingClientRect().bottom <= end);
    return { seen: whole.length, low: Math.min(99999, ...whole.map(r => Math.round(r.getBoundingClientRect().height))),
      decks: !!document.getElementById('matches-decks') && !document.getElementById('matches-decks').hidden && under('matches-decks'), note: under('matches-notice'),
      events: [...document.querySelectorAll('#filter-tournament option')].map(o => o.textContent) };
  });
  let m = await measure();
  check('two versus rows of 88 whole on the first screen', m.seen >= 2 && m.low >= 88, m.seen + ' rows, lowest ' + m.low);
  await p.context().close();
  p = await open(390, '/matches?division=masters'); await p.waitForSelector('#matches-list details.ma-row', { timeout: 60000 }); await still(p);
  await p.waitForFunction(() => { const e = document.getElementById('matches-decks'); return e && !e.hidden; }, null, { timeout: 20000 }).catch(() => {}); m = await measure();
  check('deck records and the note stand under the matches', m.decks && m.note, JSON.stringify([m.decks, m.note]));
  check('event filter: short names', m.events[0] === 'All events' && m.events.length > 1 && !m.events.some(e => /Regional|Championship/.test(e)), m.events.slice(0, 3));
  await p.click('#matches-more'); await p.waitForTimeout(400);
  await p.selectOption('#filter-archetype', { index: 2 }); await p.waitForTimeout(1000);
  if (await p.locator('#people-filters').isVisible()) { await p.keyboard.press('Escape'); await p.waitForTimeout(600); }
  const button = await p.evaluate(() => { const name = MetaScope.matches._label(MetaScope.players.f.archetype);
    return { said: document.getElementById('matches-more').innerText.replace(/\s+/g, ' ').trim(), name, shown: document.querySelector('main').innerText.includes(name) }; });
  check('the set deck is named on the page and Filters shows its number', button.shown && (/\d/.test(button.said) || button.said.includes(button.name)), JSON.stringify(button));
  await p.context().close();

  // Compare: the track of shares keeps its width and fills its column.
  for (const w of [1440, 1024]) {
    p = await open(w, '/compare'); await p.waitForSelector('#compare-m-body .cmp-tile', { timeout: 60000 }); await p.waitForTimeout(800);
    const t = await p.evaluate(() => { const track = document.querySelector('#compare-m-body .cmp-b-track'), col = track.closest('.cmp-b'), name = col.querySelector('.cmp-b-name'); // R2 round two: a deck is a tile with three labelled bars; the track's column is what its label leaves
      return { width: Math.round(track.getBoundingClientRect().width), column: Math.round(col.getBoundingClientRect().right - name.getBoundingClientRect().right), side: document.documentElement.scrollWidth - innerWidth }; });
    check(w + ': the share track keeps 160 px and fills its column', t.width >= 160 && t.width >= t.column - 24 && t.side <= 0, JSON.stringify(t));
    await p.context().close();
  }
  await browser.close();
  console.log(failures ? failures + ' failed' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();
