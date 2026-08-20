// Technique registry. One artwork = one technique; the grid is the only thing
// that differs between techniques. Each technique supplies geometry, cell shape,
// flood-fill neighbours and pattern/placement parity; App.jsx and the chart
// renderer call through the active technique instead of hard-coding grid math.
// The shared geometry-method factory lives in ./defineTechnique.
//
// This is the Jat cross-stitch tool: jat is the only technique. To add another
// weave, create a new module here (see jat.js + defineTechnique.js) and add it
// to the TECHNIQUES array. (The old beadwork techniques were removed; see git
// history if you need the 3-bead / 1-bead lattice maths.)
import jat from './jat'

export const TECHNIQUES = [jat]
export const DEFAULT_TECHNIQUE = 'jat'

export function getTechnique(id) {
  return TECHNIQUES.find((t) => t.id === id) || jat
}
