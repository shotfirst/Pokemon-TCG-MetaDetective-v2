// icons.mjs <tree>: the svg paths of @untitledui/icons (MIT) we use, as one sprite, with a Jinja macro and a js helper.
import fs from 'node:fs'; import path from 'node:path';
const here = path.dirname(new URL(import.meta.url).pathname), tree = process.argv[2];
const MAP = { copy: 'Copy01', edit: 'Edit05', pin: 'Pin01', share: 'Share07', image: 'Image01', cards: 'LayersThree01', list: 'List', 'chevron-down': 'ChevronDown', 'chevron-up': 'ChevronUp', 'chevron-left': 'ChevronLeft', 'chevron-right': 'ChevronRight', search: 'SearchLg', filter: 'FilterLines', close: 'XClose', plus: 'Plus', minus: 'Minus', 'arrow-left': 'ArrowLeft', 'arrow-right': 'ArrowRight', 'arrow-up': 'ArrowUp', 'arrow-down': 'ArrowDown', trophy: 'Trophy01', check: 'Check', grid: 'Grid01', rows: 'Rows01', settings: 'Settings01', info: 'InfoCircle', help: 'HelpCircle', dots: 'DotsVertical', download: 'Download01', link: 'Link01', star: 'Star01', users: 'Users01', calendar: 'Calendar', refresh: 'RefreshCw01', trash: 'Trash01', eye: 'Eye', alert: 'AlertCircle', swords: 'Target04', chart: 'BarChart01', home: 'Home01' };
let syms = '', names = [];
for (const [name, comp] of Object.entries(MAP)) {
  const f = path.join(here, 'node_modules/@untitledui/icons/dist', comp + '.mjs');
  if (!fs.existsSync(f)) { console.log('no icon', comp); continue; }
  const src = fs.readFileSync(f, 'utf8');
  const els = [...src.matchAll(/createElement\("(path|circle|rect|line|polyline|polygon|ellipse)",\{([^}]*)\}/g)].map(m => {
    const attrs = [...m[2].matchAll(/(\w+|"[\w-]+"):"([^"]*)"/g)].map(a => `${a[1].replace(/"/g, '').replace(/[A-Z]/g, c => '-' + c.toLowerCase())}="${a[2]}"`).join(' ');
    return `<${m[1]} ${attrs}/>`;
  });
  if (!els.length) { console.log('no paths', comp); continue; }
  syms += `<symbol id="i-${name}" viewBox="0 0 24 24"><!-- @untitledui/icons ${comp} -->${els.join('')}</symbol>\n`; names.push(name);
}
fs.mkdirSync(path.join(tree, 'app/static/icons'), { recursive: true });
fs.writeFileSync(path.join(tree, 'app/static/icons/ui.svg'), `<svg xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><!-- @untitledui/icons 0.0.23, MIT. Made by docs/design-kit/icons.mjs. -->\n${syms}</svg>\n`);
fs.writeFileSync(path.join(tree, 'app/templates/_icons.html'), `{# Icons from app/static/icons/ui.svg (@untitledui/icons, MIT). {% from "_icons.html" import icon %} {{ icon('copy') }} or {{ icon('pin', 24, 'leading') }}.\n   Names: ${names.join(', ')}.\n   data-icon is the mark the kit's buttons look for (Untitled UI button.tsx:20): size 20 in a button, colour by the button's kind. #}\n{% macro icon(name, size=20, slot='') -%}\n<svg data-icon{% if slot %}="{{ slot }}"{% endif %} viewBox="0 0 24 24" width="{{ size }}" height="{{ size }}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><use href="{{ url_for('static', filename='icons/ui.svg') }}?v={{ static_v }}#i-{{ name }}"/></svg>\n{%- endmacro %}\n`);
fs.writeFileSync(path.join(tree, 'app/static/js/icons.js'), `/* Icons from /static/icons/ui.svg (@untitledui/icons, MIT). MetaScope.icon('copy') gives the svg as a string; MetaScope.icon('pin', 24, 'leading').\n   Names: ${names.join(', ')}. */\n(function () {\n  var M = window.MetaScope = window.MetaScope || {};\n  var v = (document.currentScript && (document.currentScript.src.split('?v=')[1] || '')) || '';\n  M.iconNames = ${JSON.stringify(names)};\n  M.icon = function (name, size, slot) {\n    size = size || 20;\n    return '<svg data-icon' + (slot ? '="' + slot + '"' : '') + ' viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><use href="/static/icons/ui.svg' + (v ? '?v=' + v : '') + '#i-' + name + '"/></svg>';\n  };\n})();\n`);
console.log(names.length, 'icons');
