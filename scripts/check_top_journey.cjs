/* The journey of the best lists: from /players to a copied 60 in 3 taps or fewer,
   and from any deck page in 1. The text must be what TCG Live imports. */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + JSON.stringify(v) + ']' : '')); if (!ok) failures++; };
// "Pokémon: 20", "Trainer: 30", "Energy: 10" heads; every other line "4 Name SET 123".
const liveText = t => {
  const lines = t.split('\n').filter(Boolean), heads = lines.filter(l => /^(Pokémon|Trainer|Energy): \d+$/.test(l));
  const cards = lines.filter(l => !/^(Pokémon|Trainer|Energy): \d+$/.test(l));
  const bad = cards.filter(l => !/^\d+ .+ [A-Za-z0-9-]+ [A-Za-z0-9-]+$/.test(l));
  const total = cards.reduce((s, l) => s + Number(l.split(' ')[0]), 0);
  const said = heads.reduce((s, l) => s + Number(l.split(': ')[1]), 0);
  return { heads: heads.length, total, said, bad: bad.slice(0, 3) };
};
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const p = await ctx.newPage(), errors = [];
  p.on('pageerror', e => errors.push(String(e).slice(0, 140)));
  let taps = 0;
  const tap = async sel => { await p.locator(sel).first().click(); taps++; };

  // 1. /players -> the cut of the newest event -> a deck -> Copy
  await p.goto(base + '/players?division=masters'); await p.waitForSelector('#winners-list a.tile', { timeout: 60000 });
  // A tile is one target and goes to the winner; the way to each event's top cut stands in the fold "First three of every event",
  // and the tab Top cut opens the newest event (study/checks-to-change.md: "keep 3: Top cut, a deck row, then Copy").
  const placed = await p.evaluate(async () => (await (await fetch('/api/winners?division=masters')).json()).data.filter(e => e.top && e.top.length).length);
  await p.locator('#winners-three > summary').click(); await p.waitForSelector('#winners-three-body a[href^="/top"]'); await p.waitForTimeout(500);
  const doors = await p.evaluate(() => [...document.querySelectorAll('#winners-three-body section')].map(x => { const a = x.querySelector('a[href^="/top"]'), id = x.dataset.object.replace(/\D/g, ''); return !!a && a.offsetHeight >= 44 && new URL(a.href).searchParams.get('t') === id; }));
  check('Players: each event leads to its top cut', doors.length === placed && placed > 0 && doors.every(Boolean), [doors.length, placed]);
  const door = await p.locator('#people-topcut').count();
  if (door) await tap('#people-topcut'); else await p.goto(base + '/top?division=masters');
  await p.waitForSelector('#et-deck-list .et-deck', { timeout: 60000 });
  check('/top opens on an event with lists', !(await p.locator('#et-none').isVisible()));
  // Wave 2: a row opens in place; the opened row copies the deck's best list and leads to the five.
  await tap('#et-deck-list details.et-deck > summary');
  check('the opened row has Copy list and Best lists on the same page', await p.locator('#et-deck-list details.et-deck[open] [data-rowcopy]').isVisible() && await p.locator('#et-deck-list details.et-deck[open] [data-lists]').isVisible() && new URL(p.url()).pathname === '/top');
  await tap('#et-deck-list details.et-deck[open] [data-rowcopy]');
  await p.waitForFunction(async () => (await navigator.clipboard.readText()).length > 100, null, { timeout: 8000 });
  let t = liveText(await p.evaluate(() => navigator.clipboard.readText()));
  check('/players to a copied 60 in 3 taps or fewer', door > 0 && taps <= 3, taps);
  check('copied text: 60 cards, three heads that add up, every line has set and number', t.total === 60 && t.said === 60 && t.heads === 3 && !t.bad.length, t);
  await p.locator('#et-deck-list details.et-deck[open] [data-lists]').click();
  await p.waitForSelector('#ref-lists [data-copy]', { timeout: 60000 });
  await p.locator('#ref-lists [data-copy]').first().click();
  await p.waitForSelector('#best-copied pre', { state: 'visible', timeout: 8000 }).catch(() => {});
  check('the copied text is shown on screen', await p.locator('#best-copied pre').isVisible());

  // 2. any deck page: one tap on the first screen
  const deck = await p.evaluate(() => MetaScope.deckBest.deck);
  await p.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=masters');
  await p.waitForFunction(() => { const b = document.querySelector('#da-copy'); return b && !b.disabled; }, null, { timeout: 60000 });
  const box = await p.locator('#deck-actions').boundingBox();
  check('deck page: primary button and the three tiles end by 781', box && box.y + box.height <= 781, box && Math.round(box.y + box.height));
  // study/COMPONENT-LOGIC.md, Copy a list: "In the deck head 'Copy best list'; whose list stands in the line above it". The button keeps the full words for a screen reader.
  check('deck page: the button says whose list', /#\d+ .+, .+/.test(await p.locator('#deck-actions .da-whose').textContent()) && /^Copy the 60 of #\d+ .+, .+/.test(await p.getAttribute('#da-copy', 'aria-label')));
  await p.evaluate(() => navigator.clipboard.writeText(''));
  await p.locator('#da-copy').click();
  await p.waitForFunction(() => /Copied 60/.test(document.querySelector('#da-copy').textContent), null, { timeout: 5000 });
  t = liveText(await p.evaluate(() => navigator.clipboard.readText()));
  check('deck page: one tap copies 60 cards TCG Live takes', t.total === 60 && t.said === 60 && !t.bad.length, t);

  // 3. the shared address scrolls to the block
  await p.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=masters#best-lists');
  await p.waitForSelector('#ref-lists [data-copy]', { timeout: 60000 });
  await p.waitForFunction(() => { const y = Math.round(scrollY); return new Promise(r => setTimeout(() => r(Math.round(scrollY) === y), 400)); }, null, { timeout: 15000 });
  const top = await p.evaluate(() => Math.round(document.querySelector('#best-lists').getBoundingClientRect().top));
  check('#best-lists lands on the block', top >= 0 && top < 400, top);
  const order = await p.evaluate(() => ['ref-matchups', 'build-section', 'best-lists'].map(id => Math.round(document.getElementById(id).getBoundingClientRect().top)));
  check('phone order: matchups, the list, best lists', order[0] < order[1] && order[1] < order[2], order);
  // Side by side is the view ?view=compare now ("Compare the lists card by card" in study/taps.json), one tap from the same block.
  const side = p.locator('#best-lists [data-compare-view]').first();
  check('side by side is one tap from the best lists', await side.isVisible() && /view=compare/.test(await side.getAttribute('href')));
  await p.locator('#best-other').click(); await p.waitForURL(/view=lists/, { timeout: 20000 }); await p.waitForTimeout(1200);
  check('the old tiles are one tap below', await p.locator('#lv-featured [data-player-id]').first().isVisible() && await p.locator('#lv-featured [data-player-id]').count() === await p.evaluate(() => MetaScope.deckDetail.state.detail.featured_lists.length));
  // 4. The doors to the top cut, and what stands above the matches on a phone.
  await p.goto(base + '/players?division=masters'); await p.waitForSelector('#winners-list a.tile', { timeout: 60000 });
  await p.click('#people-topcut'); await p.waitForSelector('#et-deck-list .et-deck', { timeout: 60000 });
  const segs = await p.evaluate(() => [...document.querySelectorAll('.et-mode .tab')].map(b => b.textContent.trim() + (b.getAttribute('aria-selected') === 'true' ? '*' : '')).join('|'));
  check('one tap from Players, and the same three segments there', segs === 'Standings|Matches|Top cut*' && await p.isVisible('.et-mode'), segs);
  const ones = await p.evaluate(() => [...document.querySelectorAll('.et-deck-sub, .et-deck-gives')].map(x => x.textContent).filter(x => !/\d\.\d%?$/.test(x)));
  check('shares keep one decimal', !ones.length, ones);
  await p.goto(base + '/'); await p.waitForSelector('#podium-link', { timeout: 60000 });
  await p.locator('#podium-link').scrollIntoViewIfNeeded(); await p.waitForSelector('#podium:not(.is-waiting)', { timeout: 60000 });
  await p.click('#podium-link'); await p.waitForSelector('#et-deck-list .et-deck', { timeout: 60000 });
  check('the dashboard leads to the newest event with lists', !(await p.locator('#et-none').isVisible()), p.url());
  await p.goto(base + '/matches?division=masters'); await p.waitForSelector('#matches-list details.ma-row', { timeout: 60000 }); await p.waitForTimeout(500);
  const m = await p.evaluate(() => ({ top: Math.round(document.querySelector('#matches-list details.ma-row').getBoundingClientRect().top) }));
  check('phone matches: the first row starts on the first screen', m.top < 780, m.top);
  // Every phone row with a player and a deck: both have their own target of 48 and neither takes the other's place.
  // study/checks-to-change.md, check_top_journey 62, 75, 91: "targets 48 in the opened row". So the row is opened first.
  // study/COMPONENT-LOGIC.md 2b makes the row's own acts tools, "40 desktop, 44 touch": there the wanted size is 44.
  const pair = async (name, path, row, inside, size) => {
    if (path) { await p.goto(base + path); await p.waitForSelector(row, { timeout: 60000 }); await p.waitForTimeout(1200); }
    const got = [];
    for (let i = 0, n = Math.min(4, await p.locator(row).count()); i < n; i++) {
      const at = p.locator(row).nth(i); if (!await at.evaluate(d => d.open)) await at.locator('summary').first().click(); await p.waitForTimeout(450);
      got.push(await at.evaluate((d, inside) => {
        const reach = el => {   // how many px of a finger's line down the middle land on it
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect(), x = r.left + Math.min(r.width / 2, 30); let n = 0;
          for (let y = r.top - 30; y < r.bottom + 30; y++) { const hit = document.elementFromPoint(x, y); if (hit && hit.closest('a') === el) n++; }
          return n;
        };
        const of = q => [...d.querySelectorAll(inside + ' a[href^="' + q + '"]')].filter(a => a.checkVisibility()).map(reach);
        return { player: of('/players/'), deck: of('/decks/'), none: /No list/.test(d.textContent) };
      }, inside));
    }
    check(name + ': player and deck are two targets of ' + size, got.some(g => g.player.length && g.deck.length) && got.every(g => g.player.length && (g.deck.length || g.none) && [...g.player, ...g.deck].every(x => x >= size - 1)), got.slice(0, 3));
  };
  await pair('phone matches', '', '#matches-list details.ma-row', '.tiles-2', 48);
  await p.locator('#matches-list details.ma-row[open] .tiles-2 a[href^="/decks/"]').first().click(); await p.waitForURL(/\/decks\//, { timeout: 20000 });
  check('the deck in an opened match row opens the deck', true);
  await pair('phone matches, a deck chosen', '/matches?division=masters&archetype=Dragapult', '#matches-list details.ma-row', '.tiles-2', 48);
  // Winners: study/COMPONENT-LOGIC.md 4, Player: "the row goes to the player", not on it: "a deck name that is a second link in the row". One target, whole row.
  await p.goto(base + '/players?division=masters'); await p.waitForSelector('#winners-list a.tile', { timeout: 60000 }); await p.locator('#winners-three > summary').click(); await p.waitForSelector('#winners-three-body a.item'); await p.waitForTimeout(500);
  const wins = await p.evaluate(() => [...document.querySelectorAll('#winners-three-body a.item')].slice(0, 8).map(a => ({ h: a.offsetHeight, w: a.offsetWidth / a.parentNode.clientWidth, to: /^\/players\/\d+$/.test(a.getAttribute('href')), deck: !!a.querySelector('.item-desc').textContent.trim(), inner: a.querySelectorAll('a, button, [role="link"]').length })));
  check('phone winners: the whole row is the player, and says the deck', wins.length > 0 && wins.every(x => x.h >= 48 && x.w > .95 && x.to && x.deck && !x.inner), wins.slice(0, 2));
  const event = await p.evaluate(() => new URL(document.querySelector('#winners-three-body a[href^="/top"]').href).searchParams.get('t'));
  await pair('phone standings', '/players?division=masters&tournament=' + event, '#players-rows details.row-m', '.row-more', 44);
  await pair('phone player rounds', await p.getAttribute('#players-rows a.player-link', 'href'), '#rounds-list details.row-m', '.row-more', 44);
  // A name of another division is offered, not lost.
  const who = await p.evaluate(async () => (await (await fetch('/api/players?division=masters&name=a')).json()).data.map(x => x.name)[0]);
  await p.goto(base + '/players?division=juniors&q=' + encodeURIComponent(who)); await p.waitForSelector('[data-go="masters"]', { timeout: 60000 });
  check('nobody here: the empty state names the division and offers the other', /in Juniors/.test(await p.evaluate(() => document.getElementById('people-list').innerText)) && /^\d+ in Masters$/.test((await p.textContent('[data-go="masters"]')).trim()), await p.evaluate(() => document.getElementById('people-list').innerText.replace(/\s+/g, ' ').slice(0, 120)));
  await p.click('[data-go="masters"]'); await p.waitForFunction(() => document.querySelectorAll('#players-rows details.row-m').length > 0 && !document.querySelector('[data-elsewhere]'), null, { timeout: 30000 });
  check('one tap finds the player', new URL(p.url()).searchParams.get('division') === 'masters');
  for (const w of [768, 1024, 1280, 1440]) {
    const c2 = await browser.newContext({ viewport: { width: w, height: 900 } }), q = await c2.newPage(); await q.goto(base + '/top?division=masters');
    const n = await q.evaluate(() => { const t = document.querySelector('.topnav'), a = [...t.children]; return { rows: new Set(a.map(x => x.offsetTop)).size, over: t.scrollWidth - t.clientWidth, lit: t.querySelector('.active').textContent, order: a.slice(2, 5).map(x => x.textContent).join('|') }; });
    check('the top bar holds Top cut on one line at ' + w, n.rows === 1 && n.over <= 0 && n.lit === 'Top cut' && n.order === 'Players|Top cut|Matches', n);
    await c2.close();
  }
  check('no script errors', !errors.length, errors);
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
