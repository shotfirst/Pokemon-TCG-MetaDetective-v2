/* The quiz result on a phone: the next step is in the first screen, and the name
   of the deck never breaks inside a word, also with large text.
   node scripts/check_quiz_result.cjs http://localhost:5001 */
const { chromium } = require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:5001';
let failures = 0;
const check = (n, ok, v) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (v !== undefined ? ' [' + JSON.stringify(v) + ']' : '')); if (!ok) failures++; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] });
  let tokens = null;
  for (const [width, text] of [[390, 100], [360, 100], [390, 130], [360, 130]]) {
    const ctx = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true }), p = await ctx.newPage();
    if (text !== 100) await p.addInitScript(t => document.addEventListener('DOMContentLoaded', () => { document.documentElement.style.fontSize = t + '%'; }), text);
    if (!tokens) {
      await p.goto(base + '/changelog');
      tokens = await p.evaluate(async () => {
        const post = async a => (await (await fetch('/api/quiz/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answers: a }) })).json()).data;
        const n = (await (await fetch('/api/quiz/questions')).json()).data.num_questions, out = [];
        for (const a of [i => 0, i => 1, i => i % 2, i => (i + 1) % 2]) { const d = await post(Array.from({ length: n }, (_, i) => a(i))); if (d) out.push(d.token); }
        return [...new Set(out)];
      });
    }
    for (const [k, token] of tokens.entries()) {
      await p.goto(base + '/quiz/result?a=' + token);
      await p.waitForSelector('#quiz-result-content:not([hidden]) .qr-hero-actions .quiz-cta', { timeout: 60000 }); 
      // The picture and the words have landed: nothing moves any more.
      await p.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity), null, { timeout: 20000 });
      const r = await p.evaluate(() => {
        const cta = document.querySelector('.qr-hero-actions .quiz-cta').getBoundingClientRect(), y = Math.round(cta.bottom);
        const free = document.elementFromPoint(cta.left + 20, cta.bottom - 3);
        // A word that starts and ends on different lines was broken.
        const broken = [];
        document.querySelectorAll('.qr-hero-name a, .qr-alt-name a, .qr-alt-name').forEach(e => { const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
          for (let t = w.nextNode(); t; t = w.nextNode()) for (const m of t.data.matchAll(/\S+/g)) { const g = document.createRange(); g.setStart(t, m.index); g.setEnd(t, m.index + m[0].length); if (new Set([...g.getClientRects()].map(x => Math.round(x.top))).size > 1) broken.push(m[0]); } });
        return { high: Math.round(cta.height), h1: document.querySelector('h1').textContent, own: document.querySelector('.qr-personality-name').textContent, name: document.querySelector('.qr-hero-name').textContent, y, seen: !!(free && free.closest('.quiz-cta')), broken, over: document.documentElement.scrollWidth - innerWidth };
      });
      if (!k) check(width + ' px: the first title is the result, not the wait', r.h1 === r.own, r.h1);
      const n = width + ' px, text ' + text + '%, result ' + (k + 1);
      if (text === 100) check(n + ': Open deck stands above the tab bar on arrival', r.seen, [r.name, r.y]);
      // study/COMPONENT-LOGIC.md 2b: "Primary ... ONE per page ... 48". It wins over the 56 of PLAN-v3-ADDENDUM B ("Where this page and a page plan differ on a control, this page wins").
      if (text === 100) check(n + ': Open deck is 48 high', r.high === 48, r.high);
      check(n + ': no name breaks inside a word', !r.broken.length && r.over <= 0, [r.name, r.broken, r.over]);
    }
    await ctx.close();
  }
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
