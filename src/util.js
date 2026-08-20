// Small pure helpers shared across the app (no React, no state).
import { TREE_NAMES } from './constants'

// the filled-bead store is a Map keyed by this "col,row" string
export const key = (c, r) => `${c},${r}`

// round to 2 decimals (used by the unit display converters)
export const round2 = (x) => Math.round(x * 100) / 100

// clamp a number into [lo, hi]; NaN falls back to lo
export function clampNum(v, lo, hi) {
  if (isNaN(v)) return lo
  return Math.min(hi, Math.max(lo, v))
}

// The view transform is: screen = scale · R(rot) · doc + (tx,ty), where R is a
// rotation. This inverts it so every screen↔document conversion (drawing,
// hit-test, pinch, zoom) stays correct once the canvas can be rotated.
export function screenToDoc(sx, sy, v) {
  const dx = sx - v.tx
  const dy = sy - v.ty
  const c = Math.cos(v.rot || 0)
  const s = Math.sin(v.rot || 0)
  return { x: (c * dx + s * dy) / v.scale, y: (-s * dx + c * dy) / v.scale }
}

// short "last edited" label for the gallery
export function timeAgo(ts) {
  if (!ts) return '—'
  const s = Math.floor((Date.now() - ts) / 1000)
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} hr ago`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d} day${d > 1 ? 's' : ''} ago`
  return new Date(ts).toLocaleDateString()
}

// pick the next unused forest name (then "Oak 2", "Oak 3"… once exhausted)
export function nextTreeName(usedNames) {
  const used = new Set(usedNames)
  for (const t of TREE_NAMES) if (!used.has(t)) return t
  for (let n = 2; ; n++) for (const t of TREE_NAMES) if (!used.has(`${t} ${n}`)) return `${t} ${n}`
}
