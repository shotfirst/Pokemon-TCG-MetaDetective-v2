/* Pin a deck from the finder, the finder's second line, the cards answer of a
   matchup sheet and the top cut page. node scripts/check_pin_finder.cjs <base> [event with lists] [event without] */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001', EV = process.argv[3] || '22', BARE = process.argv[4] || '23';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + JSON.stringify(v) + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  const errors = [];
  for (const width of [360, 1440]) {
    const phone = width < 700;
    const ctx = await browser.newContext(phone ? { viewport: { width, height: 800 }, hasTouch: true, isMobile: true } : { viewport: { width, height: 900 } });
    const p = await ctx.newPage(), say = (n, ok, v) => check(width + ' ' + n, ok, v);
    p.on('pageerror', e => errors.push(String(e).slice(0, 140)));
    const path = () => new URL(p.url()).pathname;

    // 1. No pin: the invitation asks which deck, one tap pins, and the page is still the dashboard.
    await p.goto(base + '/?division=masters'); await p.waitForSelector('#insights-carousel [data-slide-idx]', { timeout: 60000 });
    await p.locator('.pin-invite:visible').first().click();
    await p.waitForSelector('#finder-sheet.is-open button.finder-row', { timeout: 30000 });
    say('the invitation opens the finder with its question', (await p.locator('#finder-title').textContent()) === 'Which deck do you play?' && path() === '/');
    await p.waitForTimeout(500);
    say('the page does not look as if it is being left', !(await p.locator('.is-going').count()));
    say('the deck table stays one tap away', (await p.locator('#finder-decks a[href^="/decks?"]').count()) === 1);
    const name = await p.locator('button.finder-row').nth(1).getAttribute('data-name');
    await p.locator('button.finder-row').nth(1).click();
    await p.waitForSelector('#insights-carousel .mine-card .ic-arch', { timeout: 5000 });
    await p.waitForTimeout(600);
    const at = await p.evaluate(() => ({ pin: JSON.parse(localStorage.getItem('mdMyDeck')).name, invite: Array.from(document.querySelectorAll('.pin-invite')).some(e => e.offsetParent),
      open: !document.getElementById('finder-sheet').hidden, top: Math.round(document.querySelector('.mine-card').getBoundingClientRect().top) }));
    say('one tap pins it and shows its card', at.pin === name && !at.invite && !at.open && at.top >= 0 && path() === '/', at);

    // 2. Finding: the pin beside a row pins, the row opens the deck, the second line moves nothing.
    await p.locator('[data-finder-open]:visible').first().click();
    await p.waitForSelector('.finder-item', { timeout: 30000 });
    const tall = () => p.locator('.finder-item').evaluateAll(all => all.map(e => e.offsetTop + '/' + e.offsetHeight).join()  /* not where the sheet slides */);
    const before = await tall();
    await p.waitForFunction(() => Array.from(document.querySelectorAll('.finder-cost')).every(e => e.textContent), null, { timeout: 30000 });
    say('with a pin the second line is my rate', /^Your deck: /.test(await p.locator('.finder-cost').first().textContent()));
    const box = await p.locator('.finder-pin').first().boundingBox();
    say('the pin is a full target', !phone || (box.width >= 43.9 && box.height >= 43.9), box);
    await p.locator('.finder-pin[aria-pressed="true"]').click();
    await p.waitForFunction(() => /^Costs it most: .+ \d+%$/.test(document.querySelector('.finder-cost').textContent), null, { timeout: 30000 });
    say('without a pin it names the matchup that costs most, rows in place', (await tall()) === before && path() === '/');
    say('nothing sticks out sideways', await p.evaluate(() => { const b = document.querySelector('#finder-sheet .sheet-body'); return b.scrollWidth <= b.clientWidth; }));
    await p.locator('a.finder-row').first().click(); await p.waitForURL('**/decks/**');
    say('a tap on the row opens the deck and pins nothing', !(await p.evaluate(() => localStorage.getItem('mdMyDeck'))));

    // 3. A matchup sheet: a button only when a card waits behind it.
    // The matchup rows open in place (study/checks-to-change.md, check_deck_page_layout 44); the opened row leads to the matchup sheet or to the cards.
    await p.waitForSelector('#signals-body .row-m', { timeout: 60000 }); await p.waitForSelector('#ref-pairs a.tile', { timeout: 60000 });
    for (let i = 0; i < 2; i++) {
      await p.locator('#ref-pairs a.tile').nth(i).click();
      await p.waitForSelector('#pair-sheet.is-open #pair-actions :is([data-pair-cards], .pair-nocards)', { timeout: 30000 });
      const got = await p.evaluate(() => { const o = MetaScope.pairSheet._o; return o.cardsAsk().then(r => ({ rows: r.rows.length, button: !!document.querySelector('[data-pair-cards]') })); });
      say('matchup ' + (i + 1) + ': button and answer agree', got.button === got.rows > 0, got);
      await p.keyboard.press('Escape'); await p.waitForFunction(() => !document.querySelector('.sheet.is-open'), null, { timeout: 5000 });
    }

    // 4. Top cut: the picked deck is in the list, the answer stays, no fake bar.
    await p.goto(base + '/top?division=masters&cut=8&t=' + EV); await p.waitForSelector('.et-deck', { state: 'attached', timeout: 60000 });
    const out = await p.evaluate(async ev => {
      const ask = u => fetch(u).then(r => r.json()).then(r => r.data);
      const cut = new Set((await ask('/api/event-top?division=masters&cut=8&t=' + ev)).decks.map(d => d.archetype));
      return (await ask('/api/event-top?division=masters&cut=128&t=' + ev)).decks.map(d => d.archetype).find(d => d !== 'Unknown' && !cut.has(d));
    }, EV);
    await p.goto(base + '/top?division=masters&cut=8&t=' + EV + '&deck=' + encodeURIComponent(out));
    await p.waitForSelector('#ref-lists [data-copy]', { timeout: 60000 });
    const last = await p.evaluate(() => { const b = Array.from(document.querySelectorAll('.et-deck')).pop(); return [b.dataset.deck, b.classList.contains('is-selected'), b.querySelector('.et-deck-n').textContent, [...b.querySelectorAll('.row-facts > div')].map(e => e.textContent).join(' | ')]; });
    say('a deck outside the cut is the last row', last[0] === out && last[1] && last[2].trim() === '0' && /Places in the top 8\s*0 of 8/.test(last[3]), last);
    say('the answer stands above the picked deck', await p.locator('#et-decks-head').isVisible());
    // The cut fits the division until one is picked; the picked one stays, also in the address.
    for (const division of ['masters', 'juniors']) {
      await p.goto(base + '/top?division=' + division + '&t=' + EV); await p.waitForSelector('.et-deck', { state: 'attached', timeout: 60000 });
      const got = await p.evaluate(() => { const d = MetaScope.eventTop.data; return { cut: d.cut, field: d.field, known: d.known, // The heading names the winner since wave 2 (study/PLAN-v2.md, Top cut: "Then 'Vera Moreau won with Dragapult': podium"); the cut stands on the button that changes it, the field in the i of the list.
        title: document.getElementById('et-pick').getAttribute('aria-label'), why: (document.getElementById('et-why').click(), document.getElementById('et-why-body').textContent.replace(/,/g, '')), wide: document.documentElement.scrollWidth - innerWidth,
        offered: Array.from(document.querySelectorAll('#et-cut .seg-item')).filter(b => !b.hidden).map(b => Number(b.dataset.cut)) }; });
      say(division + ': the cut holds at most a quarter, the page says which cut and of how many', got.cut * 4 <= got.field && new RegExp('\\btop ' + got.cut + '\\b', 'i').test(got.title) && got.why.includes(got.known + ' players') && got.wide <= 1 && got.offered.every(c => c <= got.field), got);
    }
    await p.keyboard.press('Escape'); await p.waitForFunction(() => !document.querySelector('.sheet.is-open'));
    await p.locator('#et-pick').click(); await p.locator('#et-cut [data-cut="8"]').click(); await p.locator('#et-done').click(); await p.waitForFunction(() => /\btop 8\b/i.test(document.getElementById('et-pick').getAttribute('aria-label') || ''), null, { timeout: 30000 });
    say('a picked cut is in the address', new URL(p.url()).searchParams.get('cut') === '8');
    await p.goto(base + '/top?division=juniors&t=' + EV); await p.waitForFunction(() => /\btop \d+\b/i.test(document.getElementById('et-pick').getAttribute('aria-label') || ''), null, { timeout: 30000 });
    say('and is remembered', /\btop 8\b/i.test(await p.locator('#et-pick').getAttribute('aria-label')));
    await p.goto(base + '/top?division=masters&t=' + BARE); await p.waitForSelector('#et-none .btn', { timeout: 60000 });
    say('an event without lists draws no bars', (await p.locator('.et-deck').count()) === 0);
    await p.goto(base + '/?division=masters&t=' + BARE); await p.waitForSelector('#no-lists .state-card', { timeout: 60000 });
    say('and the dashboard hides its folds', !(await p.locator('#dash-folds').isVisible()));
    await ctx.close();
  }
  check('no script error', !errors.length, errors);
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
