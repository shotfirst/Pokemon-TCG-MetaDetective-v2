const G = 'untitledui/components/base/button-group/button-group.tsx';
const FI = 'untitledui/components/foundations/featured-icon/featured-icon.tsx';
const BT = 'untitledui/components/base/buttons/button.tsx';
const BA = 'untitledui/components/base/badges/badges.tsx';
const pill = 'size-max flex items-center whitespace-nowrap rounded-full ring-1 ring-inset';
const col = c => `bg-utility-${c}-50 text-utility-${c}-700 ring-utility-${c}-200`;
export default [
  { lib: 'uui', part: 'button group', src: G + ':105', sel: '.seg', alias: ['.btn-group', '.seg-toggle'], cls: 'relative z-0 inline-flex w-max -space-x-px rounded-lg shadow-xs' },
  { lib: 'uui', part: 'button group item', src: G + ':16-22', sel: '.seg-item', alias: ['.seg-btn'],
    cls: 'group/button-group inline-flex h-max cursor-pointer items-center bg-primary font-semibold whitespace-nowrap text-secondary shadow-skeuomorphic ring-1 ring-primary outline-brand transition duration-100 ease-linear ring-inset hover:bg-primary_hover hover:text-secondary_hover focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:text-secondary/50 disabled:*:opacity-50 selected:bg-primary_hover selected:text-secondary_hover' },
  { lib: 'uui', part: 'button group item md (the default)', src: G + ':33', sel: '.seg-item', alias: ['.seg-btn'],
    cls: 'gap-1.5 px-4 py-2.5 text-sm not-last:pr-[calc(calc(var(--spacing)*4)+1px)] first:rounded-l-lg last:rounded-r-lg data-icon-leading:pl-3.5 data-icon-only:px-3' },
  { lib: 'uui', part: 'button group item sm', src: G + ':29', sel: '.seg--sm > .seg-item', alias: ['.seg--sm > .seg-btn'],
    cls: 'gap-1.5 px-3.5 py-2 text-sm not-last:pr-[calc(calc(var(--spacing)*3.5)+1px)] first:rounded-l-lg last:rounded-r-lg data-icon-leading:pl-3 data-icon-only:px-2.5' },
  { lib: 'uui', part: 'button group item lg', src: G + ':37', sel: '.seg--lg > .seg-item', alias: ['.seg--lg > .seg-btn'],
    cls: 'gap-2 px-4.5 py-2.5 text-md not-last:pr-[calc(calc(var(--spacing)*4.5)+1px)] first:rounded-l-lg last:rounded-r-lg data-icon-leading:pl-4 data-icon-only:px-3.5' },
  { lib: 'uui', part: 'button group icon', src: G + ':24,34', sel: '.seg-item > svg', alias: ['.seg-btn > svg'],
    cls: 'pointer-events-none text-fg-quaternary transition-[inherit] group-hover/button-group:text-fg-quaternary_hover group-selected/button-group:text-fg-quaternary_hover size-5' },
  { lib: 'uui', part: 'button group, whole width (old .seg--fill)', sel: ':is(.seg, .seg-toggle).seg--fill', cls: 'flex w-full' },
  { lib: 'uui', part: 'button group, whole width: equal items', sel: ':is(.seg, .seg-toggle).seg--fill > *', cls: 'flex-1 justify-center' },
  // featured icon
  { lib: 'uui', part: 'featured icon md', src: FI + ':145,8,69', sel: '.feat-icon', cls: 'relative flex shrink-0 items-center justify-center *:data-icon:size-5 size-10 rounded-lg' },
  { lib: 'uui', part: 'featured icon, modern, gray (the default look)', src: FI + ':66,75', sel: '.feat-icon:not(.feat-icon--light):not(.act-tile > .feat-icon)', cls: 'bg-primary shadow-xs-skeuomorphic ring-1 ring-primary ring-inset text-fg-secondary' },
  { lib: 'uui', part: 'featured icon sm', src: FI + ':7,68', sel: '.feat-icon.feat-icon--sm', cls: '*:data-icon:size-4 *:data-icon:stroke-[2.25px] size-8 rounded-md' },
  { lib: 'uui', part: 'featured icon lg', src: FI + ':9,70', sel: '.feat-icon.feat-icon--lg', cls: '*:data-icon:size-6 size-12 rounded-[10px]' },
  { lib: 'uui', part: 'featured icon, modern, brand colour', src: FI + ':74', sel: '.feat-icon.is-brand:not(.feat-icon--light):not(.act-tile > .feat-icon)', cls: 'text-fg-brand-primary' },
  { lib: 'uui', part: 'featured icon, light, brand', src: FI + ':15,23', sel: '.feat-icon.feat-icon--light', cls: 'rounded-full bg-brand-secondary text-featured-icon-light-fg-brand' },
  { lib: 'uui', part: 'featured icon: the icon', src: FI + ':154', sel: '.feat-icon > svg', cls: 'z-1' },
  // action tile: the secondary button's face (size xl), the featured icon above the label. The stacking (column, whole width of its cell) is ours.
  { lib: 'uui', part: 'action tile: button root', src: BT + ':13-18', sel: '.act-tile',
    cls: 'group relative inline-flex h-max cursor-pointer items-center justify-center whitespace-nowrap outline-brand transition duration-100 ease-linear before:absolute focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50' },
  { lib: 'uui', part: 'action tile: button size xl', src: BT + ':50-53', sel: '.act-tile', cls: 'gap-1.5 rounded-lg px-4.5 py-3 text-md font-semibold before:rounded-[7px]' },
  { lib: 'uui', part: 'action tile: button secondary', src: BT + ':68-74', sel: '.act-tile',
    cls: 'bg-primary text-secondary shadow-xs-skeuomorphic ring-1 ring-primary ring-inset hover:bg-primary_hover hover:text-secondary_hover data-loading:bg-primary_hover' },
  { lib: 'uui', part: 'action tile: stacking (ours)', sel: '.act-tile', cls: 'flex w-full flex-col text-sm whitespace-normal text-center' },
  { lib: 'uui', part: 'action tiles in a row: equal columns (ours; PLAN-v3 B: 2 halves, 3 across, 4 as two by two)', sel: '.act-tiles', cls: 'grid grid-flow-col auto-cols-fr gap-3' },
  { lib: 'uui', part: 'action tiles: four are two by two', sel: '.act-tiles:has(> :nth-child(4):last-child)', cls: 'grid-flow-row grid-cols-2' },
  // badges
  { lib: 'uui', part: 'badge, pill, md, gray', src: BA + ':80,135,12', sel: '.badge', cls: pill + ' py-0.5 px-2.5 text-sm font-medium ' + col('neutral') },
  { lib: 'uui', part: 'badge sm', src: BA + ':134', sel: '.badge.badge-sm', cls: 'py-0.5 px-2 text-xs font-medium' },
  { lib: 'uui', part: 'badge lg', src: BA + ':136', sel: '.badge.badge-lg', cls: 'py-1 px-3 text-sm font-medium' },
  { lib: 'uui', part: 'badge brand', src: BA + ':17', sel: '.badge.is-brand', alias: ['.badge.is-info'], cls: col('brand') },
  { lib: 'uui', part: 'badge error', src: BA + ':22', sel: '.badge.is-error', cls: col('red') },
  { lib: 'uui', part: 'badge warning', src: BA + ':27', sel: '.badge.is-warn', cls: col('yellow') },
  { lib: 'uui', part: 'badge success', src: BA + ':32', sel: '.badge.is-ok', cls: col('green') },
  { lib: 'uui', part: 'badge, modern (square corners, raised)', src: BA + ':109,140', sel: '.badge.badge-modern', cls: 'size-max flex items-center whitespace-nowrap rounded-md ring-1 ring-inset bg-primary text-secondary ring-primary shadow-xs py-0.5 px-2 text-sm font-medium' },
  { lib: 'uui', part: 'quantity badge on a card: badge, modern, sm', src: BA + ':109,140', sel: '.qty-badge', cls: 'size-max flex items-center whitespace-nowrap rounded-md ring-1 ring-inset bg-primary text-secondary ring-primary shadow-xs py-0.5 px-2 text-sm font-medium' },
];
