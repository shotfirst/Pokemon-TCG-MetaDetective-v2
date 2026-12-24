const U = 'shadcn/apps/v4/registry/new-york-v4/ui/';
const s = o => ({ lib: 'shadcn', ...o });
export default [
  // accordion: <div class="accordion"><details class="accordion-item"><summary>Title <svg/></summary><div class="accordion-body">..</div></details></div>; the app's details.ds-acc is the same
  s({ part: 'accordion item', src: U + 'accordion.tsx:21', sel: '.accordion-item', alias: ['details.ds-acc'], cls: 'border-b last:border-b-0' }),
  s({ part: 'accordion trigger', src: U + 'accordion.tsx:37', sel: '.accordion-item > summary', alias: ['details.ds-acc > summary'], cls: 'flex flex-1 items-start justify-between gap-4 rounded-md py-4 text-left text-sm font-medium transition-all outline-none hover:underline focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 cursor-pointer list-none' }),
  s({ part: 'accordion chevron', src: U + 'accordion.tsx:43', sel: '.accordion-item > summary > svg:last-child', alias: ['details.ds-acc > summary > svg:last-child'], cls: 'pointer-events-none size-4 shrink-0 translate-y-0.5 text-muted-foreground transition-transform duration-200' }),
  s({ part: 'accordion chevron, open', src: U + 'accordion.tsx:37 [&[data-state=open]>svg]:rotate-180', state: 1, sel: '.accordion-item[open] > summary > svg:last-child', alias: ['details.ds-acc[open] > summary > svg:last-child'], cls: 'rotate-180' }),
  s({ part: 'accordion content', src: U + 'accordion.tsx:57,60', sel: '.accordion-body', alias: ['details.ds-acc > .ds-acc-body'], cls: 'overflow-hidden text-sm pt-0 pb-4' }),
  s({ part: 'collapsible (the source has no styles of its own: collapsible.tsx)', src: U + 'collapsible.tsx', sel: '.collapsible > summary', raw: 'list-style: none; cursor: pointer;' }),
  // drawer (from below)
  s({ part: 'drawer overlay', src: U + 'drawer.tsx:39', sel: '.drawer-overlay', cls: 'fixed inset-0 z-50 bg-black/50' }),
  s({ part: 'drawer, from below', src: U + 'drawer.tsx:58,60', sel: '.drawer', slot: 'drawer-content', cls: 'group/drawer-content fixed z-50 flex h-auto flex-col bg-background inset-x-0 bottom-0 mt-24 max-h-[80vh] rounded-t-lg border-t' }),
  s({ part: 'drawer handle', src: U + 'drawer.tsx:67', sel: '.drawer-handle', cls: 'mx-auto mt-4 block h-2 w-[100px] shrink-0 rounded-full bg-muted' }),
  s({ part: 'drawer header', src: U + 'drawer.tsx:79', sel: '.drawer-head', cls: 'flex flex-col gap-0.5 p-4 text-center md:gap-1.5 md:text-left' }),
  s({ part: 'drawer footer', src: U + 'drawer.tsx:91', sel: '.drawer-foot', cls: 'mt-auto flex flex-col gap-2 p-4' }),
  s({ part: 'drawer and sheet title', src: U + 'drawer.tsx:104; sheet.tsx:114', sel: '.drawer-title', alias: ['.side-sheet-title'], cls: 'font-semibold text-foreground' }),
  s({ part: 'drawer and sheet description', src: U + 'drawer.tsx:117; sheet.tsx:127', sel: '.drawer-desc', alias: ['.side-sheet-desc'], cls: 'text-sm text-muted-foreground' }),
  // sheet (from the right): new markup .side-sheet (the app's .sheet keeps its own mechanics)
  s({ part: 'sheet overlay', src: U + 'sheet.tsx:38', sel: '.side-sheet-overlay', cls: 'fixed inset-0 z-50 bg-black/50' }),
  s({ part: 'sheet, right', src: U + 'sheet.tsx:62,64', sel: '.side-sheet', cls: 'fixed z-50 flex flex-col gap-4 bg-background shadow-lg transition ease-in-out inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm' }),
  s({ part: 'sheet close', src: U + 'sheet.tsx:77', sel: '.side-sheet-close', cls: 'absolute top-4 right-4 rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none' }),
  s({ part: 'sheet header', src: U + 'sheet.tsx:91', sel: '.side-sheet-head', cls: 'flex flex-col gap-1.5 p-4' }),
  s({ part: 'sheet footer', src: U + 'sheet.tsx:101', sel: '.side-sheet-foot', cls: 'mt-auto flex flex-col gap-2 p-4' }),
  // toast (sonner): the shadcn file sets sonner's variables (sonner.tsx:29-32); the box itself is sonner's own style sheet
  s({ part: 'toast', src: U + 'sonner.tsx:29-32; sonner/dist/styles.css [data-sonner-toast][data-styled=true]', sel: '.toast', raw: 'padding: 16px; background: var(--color-popover); border: 1px solid var(--color-border); color: var(--color-popover-foreground); border-radius: var(--radius); box-shadow: 0 4px 12px rgba(0, 0, 0, .1); width: 356px; max-width: calc(100vw - 32px); font-size: 13px; line-height: 1.5; display: flex; align-items: center; gap: 6px;', refstyle: 1 }),
  s({ part: 'toast icon', src: U + 'sonner.tsx:21-25', sel: '.toast > svg', cls: 'size-4 shrink-0' }),
  s({ part: 'skeleton', src: U + 'skeleton.tsx:7', sel: '.skeleton', alias: ['.ds-skel'], cls: 'animate-pulse rounded-md bg-accent' }),
  s({ part: 'hover card', src: U + 'hover-card.tsx:34', sel: '.hover-card', cls: 'z-50 w-64 rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-hidden' }),
  s({ part: 'kbd', src: U + 'kbd.tsx:8-9', sel: '.kbd', cls: "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm bg-muted px-1 font-sans text-xs font-medium text-muted-foreground select-none [&_svg:not([class*='size-'])]:size-3" }),
  s({ part: 'kbd group', src: U + 'kbd.tsx:22', sel: '.kbd-group', cls: 'inline-flex items-center gap-1' }),
  // chart tooltip
  s({ part: 'chart tooltip', src: U + 'chart.tsx:193', sel: '.chart-tip', cls: 'grid min-w-[8rem] items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl' }),
  s({ part: 'chart tooltip label', src: U + 'chart.tsx:163', sel: '.chart-tip-label', cls: 'font-medium' }),
  s({ part: 'chart tooltip rows', src: U + 'chart.tsx:198', sel: '.chart-tip-rows', cls: 'grid gap-1.5' }),
  s({ part: 'chart tooltip row', src: U + 'chart.tsx:210-211', sel: '.chart-tip-row', cls: 'flex w-full flex-wrap items-stretch gap-2 [&>svg]:h-2.5 [&>svg]:w-2.5 [&>svg]:text-muted-foreground items-center' }),
  s({ part: 'chart tooltip dot (colour: --color-bg on the element)', src: U + 'chart.tsx:224-226', sel: '.chart-tip-row > i', cls: 'shrink-0 rounded-[2px] border-(--color-border) bg-(--color-bg) h-2.5 w-2.5' }),
  s({ part: 'chart tooltip name and value', src: U + 'chart.tsx:244-245', sel: '.chart-tip-row > div', cls: 'flex flex-1 justify-between leading-none items-center gap-4' }),
  s({ part: 'chart tooltip name', src: U + 'chart.tsx:250', sel: '.chart-tip-row > div > span:first-child', cls: 'text-muted-foreground' }),
  s({ part: 'chart tooltip value', src: U + 'chart.tsx:255', sel: '.chart-tip-row > div > span:last-child', cls: 'font-mono font-medium text-foreground tabular-nums' }),
];
