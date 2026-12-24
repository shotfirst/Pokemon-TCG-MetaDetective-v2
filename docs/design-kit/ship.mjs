// node ship.mjs <app/static/css/ui-kit.css>: build, then put into the app's file only the rules that are new since base/ (wave 4: parts/95-depth.mjs, brand.css depth values),
// as one block at its end. Repeatable: the block is replaced. Why not a plain copy: the app's file is the build of commit 964e678; the kit's mends of 10:59
// (995481d, reset brought in line with Tailwind's) were never merged, so a full copy changes the reset under every page. To take those too: node build.mjs <file>.
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; import postcss from 'postcss'; import { quick } from './quick.mjs';
const here = path.dirname(new URL(import.meta.url).pathname), target = path.resolve(process.argv[2]), MARK = '/* ==== wave 4: depth, from kit/parts/95-depth.mjs and kit/brand.css (kit/ship.mjs) ==== */';
execFileSync('node', ['build.mjs'], { cwd: here, stdio: 'ignore' });
const parse = f => postcss.parse(fs.readFileSync(path.join(here, f), 'utf8'));
const old = new Set(parse('base/ui-kit-2026-12-24-1055.css').nodes.map(String).map(s => s.trim()));
const vars = r => { const m = new Map(); r.walkDecls(/^--(uk|sk)-/, d => { if (d.parent.selector === ':root, :host') m.set(d.prop, d.value); }); return m; };
const now = parse('dist/ui-kit.css'), was = vars(parse('base/ui-kit-2026-12-24-1055.css'));
const added = [...vars(now)].filter(([k, v]) => was.get(k) !== v);
const rules = now.nodes.filter(n => n.type !== 'comment' && !(n.type === 'atrule' && /^(layer|property|import)$/.test(n.name)) && !old.has(String(n).trim()));
const props = now.nodes.filter(n => n.type === 'atrule' && n.name === 'property' && !old.has(String(n).trim()));
let app = fs.readFileSync(target, 'utf8'); const at = app.indexOf(MARK); if (at >= 0) app = app.slice(0, at).trimEnd() + '\n';
app += '\n' + MARK + '\n:root {\n' + added.map(([k, v]) => `  ${k}: ${v};`).join('\n') + '\n}\n\n' + [...rules, ...props].map(n => String(n).trim()).join('\n\n') + '\n';
app = quick(app); postcss.parse(app); fs.writeFileSync(target, app); console.log('added', added.length, 'values,', rules.length, 'rules');
