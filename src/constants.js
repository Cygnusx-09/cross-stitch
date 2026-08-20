// App-wide constant values (no logic — see util.js for helper functions).

// localStorage keys. STORAGE_KEY holds saved colour palettes; the two DESIGN
// keys are the OLD pre-IndexedDB storage, still read once by the localStorage→
// IndexedDB migration in App.jsx (don't delete — they're how old work is found).
export const STORAGE_KEY = 'beadwork3_palettes_v1'
export const DESIGN_KEY = 'beadwork3_design_v1'
export const DESIGNS_KEY = 'beadwork3_designs_v1' // named design slots

// Default preset: a bold high-contrast set (2026-06-19) — red, cobalt, emerald,
// amber, ink-indigo. Saturated thread colours that pop on the grey grid.
// (Thread colours may be rich; only the UI chrome must stay muted, spec §7.5.)
export const DEFAULT_PALETTE = ['#E62B4A', '#0E73C4', '#16A06A', '#F4B400', '#1B1B2F']

// Unit conversion: canvas size is stored in cm and cell size in mm (the physical
// model the geometry uses); the UI shows both in whichever DISPLAY unit is
// picked. mm is the common base — see the canvas/cell converters in App.jsx.
export const MM_PER = { mm: 1, cm: 10, in: 25.4 }
export const UNIT_LABEL = { mm: 'mm', cm: 'cm', in: 'in' }

// undo steps kept (one stroke / fill / selection op = one step)
export const HISTORY_MAX = 50

// New artworks auto-name from the forest (Morii = forest). Pick the next unused
// name; once the list is exhausted, append a number ("Oak 2"…). Rename anytime.
export const TREE_NAMES = [
  'Oak', 'Willow', 'Cedar', 'Birch', 'Rowan', 'Alder', 'Hazel', 'Aspen', 'Maple',
  'Elm', 'Pine', 'Holly', 'Hawthorn', 'Juniper', 'Linden', 'Spruce', 'Larch',
  'Beech', 'Ash', 'Yew', 'Fern', 'Moss', 'Ivy', 'Bramble', 'Thicket', 'Glade',
]
