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
  await p.goto(base + '/players?division=masters'); await p.waitForSelector('#winners-list .win-row', { timeout: 60000 });
  const door = await p.locator('#winners-list a[href^="/top"]').count();
  check('Players: each event leads to its top cut', door > 0, door);
  if (door) await tap('#winners-list a[href^="/top"]'); else await p.goto(base + '/top?division=masters');
  await p.waitForSelector('#et-deck-list .et-deck', { timeout: 60000 });
  check('/top opens on an event with lists', !(await p.locator('#et-none').isVisible()));
  await tap('#et-deck-list .et-deck:not([disabled])');
  await p.waitForSelector('#best-table .best-row', { timeout: 60000 });
  check('a deck opens its best lists on the same page', new URL(p.url()).pathname === '/top');
  await tap('#best-lists [data-copy]');
  await p.waitForFunction(() => /Copied/.test(document.querySelector('#best-lists [data-copy]').textContent), null, { timeout: 5000 });
  let t = liveText(await p.evaluate(() => navigator.clipboard.readText()));
  check('/players to a copied 60 in 3 taps or fewer', door > 0 && taps <= 3, taps);
  check('copied text: 60 cards, three heads that add up, every line has set and number', t.total === 60 && t.said === 60 && t.heads === 3 && !t.bad.length, t);
  check('the copied text is shown on screen', await p.locator('#best-copied pre').isVisible());

  // 2. any deck page: one tap on the first screen
  const deck = await p.evaluate(() => MetaScope.deckBest.deck);
  await p.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=masters');
  await p.waitForFunction(() => { const b = document.querySelector('#da-copy'); return b && !b.disabled; }, null, { timeout: 60000 });
  const box = await p.locator('#deck-actions').boundingBox();
  check('deck page: the action row is on the first screen', box && box.y + box.height <= 844 - 64, box && Math.round(box.y + box.height));
  check('deck page: the button says whose list', /#\d+ .+, .+/.test(await p.locator('#da-copy .da-whose').textContent()));
  await p.evaluate(() => navigator.clipboard.writeText(''));
  await p.locator('#da-copy').click();
  await p.waitForFunction(() => /Copied 60/.test(document.querySelector('#da-copy').textContent), null, { timeout: 5000 });
  t = liveText(await p.evaluate(() => navigator.clipboard.readText()));
  check('deck page: one tap copies 60 cards TCG Live takes', t.total === 60 && t.said === 60 && !t.bad.length, t);

  // 3. the shared address scrolls to the block
  await p.goto(base + '/decks/' + encodeURIComponent(deck) + '?division=masters#best-lists');
  await p.waitForSelector('#best-table .best-row', { timeout: 60000 }); await p.waitForTimeout(600);
  const top = await p.evaluate(() => Math.round(document.querySelector('#best-lists').getBoundingClientRect().top));
  check('#best-lists lands on the block', top >= 0 && top < 400, top);
  const order = await p.evaluate(() => ['matchup-signals', 'best-lists', 'build-section'].map(id => Math.round(document.getElementById(id).getBoundingClientRect().top)));
  check('phone order: matchups, best lists, your list', order[0] < order[1] && order[1] < order[2], order);
  check('old tiles and side by side are one tap below', await p.locator('#best-more #featured-lists').count() === 1 && await p.locator('#best-more #lists-view').count() === 1);
  check('no script errors', !errors.length, errors);
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
