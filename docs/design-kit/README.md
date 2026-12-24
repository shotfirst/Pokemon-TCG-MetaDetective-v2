# Design kit

The source of `app/static/css/ui-kit.css`. The parts are Untitled UI and shadcn/ui class strings (both MIT), compiled with Tailwind 4 and put on this app's own class names.

- `parts/`: which class string goes on which of our classes. `96-ranks.mjs` holds the button ranks.
- `brand.css`, `shadcn-theme.css`: our colours, corners and shadows.
- `../component-logic.md`: which part does which job, and why. Read it before adding a control.

To change a look: edit `parts/` or `brand.css`, never `ui-kit.css` itself. Then, in this folder:

    npm install
    node ship.mjs ../../app/static/css/ui-kit.css
