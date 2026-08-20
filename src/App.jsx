import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { getTechnique, DEFAULT_TECHNIQUE, TECHNIQUES } from './techniques'
import { renderFullChart, renderLegend, rasterScale } from './lib/chart'
import {
  listArtworks,
  getArtwork,
  putArtwork,
  deleteArtwork as dbDeleteArtwork,
  getMeta,
  setMeta,
} from './lib/store'
import { T } from './theme'
import {
  STORAGE_KEY, DESIGN_KEY, DESIGNS_KEY, DEFAULT_PALETTE,
  MM_PER, UNIT_LABEL, HISTORY_MAX,
} from './constants'
import { key, round2, clampNum, screenToDoc, timeAgo, nextTreeName } from './util'
import { Pill } from './components/Pill'
import { HoldButton } from './components/HoldButton'
import {
  IconDraw, IconErase, IconSelect, IconLayers,
  IconEye, IconEyeOff, IconLock, IconUnlock, IconHand,
} from './components/icons'
import HandDraw from './components/HandDraw'

export default function Home() {
  // ---- technique ----
  // One artwork = one technique, FIXED for that artwork (no mid-artwork
  // switching — changing technique starts a new artwork). The technique supplies
  // the grid (the only thing that differs); everything else is shared. Chosen
  // saved designs carry the technique. Only one technique exists (cross-stitch),
  // so there's no chooser — "New artwork" creates one directly.
  const [techniqueId, setTechniqueId] = useState(DEFAULT_TECHNIQUE)
  const tech = useMemo(() => getTechnique(techniqueId), [techniqueId])

  // ---- physical model ----
  // Two fixed bead sizes, both 4:5 ratio (width:height). Stated size = bead width.
  const [beadMM, setBeadMM] = useState({ w: 2, h: 2 }) // 2 mm square cell default (denser grid; ~12.7-count aida)
  const [canvasCm, setCanvasCm] = useState({ w: 10, h: 7 }) // physical canvas (cm)

  // display unit for BOTH canvas + cell inputs (storage stays cm / mm). Canvas
  // is stored in cm, cell in mm; these convert to/from the chosen unit so the
  // pills, labels and status bar all read in cm, mm or inches.
  const [unit, setUnit] = useState('cm')
  const canvasToU = (cm) => round2((cm * 10) / MM_PER[unit]) // cm → display
  const canvasFromU = (v) => (v * MM_PER[unit]) / 10 // display → cm
  const cellToU = (mm) => round2(mm / MM_PER[unit]) // mm → display
  const cellFromU = (v) => v * MM_PER[unit] // display → mm
  const unitStep = unit === 'in' ? 0.25 : unit === 'cm' ? 0.5 : 1

  // derived bead/row counts from the physical sizes (same packing as screen)
  const { cols, rows } = useMemo(
    () =>
      tech.beadCountFromCm({
        canvasWcm: canvasCm.w,
        canvasHcm: canvasCm.h,
        beadWmm: beadMM.w,
        beadHmm: beadMM.h,
      }),
    [canvasCm, beadMM, tech]
  )

  // ---- rendering size ----
  // Bead px is tied to PHYSICAL mm (× SCREEN_PXMM), so the artboard size tracks the
  // cm canvas, NOT the bead count. Changing bead size then changes density (how many
  // beads fit), while the canvas stays the size set in cm. Zoom/pan is a view
  // transform, so the canvas element always matches the viewport (no 16k-px limit).
  const SCREEN_PXMM = 8 // screen px per physical mm
  const Bw = beadMM.w * SCREEN_PXMM
  const Bh = beadMM.h * SCREEN_PXMM

  const geo = useMemo(
    () => tech.makeGeometry({ Bw, Bh, cols, rows }),
    [Bw, Bh, cols, rows, tech]
  )

  // view transform: screen px = scale · R(rot) · doc + t.  rot (radians) lets the
  // canvas be rotated with a two-finger twist. viewport = pasteboard size.
  const [view, setView] = useState({ scale: 1, tx: 0, ty: 0, rot: 0 })
  const [viewport, setViewport] = useState({ w: 1, h: 1 })

  // ---- design data ----
  // The design is a STACK of layers (array order = bottom→top; index 0 is the
  // bottom). Each layer is its own bead Map. `beads`/`beadsRef` mirror the
  // ACTIVE layer, so every existing edit path (strokes, fill, selection,
  // pattern, duplicate) keeps operating on a single Map; writes are synced back
  // into the active layer entry. Where two visible layers fill the same node
  // the TOP one wins (a woven bead is one solid colour — no blending).
  const uid = () => Math.random().toString(36).slice(2, 9)
  const makeLayer = (name, beadMap = new Map()) => ({
    id: uid(), name, visible: true, locked: false, beads: beadMap,
  })
  const firstLayerRef = useRef(null)
  if (!firstLayerRef.current) firstLayerRef.current = makeLayer('Layer 1')
  const [layers, setLayers] = useState(() => [firstLayerRef.current])
  const [activeId, setActiveId] = useState(() => firstLayerRef.current.id)
  const [beads, setBeads] = useState(() => firstLayerRef.current.beads)
  const [showLayers, setShowLayers] = useState(false)
  const [tool, setTool] = useState('draw') // draw | erase | select
  const [color, setColor] = useState('#E62B4A') // starts on the palette's red
  const [brush, setBrush] = useState(1) // brush radius in beads
  const [recentColors, setRecentColors] = useState([]) // up to 5 recently used
  const [selection, setSelection] = useState(() => new Set()) // selected bead keys
  const [marquee, setMarquee] = useState(null) // live select rectangle (doc coords)

  const pushRecent = useCallback((c) => {
    setRecentColors((prev) => [c, ...prev.filter((x) => x !== c)].slice(0, 5))
  }, [])

  // ---- undo / redo ----
  // History stores whole bead Maps (they're replaced immutably, so pushing the
  // old reference is free). Strokes snapshot once at pointer-down (endDrag
  // commits it only if the stroke changed something); one-shot edits (fill,
  // selection ops, clear) go through `commit`, which snapshots only on change.
  const beadsRef = useRef(beads)
  // Live mirrors of the layer stack + active id, updated SYNCHRONOUSLY by the
  // layer writers below (React state lags behind fast pencil events). beadsRef
  // is always the active layer's Map; layersRef is the whole stack.
  const layersRef = useRef(null)
  if (!layersRef.current) layersRef.current = layers
  const activeIdRef = useRef(activeId)
  // the active layer can be edited only when it is visible and unlocked; the
  // ref lets pointer handlers (closures) read the latest value
  const canEditRef = useRef(true)
  const undoStack = useRef([])
  const redoStack = useRef([])
  const strokeBase = useRef(null) // beads Map at stroke start
  const patternBaseRef = useRef(null) // beads before the last pattern apply (see makePattern)

  // Repaint the canvas straight from beadsRef on the next animation frame —
  // no React render. Pencil strokes go through this: re-rendering the whole
  // component tree per pointer event (120–240Hz) churned enough memory to get
  // the tab killed on iPad Safari.
  const rafRef = useRef(0)
  const drawRef = useRef(null) // latest drawScene (assigned every render below)
  const requestRedraw = useCallback(() => {
    if (rafRef.current) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      const canvas = canvasRef.current
      if (canvas && drawRef.current) drawRef.current(canvas.getContext('2d'))
    })
  }, [])

  // SINGLE write path for the design Map. beadsRef is advanced SYNCHRONOUSLY,
  // never via an effect: React renders lag behind fast pencil events, so a new
  // stroke reading render-time state could start from a stale Map and wipe the
  // previous stroke. Everything that changes beads must go through applyBeads.
  // silent = repaint only (strokes); endDrag syncs React state once per stroke.
  // Write the active layer's new bead Map into the live stack too. Deferred for
  // silent strokes (rebuilding the array 240×/s would defeat the rAF path) —
  // endDrag calls syncActiveLayer once at stroke end to commit it to React.
  const writeActiveLayer = (map) => {
    const nl = layersRef.current.map((l) =>
      l.id === activeIdRef.current ? { ...l, beads: map } : l
    )
    layersRef.current = nl
    return nl
  }
  const syncActiveLayer = () => setLayers(writeActiveLayer(beadsRef.current))

  const applyBeads = useCallback((next, silent = false) => {
    if (typeof next === 'function') next = next(beadsRef.current)
    if (next === beadsRef.current) return
    beadsRef.current = next
    patternBaseRef.current = null // any normal edit ends pattern layout-swapping
    if (silent) requestRedraw()
    else {
      setBeads(next)
      setLayers(writeActiveLayer(next))
    }
  }, [requestRedraw])

  // A history entry is a whole-document snapshot { layers, activeId }. Layer
  // bead Maps are immutable (replaced on change), so a snapshot just shares the
  // unchanged Map references — cheap, like the single-Map snapshots before.
  // currentDoc reads the LIVE refs (never stale React state).
  const currentDoc = () => ({ layers: layersRef.current, activeId: activeIdRef.current })
  const docBeads = (doc) => {
    let t = 0
    for (const l of doc.layers) t += l.beads.size
    return t
  }

  // Restore a document snapshot into both the live refs and React state.
  const applyDoc = (doc) => {
    layersRef.current = doc.layers
    const active = doc.layers.find((l) => l.id === doc.activeId) || doc.layers[0]
    activeIdRef.current = active ? active.id : null
    beadsRef.current = active ? active.beads : new Map()
    patternBaseRef.current = null
    setLayers(doc.layers)
    setActiveId(activeIdRef.current)
    setBeads(beadsRef.current)
    setSelection(new Set())
    setPlacing(null)
  }

  // History is capped by TOTAL stored beads (across all layers) as well as
  // steps: 50 snapshots of a dense full-canvas design is hundreds of MB —
  // enough for iPad Safari to kill the tab. At least one step always stays.
  const HISTORY_BEAD_BUDGET = 250000
  const pushHistory = (prevDoc) => {
    const st = undoStack.current
    st.push(prevDoc)
    redoStack.current = []
    let total = 0
    for (const d of st) total += docBeads(d)
    while (st.length > HISTORY_MAX || (st.length > 1 && total > HISTORY_BEAD_BUDGET)) {
      total -= docBeads(st[0])
      st.shift()
    }
  }

  const commit = useCallback((updater) => {
    const prev = beadsRef.current
    const next = updater(prev)
    if (next === prev) return
    pushHistory(currentDoc())
    applyBeads(next)
  }, [applyBeads])

  const undo = useCallback(() => {
    if (!undoStack.current.length) return
    redoStack.current.push(currentDoc())
    applyDoc(undoStack.current.pop())
  }, [])
  const redo = useCallback(() => {
    if (!redoStack.current.length) return
    undoStack.current.push(currentDoc())
    applyDoc(redoStack.current.pop())
  }, [])

  // ---- layer operations ----------------------------------------------------
  // Content changes (add/delete/duplicate/merge/reorder) are one undo step
  // each; metadata toggles (visibility/lock/rename/switch-active) are not.
  const switchLayer = (id) => {
    const l = layersRef.current.find((x) => x.id === id)
    if (!l || id === activeIdRef.current) return
    activeIdRef.current = id
    beadsRef.current = l.beads
    setActiveId(id)
    setBeads(l.beads)
    setSelection(new Set()) // selection keys belong to the old active layer
    setPlacing(null)
    patternBaseRef.current = null
  }

  const makeActive = (l) => {
    activeIdRef.current = l.id
    beadsRef.current = l.beads
    setActiveId(l.id)
    setBeads(l.beads)
  }

  const addLayer = () => {
    pushHistory(currentDoc())
    const l = makeLayer(`Layer ${layersRef.current.length + 1}`)
    const idx = layersRef.current.findIndex((x) => x.id === activeIdRef.current)
    const nl = [...layersRef.current]
    nl.splice(idx + 1, 0, l) // insert just above the active layer
    layersRef.current = nl
    setLayers(nl)
    makeActive(l)
    setSelection(new Set())
    setPlacing(null)
  }

  const duplicateLayer = (id) => {
    pushHistory(currentDoc())
    const idx = layersRef.current.findIndex((l) => l.id === id)
    const src = layersRef.current[idx]
    const copy = { ...makeLayer(`${src.name} copy`, new Map(src.beads)), visible: src.visible }
    const nl = [...layersRef.current]
    nl.splice(idx + 1, 0, copy)
    layersRef.current = nl
    setLayers(nl)
    makeActive(copy)
    setSelection(new Set())
    setPlacing(null)
  }

  const deleteLayer = (id) => {
    if (layersRef.current.length <= 1) return // always keep at least one layer
    pushHistory(currentDoc())
    const nl = layersRef.current.filter((l) => l.id !== id)
    layersRef.current = nl
    setLayers(nl)
    if (activeIdRef.current === id) makeActive(nl[nl.length - 1])
    setSelection(new Set())
    setPlacing(null)
  }

  // Merge a layer DOWN into the one below it; top-wins, so the upper layer's
  // beads overwrite the lower's where they share a node.
  const mergeDown = (id) => {
    const idx = layersRef.current.findIndex((l) => l.id === id)
    if (idx <= 0) return // nothing below to merge into
    pushHistory(currentDoc())
    const upper = layersRef.current[idx]
    const lower = layersRef.current[idx - 1]
    const merged = new Map(lower.beads)
    for (const [k, v] of upper.beads) merged.set(k, v)
    const lowerMerged = { ...lower, beads: merged }
    const nl = [...layersRef.current]
    nl[idx - 1] = lowerMerged
    nl.splice(idx, 1)
    layersRef.current = nl
    setLayers(nl)
    makeActive(lowerMerged)
    setSelection(new Set())
    setPlacing(null)
  }

  // dir +1 = move up toward the top, -1 = down toward the bottom
  const moveLayer = (id, dir) => {
    const idx = layersRef.current.findIndex((l) => l.id === id)
    const j = idx + dir
    if (j < 0 || j >= layersRef.current.length) return
    pushHistory(currentDoc())
    const nl = [...layersRef.current]
    const [m] = nl.splice(idx, 1)
    nl.splice(j, 0, m)
    layersRef.current = nl
    setLayers(nl)
  }

  const renameLayer = (id, name) => {
    const nl = layersRef.current.map((l) => (l.id === id ? { ...l, name } : l))
    layersRef.current = nl
    setLayers(nl)
  }
  const toggleVisible = (id) => {
    const nl = layersRef.current.map((l) => (l.id === id ? { ...l, visible: !l.visible } : l))
    layersRef.current = nl
    setLayers(nl)
    requestRedraw()
  }
  const toggleLock = (id) => {
    const nl = layersRef.current.map((l) => (l.id === id ? { ...l, locked: !l.locked } : l))
    layersRef.current = nl
    setLayers(nl)
  }

  const activeLayer = layers.find((l) => l.id === activeId) || null
  const canEdit = !!activeLayer && activeLayer.visible && !activeLayer.locked
  canEditRef.current = canEdit

  // Per-cell tilt (radians) — defined by the technique (3-bead woven tilt /
  // 1-bead upright). See each module's tiltFor.
  const tiltFor = useCallback(
    (col, row) => tech.tiltFor(col, row),
    [tech]
  )

  // ---- background ----
  // On screen the canvas always has a real background (solid colour or image);
  // transparency is purely an EXPORT choice (exportBg below).
  const [bg, setBg] = useState({ type: 'solid', color: '#FFFFFF', image: null })
  const bgImgRef = useRef(null)

  // Background-image placement: offset (doc px) + scale on top of the cover
  // fit, so the reference design can be positioned under the beads. While
  // bgAdjust is on, canvas gestures move/resize the IMAGE instead of painting.
  const [bgT, setBgT] = useState({ x: 0, y: 0, scale: 1 })
  const [bgShown, setBgShown] = useState(true) // hide ⇒ falls back to the solid colour
  const [bgAdjust, setBgAdjust] = useState(false)
  const bgAdjustRef = useRef(false)
  bgAdjustRef.current = bgAdjust

  // resize the image by `factor` keeping the doc point under (sx,sy) fixed
  const imageZoomAt = (factor, sx, sy) => {
    const m = screenToDoc(sx, sy, view)
    setBgT((t) => {
      const ns = clampNum(t.scale * factor, 0.2, 8)
      const ff = ns / t.scale
      const cx = geo.width / 2 + t.x
      const cy = geo.height / 2 + t.y
      return {
        scale: ns,
        x: m.x - (m.x - cx) * ff - geo.width / 2,
        y: m.y - (m.y - cy) * ff - geo.height / 2,
      }
    })
  }
  const imageZoomAtRef = useRef(imageZoomAt)
  imageZoomAtRef.current = imageZoomAt

  // ---- printed-chart settings ----
  const [printBeadMm] = useState(8) // fixed bead size on paper (mm) — no UI knob yet
  const [exportBg, setExportBg] = useState('transparent') // transparent | screen
  const beadRatio = beadMM.h / beadMM.w

  // ---- palettes ----
  const [palette, setPalette] = useState(DEFAULT_PALETTE)
  const [savedPalettes, setSavedPalettes] = useState([])

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      if (raw) setSavedPalettes(JSON.parse(raw))
    } catch (e) { }
  }, [])

  const persistPalettes = (list) => {
    setSavedPalettes(list)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list))
    } catch (e) { }
  }

  // ---- mutate beads ----
  const floodFill = useCallback(
    (cell, useColor = color) => {
      if (!cell || !canEditRef.current) return
      commit((prev) => {
        const target = prev.get(key(cell.col, cell.row)) || null
        if (target === useColor) return prev
        const next = new Map(prev)
        const stack = [cell]
        const seen = new Set()
        while (stack.length) {
          const { col, row } = stack.pop()
          if (col < 0 || col >= cols || row < 0 || row >= rows) continue
          if (!tech.beadExists(col, row)) continue // skip empty apex nodes
          const k = key(col, row)
          if (seen.has(k)) continue
          seen.add(k)
          const cur = prev.get(k) || null
          if (cur !== target) continue // boundary: stop at differently-colored beads
          next.set(k, useColor)
          // technique-defined neighbours (3-bead staggered / 1-bead orthogonal)
          for (const n of tech.floodNeighbors(col, row)) stack.push(n)
        }
        return next
      })
    },
    [color, cols, rows, commit, tech]
  )

  // beads covered by the brush at doc point (x,y): the bead under the cursor for
  // brush 1, or all existing beads within a radius that grows with brush size.
  const brushCells = useCallback(
    (x, y) => {
      if (brush <= 1) {
        const n = tech.beadAt(geo, x, y)
        return n ? [n] : []
      }
      const out = []
      const radius = (brush - 1) * Math.min(geo.Px, geo.Py) * 0.62 + Bw * 0.6
      const approxRow = Math.round((y - geo.padY) / geo.Py)
      const approxCol = Math.round((x - geo.padX) / geo.Px)
      const span = brush + 1
      for (let row = approxRow - span; row <= approxRow + span; row++) {
        if (row < 0 || row >= rows) continue
        for (let col = approxCol - span; col <= approxCol + span; col++) {
          if (col < 0 || col >= cols) continue
          if (!tech.beadExists(col, row)) continue
          const { cx, cy } = geo.centerFor(col, row)
          const dx = x - cx
          const dy = y - cy
          if (dx * dx + dy * dy <= radius * radius) out.push({ col, row })
        }
      }
      return out
    },
    [brush, geo, Bw, rows, cols, tech]
  )

  const paintBrush = useCallback(
    (x, y, mode) => {
      const cells = brushCells(x, y)
      if (!cells.length) return
      applyBeads((prev) => {
        let next = null
        for (const { col, row } of cells) {
          const k = key(col, row)
          if (mode === 'erase') {
            if ((next || prev).has(k)) { next = next || new Map(prev); next.delete(k) }
          } else if ((next || prev).get(k) !== color) {
            next = next || new Map(prev)
            next.set(k, color)
          }
        }
        return next || prev
      }, true) // silent: strokes repaint via rAF, no React render per event
    },
    [brushCells, color, applyBeads]
  )

  // ---- selection (marquee Select tool) ----
  const finalizeSelection = useCallback(
    (rect) => {
      if (!rect) return
      const x0 = Math.min(rect.x0, rect.x1)
      const x1 = Math.max(rect.x0, rect.x1)
      const y0 = Math.min(rect.y0, rect.y1)
      const y1 = Math.max(rect.y0, rect.y1)
      const sel = new Set()
      const r0 = Math.max(0, Math.floor((y0 - geo.padY) / geo.Py) - 1)
      const r1 = Math.min(rows, Math.ceil((y1 - geo.padY) / geo.Py) + 1)
      const c0 = Math.max(0, Math.floor((x0 - geo.padX - geo.rowOffset) / geo.Px) - 1)
      const c1 = Math.min(cols, Math.ceil((x1 - geo.padX) / geo.Px) + 1)
      for (let row = r0; row < r1; row++) {
        for (let col = c0; col < c1; col++) {
          if (!tech.beadExists(col, row)) continue
          const k = key(col, row)
          if (!beads.has(k)) continue // only coloured beads are selectable
          const { cx, cy } = geo.centerFor(col, row)
          if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1) sel.add(k)
        }
      }
      setSelection(sel)
    },
    [geo, rows, cols, beads, tech]
  )

  const clearSelection = () => setSelection(new Set())

  const recolorSelection = () => {
    if (!selection.size || !canEdit) return
    pushRecent(color)
    commit((prev) => {
      const next = new Map(prev)
      for (const k of selection) next.set(k, color)
      return next
    })
  }

  const deleteSelection = () => {
    if (!selection.size || !canEdit) return
    commit((prev) => {
      const next = new Map(prev)
      for (const k of selection) next.delete(k)
      return next
    })
    clearSelection()
  }

  // ---- duplicate / move & place ----------------------------------------------
  // Duplicate copies the selected coloured beads into a ghost "stamp"; Move
  // turns the selection itself into the ghost (originals hidden until placed
  // or cancelled). The ghost follows pen/mouse drags on the canvas; Place
  // commits as one undo step. placing = { mode: 'copy'|'move', motif:
  // [{dc,dr,fill}], baseC, baseR, c, r, hide } — (c,r) is the current origin
  // cell, (baseC,baseR) the original one (needed for parity), hide = original
  // bead keys to suppress while a move is in flight.
  const [placing, setPlacing] = useState(null)
  const placeDrag = useRef(null) // grab offset between pointer and ghost origin

  // Snap a dragged copy's origin to a valid cell. The 3-bead weave constrains
  // this to parity-valid origins (half-density + tilt checkerboard); the 1-bead
  // grid accepts any cell. The rule lives in the technique.
  const snapPlace = (x, y, pl) => tech.snapPlace(geo, x, y, pl)

  const startPlacing = (mode) => {
    if (!selection.size || !canEdit) return
    let minC = Infinity
    let minR = Infinity
    const cells = []
    for (const k of selection) {
      const fill = beadsRef.current.get(k)
      if (!fill) continue
      const [c, r] = k.split(',').map(Number)
      cells.push({ c, r, fill })
      if (c < minC) minC = c
      if (r < minR) minR = r
    }
    if (!cells.length) return
      // technique origin snap (3-bead even-snaps for parity; 1-bead is identity)
      ; ({ minC, minR } = tech.snapMotifOrigin(minC, minR))
    const motif = cells.map(({ c, r, fill }) => ({ dc: c - minC, dr: r - minR, fill }))
    const { dc: offC, dr: offR } = tech.copyStartOffset
    setPlacing({
      mode,
      motif,
      baseC: minC,
      baseR: minR,
      // a copy starts nudged off the original (a technique-valid offset) so the
      // user can see it's a separate copy; a move starts in place — the
      // originals fade where they are
      c: mode === 'move' ? minC : minC + offC,
      r: mode === 'move' ? minR : minR + offR,
      // a move hides the originals while in flight; nothing is deleted until
      // Place, so Cancel simply unhides them
      hide: mode === 'move' ? new Set(cells.map(({ c, r }) => key(c, r))) : null,
    })
    clearSelection() // one highlight at a time: the ghost is the focus now
  }

  const placeMotif = () => {
    if (!placing || !canEdit) return
    const sel = new Set()
    commit((prev) => {
      let next = null
      const ensure = () => (next = next || new Map(prev))
      if (placing.mode === 'move') {
        for (const k of placing.hide) if (prev.has(k)) ensure().delete(k)
      }
      for (const { dc, dr, fill } of placing.motif) {
        const c = placing.c + dc
        const r = placing.r + dr
        if (c < 0 || c >= cols || r < 0 || r >= rows || !tech.beadExists(c, r)) continue
        const k = key(c, r)
        sel.add(k)
        if ((next || prev).get(k) !== fill) ensure().set(k, fill)
      }
      return next || prev
    })
    setSelection(sel) // the placed beads become the selection — chain freely
    setPlacing(null)
  }

  // ---- pattern maker -------------------------------------------------------
  // Repeats the selected motif across the WHOLE canvas in a classic textile
  // layout: grid (straight repeat), brick (every other row of repeats shifts
  // sideways by half a tile) or half-drop (every other column of repeats drops
  // by half a tile). The repeat lattice is anchored on the motif itself, so the
  // original beads are one tile of the pattern. Every offset is kept EVEN so
  // the weave's apex/base row parity and the tilt checkerboard survive (odd
  // shifts would put horizontal apex beads on tilted rows, and vice versa).
  const [patternGap, setPatternGap] = useState(0) // empty beads between repeats

  const makePattern = (mode) => {
    if (!selection.size || !canEdit) return
    // Clicking another layout (or re-clicking after a gap change) REPLACES the
    // previous pattern instead of stacking on top of it: while the last edit
    // was a pattern apply, we rebuild from the beads as they were before it.
    // Any other edit nulls patternBaseRef (in applyBeads) and ends swapping.
    const base = patternBaseRef.current || beadsRef.current
    // motif = the selected coloured beads, relative to an even-snapped origin
    let minC = Infinity
    let minR = Infinity
    let maxC = -Infinity
    let maxR = -Infinity
    const cells = []
    for (const k of selection) {
      const fill = base.get(k)
      if (!fill) continue
      const [c, r] = k.split(',').map(Number)
      cells.push({ c, r, fill })
      if (c < minC) minC = c
      if (c > maxC) maxC = c
      if (r < minR) minR = r
      if (r > maxR) maxR = r
    }
    if (!cells.length) return
      ; ({ minC, minR } = tech.snapMotifOrigin(minC, minR))
    const motif = cells.map(({ c, r, fill }) => ({ dc: c - minC, dr: r - minR, fill }))
    // tile pitch = motif size + gap, snapped by the technique (3-bead rounds UP
    // to even for weave parity; 1-bead keeps the exact size)
    const px = tech.evenUp(maxC - minC + 1 + patternGap)
    const py = tech.evenUp(maxR - minR + 1 + patternGap)
    // the brick / half-drop shift: half a tile (technique-snapped) — never 0,
    // or a small motif would degrade brick / half-drop into a plain grid
    const half = tech.patternHalf
    const next = new Map(base)
    // tile indices covering the grid (one extra column for the brick shift)
    const i0 = -Math.ceil(minC / px) - 1
    const i1 = Math.ceil((cols - minC) / px)
    const j0 = -Math.ceil(minR / py)
    const j1 = Math.ceil((rows - minR) / py)
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if (i === 0 && j === 0) continue // the motif itself stays as-is
        let oc = minC + i * px
        let or = minR + j * py
        const oddBand = (((mode === 'brick' ? j : i) % 2) + 2) % 2 === 1
        if (mode === 'brick' && oddBand) oc += half(px)
        if (mode === 'halfdrop' && oddBand) or += half(py)
        for (const { dc, dr, fill } of motif) {
          const c = oc + dc
          const r = or + dr
          if (c < 0 || c >= cols || r < 0 || r >= rows || !tech.beadExists(c, r)) continue
          next.set(key(c, r), fill)
        }
      }
    }
    // first apply pushes ONE undo step (back to the pre-pattern design);
    // layout swaps reuse it, so undo from any layout returns to the motif. The
    // snapshot's active layer holds `base` (== beadsRef.current on first apply).
    if (!patternBaseRef.current) pushHistory(currentDoc())
    applyBeads(next)
    patternBaseRef.current = base // re-arm: applyBeads just cleared it
  }

  // desktop keyboard: Ctrl/⌘+Z undo, Ctrl/⌘+Shift+Z redo
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z') return
      if (e.target !== document.body) return // don't steal from inputs
      e.preventDefault()
      if (e.shiftKey) redo()
      else undo()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo])

  // ---- canvas drawing ----
  const canvasRef = useRef(null)
  const wrapRef = useRef(null)
  // hand-draw (webcam) — toggle + a live API the tracker calls into. The ref is
  // refreshed every render (below) so the rAF loop never sees stale state.
  const [handMode, setHandMode] = useState(false)
  const handApiRef = useRef(null)
  const spatialFitRef = useRef(false) // fit-to-screen once after spatial reflow
  const preSpatialView = useRef(null) // editor view, restored on spatial exit
  // cells the brush currently hovers (pen/mouse only) — a live preview of the
  // brush footprint drawn in drawScene; kept in a ref so hover repaints go
  // through the rAF path without a React render. Null = nothing to preview.
  const hoverCellsRef = useRef(null)
  const DPR = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1

  // small repeating tile for the transparent-background checker
  const checkerTile = useMemo(() => {
    if (typeof document === 'undefined') return null
    const c = document.createElement('canvas')
    c.width = 16
    c.height = 16
    const x = c.getContext('2d')
    x.fillStyle = '#f3f3f4'; x.fillRect(0, 0, 16, 16)
    x.fillStyle = '#e3e3e5'; x.fillRect(0, 0, 8, 8); x.fillRect(8, 8, 8, 8)
    return c
  }, [])

  // track the pasteboard viewport size; the canvas fills it exactly
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = () => setViewport({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const drawScene = useCallback(
    (ctx) => {
      const { w: vw, h: vh } = viewport
      const { scale, tx, ty, rot } = view
      const docW = geo.width
      const docH = geo.height

      ctx.setTransform(DPR, 0, 0, DPR, 0, 0)
      ctx.clearRect(0, 0, vw, vh)
      // everything below is in document space (pan + zoom + rotation baked into
      // the transform): screen = scale · R(rot) · doc + t
      const vcos = Math.cos(rot)
      const vsin = Math.sin(rot)
      ctx.setTransform(
        DPR * scale * vcos, DPR * scale * vsin,
        -DPR * scale * vsin, DPR * scale * vcos,
        tx * DPR, ty * DPR
      )

      // document background (a hidden image falls back to the solid colour).
      // In spatial mode we paint NO fabric fill — just the grid floats on the
      // grey pasteboard (the spatial request: "just a grid on the grey bg").
      const imageShowing = bg.type === 'image' && bgShown && bgImgRef.current
      if (handMode) {
        // no document fill
      } else if (bg.type === 'solid' || (bg.type === 'image' && !imageShowing)) {
        ctx.fillStyle = bg.color
        ctx.fillRect(0, 0, docW, docH)
      } else if (imageShowing) {
        const img = bgImgRef.current
        const s = Math.max(docW / img.width, docH / img.height) * bgT.scale
        const dw = img.width * s
        const dh = img.height * s
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, 0, docW, docH)
        ctx.clip() // the image never spills past the canvas edges
        ctx.drawImage(img, (docW - dw) / 2 + bgT.x, (docH - dh) / 2 + bgT.y, dw, dh)
        ctx.restore()
      } else if (checkerTile) {
        ctx.fillStyle = ctx.createPattern(checkerTile, 'repeat')
        ctx.fillRect(0, 0, docW, docH)
      }

      // visible cell range — cull off-screen beads so ANY document size stays
      // fast. Under rotation the visible doc area is a rotated rectangle, so use
      // the doc-space bounding box of the four viewport corners (a bit larger,
      // never misses a bead).
      const vc = [
        screenToDoc(0, 0, view), screenToDoc(vw, 0, view),
        screenToDoc(0, vh, view), screenToDoc(vw, vh, view),
      ]
      const docLeft = Math.min(vc[0].x, vc[1].x, vc[2].x, vc[3].x)
      const docRight = Math.max(vc[0].x, vc[1].x, vc[2].x, vc[3].x)
      const docTop = Math.min(vc[0].y, vc[1].y, vc[2].y, vc[3].y)
      const docBottom = Math.max(vc[0].y, vc[1].y, vc[2].y, vc[3].y)
      const r0 = Math.max(0, Math.floor((docTop - geo.padY) / geo.Py) - 1)
      const r1 = Math.min(rows, Math.ceil((docBottom - geo.padY) / geo.Py) + 1)
      const c0 = Math.max(0, Math.floor((docLeft - geo.padX - geo.rowOffset) / geo.Px) - 1)
      const c1 = Math.min(cols, Math.ceil((docRight - geo.padX) / geo.Px) + 1)

      // level of detail: simplify / drop outlines when beads are tiny on screen
      const onScreenBw = Bw * scale
      const drawOutlines = onScreenBw > 5
      const simple = onScreenBw < 4
      ctx.lineWidth = 1.25 / scale
      ctx.strokeStyle = '#cdcac3'

      // stitches draw at true cell size — their tips meet at the cell corners so
      // runs read as continuous diagonals (no spacing/packing on fixed fabric).
      const dw = Bw
      const dh = Bh

      // composite the visible layers TOP-wins. The active layer reads from
      // beadsRef (live, so silent stroke repaints show); the others read their
      // own Maps from `layers` state (they can't change mid-stroke). `beads`
      // stays in the deps so committed active-layer edits still trigger redraw.
      const liveBeads = beadsRef.current
      const visLayers = layers.filter((l) => l.visible)
      const aId = activeId
      const fillAt = (k) => {
        for (let i = visLayers.length - 1; i >= 0; i--) {
          const lay = visLayers[i]
          if (lay.id === aId) {
            // beads being MOVED draw only as the ghost, not at their old spot
            // (nothing is deleted until Place, so Cancel just unhides them)
            if (placing?.hide?.has(k)) continue
            const v = liveBeads.get(k)
            if (v) return v
          } else {
            const v = lay.beads.get(k)
            if (v) return v
          }
        }
        return undefined
      }
      // light aida fabric grid: thin lines at every cell boundary, so empty cells
      // read as woven fabric rather than as squares behind the stitches. Skipped
      // over a reference image (let it show through) and when cells are tiny.
      if (drawOutlines && !imageShowing) {
        const gx0 = geo.padX - geo.Px / 2
        const gy0 = geo.padY - geo.Py / 2
        const yTop = Math.max(0, gy0)
        const yBot = Math.min(docH, gy0 + rows * geo.Py)
        const xL = Math.max(0, gx0)
        const xR = Math.min(docW, gx0 + cols * geo.Px)
        ctx.beginPath()
        for (let c = c0; c <= c1; c++) {
          const x = gx0 + c * geo.Px
          if (x < -0.01 || x > docW + 0.01) continue
          ctx.moveTo(x, yTop)
          ctx.lineTo(x, yBot)
        }
        for (let r = r0; r <= r1; r++) {
          const y = gy0 + r * geo.Py
          if (y < -0.01 || y > docH + 0.01) continue
          ctx.moveTo(xL, y)
          ctx.lineTo(xR, y)
        }
        ctx.lineWidth = 1 / scale
        // light aida thread on white; on the grey spatial pasteboard it needs
        // more contrast to read as a grid
        ctx.strokeStyle = handMode ? 'rgba(0,0,0,0.28)' : '#e4e0d6'
        ctx.stroke()
      }

      // stitches only (empty cells are just the fabric grid above — no square)
      for (let row = r0; row < r1; row++) {
        for (let col = c0; col < c1; col++) {
          if (!tech.beadExists(col, row)) continue
          const fill = fillAt(key(col, row))
          if (!fill) continue
          const { cx, cy } = geo.centerFor(col, row)
          if (simple) {
            ctx.fillStyle = fill
            ctx.fillRect(cx - dw / 2, cy - dh / 2, dw, dh)
            continue
          }
          const tilt = tiltFor(col, row)
          if (tech.fillBead) {
            tech.fillBead(ctx, cx, cy, dw, dh, fill, tilt)
          } else {
            tech.beadPath(ctx, cx, cy, dw, dh, tilt)
            ctx.fillStyle = fill
            ctx.fill()
          }
        }
      }

      // selection highlight (accent ring around selected beads)
      if (selection.size) {
        ctx.lineWidth = 2 / scale
        ctx.strokeStyle = T.accent
        for (let row = r0; row < r1; row++) {
          for (let col = c0; col < c1; col++) {
            if (!tech.beadExists(col, row) || !selection.has(key(col, row))) continue
            const { cx, cy } = geo.centerFor(col, row)
            tech.beadPath(ctx, cx, cy, dw * 1.08, dh * 1.08, tiltFor(col, row))
            ctx.stroke()
          }
        }
      }

      // brush footprint preview: faint highlight on the cells the brush would
      // hit at the cursor (pen/mouse hover only — cleared on press and on
      // leave). Visibility of system status: the brush size is shown, not just
      // a number. Muted ink, no accent hue (spec §7.5).
      const hover = hoverCellsRef.current
      if (hover && hover.length && !dragging.current) {
        ctx.fillStyle = 'rgba(27,27,29,0.12)'
        ctx.strokeStyle = 'rgba(27,27,29,0.45)'
        ctx.lineWidth = 1.5 / scale
        for (const { col, row } of hover) {
          if (!tech.beadExists(col, row)) continue
          const { cx, cy } = geo.centerFor(col, row)
          tech.beadPath(ctx, cx, cy, dw, dh, tiltFor(col, row))
          ctx.fill()
          ctx.stroke()
        }
      }

      // live marquee rectangle
      if (marquee) {
        const mx = Math.min(marquee.x0, marquee.x1)
        const my = Math.min(marquee.y0, marquee.y1)
        const mw = Math.abs(marquee.x1 - marquee.x0)
        const mh = Math.abs(marquee.y1 - marquee.y0)
        ctx.fillStyle = 'rgba(214,0,28,0.08)'
        ctx.fillRect(mx, my, mw, mh)
        ctx.lineWidth = 1.5 / scale
        ctx.strokeStyle = T.accent
        ctx.setLineDash([6 / scale, 4 / scale])
        ctx.strokeRect(mx, my, mw, mh)
        ctx.setLineDash([])
      }

      // ghost of the duplicated motif awaiting placement (drag moves it)
      if (placing) {
        ctx.globalAlpha = 0.55
        for (const { dc, dr, fill } of placing.motif) {
          const c = placing.c + dc
          const r = placing.r + dr
          if (c < 0 || c >= cols || r < 0 || r >= rows || !tech.beadExists(c, r)) continue
          const { cx, cy } = geo.centerFor(c, r)
          tech.beadPath(ctx, cx, cy, dw, dh, tiltFor(c, r))
          ctx.fillStyle = fill
          ctx.fill()
        }
        ctx.globalAlpha = 1
      }
    },
    [viewport, view, geo, beads, layers, activeId, bg, bgT, bgShown, Bw, Bh, cols, rows, tiltFor, checkerTile, DPR, selection, marquee, placing, tech, handMode]
  )
  drawRef.current = drawScene // the rAF repaint path always uses the latest

  // size the canvas to the viewport (never to the document)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    canvas.width = Math.max(1, Math.round(viewport.w * DPR))
    canvas.height = Math.max(1, Math.round(viewport.h * DPR))
    canvas.style.width = `${viewport.w}px`
    canvas.style.height = `${viewport.h}px`
  }, [viewport, DPR])

  // redraw whenever the scene changes
  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas) drawScene(canvas.getContext('2d'))
  }, [drawScene])

  // fit the document into the viewport, centred
  const fitView = useCallback(() => {
    const { w: vw, h: vh } = viewport
    if (vw < 2 || vh < 2) return
    const margin = 48
    const scale = Math.min((vw - margin) / geo.width, (vh - margin) / geo.height, 4)
    // fit also straightens the canvas (rot 0), so it doubles as "reset rotation"
    setView({ scale, tx: (vw - geo.width * scale) / 2, ty: (vh - geo.height * scale) / 2, rot: 0 })
  }, [viewport, geo.width, geo.height])

  // auto-fit on first sizing, and whenever the canvas cm size changes
  const fittedRef = useRef(false)
  useEffect(() => {
    if (viewport.w > 2 && !fittedRef.current) {
      fittedRef.current = true
      fitView()
    }
  }, [viewport, fitView])
  useEffect(() => {
    fitView()
  }, [canvasCm.w, canvasCm.h])

  // zoom toward a screen point by a factor (keeps that point fixed)
  const zoomAt = useCallback((factor, sx, sy) => {
    setView((v) => {
      const ns = clampNum(+(v.scale * factor).toFixed(4), 0.02, 8)
      // keep the doc point under (sx,sy) fixed, accounting for rotation
      const d = screenToDoc(sx, sy, v)
      const c = Math.cos(v.rot || 0)
      const s = Math.sin(v.rot || 0)
      const rx = c * d.x - s * d.y
      const ry = s * d.x + c * d.y
      return { ...v, scale: ns, tx: sx - ns * rx, ty: sy - ns * ry }
    })
  }, [])

  // wheel = zoom toward cursor (no scrollbars anywhere)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (e) => {
      e.preventDefault()
      const r = canvas.getBoundingClientRect()
      const sx = e.clientX - r.left
      const sy = e.clientY - r.top
      // in image-adjust mode the wheel resizes the background image instead
      if (bgAdjustRef.current) {
        imageZoomAtRef.current(e.deltaY < 0 ? 1.08 : 1 / 1.08, sx, sy)
        return
      }
      zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, sx, sy)
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [zoomAt])

  // ---- pointer interaction ----
  const dragging = useRef(false)
  const panning = useRef(null)
  const marqueeRef = useRef(null)
  const spaceHeld = useRef(false)
  const [grabbing, setGrabbing] = useState(false)

  // hold Space to pan (Figma-style); middle-mouse drag also pans
  useEffect(() => {
    const down = (e) => {
      if (e.code === 'Space' && !e.repeat && e.target === document.body) {
        e.preventDefault()
        spaceHeld.current = true
        setGrabbing(true)
      }
    }
    const up = (e) => {
      if (e.code === 'Space') {
        spaceHeld.current = false
        setGrabbing(false)
      }
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [])

  // ---- iPad touch gestures (locked iPad-pass decisions #1–3) ----
  // Pencil (pointerType 'pen') and mouse use the active tool. Fingers NEVER
  // paint: one finger pans, two-finger pinch zooms/pans, and quick multi-finger
  // taps map to history (2 fingers = undo, 3 = redo) — Procreate conventions.
  const touchPts = useRef(new Map()) // pointerId -> {x,y,sx,sy} canvas-relative
  const pinchRef = useRef(null) // {dist, mx, my} of the live 2-finger gesture
  const tapRef = useRef(null) // {t0, maxN, moved, valid} for tap detection

  const ptFromEvent = (e) => {
    const r = canvasRef.current.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  const startPinchIfTwo = () => {
    if (touchPts.current.size !== 2) { pinchRef.current = null; return }
    const [a, b] = [...touchPts.current.values()]
    pinchRef.current = {
      dist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
      mx: (a.x + b.x) / 2,
      my: (a.y + b.y) / 2,
      ang: Math.atan2(b.y - a.y, b.x - a.x),
    }
  }

  const docFromEvent = (e) => {
    const rect = canvasRef.current.getBoundingClientRect()
    return screenToDoc(e.clientX - rect.left, e.clientY - rect.top, view)
  }

  // ---- straight-line snapping --------------------------------------------
  // While drawing/erasing, if the stroke stays near one of the lattice's
  // straight directions (horizontal, or the two weave diagonals) for more
  // than SNAP_BEADS beads, the painted beads snap to a perfect continuous
  // line from the stroke start. Curve away and the stroke falls back to the
  // recorded freehand path.
  const SNAP_BEADS = 3
  const strokeRef = useRef(null) // { start, pts, locked, snapped } per stroke

  // unit vectors of the technique's straight lattice lines + their bead pitch
  const snapAxes = () => tech.snapAxes(geo)

  // Does the whole stroke so far fit a lattice axis? Returns the best axis
  // (longest projection) or null. Every recorded point must stay within one
  // bead-height of the ideal line through the stroke start.
  const evalSnap = (s, p) => {
    const dx = p.x - s.start.x
    const dy = p.y - s.start.y
    const tol = Bh * 0.9
    let best = null
    for (const a of snapAxes()) {
      const proj = dx * a.ux + dy * a.uy
      if (Math.abs(proj) < SNAP_BEADS * a.pitch) continue
      const fits = s.pts.every(
        (q) => Math.abs((q.x - s.start.x) * -a.uy + (q.y - s.start.y) * a.ux) <= tol
      )
      if (!fits) continue
      if (!best || Math.abs(proj) > best.len) {
        best = {
          ux: a.ux * Math.sign(proj),
          uy: a.uy * Math.sign(proj),
          len: Math.abs(proj),
          pitch: a.pitch,
        }
      }
    }
    return best
  }

  // Sample points along the ideal line; dense enough that beadAt catches
  // every bead the line passes through (missing apex nodes stay skipped).
  const lineSamples = (start, snap) => {
    const out = []
    const step = snap.pitch / 4
    for (let t = 0; t <= snap.len; t += step) {
      out.push({ x: start.x + snap.ux * t, y: start.y + snap.uy * t })
    }
    out.push({ x: start.x + snap.ux * snap.len, y: start.y + snap.uy * snap.len })
    return out
  }

  // Rebuild the design as (stroke-start state) + brush applied at each point.
  // Used to repaint the whole stroke as a clean line, or replay it freehand.
  const paintAlong = (base, points) => {
    const next = new Map(base)
    for (const q of points) {
      for (const { col, row } of brushCells(q.x, q.y)) {
        const k = key(col, row)
        if (tool === 'erase') next.delete(k)
        else next.set(k, color)
      }
    }
    return next
  }

  const handleStrokePoint = (p) => {
    const s = strokeRef.current
    if (s && !s.locked) {
      // thin the recorded path: pencils fire up to 240 events/s
      const last = s.pts[s.pts.length - 1]
      if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 1) s.pts.push(p)
      const snap = evalSnap(s, p)
      if (snap) {
        // throttle: rebuild the design only when the line gains/loses a sample,
        // not on every pointer event (Map copies at 240Hz crash mobile Safari)
        const n = Math.floor(snap.len / (snap.pitch / 4))
        if (s.snapped && n === s.lastN) return
        s.snapped = true
        s.lastN = n
        applyBeads(paintAlong(strokeBase.current, lineSamples(s.start, snap)), true)
        return
      }
      if (s.snapped) {
        // was a snapped line, now curving: give back the freehand path
        s.snapped = false
        s.locked = true
        applyBeads(paintAlong(strokeBase.current, s.pts), true)
        return
      }
      // clearly not straight by now → stop evaluating for this stroke
      const len = Math.hypot(p.x - s.start.x, p.y - s.start.y)
      if (len >= SNAP_BEADS * geo.Px * 1.5) s.locked = true
    }
    paintBrush(p.x, p.y, tool)
  }

  const onPointerDown = (e) => {
    e.preventDefault()
    canvasRef.current.setPointerCapture?.(e.pointerId)
    hoverCellsRef.current = null // a press takes over from the hover preview
    if (e.pointerType === 'touch') {
      if (dragging.current || marqueeRef.current) return // palm while pencil draws
      const p = ptFromEvent(e)
      touchPts.current.set(e.pointerId, { ...p, sx: p.x, sy: p.y })
      const n = touchPts.current.size
      if (n === 1) tapRef.current = { t0: Date.now(), maxN: 1, moved: false, valid: true }
      else if (tapRef.current) tapRef.current.maxN = Math.max(tapRef.current.maxN, n)
      panning.current = n === 1 ? { x: e.clientX, y: e.clientY } : null
      startPinchIfTwo()
      dragging.current = false
      return
    }
    if (bgAdjust || spaceHeld.current || e.button === 1) {
      // image-adjust mode: any pen/mouse drag moves the image (see move handler)
      panning.current = { x: e.clientX, y: e.clientY }
      return
    }
    const p = docFromEvent(e)
    if (placing) {
      // drag moves the ghost copy; keep the grab offset so it doesn't jump
      const o = geo.centerFor(placing.c, placing.r)
      placeDrag.current = { dx: p.x - o.cx, dy: p.y - o.cy }
      return
    }
    if (tool === 'select') {
      marqueeRef.current = { x0: p.x, y0: p.y, x1: p.x, y1: p.y }
      setMarquee(marqueeRef.current)
      return
    }
    if (!canEditRef.current) return // active layer hidden or locked — no painting
    dragging.current = true
    strokeBase.current = beadsRef.current // history: snapshot at stroke start
    strokeRef.current = { start: p, pts: [], locked: false, snapped: false, lastN: -1 }
    if (tool === 'draw') pushRecent(color)
    paintBrush(p.x, p.y, tool)
  }

  const onPointerMove = (e) => {
    if (e.pointerType === 'touch') {
      const rec = touchPts.current.get(e.pointerId)
      if (!rec) return
      const p = ptFromEvent(e)
      rec.x = p.x
      rec.y = p.y
      if (tapRef.current && Math.hypot(p.x - rec.sx, p.y - rec.sy) > 12) {
        tapRef.current.moved = true
      }
      if (pinchRef.current && touchPts.current.size === 2) {
        // pinch: zoom by the distance ratio, ROTATE by the twist of the two
        // fingers, and pan by the midpoint drift — the doc point between the
        // fingers stays pinched under all three.
        const [a, b] = [...touchPts.current.values()]
        const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1
        const mx = (a.x + b.x) / 2
        const my = (a.y + b.y) / 2
        const ang = Math.atan2(b.y - a.y, b.x - a.x)
        const g = pinchRef.current
        if (bgAdjust) {
          // image-adjust mode: the pinch resizes/moves the background image
          const mPrev = screenToDoc(g.mx, g.my, view)
          const mNow = screenToDoc(mx, my, view)
          setBgT((t) => {
            const ns = clampNum(t.scale * (dist / g.dist), 0.2, 8)
            const ff = ns / t.scale
            const cx = geo.width / 2 + t.x
            const cy = geo.height / 2 + t.y
            return {
              scale: ns,
              x: mNow.x - (mPrev.x - cx) * ff - geo.width / 2,
              y: mNow.y - (mPrev.y - cy) * ff - geo.height / 2,
            }
          })
        } else {
          setView((v) => {
            const ns = clampNum(v.scale * (dist / g.dist), 0.02, 8)
            const nrot = (v.rot || 0) + (ang - g.ang) // snap happens on lift, not per-frame
            // keep the doc point under the old midpoint pinned to the new one
            const d = screenToDoc(g.mx, g.my, v)
            const c = Math.cos(nrot)
            const s = Math.sin(nrot)
            const rx = c * d.x - s * d.y
            const ry = s * d.x + c * d.y
            return { scale: ns, rot: nrot, tx: mx - ns * rx, ty: my - ns * ry }
          })
        }
        pinchRef.current = { dist, mx, my, ang }
        return
      }
      // single finger falls through to the shared pan block
    }
    if (panning.current) {
      const dx = e.clientX - panning.current.x
      const dy = e.clientY - panning.current.y
      panning.current = { x: e.clientX, y: e.clientY }
      if (bgAdjust && bg.type === 'image') {
        // image-adjust mode: dragging moves the image, not the view (rotate the
        // screen delta into doc space so it follows the finger under rotation)
        const c = Math.cos(view.rot || 0)
        const s = Math.sin(view.rot || 0)
        const ddx = (c * dx + s * dy) / view.scale
        const ddy = (-s * dx + c * dy) / view.scale
        setBgT((t) => ({ ...t, x: t.x + ddx, y: t.y + ddy }))
      } else {
        setView((v) => ({ ...v, tx: v.tx + dx, ty: v.ty + dy }))
      }
      return
    }
    if (placeDrag.current && placing) {
      const p = docFromEvent(e)
      const t = snapPlace(p.x - placeDrag.current.dx, p.y - placeDrag.current.dy, placing)
      if (t.c !== placing.c || t.r !== placing.r) setPlacing({ ...placing, ...t })
      return
    }
    if (marqueeRef.current) {
      const p = docFromEvent(e)
      marqueeRef.current = { ...marqueeRef.current, x1: p.x, y1: p.y }
      setMarquee(marqueeRef.current)
      return
    }
    if (dragging.current) {
      handleStrokePoint(docFromEvent(e))
      return
    }
    // idle pen/mouse hover → preview the brush footprint (no painting). Fingers
    // never hover; select/place/marquee don't paint, so skip them.
    if (e.pointerType !== 'touch' && !placing && !marqueeRef.current &&
      (tool === 'draw' || tool === 'erase') && canEditRef.current) {
      const p = docFromEvent(e)
      const cells = brushCells(p.x, p.y)
      hoverCellsRef.current = cells.length ? cells : null
      requestRedraw()
    } else if (hoverCellsRef.current) {
      hoverCellsRef.current = null
      requestRedraw()
    }
  }

  const endDrag = () => {
    if (marqueeRef.current) {
      finalizeSelection(marqueeRef.current)
      marqueeRef.current = null
      setMarquee(null)
    }
    // history: commit the stroke as ONE undo step, only if it changed beads.
    // Silent strokes never updated layersRef, so its active entry still holds
    // the PRE-stroke Map — currentDoc() is the correct snapshot to undo to.
    if (strokeBase.current && strokeBase.current !== beadsRef.current) {
      pushHistory(currentDoc())
      setBeads(beadsRef.current) // strokes were silent — sync React state once
      syncActiveLayer() // and fold the new beads into the layer stack
    }
    strokeBase.current = null
    strokeRef.current = null
    dragging.current = false
    panning.current = null
    placeDrag.current = null
  }

  // ---- hand-draw API (consumed by <HandDraw/> via handApiRef) ----------------
  // Painting reuses the exact pointer-stroke machinery: beginSession snapshots
  // for history, paintAtClient runs the brush silently, endSession commits the
  // whole hand stroke as ONE undo step (endDrag does the commit + layer sync).
  handApiRef.current = {
    getCanvasRect: () => canvasRef.current?.getBoundingClientRect() || null,
    beginSession: () => {
      if (!strokeBase.current) strokeBase.current = beadsRef.current
    },
    endSession: () => endDrag(),
    paintAtClient: (clientX, clientY, mode) => {
      const cv = canvasRef.current
      if (!cv || !canEditRef.current) return
      const rect = cv.getBoundingClientRect()
      const cx = clientX - rect.left
      const cy = clientY - rect.top
      if (cx < 0 || cy < 0 || cx > rect.width || cy > rect.height) return
      const { x, y } = screenToDoc(cx, cy, view)
      paintBrush(x, y, mode === 'erase' ? 'erase' : 'draw')
    },
    // brush-footprint reticle under the hand cursor — same preview drawScene
    // shows on pen/mouse hover, so you see the cells the gesture will hit.
    hoverAtClient: (clientX, clientY) => {
      const cv = canvasRef.current
      if (!cv) return
      const rect = cv.getBoundingClientRect()
      const cx = clientX - rect.left
      const cy = clientY - rect.top
      if (cx < 0 || cy < 0 || cx > rect.width || cy > rect.height) {
        hoverCellsRef.current = null
      } else {
        const { x, y } = screenToDoc(cx, cy, view)
        const cells = brushCells(x, y)
        hoverCellsRef.current = cells.length ? cells : null
      }
      requestRedraw()
    },
    clearHover: () => {
      if (hoverCellsRef.current) { hoverCellsRef.current = null; requestRedraw() }
    },
    // controls surfaced as dwell-activated spatial buttons in the overlay.
    // clearCanvas is declared further down → wrap so the binding is read lazily.
    undo, redo,
    clearCanvas: () => clearCanvas(),
    color,
    setColor: (c) => { setColor(c); pushRecent(c) },
    swatches: [...new Set([color, ...recentColors, ...palette])].slice(0, 10),
    brush,
    setBrush: (n) => setBrush(clampNum(Math.round(n), 1, 6)),
    // grid density via cell size (mm). Smaller cell = more stitches. Clamped to
    // a practical spatial range (the panel allows 0.5–50).
    cellMM: beadMM.w,
    setCellMM: (mm) => { const m = clampNum(round2(mm), 0.5, 10); setBeadMM({ w: m, h: m }) },
  }

  // When a two-finger gesture ends, gently snap the rotation to the nearest
  // right angle if it's close (≈7°), so getting back to upright/sideways is
  // easy. Pivots around the viewport centre so the canvas doesn't jump.
  const snapRotation = () => setView((v) => {
    const step = Math.PI / 2
    const snapped = Math.round((v.rot || 0) / step) * step
    if (Math.abs((v.rot || 0) - snapped) >= 0.12) return v
    const px = viewport.w / 2
    const py = viewport.h / 2
    const d = screenToDoc(px, py, v)
    const c = Math.cos(snapped)
    const s = Math.sin(snapped)
    return { ...v, rot: snapped, tx: px - v.scale * (c * d.x - s * d.y), ty: py - v.scale * (s * d.x + c * d.y) }
  })

  const liftTouch = (e, { allowTap }) => {
    const wasPinch = touchPts.current.size === 2 && !!pinchRef.current
    touchPts.current.delete(e.pointerId)
    if (wasPinch) snapRotation()
    if (touchPts.current.size === 0) {
      const t = tapRef.current
      tapRef.current = null
      pinchRef.current = null
      panning.current = null
      if (allowTap && t && t.valid && !t.moved && Date.now() - t.t0 < 350 && !bgAdjust) {
        if (t.maxN === 2) undo()
        else if (t.maxN === 3) redo()
      }
    } else {
      startPinchIfTwo()
      panning.current = null
    }
  }

  const onPointerUp = (e) => {
    if (e.pointerType === 'touch') return liftTouch(e, { allowTap: true })
    endDrag()
  }
  const onPointerCancel = (e) => {
    if (e.pointerType === 'touch') {
      if (tapRef.current) tapRef.current.valid = false
      return liftTouch(e, { allowTap: false })
    }
    endDrag()
  }

  // iOS Safari fires proprietary gesture events for pinches; kill them so the
  // PAGE never zooms — only our canvas transform does. touch-action:none on the
  // canvas covers pointer defaults; this covers the rest.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const prevent = (e) => e.preventDefault()
    canvas.addEventListener('gesturestart', prevent)
    canvas.addEventListener('gesturechange', prevent)
    canvas.addEventListener('gestureend', prevent)
    return () => {
      canvas.removeEventListener('gesturestart', prevent)
      canvas.removeEventListener('gesturechange', prevent)
      canvas.removeEventListener('gestureend', prevent)
    }
  }, [])

  // ---- drag a colour swatch onto the canvas to flood-fill --------------------
  // Pointer-based, NOT HTML5 drag-and-drop: iPad Safari has no touch DnD, so
  // one pointer path serves finger, pencil and mouse. A small ghost swatch
  // follows the pointer; a quick tap (no movement) just picks the colour.
  // nearestBead lets a drop in a gap still fill the closest bead's region.
  const swatchDrag = useRef(null) // { color, x0, y0, active }
  const [dragGhost, setDragGhost] = useState(null) // { color, x, y } client coords

  const onSwatchDown = (c) => (e) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture?.(e.pointerId)
    swatchDrag.current = { color: c, x0: e.clientX, y0: e.clientY, active: false }
  }
  const onSwatchMove = (e) => {
    const d = swatchDrag.current
    if (!d) return
    if (!d.active && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) > 8) d.active = true
    if (d.active) setDragGhost({ color: d.color, x: e.clientX, y: e.clientY })
  }
  const onSwatchUp = (e) => {
    const d = swatchDrag.current
    swatchDrag.current = null
    setDragGhost(null)
    if (!d) return
    if (!d.active) {
      setColor(d.color) // tap = pick the colour
      return
    }
    const rect = canvasRef.current.getBoundingClientRect()
    if (
      e.clientX >= rect.left && e.clientX <= rect.right &&
      e.clientY >= rect.top && e.clientY <= rect.bottom
    ) {
      const { x, y } = screenToDoc(e.clientX - rect.left, e.clientY - rect.top, view)
      pushRecent(d.color)
      floodFill(tech.nearestBead(geo, x, y), d.color)
    }
  }
  const onSwatchCancel = () => {
    swatchDrag.current = null
    setDragGhost(null)
  }

  // ---- background image upload ----
  // NOTE: fully working, but currently has NO UI trigger (the file input was
  // dropped). Wire a file <input> / button to this to restore the "reference
  // image" feature — all the supporting code (adjust mode, export, save/reload)
  // is intact. See the production-readiness note.
  // eslint-disable-next-line no-unused-vars
  const onBgImage = (file) => {
    if (!file) return
    // Read as a DATA URL (not a blob URL): data URLs survive save/reload, so the
    // reference image is stored in the artwork and comes back when reopened.
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = reader.result
      const img = new Image()
      img.onload = () => {
        bgImgRef.current = img
        setBg((b) => ({ ...b, type: 'image', image: dataUrl }))
        setBgT({ x: 0, y: 0, scale: 1 })
        setBgShown(true)
        setBgAdjust(true) // go straight into placing the reference design
      }
      img.src = dataUrl
    }
    reader.readAsDataURL(file)
  }

  // ---- export (print-ready chart: outlined beads + guides + numbers + legend) ----
  const chartBackground = () => {
    if (exportBg === 'transparent') return { type: 'transparent' }
    if (bg.type === 'image') {
      // a hidden image exports as the solid colour, same as on screen
      if (!bgShown || !bgImgRef.current) return { type: 'solid', color: bg.color }
      // pass the placement as FRACTIONS of the doc size so the chart (which
      // rasterises at a different pixel scale) reproduces the same alignment
      return {
        type: 'image',
        img: bgImgRef.current,
        t: { scale: bgT.scale, fx: bgT.x / geo.width, fy: bgT.y / geo.height },
      }
    }
    return bg
  }

  // flatten the VISIBLE layers top-down into one Map — the single chart the
  // artisan reads. Iterating bottom→top means the top layer's bead wins.
  const flattenVisible = () => {
    const m = new Map()
    for (const l of layersRef.current) {
      if (!l.visible) continue
      for (const [k, v] of l.beads) m.set(k, v)
    }
    return m
  }

  const exportPNG = () => {
    const flat = flattenVisible()
    const chart = renderFullChart({
      beads: flat,
      cols,
      rows,
      tiltFor,
      tech,
      printBeadMm,
      beadRatio,
      background: chartBackground(),
    })
    const legend = renderLegend(flat)
    const gap = 24
    const out = document.createElement('canvas')
    // stacking chart + legend can exceed the browser canvas ceiling even when
    // the chart alone fits — past it drawing silently no-ops and the PNG saves
    // blank. Shrink the composite to stay inside (see rasterScale in chart.js).
    const outW = Math.max(chart.width, legend.width)
    const outH = chart.height + gap + legend.height
    const s = rasterScale(outW, outH)
    out.width = Math.ceil(outW * s)
    out.height = Math.ceil(outH * s)
    const ctx = out.getContext('2d')
    ctx.scale(s, s)
    if (exportBg !== 'transparent') {
      ctx.fillStyle = '#FFFFFF'
      ctx.fillRect(0, 0, outW, outH)
    }
    ctx.drawImage(chart, 0, 0)
    ctx.drawImage(legend, 0, chart.height + gap)
    const link = document.createElement('a')
    link.download = 'beadwork-chart.png'
    link.href = out.toDataURL('image/png')
    link.click()
  }

  // no confirm dialog: triggered by a press-and-hold button, and undo-able.
  // Clears the ACTIVE layer only (other layers are untouched, Procreate-style).
  const clearCanvas = () => {
    if (!canEdit) return
    commit((prev) => (prev.size ? new Map() : prev))
  }

  // ---- artworks: each design is its own IndexedDB record; one open at a time ----
  const [designName, setDesignName] = useState('') // the open artwork's name
  const [screen, setScreen] = useState('loading') // 'loading' | 'gallery' | 'editor'
  const [artworks, setArtworks] = useState([]) // lightweight gallery summaries
  const [currentArtworkId, setCurrentArtworkId] = useState(null)

  // one design = one plain object: this is what every save path (quick-save,
  // named slot, exported file) writes and what applyDesign reads back
  const designData = () => ({
    version: 2, name: designName, technique: techniqueId, unit, canvasCm, beadMM, palette, bg, bgT, bgShown,
    layers: layersRef.current.map((l) => ({
      name: l.name, visible: l.visible, locked: l.locked, beads: [...l.beads.entries()],
    })),
    activeIndex: Math.max(0, layersRef.current.findIndex((l) => l.id === activeIdRef.current)),
  })

  // Apply a design object from any source (browser storage, a named slot, an
  // imported file). undoable: loading over current work goes on the undo stack;
  // the boot-time restore doesn't (there is nothing to go back to).
  const applyDesign = (d, { undoable = false } = {}) => {
    if (!d || typeof d !== 'object' || (!Array.isArray(d.beads) && !Array.isArray(d.layers)))
      return false
    // technique tag: older saves predate it and were all 3-bead (getTechnique
    // falls back to 3-bead for a missing/unknown id)
    setTechniqueId(getTechnique(d.technique).id)
    if (d.unit && MM_PER[d.unit]) setUnit(d.unit)
    if (d.canvasCm) setCanvasCm(d.canvasCm)
    // cell size is now a free value (cross-stitch squares stay w === h); just
    // clamp to the same range the UI allows. Older saves carried a fixed size.
    if (d.beadMM) {
      const mm = clampNum(d.beadMM.w, 0.5, 50)
      setBeadMM({ w: mm, h: mm })
    }
    if (Array.isArray(d.palette)) setPalette(d.palette)
    // older saves may hold the removed on-screen transparent background
    if (d.bg) setBg(d.bg.type === 'transparent' ? { ...d.bg, type: 'solid' } : d.bg)
    // restore (or clear) the reference image: data-URL bg images are reloaded
    // into bgImgRef so they draw; switching to a design without one clears the
    // previous artwork's image so it can't linger on the canvas
    if (d.bg && d.bg.type === 'image' && d.bg.image) {
      const img = new Image()
      img.onload = () => { bgImgRef.current = img; requestRedraw() }
      img.src = d.bg.image
    } else {
      bgImgRef.current = null
    }
    if (d.bgT) setBgT(d.bgT)
    if (typeof d.bgShown === 'boolean') setBgShown(d.bgShown)
    if (typeof d.name === 'string') setDesignName(d.name)
    // Build the layer stack: new saves carry `layers`; older single-Map saves
    // and files migrate into one layer.
    let nl = null
    let activeIndex = 0
    if (Array.isArray(d.layers) && d.layers.length) {
      nl = d.layers.map((l) =>
        makeLayer(
          typeof l.name === 'string' ? l.name : 'Layer',
          new Map(Array.isArray(l.beads) ? l.beads : [])
        )
      )
      d.layers.forEach((l, i) => {
        nl[i].visible = l.visible !== false
        nl[i].locked = !!l.locked
      })
      activeIndex = clampNum(d.activeIndex || 0, 0, nl.length - 1)
    } else if (Array.isArray(d.beads)) {
      nl = [makeLayer('Layer 1', new Map(d.beads))]
    }
    if (!nl) return false
    if (undoable) pushHistory(currentDoc())
    const active = nl[activeIndex] || nl[0]
    layersRef.current = nl
    activeIdRef.current = active.id
    beadsRef.current = active.beads
    patternBaseRef.current = null
    setLayers(nl)
    setActiveId(active.id)
    setBeads(active.beads)
    setSelection(new Set())
    setPlacing(null)
    return true
  }

  // lightweight gallery row (the full design stays in IndexedDB, not in state)
  const summarize = (rec) => {
    const t = getTechnique(rec.technique)
    return {
      id: rec.id,
      name: rec.name || 'Untitled',
      technique: t.label,
      beads: (rec.layers || []).reduce((n, l) => n + (l.beads ? l.beads.length : 0), 0),
      updatedAt: rec.updatedAt || 0,
    }
  }

  // Blank the canvas for a fresh artwork in `techId`. Layers/history/selection
  // reset; the background resets to plain so a previous artwork's reference
  // image can't linger. Canvas size, bead size, palette and spacing carry over.
  const resetDesign = (techId) => {
    setTechniqueId(techId)
    const l = makeLayer('Layer 1')
    layersRef.current = [l]
    activeIdRef.current = l.id
    beadsRef.current = l.beads
    patternBaseRef.current = null
    undoStack.current = []
    redoStack.current = []
    setLayers([l])
    setActiveId(l.id)
    setBeads(l.beads)
    setSelection(new Set())
    setPlacing(null)
    setBg({ type: 'solid', color: '#FFFFFF', image: null })
    bgImgRef.current = null
    setBgT({ x: 0, y: 0, scale: 1 })
    setBgShown(true)
    setBgAdjust(false)
  }

  // Create + open a new artwork. Auto-named from the forest. Persisted
  // immediately so it appears in the gallery before the first edit; auto-save
  // keeps it current after.
  const createArtwork = (techId) => {
    resetDesign(techId)
    const id = uid()
    const name = nextTreeName(artworks.map((a) => a.name))
    setDesignName(name)
    setCurrentArtworkId(id)
    setScreen('editor')
    const rec = {
      id, updatedAt: Date.now(), version: 2, name, technique: techId,
      unit, canvasCm, beadMM, palette,
      bg: { type: 'solid', color: '#FFFFFF', image: null },
      bgT: { x: 0, y: 0, scale: 1 }, bgShown: true,
      layers: [{ name: 'Layer 1', visible: true, locked: false, beads: [] }],
      activeIndex: 0,
    }
    putArtwork(rec).catch(() => { })
    setArtworks((a) => [...a, summarize(rec)])
    setMeta('lastOpenedId', id).catch(() => { })
  }

  // Open an existing artwork into the editor. Undo history doesn't cross
  // artworks, so it's cleared.
  const openArtwork = async (id) => {
    const rec = await getArtwork(id)
    if (!rec || !applyDesign(rec)) return
    undoStack.current = []
    redoStack.current = []
    setCurrentArtworkId(id)
    setScreen('editor')
    setMeta('lastOpenedId', id).catch(() => { })
  }

  const renameArtwork = async (id, raw) => {
    const name = (raw || '').trim()
    if (!name) return
    const rec = await getArtwork(id)
    if (!rec) return
    rec.name = name
    rec.updatedAt = Date.now()
    await putArtwork(rec)
    setArtworks((a) => a.map((x) => (x.id === id ? { ...x, name } : x)))
    if (id === currentArtworkId) setDesignName(name)
  }

  const duplicateArtwork = async (id) => {
    const rec = await getArtwork(id)
    if (!rec) return
    const copy = { ...rec, id: uid(), name: `${rec.name || 'Untitled'} copy`, updatedAt: Date.now() }
    await putArtwork(copy)
    setArtworks((a) => [...a, summarize(copy)])
  }

  const removeArtwork = async (id) => {
    if (!window.confirm('Delete this artwork? This cannot be undone.')) return
    await dbDeleteArtwork(id)
    setArtworks((a) => a.filter((x) => x.id !== id))
    if (id === currentArtworkId) {
      setCurrentArtworkId(null)
      setScreen('gallery')
    }
  }

  // ---- design files (move/back up between devices) ----
  // Export the OPEN artwork as a single <name>.beadwork.json.
  const exportDesignFile = () => {
    const name = designName.trim() || 'beadwork-design'
    const blob = new Blob([JSON.stringify(designData())], { type: 'application/json' })
    const link = document.createElement('a')
    link.download = `${name}.beadwork.json`
    link.href = URL.createObjectURL(blob)
    link.click()
    URL.revokeObjectURL(link.href)
  }

  // Export EVERY artwork to one backup file.
  const exportAllArtworks = async () => {
    const all = await listArtworks()
    const blob = new Blob(
      [JSON.stringify({ version: 2, kind: 'beadwork-backup', artworks: all })],
      { type: 'application/json' }
    )
    const link = document.createElement('a')
    link.download = `beadwork-backup-${new Date().toISOString().slice(0, 10)}.json`
    link.href = URL.createObjectURL(blob)
    link.click()
    URL.revokeObjectURL(link.href)
  }

  const isDesign = (d) => d && typeof d === 'object' && (Array.isArray(d.layers) || Array.isArray(d.beads))

  // Import a file: a single design becomes a new artwork (and opens); a backup
  // file ("Export all") restores all its artworks into the gallery.
  const onDesignFile = async (file) => {
    if (!file) return
    try {
      const d = JSON.parse(await file.text())
      if (d && d.kind === 'beadwork-backup' && Array.isArray(d.artworks)) {
        for (const a of d.artworks) {
          if (isDesign(a)) await putArtwork({ ...a, id: uid(), updatedAt: a.updatedAt || Date.now() })
        }
        const all = await listArtworks()
        setArtworks(all.map(summarize))
        setScreen('gallery')
        return
      }
      if (!isDesign(d)) throw new Error('not a design')
      const id = uid()
      const name =
        (typeof d.name === 'string' && d.name) ||
        file.name.replace(/(\.beadwork)?\.json$/i, '') ||
        nextTreeName(artworks.map((a) => a.name))
      const rec = { id, updatedAt: Date.now(), ...d, name }
      await putArtwork(rec)
      setArtworks((a) => [...a, summarize(rec)])
      openArtwork(id)
    } catch (e) {
      window.alert('Could not read that file — it does not look like a beadwork design or backup file.')
    }
  }

  // ---- auto-save: the open artwork persists itself (debounced) ----
  // React state (incl. `layers`) is the trigger, so silent pencil strokes are
  // caught at stroke end when setLayers runs. designData() reads the live refs.
  const saveTimer = useRef(0)
  useEffect(() => {
    if (screen !== 'editor' || !currentArtworkId) return
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      const rec = { id: currentArtworkId, updatedAt: Date.now(), ...designData() }
      putArtwork(rec)
        .then(() => setArtworks((a) => a.map((x) => (x.id === rec.id ? summarize(rec) : x))))
        .catch(() => { })
    }, 600)
    return () => clearTimeout(saveTimer.current)
  }, [screen, currentArtworkId, layers, canvasCm, beadMM, palette, bg, bgT, bgShown, designName, techniqueId])

  // ---- one-time migration of the old localStorage designs into IndexedDB ----
  const migrateFromLocalStorage = async () => {
    if (await getMeta('migrated')) return
    const recs = []
    try {
      const list = JSON.parse(localStorage.getItem(DESIGNS_KEY) || 'null')
      if (Array.isArray(list)) {
        for (const slot of list) {
          if (slot && isDesign(slot.data)) {
            recs.push({ id: uid(), updatedAt: slot.savedAt || Date.now(), ...slot.data, name: slot.name || slot.data.name || 'Untitled' })
          }
        }
      }
    } catch (e) { }
    try {
      const d = JSON.parse(localStorage.getItem(DESIGN_KEY) || 'null')
      // the quick-save, unless it's already one of the named slots above
      if (isDesign(d) && !recs.some((r) => JSON.stringify(r.layers) === JSON.stringify(d.layers))) {
        recs.push({ id: uid(), updatedAt: Date.now(), ...d, name: d.name || 'Untitled' })
      }
    } catch (e) { }
    for (const r of recs) await putArtwork(r)
    await setMeta('migrated', true)
  }

  // ---- boot: migrate, then reopen the last-edited artwork (or show the gallery) ----
  useEffect(() => {
    let cancelled = false
      ; (async () => {
        try {
          await migrateFromLocalStorage()
          const all = await listArtworks()
          if (cancelled) return
          setArtworks(all.map(summarize))
          if (!all.length) { setScreen('gallery'); return }
          const lastId = await getMeta('lastOpenedId')
          const last =
            all.find((a) => a.id === lastId) ||
            all.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]
          if (cancelled) return
          applyDesign(last)
          undoStack.current = []
          redoStack.current = []
          setCurrentArtworkId(last.id)
          setScreen('editor')
        } catch (e) {
          if (!cancelled) setScreen('gallery')
        }
      })()
    return () => { cancelled = true }
  }, [])

  // ---- spatial hand-draw: go fullscreen on enter, restore on exit. If the
  // user leaves fullscreen (Esc / browser UI), drop out of hand mode so the
  // panels come back. Best-effort: requestFullscreen may reject without a
  // gesture, but the toggle click is one.
  useEffect(() => {
    if (handMode) {
      document.documentElement.requestFullscreen?.().catch(() => {})
    } else if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {})
    }
    const onFsChange = () => {
      if (!document.fullscreenElement && handMode) setHandMode(false)
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [handMode])

  // Centre the grid when entering spatial mode (the panels vanish → the
  // viewport grows), and put the editor view back exactly as it was on exit.
  useEffect(() => {
    if (handMode) {
      preSpatialView.current = view
      spatialFitRef.current = true
    } else if (preSpatialView.current) {
      setView(preSpatialView.current)
      preSpatialView.current = null
    }
  }, [handMode])
  useEffect(() => {
    if (handMode && spatialFitRef.current && viewport.w > 2) {
      spatialFitRef.current = false
      fitView()
    }
  }, [handMode, viewport, fitView])

  // ---- UI ----

  return (
    <div className={`app${handMode ? ' spatial' : ''}`}>
      {/* LEFT panel — tools & document. Scrolls; hold-to-clear pinned at the bottom. */}
      <aside className="panel left">
        <div className="panelScroll">
          <div className="brand">CROSS STITCH<span className="dot" /></div>
          <div className="sub">{tech.subtitle}</div>

          {!canEdit && (
            <div className="lockNote">
              {activeLayer && !activeLayer.visible ? 'Active layer is hidden' : 'Active layer is locked'}
              {' '}— drawing is off.
            </div>
          )}

          {tool !== 'select' && (
            <div className="brushRow">
              <span className="brushLabel">Brush</span>
              <input
                className="slider"
                type="range"
                min="1"
                max="6"
                step="1"
                value={brush}
                onChange={(e) => setBrush(+e.target.value)}
              />
              <span className="brushVal">{brush}</span>
            </div>
          )}

          {(tool === 'select' || selection.size > 0 || placing) && (
            <div className="card selCard">
              <div className="cardTitle">Selection · {selection.size}</div>
              <div className="pillRow">
                <button className="ghost" onClick={recolorSelection} disabled={!selection.size || !canEdit}>Recolour</button>
                <button className="ghost" onClick={deleteSelection} disabled={!selection.size || !canEdit}>Delete</button>
              </div>
              {!placing && (
                <div className="pillRow">
                  <button className="ghost half" onClick={() => startPlacing('copy')} disabled={!selection.size || !canEdit}>Duplicate</button>
                  <button className="ghost half" onClick={() => startPlacing('move')} disabled={!selection.size || !canEdit}>Move</button>
                </div>
              )}
              {placing && (
                <>
                  <div className="cardTitle small">{placing.mode === 'move' ? 'Moving selection' : 'Placing copy'}</div>
                  <div className="pillRow">
                    <button className="ghost half" onClick={placeMotif} disabled={!canEdit}>Place</button>
                    <button className="ghost half" onClick={() => setPlacing(null)}>Cancel</button>
                  </div>
                  <div className="hint tip">
                    {placing.mode === 'move'
                      ? 'Drag the faded beads to their new spot, then tap Place. Cancel puts them back.'
                      : 'Drag the faded copy on the canvas, then tap Place. The placed copy stays selected — Duplicate again to keep stamping.'}
                  </div>
                </>
              )}
              {selection.size > 0 && <button className="ghost" onClick={clearSelection}>Clear selection</button>}
              <div className="cardTitle small">Pattern maker</div>
              <div className="pillRow">
                <button className="ghost" onClick={() => makePattern('grid')} disabled={!selection.size || !canEdit}>Grid</button>
                <button className="ghost" onClick={() => makePattern('brick')} disabled={!selection.size || !canEdit}>Brick</button>
                <button className="ghost" onClick={() => makePattern('halfdrop')} disabled={!selection.size || !canEdit}>½ drop</button>
              </div>
              <Pill
                value={patternGap}
                label="gap beads"
                onChange={(v) => setPatternGap(clampNum(Math.round(v), 0, 60))}
              />
              <div className="hint tip">
                Drag a box over coloured beads to select a motif, then repeat it
                across the whole canvas. Gap = empty beads between repeats.
                Undo removes the pattern.
              </div>
            </div>
          )}

          <div className="hint tip">Drag a palette colour onto the canvas to fill a region.</div>

          <div className="card">
            <div className="cardTitle">Canvas size</div>
            <div className="unitRow">
              {['cm', 'mm', 'in'].map((u) => (
                <button
                  key={u}
                  className={`unitBtn ${unit === u ? 'on' : ''}`}
                  onClick={() => setUnit(u)}
                >{u}</button>
              ))}
            </div>
            <div className="pillRow">
              <Pill value={canvasToU(canvasCm.w)} label={`${UNIT_LABEL[unit]} W`} step={unitStep}
                onChange={(v) => setCanvasCm((c) => ({ ...c, w: clampNum(canvasFromU(v), 1, 300) }))} />
              <Pill value={canvasToU(canvasCm.h)} label={`${UNIT_LABEL[unit]} H`} step={unitStep}
                onChange={(v) => setCanvasCm((c) => ({ ...c, h: clampNum(canvasFromU(v), 1, 300) }))} />
            </div>
            {/* Cell size is independent of canvas size: the canvas stays the cm it's
              set to, and changing the cell just changes how many stitches fit
              (density). Not on the undo stack — it's a document setting, not an
              edit, so Ctrl+Z leaves canvas + cell size alone. */}
            <div className="cardTitle small">Cell size</div>
            <div className="pillRow">
              <Pill value={cellToU(beadMM.w)} label={`${UNIT_LABEL[unit]} / stitch`} step={unitStep}
                onChange={(v) => { const mm = clampNum(cellFromU(v), 0.5, 50); setBeadMM({ w: mm, h: mm }) }} />
            </div>
            <div className="hint">≈ {cols} × {rows} stitches · pinch / scroll to zoom · finger / space-drag to pan · 2-finger tap undo · 3-finger tap redo</div>
          </div>

          <div className="card">
            <div className="cardTitle">Fabric colour</div>
            <div className="colorTop">
              <input type="color" value={bg.color} onChange={(e) => setBg((b) => ({ ...b, type: 'solid', color: e.target.value }))} className="bigSwatch" />
              <Pill value={bg.color} label="hex" text onChange={(v) => setBg((b) => ({ ...b, type: 'solid', color: v }))} />
            </div>
            <div className="hint">The fabric the stitches sit on. Default white.</div>
          </div>
        </div>

        <div className="saveCluster">
          <HoldButton onHold={clearCanvas}>Hold to clear canvas</HoldButton>
        </div>
      </aside>

      <main className="stage">
        <div className="pasteboard" ref={wrapRef}>
          <canvas
            ref={canvasRef}
            className={`board ${grabbing ? 'grab' : ''}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            onPointerLeave={() => {
              if (hoverCellsRef.current) { hoverCellsRef.current = null; requestRedraw() }
            }}
          />
          {/* floating tool strip — right edge, under a right-handed iPad user's
              hand (locked iPad-pass decision #4). Big ≥44px touch targets. */}
          <div className="toolStrip">
            {[
              ['draw', 'Draw', <IconDraw key="d" />],
              ['erase', 'Erase', <IconErase key="e" />],
              ['select', 'Select', <IconSelect key="s" />],
            ].map(([id, label, icon]) => (
              <button
                key={id}
                className={`stripBtn ${tool === id ? 'on' : ''}`}
                onClick={() => setTool(id)}
                title={label}
              >
                {icon}
                <span>{label}</span>
              </button>
            ))}
            <span className="stripSep" />
            <button
              className={`stripBtn ${handMode ? 'on' : ''}`}
              onClick={() => setHandMode((v) => !v)}
              title="Hand draw (webcam)"
            >
              <IconHand />
              <span>Hand</span>
            </button>
            <button
              className={`stripBtn ${showLayers ? 'on' : ''}`}
              onClick={() => setShowLayers((v) => !v)}
              title="Layers"
            >
              <IconLayers />
              <span>Layers</span>
            </button>
          </div>

          {handMode && (
            <HandDraw apiRef={handApiRef} brush={brush} cols={cols} rows={rows}
              cellMM={beadMM.w} onClose={() => setHandMode(false)} />
          )}

          {/* floating Procreate-style layers panel (sits left of the tool strip) */}
          {showLayers && (
            <div className="layersPanel">
              <div className="layersHead">
                <span>LAYERS</span>
                <button className="lpAdd" onClick={addLayer} title="New layer">+</button>
              </div>
              <div className="layersList">
                {/* top of the stack shows first (array is bottom→top) */}
                {[...layers].reverse().map((l) => (
                  <div
                    key={l.id}
                    className={`layerRow ${l.id === activeId ? 'on' : ''}`}
                    onClick={() => switchLayer(l.id)}
                  >
                    <button
                      className="lpEye"
                      onClick={(e) => { e.stopPropagation(); toggleVisible(l.id) }}
                      title={l.visible ? 'Hide layer' : 'Show layer'}
                    >
                      {l.visible ? <IconEye /> : <IconEyeOff />}
                    </button>
                    <span
                      className="lpName"
                      onDoubleClick={() => {
                        const name = window.prompt('Rename layer:', l.name)
                        if (name !== null) renameLayer(l.id, name.trim() || l.name)
                      }}
                      title="Double-click to rename"
                    >
                      {l.name}
                      {l.locked && <em className="lpLockTag">locked</em>}
                    </span>
                    <span className="lpCount">{l.beads.size}</span>
                    <button
                      className="lpLock"
                      onClick={(e) => { e.stopPropagation(); toggleLock(l.id) }}
                      title={l.locked ? 'Unlock layer' : 'Lock layer'}
                    >
                      {l.locked ? <IconLock /> : <IconUnlock />}
                    </button>
                  </div>
                ))}
              </div>
              <div className="layerActions">
                {(() => {
                  const i = layers.findIndex((l) => l.id === activeId)
                  return (
                    <>
                      <button onClick={() => duplicateLayer(activeId)} title="Duplicate active layer">Dup</button>
                      <button onClick={() => mergeDown(activeId)} disabled={i <= 0} title="Merge active layer down">Merge↓</button>
                      <button onClick={() => moveLayer(activeId, 1)} disabled={i >= layers.length - 1} title="Move up">↑</button>
                      <button onClick={() => moveLayer(activeId, -1)} disabled={i <= 0} title="Move down">↓</button>
                      <button onClick={() => deleteLayer(activeId)} disabled={layers.length <= 1} title="Delete active layer">Del</button>
                    </>
                  )
                })()}
              </div>
              <div className="lpHint">Top layer wins where beads overlap. Export flattens visible layers.</div>
            </div>
          )}
          {/* image-adjust mode banner */}
          {bgAdjust && (
            <div className="adjustBar">
              <span>ADJUST IMAGE — DRAG TO MOVE · PINCH / SCROLL TO RESIZE</span>
              <button onClick={() => setBgAdjust(false)}>DONE</button>
            </div>
          )}
          <div className="zoomCtl">
            <button onClick={undo} title="Undo — 2-finger tap or Ctrl+Z">↶</button>
            <button onClick={redo} title="Redo — 3-finger tap or Ctrl+Shift+Z">↷</button>
            <span className="zsep" />
            <button onClick={() => zoomAt(1 / 1.2, viewport.w / 2, viewport.h / 2)} title="Zoom out">−</button>
            <button className="zval" onClick={fitView} title="Fit to screen">{Math.round(view.scale * 100)}%</button>
            <button onClick={() => zoomAt(1.2, viewport.w / 2, viewport.h / 2)} title="Zoom in">+</button>
          </div>
        </div>
        <div className="stageInfo">
          {cols} × {rows} STITCHES · {canvasToU(canvasCm.w)}×{canvasToU(canvasCm.h)} {UNIT_LABEL[unit].toUpperCase()} · CELL {cellToU(beadMM.w)} {UNIT_LABEL[unit].toUpperCase()} · {Math.round(view.scale * 100)}%
          {view.rot ? ` · ${(((Math.round(view.rot * 180 / Math.PI) % 360) + 360) % 360)}°` : ''}
        </div>
      </main>

      {/* RIGHT panel — colour & output. Content scrolls; the save cluster stays
          pinned at the bottom so a big palette can't push it away (iPad pass #6). */}
      <aside className="panel right">
        <div className="panelScroll">

          {/* Colour */}
          <div className="card">
            <div className="cardTitle">Colour</div>
            <div className="colorTop">
              <input
                type="color"
                value={color}
                onChange={(e) => setColor(e.target.value)}
                className="bigSwatch"
              />
              <Pill value={color} label="hex" text onChange={(v) => setColor(v)} />
            </div>
            {recentColors.length > 0 && (
              <>
                <div className="cardTitle small">Recent</div>
                <div className="swatches">
                  {recentColors.map((c, i) => (
                    <button
                      key={i}
                      className={`sw ${c === color ? 'on' : ''}`}
                      style={{ background: c }}
                      onPointerDown={onSwatchDown(c)}
                      onPointerMove={onSwatchMove}
                      onPointerUp={onSwatchUp}
                      onPointerCancel={onSwatchCancel}
                      title={c}
                    />
                  ))}
                </div>
              </>
            )}
            <div className="cardTitle small">Palette</div>
            <div className="swatches">
              {palette.map((c, i) => (
                <button
                  key={i}
                  className={`sw ${c === color ? 'on' : ''}`}
                  style={{ background: c }}
                  onPointerDown={onSwatchDown(c)}
                  onPointerMove={onSwatchMove}
                  onPointerUp={onSwatchUp}
                  onPointerCancel={onSwatchCancel}
                  title={`${c} — tap to pick, drag onto canvas to fill`}
                />
              ))}
              <button
                className="sw add"
                title="Add current colour"
                onClick={() => setPalette((p) => (p.includes(color) ? p : [...p, color]))}
              >+</button>
            </div>
            <button
              className="ghost"
              onClick={() => {
                const name = window.prompt('Name this palette:')
                if (name) persistPalettes([...savedPalettes, { name, colors: palette }])
              }}
            >Save current palette</button>
            {savedPalettes.length > 0 && (
              <>
                <div className="cardTitle small">Saved palettes — click to load</div>
                <div className="savedList">
                  {savedPalettes.map((p, i) => (
                    <div className="savedItem" key={i}>
                      <button
                        className="savedApply"
                        onClick={() => setPalette(p.colors)}
                        title={`Load “${p.name}”`}
                      >
                        <span className="savedName">{p.name}</span>
                        <span className="savedSw">
                          {p.colors.slice(0, 12).map((c, j) => (
                            <i key={j} style={{ background: c }} />
                          ))}
                        </span>
                      </button>
                      <button
                        className="x"
                        title="Delete palette"
                        onClick={() => persistPalettes(savedPalettes.filter((_, k) => k !== i))}
                      >×</button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>

          {/* This artwork — name + auto-save status + a file to move it elsewhere */}
          <div className="card">
            <div className="cardTitle">This artwork</div>
            <Pill value={designName} label="name" text onChange={setDesignName} />
            <button className="ghost" onClick={() => setScreen('gallery')}>← My artworks</button>
            <button className="ghost" onClick={exportDesignFile}>Export this artwork</button>
            <div className="hint tip">
              Saves itself automatically. Open another, or manage all your artworks,
              from My artworks. Export to back up or move to another device.
            </div>
          </div>

          {/* Export — PNG chart for the artisan */}
          <div className="card">
            <div className="cardTitle">Export — chart PNG</div>
            <div className="segmented">
              {[
                ['transparent', 'Transparent'],
                ['screen', 'On-screen'],
              ].map(([id, label]) => (
                <button
                  key={id}
                  className={`seg ${exportBg === id ? 'on' : ''}`}
                  onClick={() => setExportBg(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="hint">One sheet · outlined beads · numbers + guides every 10 · colour key.</div>
          </div>

        </div>

        <div className="saveCluster">
          <button className="primary" onClick={exportPNG}>Save PNG</button>
          <div className="hint tip">Your work auto-saves. “Save PNG” makes the printable chart for the artisan.</div>
        </div>
      </aside>

      {/* floating swatch that follows the pointer while dragging a colour */}
      {dragGhost && (
        <div
          className="dragGhost"
          style={{ left: dragGhost.x, top: dragGhost.y, background: dragGhost.color }}
        />
      )}

      {/* My artworks gallery — covers the editor when not editing. Loading state
          while the boot read of IndexedDB resolves. */}
      {screen !== 'editor' && (
        <div className="galleryScrim">
          {screen === 'loading' ? (
            <div className="galleryLoading">Loading your artworks…</div>
          ) : (
            <div className="gallery">
              <div className="galleryHead">
                <div className="brand big">MY ARTWORKS<span className="dot" /></div>
                <button className="primary newBtn" onClick={() => createArtwork(DEFAULT_TECHNIQUE)}>+ New artwork</button>
              </div>
              {artworks.length === 0 ? (
                <div className="galleryEmpty">
                  No artworks yet. Tap <b>+ New artwork</b> to plant your first one.
                </div>
              ) : (
                <div className="galleryList">
                  {[...artworks]
                    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
                    .map((a) => (
                      <div className="artRow" key={a.id}>
                        <button className="artOpen" onClick={() => openArtwork(a.id)} title="Open">
                          <span className="artName">{a.name}</span>
                          <span className="artMeta">{a.technique} · {a.beads} beads · {timeAgo(a.updatedAt)}</span>
                        </button>
                        <div className="artActions">
                          <button onClick={() => { const n = window.prompt('Rename artwork:', a.name); if (n !== null) renameArtwork(a.id, n) }}>Rename</button>
                          <button onClick={() => duplicateArtwork(a.id)}>Duplicate</button>
                          <button className="del" onClick={() => removeArtwork(a.id)}>Delete</button>
                        </div>
                      </div>
                    ))}
                </div>
              )}
              <div className="galleryFoot">
                <label className="ghost fileBtn half">
                  Import file / backup
                  <input
                    type="file"
                    accept=".json,application/json"
                    style={{ display: 'none' }}
                    onChange={(e) => { onDesignFile(e.target.files[0]); e.target.value = '' }}
                  />
                </label>
                <button className="ghost half" onClick={exportAllArtworks} disabled={!artworks.length}>Back up all</button>
              </div>
              <div className="hint tip galleryHint">
                Artworks are saved in this browser. “Back up all” keeps a safety
                copy you can re-import here or on another device.
              </div>
            </div>
          )}
        </div>
      )}

      <style jsx global>{`
        /* strong ease-out (Emil) — more punch than the CSS default 'ease'. Used
           for press feedback + control transitions across the app. */
        :root { --ease-out: cubic-bezier(0.23, 1, 0.32, 1); }
        html, body, #root { height: 100%; margin: 0; }
        body {
          background: ${T.bg};
          color: ${T.ink};
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Avenir,
            Helvetica, sans-serif;
          /* iPad: no rubber-band scroll, no double-tap zoom, no text selection
             while drawing — the canvas owns all touch gestures */
          overscroll-behavior: none;
          touch-action: manipulation;
          -webkit-user-select: none;
          user-select: none;
          -webkit-tap-highlight-color: transparent;
        }
        * { box-sizing: border-box; }
      `}</style>

      <style jsx>{`
        /* 100dvh = the REAL visible height on iPad Safari (100vh hides behind
           the browser chrome and cut off the bottom buttons) */
        /* dell-1996: the literal black page frame — the whole tool sits inside it */
        .app { display: flex; height: 100vh; height: 100dvh; overflow: hidden;
          border: 7px solid #000; }
        /* spatial hand-draw: the grid takes the whole frame, chrome steps aside
           so the only UI is the dwell overlay (rendered by <HandDraw/>). */
        .app.spatial .panel,
        .app.spatial .toolStrip { display: none; }
        .app.spatial { border-width: 0; }
        /* spatial backdrop: a clean white field (grid floats on white) */
        .app.spatial .pasteboard { background: #fff; }

        /* floating swatch following the pointer during a colour drag */
        .dragGhost {
          position: fixed; z-index: 40; width: 30px; height: 30px;
          border-radius: 10px; pointer-events: none;
          transform: translate(-50%, -130%);
          border: 2px solid #000;
        }
        .stage {
          flex: 1; display: flex; flex-direction: column;
          min-width: 0; min-height: 0;
        }
        /* fixed Figma/Photoshop-style pasteboard: fills the work area, no
           scrollbars. The viewport-sized canvas fills it; pan/zoom is a transform. */
        .pasteboard {
          position: relative; flex: 1; min-height: 0; overflow: hidden;
          background: #d9d9d9;
        }
        .board { display: block; touch-action: none; cursor: crosshair; }
        .board.grab { cursor: grab; }
        .zoomCtl {
          position: absolute; left: 14px; bottom: 14px;
          display: flex; align-items: center; gap: 2px;
          background: ${T.panelSolid};
          border-radius: 14px; padding: 4px;
          border: 1px solid #000;
        }
        .zoomCtl button {
          border: none; background: none; color: ${T.ink}; cursor: pointer;
          font-family: ${T.ui}; font-size: 14px; width: 30px; height: 26px;
          border-radius: 4px;
        }
        .zoomCtl .zval { width: 54px; font-size: 11px; }
        .zsep { width: 1px; height: 18px; background: ${T.line}; margin: 0 3px; }

        /* image-adjust mode banner */
        .adjustBar {
          position: absolute; top: 14px; left: 50%; transform: translateX(-50%);
          display: flex; align-items: center; gap: 12px;
          background: ${T.panelSolid}; border: 1px solid ${T.accent};
          border-radius: ${T.radius}px; padding: 8px 12px;
          font-family: ${T.ui}; font-size: 9px; letter-spacing: 0.08em;
          color: ${T.ink}; white-space: nowrap;
        }
        .adjustBar button {
          border: none; background: ${T.accent}; color: #fff; cursor: pointer;
          font-family: ${T.ui}; font-size: 10px; font-weight: 700;
          letter-spacing: 0.08em; padding: 6px 14px; border-radius: 4px;
        }

        /* floating Draw/Erase/Select strip — right edge, ≥44px touch targets */
        .toolStrip {
          position: absolute; right: 14px; top: 50%; transform: translateY(-50%);
          display: flex; flex-direction: column; gap: 5px;
          background: ${T.panelSolid};
          border-radius: 18px; padding: 6px;
          border: 1px solid #000;
        }
        .stripBtn {
          width: 56px; height: 56px;
          display: flex; flex-direction: column; align-items: center;
          justify-content: center; gap: 4px;
          border: none; background: none; color: ${T.inkSoft};
          border-radius: 5px; cursor: pointer;
          font-family: ${T.ui}; font-size: 8px; text-transform: uppercase;
          letter-spacing: 0.08em;
        }
        .stripBtn.on {
          color: ${T.activeInk}; background: ${T.active};
          box-shadow: inset 0 0 0 1px ${T.accent};
        }
        .stripBtn.on svg { color: ${T.accent}; }
        .stripSep { height: 1px; background: ${T.line}; margin: 3px 6px; }

        /* floating Procreate-style layers panel */
        .layersPanel {
          position: absolute; right: 84px; top: 50%; transform: translateY(-50%);
          width: 210px; max-height: 78%;
          display: flex; flex-direction: column;
          background: ${T.panelSolid};
          border-radius: 18px; padding: 10px;
          border: 1px solid #000; z-index: 20;
        }
        .layersHead {
          display: flex; align-items: center; justify-content: space-between;
          font-family: ${T.ui}; font-size: 10px; letter-spacing: 0.12em;
          color: ${T.inkSoft}; padding: 2px 4px 8px;
        }
        .lpAdd {
          border: none; background: ${T.pill}; color: ${T.ink}; cursor: pointer;
          width: 24px; height: 24px; border-radius: 6px; font-size: 17px; line-height: 1;
        }
        .layersList {
          display: flex; flex-direction: column; gap: 4px;
          overflow-y: auto; -webkit-overflow-scrolling: touch; min-height: 0;
        }
        .layerRow {
          display: flex; align-items: center; gap: 6px;
          background: ${T.pill}; border-radius: 7px; padding: 7px 8px;
          cursor: pointer; border: 1px solid transparent; transition: background 0.12s;
        }
        .layerRow.on { border-color: ${T.accent}; background: #f6f6f6; }
        .lpEye, .lpLock {
          flex-shrink: 0; border: none; background: none; cursor: pointer;
          color: ${T.inkSoft}; display: flex; align-items: center; padding: 2px;
        }
        .lpName {
          flex: 1; min-width: 0; font-family: ${T.ui}; font-size: 11px;
          color: ${T.ink}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
          display: flex; align-items: baseline; gap: 6px;
        }
        .lpLockTag { font-size: 8px; font-style: normal; color: ${T.inkSoft};
          text-transform: uppercase; letter-spacing: 0.08em; }
        .lpCount { flex-shrink: 0; font-family: ${T.ui}; font-size: 9px; color: ${T.inkSoft}; }
        .layerActions {
          display: flex; gap: 4px; padding-top: 8px; margin-top: 6px;
          border-top: 1px solid ${T.line};
        }
        .layerActions button {
          flex: 1; min-width: 0; border: none; background: ${T.pill}; color: ${T.ink};
          cursor: pointer; border-radius: 6px; padding: 7px 2px;
          font-family: ${T.ui}; font-size: 9px; letter-spacing: 0.02em;
        }
        .layerActions button:disabled { opacity: 0.3; cursor: not-allowed; }
        .lpHint { font-family: ${T.ui}; font-size: 8.5px; color: ${T.inkSoft};
          line-height: 1.5; padding: 8px 4px 2px; }

        /* active-layer-not-editable banner (left panel) */
        .lockNote {
          background: #ffffff; border: 1px solid ${T.accent};
          border-radius: ${T.radius}px; padding: 8px 10px;
          font-family: ${T.ui}; font-size: 9px; letter-spacing: 0.04em;
          color: ${T.ink}; line-height: 1.5;
        }
        .stageInfo {
          flex-shrink: 0; color: ${T.inkSoft}; font-size: 10px; font-family: ${T.ui};
          text-transform: uppercase; letter-spacing: 0.08em;
          padding: 9px 16px; border-top: 1px solid ${T.line}; background: ${T.bg};
        }

        .panel {
          width: 264px; flex-shrink: 0;
          background: ${T.panel};
          padding: 20px 16px; overflow: hidden;
          display: flex; flex-direction: column; gap: 13px;
        }
        .panel.left { border-right: 1px solid ${T.line}; }
        .panel.right { border-left: 1px solid ${T.line}; }
        /* both panels: cards scroll, the pinned cluster below stays visible */
        .panelScroll {
          flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden;
          -webkit-overflow-scrolling: touch;
          display: flex; flex-direction: column; gap: 11px;
        }
        .saveCluster {
          flex-shrink: 0; display: flex; flex-direction: column; gap: 7px;
          padding-top: 11px; border-top: 1px solid ${T.line};
        }
        .brand {
          font-size: 21px; font-weight: 900; letter-spacing: 0; text-transform: uppercase;
          font-family: ${T.display}; display: inline-flex; align-items: center;
        }
        .dot {
          width: 8px; height: 8px; border-radius: 50%;
          background: ${T.accent}; margin-left: 7px;
        }
        .sub { color: ${T.inkSoft}; font-size: 10px; margin-top: -8px;
          font-family: ${T.ui}; letter-spacing: 0.12em; }

        .tip { color: ${T.inkSoft}; opacity: 0.8; }

        /* unit selector (cm / mm / in) — muted, active = tone not hue (spec §7.5) */
        .unitRow { display: flex; gap: 4px; margin-bottom: 8px; }
        .unitBtn {
          flex: 1; padding: 6px 0; border: 1px solid ${T.line}; background: ${T.pill};
          color: ${T.inkSoft}; border-radius: 8px; cursor: pointer;
          font-family: ${T.ui}; font-size: 11px; text-transform: uppercase;
          letter-spacing: 0.06em; -webkit-user-select: none; user-select: none;
        }
        .unitBtn.on { background: ${T.active}; color: ${T.activeInk}; border-color: ${T.active}; font-weight: 700; }

        /* brush size slider */
        .brushRow { display: flex; align-items: center; gap: 10px; padding: 2px 2px; }
        .brushLabel { font-family: ${T.ui}; font-size: 10px; text-transform: uppercase;
          letter-spacing: 0.1em; color: ${T.inkSoft}; }
        .brushVal { font-family: ${T.ui}; font-size: 12px; color: ${T.ink}; width: 12px; text-align: right; }
        /* min-width: 0 — a range input refuses to flex-shrink below its ~129px
           built-in size otherwise, which made the left panel scroll sideways */
        .slider { flex: 1; min-width: 0; -webkit-appearance: none; appearance: none; height: 3px;
          background: ${T.line}; border-radius: 3px; outline: none; }
        .slider::-webkit-slider-thumb { -webkit-appearance: none; appearance: none;
          width: 14px; height: 14px; border-radius: 50%; background: ${T.ink}; cursor: pointer; }
        .slider::-moz-range-thumb { width: 14px; height: 14px; border: none; border-radius: 50%;
          background: ${T.ink}; cursor: pointer; }

        /* selection actions */
        .selCard .pillRow { gap: 7px; }
        .ghost:disabled { opacity: 0.35; cursor: not-allowed; }

        /* accessibility: a clear keyboard focus ring on EVERY control — not just
           the side panels (the tool strip, zoom pill, gallery and modal need it
           too). :focus-visible shows it for keyboard use without ringing on tap. */
        button:focus-visible, input:focus-visible, label:focus-within,
        [tabindex]:focus-visible { outline: 2px solid ${T.accent}; outline-offset: 1px; }

        .card {
          background: ${T.panelSolid};
          border: 1px solid ${T.line};
          padding: 16px; display: flex; flex-direction: column; gap: 11px;
        }
        .cardTitle { font-size: 10px; font-weight: 600; color: ${T.inkSoft};
          font-family: ${T.ui}; text-transform: uppercase; letter-spacing: 0.1em; }
        .cardTitle.small { margin-top: 4px; }
        .hint { font-size: 10px; color: ${T.inkSoft}; font-family: ${T.ui};
          letter-spacing: 0.02em; line-height: 1.5; }

        .segmented { display: flex; gap: 6px; }
        .seg {
          flex: 1; padding: 9px 6px; border: none;
          background: ${T.pill}; color: ${T.ink};
          border-radius: 9px; cursor: pointer; font-size: 13px; font-weight: 600;
          transition: background 0.12s;
        }
        .seg.on { background: ${T.active}; color: ${T.activeInk}; }

        .pillRow { display: flex; gap: 8px; }

        .colorTop { display: flex; gap: 10px; align-items: center; }
        .bigSwatch {
          width: 52px; height: 52px; padding: 0; border: 1px solid ${T.line};
          border-radius: 14px; background: none; cursor: pointer;
        }
        .swatches { display: flex; flex-wrap: wrap; gap: 7px; }
        .sw {
          width: 28px; height: 28px; border-radius: 9px; cursor: pointer;
          border: 2px solid transparent; box-shadow: inset 0 0 0 1px rgba(0,0,0,0.08);
          touch-action: none; /* a finger on a swatch drags colour, not the panel */
        }
        .sw.on { border-color: ${T.ink}; }
        .sw.add {
          background: ${T.pill}; color: ${T.inkSoft}; border: 1px dashed ${T.line};
          font-size: 16px; line-height: 1;
        }
        .savedList { display: flex; flex-direction: column; gap: 5px;
          max-height: 168px; overflow-y: auto; }
        .savedItem { display: flex; align-items: stretch; gap: 4px; }
        .savedApply {
          flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px;
          background: ${T.pill}; border: none; border-radius: 8px; padding: 7px 9px;
          cursor: pointer; text-align: left; transition: background 0.12s;
        }
        .savedName { font-family: ${T.ui}; font-size: 10px; color: ${T.ink};
          text-transform: uppercase; letter-spacing: 0.06em; }
        .savedSw { display: flex; flex-wrap: wrap; gap: 3px; }
        .savedSw i { width: 14px; height: 14px; border-radius: 3px; display: block;
          box-shadow: inset 0 0 0 1px rgba(255,255,255,0.08); }
        .x { background: none; border: none; color: ${T.inkSoft}; cursor: pointer;
          font-size: 16px; padding: 0 5px; }
        .ghost, .fileBtn {
          padding: 10px; border: none; background: ${T.pill};
          color: ${T.ink}; border-radius: 10px; cursor: pointer; font-size: 13px;
          font-weight: 600; text-align: center; display: block; transition: background 0.12s;
        }
        .ghost.half { flex: 1; min-width: 0; }
        .primary {
          padding: 14px; border: none; cursor: pointer;
          background: ${T.accent}; color: #ffffff;
          border-radius: ${T.radius}px; font-size: 12px; font-weight: 700;
          font-family: ${T.ui}; text-transform: uppercase; letter-spacing: 0.1em;
          transition: opacity 0.12s;
        }
        /* technique chooser modal */
        .modalScrim {
          position: fixed; inset: 0; z-index: 60; display: flex;
          align-items: center; justify-content: center; padding: 24px;
          background: rgba(0,0,0,0.72);
          background-image: radial-gradient(${T.line} 1px, transparent 1px);
          background-size: 16px 16px;
        }
        .modal {
          width: 100%; max-width: 460px; display: flex; flex-direction: column; gap: 14px;
          background: ${T.panelSolid}; border: 1px solid ${T.line};
          border-radius: ${T.radius}px; padding: 22px;
          box-shadow: 6px 6px 0 #000;
        }
        .modalTitle { font-family: ${T.ui}; font-size: 12px; font-weight: 700;
          letter-spacing: 0.14em; color: ${T.ink};
          display: flex; align-items: center; gap: 8px; }
        .modalTitle::after { content: ''; width: 7px; height: 7px; border-radius: 50%;
          background: ${T.accent}; }
        .modalSub { font-family: ${T.ui}; font-size: 10px; line-height: 1.6;
          color: ${T.inkSoft}; }
        .techGrid { display: flex; gap: 12px; flex-wrap: wrap; }
        .techCard {
          flex: 1; min-width: 160px; text-align: left; cursor: pointer;
          display: flex; flex-direction: column; gap: 7px;
          background: ${T.pill}; border: 1px solid ${T.line};
          border-radius: 10px; padding: 16px;
        }
        .techCard.on { border-color: ${T.accent}; }
        .techName { font-size: 14px; font-weight: 700; color: ${T.ink}; }
        .techDesc { font-family: ${T.ui}; font-size: 10px; line-height: 1.5; color: ${T.inkSoft}; }

        /* My artworks gallery (covers the editor when not editing) */
        .galleryScrim {
          position: fixed; inset: 0; z-index: 50; display: flex;
          align-items: flex-start; justify-content: center; overflow-y: auto;
          padding: 40px 24px; background: ${T.bg};
        }
        .galleryLoading {
          margin-top: 18vh; font-family: ${T.ui}; font-size: 12px;
          letter-spacing: 0.1em; color: ${T.inkSoft};
        }
        .gallery {
          width: 100%; max-width: 640px; display: flex; flex-direction: column; gap: 16px;
        }
        .galleryHead { display: flex; align-items: center; justify-content: space-between; }
        .brand.big { font-size: 22px; }
        .newBtn { width: auto; padding: 12px 18px; }
        .galleryEmpty {
          font-family: ${T.ui}; font-size: 12px; line-height: 1.7; color: ${T.inkSoft};
          background: ${T.panelSolid}; border: 1px solid ${T.line};
          border-radius: ${T.radius}px; padding: 28px; text-align: center;
        }
        .galleryEmpty b { color: ${T.ink}; }
        .galleryList { display: flex; flex-direction: column; gap: 8px; }
        .artRow {
          display: flex; align-items: stretch; gap: 8px;
          background: ${T.panelSolid}; border: 1px solid ${T.line};
          border-radius: ${T.radius}px; padding: 6px;
        }
        .artOpen {
          flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px;
          background: none; border: none; cursor: pointer; text-align: left; padding: 8px 10px;
          border-radius: 5px; transition: background 0.12s;
        }
        .artName { font-size: 14px; font-weight: 700; color: ${T.ink};
          white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .artMeta { font-family: ${T.ui}; font-size: 10px; color: ${T.inkSoft}; }
        .artActions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
        .artActions button {
          border: none; background: ${T.pill}; color: ${T.ink}; cursor: pointer;
          font-family: ${T.ui}; font-size: 9px; text-transform: uppercase;
          letter-spacing: 0.04em; padding: 8px 9px; border-radius: 6px;
        }
        .galleryFoot { display: flex; gap: 8px; }
        .galleryHint { text-align: center; }

        /* ── interaction polish (Emil) ─────────────────────────────────────
           One unified transition for every control (supersedes the per-class
           background/opacity ones above) + scale-on-press feedback. The press
           scale is the "the UI heard you" signal HCI calls visibility of system
           status; the strong custom ease-out has more punch than CSS 'ease'. */
        .stripBtn, .unitBtn, .seg, .ghost, .fileBtn, .primary, .newBtn, .sw,
        .bigSwatch, .layerRow, .lpAdd, .lpEye, .lpLock, .savedApply, .techCard,
        .artOpen, .artActions button, .x, .zoomCtl button {
          transition: background 120ms ease, border-color 120ms ease,
            color 120ms ease, opacity 120ms ease, box-shadow 120ms ease,
            transform 140ms var(--ease-out);
        }
        .stripBtn:active, .unitBtn:active, .seg:active, .ghost:active,
        .fileBtn:active, .primary:active, .newBtn:active, .sw:active,
        .bigSwatch:active, .lpAdd:active, .lpEye:active, .lpLock:active,
        .savedApply:active, .techCard:active, .artOpen:active,
        .artActions button:active, .x:active, .zoomCtl button:active {
          transform: scale(0.96);
        }
        /* a disabled control must not pretend to respond */
        .ghost:disabled:active { transform: none; }

        /* respect reduced-motion: drop the movement, keep colour/opacity fades */
        @media (prefers-reduced-motion: reduce) {
          .stripBtn:active, .unitBtn:active, .seg:active, .ghost:active,
          .fileBtn:active, .primary:active, .newBtn:active, .sw:active,
          .bigSwatch:active, .lpAdd:active, .lpEye:active, .lpLock:active,
          .savedApply:active, .techCard:active, .artOpen:active,
          .artActions button:active, .x:active, .zoomCtl button:active {
            transform: none;
          }
        }

        /* Hover only on real pointers. On touch (iPad — the primary device)
           :hover sticks after a tap, leaving controls stuck highlighted; the
           :active press-scale above is the touch feedback instead. */
        @media (hover: hover) and (pointer: fine) {
          .zoomCtl button:hover { background: #ececec; }
          .stripBtn:hover { color: ${T.ink}; background: #ececec; }
          .lpAdd:hover { background: #ececec; }
          .layerRow:hover { background: #ececec; }
          .lpEye:hover, .lpLock:hover { color: ${T.ink}; }
          .layerActions button:hover { background: #ececec; }
          .unitBtn:hover { color: ${T.ink}; }
          .ghost:disabled:hover { background: ${T.pill}; }
          .seg:hover { background: #ececec; }
          .savedApply:hover { background: #ececec; }
          .x:hover { color: ${T.accent}; }
          .ghost:hover, .fileBtn:hover { background: #ececec; }
          .primary:hover { opacity: 0.88; }
          .techCard:hover { background: #ececec; border-color: ${T.inkSoft}; }
          .artOpen:hover { background: ${T.pill}; }
          .artActions button:hover { background: #ececec; }
          .artActions .del:hover { color: #fff; background: ${T.accent}; }
        }
      `}</style>
    </div>
  )
}

