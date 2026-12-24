// Build: registry (parts/*.mjs) -> Tailwind 4 source with @apply of the ORIGINAL class strings -> plain CSS.
// node build.mjs  ->  dist/ui-kit.css, dist/registry.json, dist/ref-uui.css, dist/ref-shadcn.css
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { extendTailwindMerge, twMerge } from 'tailwind-merge';
const cxUui = extendTailwindMerge({ extend: { theme: { text: ['display-xs', 'display-sm', 'display-md', 'display-lg', 'display-xl', 'display-2xl'] } } }); // untitledui/utils/cx.ts
const merge = (lib, cls) => (lib === 'uui' ? cxUui : twMerge)(cls);
const here = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.resolve(here, '../src');
const parts = [];
for (const f of fs.readdirSync(path.join(here, 'parts')).sort()) if (f.endsWith('.mjs')) parts.push(...(await import('./parts/' + f + '?' + Date.now())).default);
const BOOST = ':root ';
const sels = e => [e.sel, ...(e.alias || [])];
const selText = e => sels(e).map(s => BOOST + s).join(',\n');
const isMarker = t => /^(group|peer)(\/[\w-]+)?$/.test(t);
const head = {
  uui: `@import "tailwindcss/theme.css" layer(theme);
@import "${SRC}/untitledui/styles/theme.css";
@import "../brand.css";
@import "tailwindcss/utilities.css" layer(utilities) source(none);
@plugin "tailwindcss-react-aria-components";
@plugin "tailwindcss-animate";
@custom-variant dark (&:where(.dark-mode, .dark-mode *));
@custom-variant label (& [data-label]);
@custom-variant focus-input-within (&:has(input:focus));
@utility scrollbar-hide { &::-webkit-scrollbar { display: none; -webkit-appearance: none; } -ms-overflow-style: none; scrollbar-width: none; }
@utility transition-inherit-all { transition-property: inherit; transition-duration: inherit; transition-timing-function: inherit; }
`,
  shadcn: `@import "tailwindcss/theme.css" layer(theme);
@import "tw-animate-css";
@import "../shadcn-theme.css";
@import "tailwindcss/utilities.css" layer(utilities) source(none);
@custom-variant dark (&:is(.dark *));
`,
};
function gen(lib) {
  let out = head[lib];
  for (const e of parts.filter(p => p.lib === lib)) {
    out += `/* ${e.part}: ${e.src || 'ours'} */\n`;
    if (e.raw) { out += `${selText(e)} { ${e.raw} }\n`; continue; }
    const cls = merge(lib, e.cls).split(/\s+/).filter(t => t && !isMarker(t)).join(' ');
    out += `${selText(e)} { @apply ${cls}; }\n`;
  }
  return out;
}
function groupMap(lib) { // group/NAME -> selectors that carry it
  const m = {};
  for (const e of parts.filter(p => p.lib === lib && p.cls)) for (const t of e.cls.split(/\s+/)) if (isMarker(t)) (m[t] = m[t] || []).push(...sels(e));
  return m;
}
function slotMap(lib) { const m = {}; for (const e of parts.filter(p => p.lib === lib && p.slot)) m[e.slot] = sels(e); return m; }
function post(css, lib, pre) {
  for (const [g, list] of Object.entries(groupMap(lib))) {
    const esc = '.' + g.replace('/', '\\/');
    css = css.split(`:where(${esc})`).join(`:where(${[...new Set(list)].join(', ')})`);
  }
  for (const [slot, list] of Object.entries(slotMap(lib))) {
    css = css.replace(new RegExp(`\\[data-slot=["']?${slot}["']?\\]`, 'g'), `:is([data-slot="${slot}"], ${list.join(', ')})`);
  }
  // Untitled UI's dark mode variables (theme.css:479-834): the app has no dark mode, so the block stays out
  { const i = css.indexOf('@layer base'); if (i >= 0 && /^@layer base\s*\{\s*\.dark-mode/.test(css.slice(i))) { let d = 0, j = i; for (; j < css.length; j++) { if (css[j] === '{') d++; else if (css[j] === '}') { d--; if (d === 0) break; } } css = css.slice(0, i) + css.slice(j + 1); } }
  // own names for every custom property, key frame and layer, so nothing meets the app's
  css = css.replace(/(?<![\w-])--(?=[a-zA-Z])/g, `--${pre}-`);
  const kf = [...css.matchAll(/@keyframes ([\w-]+)/g)].map(m => m[1]);
  for (const k of new Set(kf)) {
    css = css.replace(new RegExp(`@keyframes ${k}\\b`, 'g'), `@keyframes ${pre}-${k}`);
    css = css.replace(new RegExp(`((?:animation(?:-name)?|--${pre}-animate[\\w-]*)\\s*:[^;{}]*?)(?<![\\w-])${k}(?![\\w-])`, 'g'), `$1${pre}-${k}`);
  }
  css = css.replace(/@layer ([\w, -]+)([;{])/g, (m, names, end) => '@layer ' + names.split(',').map(n => `${pre}-${n.trim()}`).join(', ') + end);
  return css;
}
function tw(input, output) { try { execFileSync(path.join(here, 'node_modules/.bin/tailwindcss'), ['-i', input, '-o', output, '--optimize'], { cwd: here, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { console.error(String(e.stderr).replace(/\x1b\[[0-9;]*m/g, '')); process.exit(1); } return fs.readFileSync(output, 'utf8'); }
let all = `/* ui-kit.css: Untitled UI (MIT) and shadcn/ui (MIT), compiled from their own class strings. Do not edit: docs/design-kit, node build.mjs.\n   Every rule carries ":root " in front (one class more than the old sheets). Custom properties: --uk-* (Untitled UI), --sk-* (shadcn). */\n`;
for (const [lib, pre] of [['uui', 'uk'], ['shadcn', 'sk']]) {
  fs.writeFileSync(path.join(here, `dist/${lib}.src.css`), gen(lib));
  let css = tw(`dist/${lib}.src.css`, `dist/${lib}.out.css`);
  css = post(css, lib, pre);
  if (lib === 'shadcn') css = css.replace(/UK\(([\w-]+)\)/g, 'var(--uk-$1)');
  all += css + '\n';
}
// undefined variables?
const defined = new Set([...all.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]).concat([...all.matchAll(/@property (--[\w-]+)/g)].map(m => m[1])));
const used = new Set([...all.matchAll(/var\((--[\w-]+)/g)].map(m => m[1]));
const missing = [...used].filter(v => !defined.has(v));
if (missing.length) console.log('UNDEFINED', missing.join(' '));
fs.writeFileSync(path.join(here, 'dist/ui-kit.css'), all);
fs.writeFileSync(path.join(here, 'dist/registry.json'), JSON.stringify(parts.map(e => ({ lib: e.lib, part: e.part, sel: e.sel, alias: e.alias, src: e.src, cls: e.cls, raw: e.raw, state: e.state, refstyle: e.refstyle, slot: e.slot })), null, 1));
// reference: the same class strings, compiled the way the source does it (with Tailwind's reset)
fs.writeFileSync(path.join(here, 'dist/ref-uui.src.css'), `@import "tailwindcss" source(none);\n@source "./registry.json";\n@source "../proof-markup.html";\n@import "${SRC}/untitledui/styles/theme.css";\n` + head.uui.split('\n').filter(l => /^@(plugin|custom-variant|utility)/.test(l)).join('\n') + `\nhtml, body { font-family: var(--font-body); -webkit-font-smoothing: antialiased; }\n`);
fs.writeFileSync(path.join(here, 'dist/ref-shadcn.src.css'), `@import "tailwindcss" source(none);\n@source "./registry.json";\n@source "../proof-markup.html";\n@import "tw-animate-css";\n@import "../shadcn-theme.css";\n@custom-variant dark (&:is(.dark *));\n@layer base { * { @apply border-border outline-ring/50; } body { @apply bg-background text-foreground; } }\n`);
tw('dist/ref-uui.src.css', 'dist/ref-uui.css');
let rs = tw('dist/ref-shadcn.src.css', 'dist/ref-shadcn.css');
fs.writeFileSync(path.join(here, 'dist/ref-shadcn.css'), rs.replace(/UK\(([\w-]+)\)/g, (m, n) => `var(--uk-${n})`));
if (process.argv[2]) fs.copyFileSync(path.join(here, 'dist/ui-kit.css'), process.argv[2]);
console.log('ui-kit.css', (all.length / 1024).toFixed(1) + ' KB', parts.length, 'rules');
