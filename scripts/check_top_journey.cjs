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
  const door = await p.locator('#winners-list a[href^="/top"]').count();
  check('Players: each event leads to its top cut', door > 0, door);
  if (door) await tap('#winners-list a[href^="/top"]'); else await p.goto(base + '/top?division=masters');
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
  check('deck page: the button says whose list', /#\d+ .+, .+/.test(await p.locator('#da-copy .da-whose').textContent()));
  await p.evaluate(() => navigator.clipboard.writeText(''));
  await p.locator('#da-copy').click();
  await p.waitForFunction(() => /Copied 60/.test(document.querySelector('#da-copy').textContent), null, { timeout: 5000 });
  t = liveText(await p.evaluate(() => navigator.clipboard.readText()));
  check('deck page: one tap copies 60 cards TCG Live takes', t.total === 60 && t.said === 60 && !t.bad.length, t);

  // 3. the shared address scrolls to the block
  await p.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=masters#best-lists');
  await p.waitForSelector('#ref-lists [data-copy]', { timeout: 60000 }); await p.waitForTimeout(600);
  const top = await p.evaluate(() => Math.round(document.querySelector('#best-lists').getBoundingClientRect().top));
  check('#best-lists lands on the block', top >= 0 && top < 400, top);
  const order = await p.evaluate(() => ['ref-matchups', 'build-section', 'best-lists'].map(id => Math.round(document.getElementById(id).getBoundingClientRect().top)));
  check('phone order: matchups, the list, best lists', order[0] < order[1] && order[1] < order[2], order);
  await p.locator('#best-other').click(); await p.waitForURL(/view=lists/, { timeout: 20000 }); await p.waitForTimeout(1200);
  check('old tiles and side by side are one tap below', await p.locator('#view-lists #featured-lists').isVisible() && await p.locator('#view-lists #lists-view').count() === 1);
  // 4. The doors to the top cut, and what stands above the matches on a phone.
  await p.goto(base + '/players?division=masters'); await p.waitForSelector('#winners-list a.tile', { timeout: 60000 });
  await p.click('#people-topcut'); await p.waitForSelector('#et-deck-list .et-deck', { timeout: 60000 });
  const segs = await p.evaluate(() => [...document.querySelectorAll('.et-mode .tab')].map(b => b.textContent.trim() + (b.getAttribute('aria-selected') === 'true' ? '*' : '')).join('|'));
  check('one tap from Players, and the same three segments there', segs === 'Standings|Matches|Top cut*' && await p.isVisible('.et-mode'), segs);
  const ones = await p.evaluate(() => [...document.querySelectorAll('.et-deck-sub, .et-deck-gives')].map(x => x.textContent).filter(x => !/\d\.\d%?$/.test(x)));
  check('shares keep one decimal', !ones.length, ones);
  await p.goto(base + '/'); await p.waitForFunction(() => /: who made the top \d+$/.test(document.getElementById('cv-top').textContent), null, { timeout: 60000 });
  await p.click('#cv-top'); await p.waitForSelector('#et-deck-list .et-deck', { timeout: 60000 });
  check('the dashboard leads to the newest event with lists', !(await p.locator('#et-none').isVisible()), p.url());
  await p.goto(base + '/matches?division=masters'); await p.waitForSelector('#matches-list .mrow', { timeout: 60000 }); await p.waitForTimeout(500);
  const m = await p.evaluate(() => ({ top: Math.round(document.querySelector('#matches-list .mrow').getBoundingClientRect().top), low: Math.min(...[...document.querySelectorAll('#matches-list a.mrow-side')].map(x => x.offsetHeight)), small: document.querySelectorAll('#matches-list .mrow-side a').length }));
  check('phone matches: the first row starts on the first screen', m.top < 780, m.top);
  // Every phone row with a player and a deck: both are tapped where they stand, 36 px high, and neither takes the other's place.
  const pair = async (name, path, row, one, two, wide) => {
    if (path) { await p.goto(base + path); await p.waitForSelector(row, { timeout: 60000 }); await p.waitForTimeout(1200); }
    const got = await p.evaluate(([row, one, two]) => {
      const reach = (el, box) => {   // how many px of a finger's line down the middle land on it
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect(), x = r.left + Math.min(r.width / 2, 30); let n = 0;
        for (let y = r.top - 30; y < r.bottom + 30; y++) { const at = document.elementFromPoint(x, y), hit = at && at.closest('a, .deck-jump'); if (hit === box) n++; }
        return n;
      };
      return [...document.querySelectorAll(row)].filter(x => x.offsetHeight && x.querySelector(one) && x.querySelector(two)).slice(0, 8).map(x => {
        const a = x.querySelector(one), b = x.querySelector(two), w = [a, b].map(e => e.offsetWidth / e.parentNode.clientWidth);
        return { player: reach(a, a.closest('a')), deck: reach(b, b), wide: Math.min(...w) };
      });
    }, [row, one, two]);
    check(name + ': player and deck are two targets of 36', got.length > 0 && got.every(g => g.player >= 35 && g.deck >= 35 && (!wide || g.wide > .95)), got.slice(0, 3));
  };
  await pair('phone matches', '', '#matches-list .mrow-side', 'a.mrow-player', 'a.mrow-deck', true);
  await p.locator('#matches-list a.mrow-deck .ma-art').first().click(); await p.waitForURL(/\/decks\//, { timeout: 20000 });
  check('the picture in a match row opens the deck', true);
  await pair('phone matches, a deck chosen', '/matches?division=masters&archetype=Dragapult', '#matches-list .mrow--deck', 'a.mrow-player', 'a.ma-deck');
  await pair('phone winners', '/players?division=masters', '#winners-list .win-top li', '.win-name', '.deck-jump');
  await pair('phone standings', '/players?division=masters&tournament=' + new URL(await p.getAttribute('#winners-list a.win-cut', 'href'), base).searchParams.get('t'), '#players-table tbody tr', 'a.player-link', 'a.archetype-link');
  await pair('phone player rounds', await p.getAttribute('#players-table a.player-link', 'href'), '#rounds-table tbody tr', '.r-opp a', '.r-deck a.archetype-link');
  // A name of another division is offered, not lost.
  const who = await p.evaluate(async () => (await (await fetch('/api/players?division=masters&name=a')).json()).data.map(x => x.name)[0]);
  await p.goto(base + '/players?division=juniors&q=' + encodeURIComponent(who)); await p.waitForSelector('[data-go="masters"]', { timeout: 60000 });
  check('nobody here: the empty state names the division and offers the other', /in Juniors/.test(await p.textContent('.empty-row')) && /^\d+ in Masters$/.test(await p.textContent('[data-go="masters"]')));
  await p.click('[data-go="masters"]'); await p.waitForFunction(() => document.querySelectorAll('#players-table tbody tr:not(.empty-row)').length > 0 && !document.querySelector('.empty-row'), null, { timeout: 30000 });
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
})();
