// Wave 5 (study/AD-3.md faults 1, 2, 3, 8, 14): four ranks, so one thing leads. Law: study/COMPONENT-LOGIC.md section 2b.
//   primary   = solid brand, raised. One per page.                       (parts/10, 95)
//   secondary = white, raised edge. Few per block.                       (parts/10, 95)
//   tool      = a soft tone of the ground, no shadow; icon with its word (the owner, 24 Dec: a thing you press must look pressable), semibold; hover fill; 40 high, 44 for a finger.   (here)
//   field     = flat, inset outline, never raised.                       (parts/95 'DEPTH fields', and the triggers here)
// Class strings are the source's own button.tsx tertiary (75-81) and size md (39-45); only which of our classes get them is ours.
const u = o => ({ lib: 'uui', ...o });
const BT = 'untitledui/components/base/buttons/button.tsx', IN = 'untitledui/components/base/input/input.tsx';
export default [
  u({ part: 'RANK tool: the action tile is a tertiary button of size md, icon left of its word', src: BT + ':75-81,39-45', sel: '.act-tile', alias: ['.act-tiles > .act-tile'],
    cls: 'h-10 min-h-10 w-auto flex-none flex-row justify-center gap-2 rounded-lg bg-black/5 px-3 py-0 text-left text-sm font-semibold whitespace-nowrap text-secondary shadow-none ring-0 hover:bg-black/8 hover:text-secondary_hover active:bg-black/12 pointer-coarse:h-11 pointer-coarse:min-h-11' }),
  u({ part: 'RANK tool: its icon, 20, the ink of the word so it reads as pressable', src: BT + ':17', sel: '.act-tile > .feat-icon', cls: 'size-5 shrink-0 text-fg-secondary *:size-5' }),
  u({ part: 'RANK tool: a plain svg icon never shrinks', sel: '.act-tile > svg', cls: 'size-5 shrink-0' }),
  u({ part: 'RANK tool: picked (pin) keeps the brand tint and says it in its word', state: 1, sel: '.act-tile[aria-pressed="true"]', cls: 'bg-brand-primary_alt text-brand-secondary shadow-none' }),
  u({ part: 'RANK tools of one object: one line, as wide as their words, wrap when the line is full', sel: '.act-tiles', alias: ['.act-tiles:has(> :nth-child(4):last-child)'], cls: 'flex flex-row flex-wrap gap-x-2 gap-y-2' }),
  // on a phone the tools of one object stand in equal columns: three with the icon over the word, two or four side by side
  u({ part: 'RANK tools on a phone: equal columns', state: 1, sel: '.act-tiles:not(.act-tiles--lead)', alias: ['.act-tiles:not(.act-tiles--lead):has(> :nth-child(4):last-child)'], cls: 'max-lg:grid max-lg:grid-cols-2' }),
  u({ part: 'RANK three tools on a phone: one line', state: 1, sel: '.act-tiles:not(.act-tiles--lead):has(> :nth-child(3):last-child)', cls: 'max-lg:grid-cols-3' }),
  u({ part: 'RANK three tools on a phone: icon over word', state: 1, sel: '.act-tiles:not(.act-tiles--lead):has(> :nth-child(3):last-child) > .act-tile', cls: 'max-lg:flex-col max-lg:gap-1 max-lg:h-14 max-lg:min-h-14 max-lg:px-1' }),
  u({ part: 'RANK a single tool on a phone: the whole line', state: 1, sel: '.act-tiles:not(.act-tiles--lead) > .act-tile:only-child', cls: 'max-lg:col-span-2' }),
  // the acts beside the page's one primary (the head of a deck or a player) are secondary: raised, equal, three in a line
  u({ part: 'RANK lead acts: secondary, raised, equal widths', src: BT + ':61-66', state: 1, sel: '.act-tiles--lead > .act-tile', cls: 'flex-1 flex-col gap-1 h-16! min-h-16! px-2 lg:flex-none lg:flex-row lg:gap-2 lg:h-12! lg:min-h-12! lg:px-4 bg-primary ring-1 ring-primary ring-inset shadow-raised hover:bg-primary_hover active:translate-y-0.5 active:shadow-none' }),
  u({ part: 'RANK lead acts: one line', state: 1, sel: '.act-tiles--lead', cls: 'flex-nowrap gap-3' }),
  u({ part: 'RANK tool on a picture or a dark ground: white ink, white hover', state: 1, sel: ':is(.scene, .tile.lit, [data-ground="dark"]) .act-tile', cls: 'text-white hover:bg-white/16 hover:text-white' }),
  u({ part: 'RANK tool on a dark ground: its icon', state: 1, sel: ':is(.scene, .tile.lit, [data-ground="dark"]) .act-tile > .feat-icon', cls: 'text-white' }),
  // the info button: a 32 ghost with a 44 hit area (the ::after), right after its heading
  u({ part: 'RANK info: ghost icon button 32, hit area 44', src: BT + ':75-81,26', state: 1, sel: '.btn.btn-icon[data-does="why"]',
    cls: 'relative size-8! min-h-8! min-w-8! flex-none rounded-md bg-transparent! p-1.5! text-fg-quaternary shadow-none! ring-0! hover:bg-primary_hover! hover:text-fg-quaternary_hover after:absolute after:-inset-1.5 after:content-[""]' }),
  u({ part: 'RANK info: its icon 20', state: 1, sel: '.btn.btn-icon[data-does="why"] > svg', cls: 'size-5' }),
  // field rank for the things that open a choice or a search and read as a field: flat outline, no lower edge
  u({ part: 'RANK field: triggers that are filled, not pressed (scope, event pick, finder)', src: IN + ':102', state: 1, sel: '.btn.btn-secondary:is(.tm-trigger, .scope-own)', alias: ['.finder-field'], cls: 'bg-primary shadow-none! ring-1 ring-primary ring-inset' }),
  u({ part: 'RANK info and tool on a picture: white ink, white hover (no dark text on a picture)', state: 1, sel: ':is(.scene, .has-scene, .tile.lit) .btn.btn-icon[data-does="why"]', cls: 'text-white! hover:bg-white/16!' }),
  // type: a button says its word in Label 14/600; only the page's one primary keeps Body 16/600
  u({ part: 'RANK type: secondary buttons and button group items are 14/600 at every size', src: BT + ':39', sel: '.btn.btn-secondary', alias: ['.btn:not(.btn-primary):not(.btn-link):not(.btn-danger)', '.seg-item', '.seg-btn', '.seg--lg > .seg-item', '.seg--lg > .seg-btn'], cls: 'text-sm' }),
  // one tab spec: 14/600, 44 on the phone, 40 from 1024
  u({ part: 'RANK tab: one size everywhere, 44 high, 40 on desktop', src: 'untitledui/components/application/tabs/tabs.tsx:55,60', sel: '.tabs > .tab', alias: ['.tabs--md > .tab'], cls: 'h-11 min-h-11 min-w-11 px-0.5 py-0 text-sm font-semibold lg:h-10 lg:min-h-10' }),
  u({ part: 'RANK tab list: left, 24 between', sel: '.tabs', cls: 'justify-start gap-6' }),
  // button group items: 40 on desktop, 44 for a finger, in every bar (AD-3 fault 8)
  u({ part: 'RANK button group item: one height, 40, 44 on touch', sel: '.seg-item', alias: ['.seg-btn', '.seg--sm > .seg-item', '.seg--lg > .seg-item', '.seg--lg > .seg-btn'], cls: 'h-10 min-h-10 py-0 pointer-coarse:h-11' }),
];
