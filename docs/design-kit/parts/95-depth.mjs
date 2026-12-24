// Wave 4 (study/AD-2.md 23, 25): things you press are objects. Three looks nobody can mix up:
//   button and action tile = raised edge, goes 2 down;  field = flat, the shadow falls into it;  tile and pressable card = the same raised edge under the whole card.
// Shapes, sizes, colours, rings and states stay the source's; only the shadow layer and the way of the press change. Values: brand.css.
const u = o => ({ lib: 'uui', ...o });
const BT = 'untitledui/components/base/buttons/button.tsx';
// Wave 5 (AD-3 fault 1): only the secondary button is raised. Tertiary, quiet and the action tile are the tool rank (parts/96-ranks.mjs): no face at rest.
const SEC = ['.btn:not(.btn-primary):not(.btn-tertiary):not(.btn-quiet):not(.btn-link):not(.btn-danger)', '.iconbtn:not(.iconbtn--quiet)'];
const FACE = ':is(.btn, .iconbtn, .act-tile):not(.btn-link):not(.wall-step > *)';
export default [
  u({ part: 'DEPTH button secondary, action tile: raised edge', src: BT + ':69 with shadow-raised', sel: '.btn.btn-secondary', alias: SEC, cls: 'shadow-raised' }),
  u({ part: 'DEPTH button primary: the edge is the brand, darker', src: BT + ':59', sel: '.btn.btn-primary', cls: 'shadow-raised-brand' }),
  u({ part: 'DEPTH button danger: the edge is the red, darker', src: BT + ':101', sel: '.btn.btn-danger:not(.btn-secondary)', cls: 'shadow-raised-error' }),
  u({ part: 'DEPTH press: 2 px down, the edge goes. Reduce motion: the edge goes, nothing moves', state: 1, sel: FACE + ':not(:disabled):not([aria-disabled="true"]):active', cls: 'translate-y-0.5! transform-none! scale-none! shadow-pressed! motion-reduce:translate-y-0!' }),
  u({ part: 'DEPTH a button that is off has no edge to press', state: 1, sel: FACE + ':is(:disabled, [aria-disabled="true"])', cls: 'shadow-none!' }),
  u({ part: 'DEPTH fields: flat, the shadow falls in', src: 'untitledui/components/base/input/input.tsx:102, select-native.tsx:57', sel: ':is(.input-wrap, .ds-search)', alias: ['input.input', 'textarea.input', 'select.select'], cls: 'shadow-none' }),   // wave 5 (AD-3 fault 2): a field is flat, the source's own inset ring is its outline; nothing raised, no lower edge
  u({ part: 'DEPTH input inside its wrapper: the wrapper carries the shadow', state: 1, sel: ':is(.input-wrap, .ds-search) > input', alias: [':is(.input-wrap, .ds-search) > input.input'], cls: 'shadow-none' }),
  u({ part: 'MEND action tiles of one group are one height, also when one of them takes two lines', sel: '.act-tiles > .act-tile', cls: 'h-auto' }),
  u({ part: 'TOUCH a finger gets 44: buttons and button group items of the smaller sizes grow in height only', state: 1, sel: '.btn:not(.btn-link)', alias: ['.iconbtn', '.seg-item', '.seg-btn'], cls: 'pointer-coarse:min-h-11' }),
  // A picture tile (.tile, space.css) and a card that is itself a button: the same edge. :where keeps the page sheets' hover and press in charge.
  { lib: 'shadcn', part: 'DEPTH pressable tile and card: the same edge under the whole object', src: 'shadcn/apps/v4/registry/new-york-v4/ui/card.tsx:9 with shadow-raised', sel: ':where(a, button).tile', alias: ['.card:where(a, button, [role="radio"]):where(:not(.wall-open):not(.is-selected))'], raw: 'box-shadow: 0 0 0 1px UK(color-border-secondary), UK(shadow-raised);' },
  // The stepper on a card (editor): one dark pill at the foot of the picture, minus, count, plus. the pill is 32 high, each half is 44 high to touch.
  u({ part: 'CARD STEPPER: the pill', sel: '.wall-step', cls: 'relative isolate items-center text-white before:absolute before:inset-x-0 before:inset-y-1.5 before:-z-1 before:rounded-full before:bg-black/78 before:backdrop-blur-sm before:content-[""]' }),
  u({ part: 'CARD STEPPER: minus and plus, no face of their own', sel: '.wall-step > .btn', cls: 'h-11 w-full min-w-0 rounded-full bg-transparent! p-0! text-white! shadow-none! ring-0! hover:bg-white/16!' }),
  u({ part: 'CARD STEPPER: minus and plus are small discs, raised off the pill', sel: '.wall-step > .btn > svg', cls: 'size-6 rounded-full bg-white p-1 text-neutral-900 shadow-xs' }),
  u({ part: 'CARD STEPPER: the count in the middle', sel: '.wall-step > .bd-count', cls: 'pointer-events-none text-md font-semibold tabular-nums' }),
  u({ part: 'CARD STEPPER: press', state: 1, sel: '.wall-step > .btn:active', cls: 'bg-white/28! scale-none!' }),
];
