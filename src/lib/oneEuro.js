// One Euro filter (Casiez, Roussel & Vogel, CHI 2012) — the standard low-latency
// filter for noisy interactive input. It adapts: at low hand speed it smooths
// hard (kills jitter while hovering/drawing slowly); as you move faster it lets
// the cutoff rise so it doesn't lag behind. Far better than a fixed EMA for a
// hand cursor.
//
// makeOneEuro() returns filter(value, timestampMs). One instance per signal
// (so x and y get their own).
export function makeOneEuro({ minCutoff = 1.5, beta = 0.03, dcutoff = 1.0 } = {}) {
  let xPrev = null
  let dxPrev = 0
  let tPrev = null
  const alpha = (cutoff, dt) => {
    const tau = 1 / (2 * Math.PI * cutoff)
    return 1 / (1 + tau / dt)
  }
  return function filter(x, t) {
    if (xPrev === null || tPrev === null) {
      xPrev = x; tPrev = t; dxPrev = 0
      return x
    }
    const dt = Math.max(1e-3, (t - tPrev) / 1000)
    tPrev = t
    const dx = (x - xPrev) / dt
    const aD = alpha(dcutoff, dt)
    const dxHat = aD * dx + (1 - aD) * dxPrev
    dxPrev = dxHat
    const cutoff = minCutoff + beta * Math.abs(dxHat)
    const a = alpha(cutoff, dt)
    const xHat = a * x + (1 - a) * xPrev
    xPrev = xHat
    return xHat
  }
}

// reset helper: make a fresh pair for a 2D point
export function makePointFilter(opts) {
  return { x: makeOneEuro(opts), y: makeOneEuro(opts) }
}
