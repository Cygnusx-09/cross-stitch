import React, { useEffect, useRef, useState } from 'react'
import { createHandTracker } from '../lib/handTracking'
import { makePointFilter } from '../lib/oneEuro'
import { T } from '../theme'
import { IconErase } from './icons'

// MediaPipe HandLandmarker indices.
const THUMB_TIP = 4
const INDEX_TIP = 8
const WRIST = 0
const MID_MCP = 9
const PALM_PTS = [0, 5, 9, 13, 17] // wrist + finger MCPs → stable palm centre

const PINCH_RATIO = 0.55 // pinch when (thumb↔index) / hand-scale below this
const DWELL_MS = 750 // mid-air hover time to activate a spatial button
const LOSS_GRACE = 6 // no-hand frames to tolerate before declaring the hand gone

// avionics-HUD palette for the overlay chrome (cream instrument panel, ink
// linework, one reserved red rule) — a deliberate FUI skin for spatial mode
const HUD = {
  bg: '#ffffff',
  ink: '#1f1d1a',
  line: 'rgba(31,29,26,0.72)',
  faint: 'rgba(31,29,26,0.34)',
}

// Spatial hand-draw overlay (fullscreen). The grid shows through underneath; we
// draw ONLY the hand skeleton (the webcam pixels are never shown — "video
// opacity zero") plus a large cursor and dwell-activated buttons sized for
// mid-air reach. Open palm = wipe-draw, pinch = erase. Buttons activate by
// dwelling the cursor on them (gesture-free → no Heisenberg/clutch problems);
// painting is suppressed while the cursor is over a button.
//
// apiRef.current (refreshed by App every render) provides:
//   getCanvasRect, paintAtClient(x,y,mode), beginSession, endSession,
//   undo, redo, clearCanvas, setColor(c), color, swatches[]
export default function HandDraw({ apiRef, brush = 1, cols = 0, rows = 0, cellMM = 0, onClose }) {
  const videoRef = useRef(null)
  const skelRef = useRef(null) // fullscreen skeleton canvas
  const cursorRef = useRef(null)
  const ringRef = useRef(null) // dwell-progress arc
  const barRef = useRef(null) // container of dwell targets
  const trackerRef = useRef(null)
  const sessionModeRef = useRef(null)
  const dwellRef = useRef({ el: null, t0: 0, firedEl: null })
  const ptFilterRef = useRef(makePointFilter()) // One Euro on the cursor point
  const skelSmoothRef = useRef(null) // EMA'd landmarks for a steady skeleton
  const lostRef = useRef(0) // consecutive no-hand frames (loss-debounce)
  const [status, setStatus] = useState('loading')
  const [errMsg, setErrMsg] = useState('')
  const [mode, setMode] = useState('draw') // for the on-screen indicator

  useEffect(() => {
    const video = videoRef.current
    const tracker = createHandTracker({
      video,
      onReady: () => setStatus('nohand'),
      onError: (err) => {
        setStatus('error')
        setErrMsg(err?.name === 'NotAllowedError'
          ? 'Camera permission denied.'
          : (err?.message || 'Could not start the camera.'))
      },
      onResult: handleResult,
    })
    trackerRef.current = tracker
    tracker.start()
    const onResize = sizeSkeleton
    sizeSkeleton()
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      endSession()
      tracker.stop()
    }
  }, [])

  function sizeSkeleton() {
    const cv = skelRef.current
    if (!cv) return
    cv.width = window.innerWidth
    cv.height = window.innerHeight
  }

  function endSession() {
    if (sessionModeRef.current) {
      apiRef.current?.endSession()
      sessionModeRef.current = null
    }
  }

  function handleResult(hand) {
    const api = apiRef.current
    if (!hand || !api) {
      // loss-debounce: detection flickers frame-to-frame, so don't react to a
      // brief dropout — freeze the last cursor/skeleton for a few frames and
      // only declare the hand gone once it's really gone
      lostRef.current += 1
      if (lostRef.current < LOSS_GRACE && api) return
      endSession()
      hideCursor()
      drawSkeleton(null)
      api?.clearHover()
      dwellRef.current = { el: null, t0: 0, firedEl: null }
      ptFilterRef.current = makePointFilter() // forget history → no warp on return
      skelSmoothRef.current = null
      setStatus((s) => (s === 'error' ? s : 'nohand'))
      return
    }
    lostRef.current = 0
    drawSkeleton(hand)
    setStatus((s) => (s === 'error' ? s : 'tracking'))

    const scale = dist(hand[WRIST], hand[MID_MCP]) || 1
    const pinch = dist(hand[THUMB_TIP], hand[INDEX_TIP]) / scale < PINCH_RATIO
    const m = pinch ? 'erase' : 'draw'
    setMode((prev) => (prev === m ? prev : m))

    const rect = api.getCanvasRect()
    if (!rect) return
    const raw = pinch ? mid(hand[THUMB_TIP], hand[INDEX_TIP]) : palmCentre(hand)
    // One Euro smoothing in normalized space, then map to client (mirror x)
    const now = performance.now()
    const sx = ptFilterRef.current.x(raw.x, now)
    const sy = ptFilterRef.current.y(raw.y, now)
    const cx = rect.left + (1 - sx) * rect.width
    const cy = rect.top + sy * rect.height

    const target = hitDwell(cx, cy)
    if (target) {
      // over a spatial button → suppress painting, run dwell-to-activate
      endSession()
      api.clearHover()
      runDwell(target)
      moveCursor(cx, cy, m, true)
    } else if (overBar(cx, cy)) {
      // anywhere over the toolbar (between buttons too) is a dead zone — the big
      // cursor must never lay beads while reaching for a control
      endSession()
      api.clearHover()
      dwellRef.current = { el: null, t0: 0, firedEl: null }
      setRing(0)
      moveCursor(cx, cy, m, true)
    } else {
      dwellRef.current = { el: null, t0: 0, firedEl: dwellRef.current.firedEl }
      setRing(0)
      if (sessionModeRef.current !== m) {
        endSession()
        api.beginSession(m)
        sessionModeRef.current = m
      }
      api.paintAtClient(cx, cy, m)
      api.hoverAtClient(cx, cy) // footprint reticle on the target cells
      moveCursor(cx, cy, m, false)
    }
  }

  // ---- dwell-to-activate -----------------------------------------------------
  function overBar(x, y) {
    const bar = barRef.current
    if (!bar) return false
    const r = bar.getBoundingClientRect()
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
  }
  function hitDwell(x, y) {
    const bar = barRef.current
    if (!bar) return null
    for (const el of bar.querySelectorAll('[data-dwell]')) {
      const r = el.getBoundingClientRect()
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el
    }
    return null
  }

  function runDwell(el) {
    const d = dwellRef.current
    const now = performance.now()
    if (d.el !== el) { d.el = el; d.t0 = now; if (d.firedEl !== el) d.firedEl = null }
    if (d.firedEl === el) { setRing(1); return } // already fired; wait for leave
    const p = Math.min(1, (now - d.t0) / DWELL_MS)
    setRing(p)
    if (p >= 1) {
      activate(el)
      // repeat targets (brush ±) re-arm while held so you can ramp the value;
      // everything else fires once until the cursor leaves
      if (el.dataset.repeat) d.t0 = now
      else d.firedEl = el
    }
  }

  function activate(el) {
    const api = apiRef.current
    const action = el.dataset.action
    const color = el.dataset.color
    if (color) return api?.setColor(color)
    if (action === 'brush-') return api?.setBrush((api.brush || 1) - 1)
    if (action === 'brush+') return api?.setBrush((api.brush || 1) + 1)
    // "+" = more grid → smaller cell; "−" = fewer → larger cell
    if (action === 'grid-') return api?.setCellMM((api.cellMM || 2) + 0.5)
    if (action === 'grid+') return api?.setCellMM((api.cellMM || 2) - 0.5)
    if (action === 'undo') return api?.undo()
    if (action === 'redo') return api?.redo()
    if (action === 'clear') return api?.clearCanvas()
    if (action === 'exit') return onClose()
  }

  function setRing(p) {
    const c = ringRef.current
    if (!c) return
    const C = 2 * Math.PI * 18
    c.style.strokeDashoffset = `${C * (1 - p)}`
    c.style.opacity = p > 0.01 ? '1' : '0'
  }

  function moveCursor(x, y, m, overUI) {
    const el = cursorRef.current
    if (!el) return
    el.style.display = 'block'
    el.style.left = `${x}px`
    el.style.top = `${y}px`
    el.dataset.mode = overUI ? 'ui' : m
  }
  function hideCursor() {
    if (cursorRef.current) cursorRef.current.style.display = 'none'
    setRing(0)
  }

  // ---- skeleton (no webcam pixels) — thin avionics linework with tick joints --
  function drawSkeleton(hand) {
    const cv = skelRef.current
    const api = apiRef.current
    if (!cv || !api) return
    const ctx = cv.getContext('2d')
    ctx.clearRect(0, 0, cv.width, cv.height)
    if (!hand) { skelSmoothRef.current = null; return }
    const rect = api.getCanvasRect()
    if (!rect) return

    // EMA the landmarks so the drawn hand doesn't shimmer
    const prev = skelSmoothRef.current
    const a = 0.4
    const sm = hand.map((p, i) => prev
      ? { x: prev[i].x + a * (p.x - prev[i].x), y: prev[i].y + a * (p.y - prev[i].y) }
      : { x: p.x, y: p.y })
    skelSmoothRef.current = sm

    const v = trackerRef.current?.getVision?.()
    const toX = (lm) => rect.left + (1 - lm.x) * rect.width
    const toY = (lm) => rect.top + lm.y * rect.height
    const conns = v?.HAND_CONNECTIONS || FALLBACK_CONNECTIONS
    ctx.lineWidth = 1.4
    ctx.strokeStyle = HUD.line
    ctx.beginPath()
    for (const c of conns) {
      const aPt = sm[c.start ?? c[0]]
      const bPt = sm[c.end ?? c[1]]
      if (!aPt || !bPt) continue
      ctx.moveTo(toX(aPt), toY(aPt))
      ctx.lineTo(toX(bPt), toY(bPt))
    }
    ctx.stroke()
    // joints as small tick-crosses; fingertips as accent squares (FUI marks)
    for (let i = 0; i < sm.length; i++) {
      const x = toX(sm[i]); const y = toY(sm[i])
      const tip = i === INDEX_TIP || i === THUMB_TIP
      if (tip) {
        ctx.strokeStyle = T.accent
        ctx.lineWidth = 1.6
        ctx.strokeRect(x - 4, y - 4, 8, 8)
      } else {
        ctx.strokeStyle = HUD.ink
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(x - 3, y); ctx.lineTo(x + 3, y)
        ctx.moveTo(x, y - 3); ctx.lineTo(x, y + 3)
        ctx.stroke()
      }
    }
  }

  const swatches = apiRef.current?.swatches || []
  const curColor = apiRef.current?.color

  const stateLabel = status === 'tracking' ? 'LOCK'
    : status === 'nohand' ? 'NO SIG'
    : status === 'error' ? 'ERR' : 'INIT'

  return (
    <>
      {/* webcam — opacity zero (never displayed; only the skeleton is drawn) */}
      <video ref={videoRef} playsInline muted style={{ position: 'fixed', opacity: 0, width: 1, height: 1, pointerEvents: 'none' }} />
      <canvas ref={skelRef} className="handSkel" />

      {/* crosshair reticle with dwell arc */}
      <div ref={cursorRef} className="handCursor">
        <svg className="dwellRing" viewBox="0 0 48 48">
          <circle ref={ringRef} cx="24" cy="24" r="18" />
        </svg>
        <span className="chH" /><span className="chV" /><span className="chBox" />
      </div>

      {/* top instrument strip — TRK · MODE · GRID (avionics HUD header) */}
      <div className="hudTop">
        <div className="hudCell left">
          <span className="handDot" data-status={status} />
          <span className="hudKey">TRK</span>
          <span className="hudVal">{stateLabel}</span>
        </div>
        <div className="hudCell center">
          {status === 'tracking' ? (
            <>
              <span className="hudMode" data-mode={mode}>{mode === 'erase' ? 'ERASE' : 'DRAW'}</span>
              <span className="hudSub">{mode === 'erase' ? '/ PINCH' : '/ OPEN PALM'}</span>
            </>
          ) : (
            <span className="hudSub big">
              {status === 'error' ? errMsg
                : status === 'nohand' ? 'RAISE HAND INTO VIEW'
                : 'ALLOW CAMERA ACCESS…'}
            </span>
          )}
        </div>
        <div className="hudCell right">
          <div className="hudBox">
            <span className="hudKey">GRID</span>
            <b>{cols}×{rows}</b>
          </div>
        </div>
      </div>
      <div className="hudRule top" />

      {/* spatial controls — dwell-activated, also mouse-clickable */}
      <div className="hudRule bot" />
      <div ref={barRef} className="handBar">
        <div className="colorRail">
          {swatches.map((c) => (
            <button
              key={c}
              data-dwell data-color={c}
              className={`spatSwatch ${c === curColor ? 'on' : ''}`}
              style={{ background: c }}
              onClick={() => apiRef.current?.setColor(c)}
              title={c}
            />
          ))}
        </div>
        <div className="actionRow">
          <div className="stepGroup">
            <button data-dwell data-repeat data-action="brush-" className="spatBtn stepBtn" onClick={() => apiRef.current?.setBrush(brush - 1)} title="Smaller brush">−</button>
            <div className="readout"><b>{brush}</b><span>BRUSH</span></div>
            <button data-dwell data-repeat data-action="brush+" className="spatBtn stepBtn" onClick={() => apiRef.current?.setBrush(brush + 1)} title="Bigger brush">+</button>
          </div>
          <div className="stepGroup">
            <button data-dwell data-repeat data-action="grid-" className="spatBtn stepBtn" onClick={() => apiRef.current?.setCellMM(cellMM + 0.5)} title="Fewer, larger cells">−</button>
            <div className="readout wide"><b>{cols}×{rows}</b><span>GRID · {cellMM}MM</span></div>
            <button data-dwell data-repeat data-action="grid+" className="spatBtn stepBtn" onClick={() => apiRef.current?.setCellMM(cellMM - 0.5)} title="More, smaller cells">+</button>
          </div>
          <button data-dwell data-action="undo" className="spatBtn" onClick={() => apiRef.current?.undo()}>↶<span>UNDO</span></button>
          <button data-dwell data-action="redo" className="spatBtn" onClick={() => apiRef.current?.redo()}>↷<span>REDO</span></button>
          <button data-dwell data-action="clear" className="spatBtn" onClick={() => apiRef.current?.clearCanvas()}><IconErase /><span>CLEAR</span></button>
          <button data-dwell data-action="exit" className="spatBtn exit" onClick={onClose}>✕<span>EXIT</span></button>
        </div>
      </div>

      <style jsx>{`
        .handSkel {
          position: fixed; inset: 0; width: 100vw; height: 100vh;
          pointer-events: none; z-index: 55;
        }
        /* thin red rules top & bottom, like the instrument bezel */
        .hudRule {
          position: fixed; left: 0; right: 0; height: 1px;
          background: ${T.accent}; opacity: 0.85; z-index: 78;
        }
        .hudRule.top { top: 66px; }
        .hudRule.bot { bottom: 236px; }

        .hudTop {
          position: fixed; top: 0; left: 0; right: 0; height: 66px;
          display: grid; grid-template-columns: 1fr 1fr 1fr; align-items: center;
          padding: 0 40px; z-index: 80;
          font-family: ${T.mono}; color: ${HUD.ink};
        }
        .hudCell { display: flex; align-items: center; gap: 12px; }
        .hudCell.center { justify-content: center; }
        .hudCell.right { justify-content: flex-end; }
        .hudKey {
          font-size: 11px; letter-spacing: 0.18em; color: ${HUD.faint};
        }
        .hudVal { font-size: 13px; letter-spacing: 0.12em; font-weight: 700; }
        .hudMode {
          font-size: 24px; letter-spacing: 0.16em; font-weight: 700;
        }
        .hudMode[data-mode='erase'] { color: ${T.accent}; }
        .hudSub {
          font-size: 11px; letter-spacing: 0.16em; color: ${HUD.faint};
        }
        .hudSub.big { font-size: 13px; color: ${HUD.ink}; }
        .hudBox {
          display: flex; flex-direction: column; align-items: flex-end;
          border: 1px solid ${HUD.line}; background: ${HUD.bg};
          padding: 5px 12px; line-height: 1.15;
        }
        .hudBox b { font-size: 18px; letter-spacing: 0.06em; }
        .handDot { width: 9px; height: 9px; border-radius: 50%; background: ${HUD.faint}; }
        .handDot[data-status='tracking'] { background: ${HUD.ink}; }
        .handDot[data-status='error'] { background: ${T.accent}; }

        .handBar {
          position: fixed; left: 0; right: 0; bottom: 0;
          display: flex; flex-direction: column; align-items: center; gap: 34px;
          padding: 34px 40px 40px; z-index: 80;
          background: linear-gradient(to top, #fff 60%, rgba(255,255,255,0));
          font-family: ${T.mono};
        }
        /* roomy gaps: the hand cursor is large, so clusters/targets sit far
           apart to avoid accidental dwell on a neighbour */
        .colorRail { display: flex; gap: 28px; }
        .spatSwatch {
          width: 52px; height: 52px; border: 1px solid ${HUD.line}; cursor: pointer;
          border-radius: 0; padding: 0;
        }
        .spatSwatch.on { outline: 2px solid ${T.accent}; outline-offset: 3px; }
        .actionRow { display: flex; gap: 46px; align-items: stretch; }
        .spatBtn {
          width: 104px; height: 92px;
          display: flex; flex-direction: column; align-items: center;
          justify-content: center; gap: 9px;
          background: ${HUD.bg}; border: 1px solid ${HUD.line}; cursor: pointer;
          font-family: ${T.mono}; color: ${HUD.ink};
          font-size: 26px; letter-spacing: 0.04em;
        }
        .spatBtn :global(svg) { width: 26px; height: 26px; }
        .spatBtn span { font-size: 10px; letter-spacing: 0.12em; }
        .spatBtn.exit { color: ${T.accent}; border-color: ${T.accent}; }

        .stepGroup {
          display: flex; align-items: stretch;
          border: 1px solid ${HUD.line}; background: ${HUD.bg};
        }
        .stepGroup .stepBtn { width: 66px; height: 92px; border: none; font-size: 32px; }
        .readout {
          display: flex; flex-direction: column; align-items: center;
          justify-content: center; width: 78px;
          border-left: 1px solid ${HUD.line}; border-right: 1px solid ${HUD.line};
          color: ${HUD.ink};
        }
        .readout b { font-size: 28px; line-height: 1; }
        .readout.wide { width: 124px; }
        .readout.wide b { font-size: 20px; }
        .readout span {
          font-size: 9px; letter-spacing: 0.1em; color: ${HUD.faint}; margin-top: 6px;
        }

        /* crosshair reticle */
        .handCursor {
          position: fixed; display: none;
          width: 48px; height: 48px; margin-left: -24px; margin-top: -24px;
          pointer-events: none; z-index: 90; color: ${HUD.ink};
        }
        .handCursor[data-mode='erase'], .handCursor[data-mode='ui'] { color: ${T.accent}; }
        .chH, .chV, .chBox { position: absolute; background: currentColor; }
        .chH { left: 0; right: 0; top: 50%; height: 1.5px; transform: translateY(-50%); }
        .chV { top: 0; bottom: 0; left: 50%; width: 1.5px; transform: translateX(-50%); }
        .chBox {
          left: 50%; top: 50%; width: 10px; height: 10px; background: none;
          border: 1.5px solid currentColor; transform: translate(-50%, -50%);
        }
        .dwellRing {
          position: absolute; inset: 0; width: 48px; height: 48px;
          transform: rotate(-90deg);
        }
        .dwellRing circle {
          fill: none; stroke: ${T.accent}; stroke-width: 2.5;
          stroke-dasharray: ${2 * Math.PI * 18};
          stroke-dashoffset: ${2 * Math.PI * 18};
          stroke-linecap: butt; opacity: 0;
        }
      `}</style>
    </>
  )
}

function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y) }
function mid(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }
function palmCentre(hand) {
  let x = 0, y = 0
  for (const i of PALM_PTS) { x += hand[i].x; y += hand[i].y }
  return { x: x / PALM_PTS.length, y: y / PALM_PTS.length }
}

// MediaPipe hand connections (used if the module constant isn't exposed).
const FALLBACK_CONNECTIONS = [
  [0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],
  [9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17],
]
