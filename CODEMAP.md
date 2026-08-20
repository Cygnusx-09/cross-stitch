# Code map — where everything lives

A plain-language tour of the `src/` folder, so you know what file to open when you
want to change something. (Technical detail for AI/devs is in `CLAUDE.md`.)

## The shape of it

The app has three jobs, kept in separate places:

1. **The screen + buttons** (panels, tools, palette) → React, in `App.jsx`.
2. **Drawing the stitches** on the canvas → plain Canvas drawing, also in `App.jsx`.
3. **The grid maths** (how big a stitch is, where it sits) → `lib/` and `techniques/`.

That separation is *why* adding a feature is usually cheap — a change normally
lives in just one of these layers.

## The files

```
src/
  App.jsx          The whole app: all the panels, the canvas, every button.
                   Big file — it's the "brain". Most feature work happens here.

  theme.js         The colour palette of the UI itself (the dark charcoal look).
                   Want to recolour a button or panel? It's the T object here.

  constants.js     Fixed values: the default thread colours, the cm/mm/inch
                   conversion numbers, the auto-naming tree list, undo limit.

  util.js          Tiny maths/format helpers (clamp a number, "3 min ago", etc.).

  components/
    Pill.jsx       The little inline-label input boxes (e.g. "10  CM W").
    HoldButton.jsx The "hold to clear" button that fills up as you press.
    icons.jsx      The 8 toolbar icons (draw, erase, select, layers, eye, lock…).

  lib/
    geometry.js    THE GRID MATHS. How many stitches fit, where each one sits.
    chart.js       The printable pattern (PNG export with numbers + colour key).
    store.js       Saving/loading your artworks (in the browser's database).

  techniques/      The "kind of stitch". Only cross-stitch ("jat") for now;
                   add a file here + list it to support more stitch types.
```

## "I want to change X — where do I go?"

- **A colour/spacing of the UI** → `theme.js`
- **A tool button, a panel, the canvas, a slider** → `App.jsx`
- **How stitches are sized or laid out** → `lib/geometry.js`
- **The printable pattern / export** → `lib/chart.js`
- **How designs are saved** → `lib/store.js`

## Known gaps (honest list)

- `App.jsx` is still large; the next tidy-up is splitting it into panel-sized
  pieces (left panel, right panel, gallery) — done carefully, verified in the
  browser.
- The big block of UI styling (CSS) still sits at the bottom of `App.jsx`.
- The "reference image" upload feature works but has **no button** to trigger it.
