// quick.mjs <css file>: ":root :where(.a, .b, ...) *" makes the browser walk every element's parents and try the whole list. One selector for each
// class says the same with the same weight, and is thrown out at once where no such parent stands (the browser's own ancestor filter). Run by ship.mjs.
import fs from 'node:fs'; import postcss from 'postcss';
export function quick(css) {
  const root = postcss.parse(css);
  root.walkRules(r => {
    const out = [];
    let hit = false;
    for (const s of r.selectors) {
      const m = /^:root :where\(([^()]+)\) (\*|\*?:{1,2}(?:before|after))$/.exec(s.replace(/\s+/g, ' ').trim());
      if (!m) { out.push(s); continue; }
      hit = true;
      for (const c of m[1].split(',')) out.push(`:root :where(${c.trim()}) ${m[2]}`);
    }
    if (hit) r.selectors = out;
  });
  return root.toString();
}
if (process.argv[2]) { const f = process.argv[2]; fs.writeFileSync(f, quick(fs.readFileSync(f, 'utf8'))); }
