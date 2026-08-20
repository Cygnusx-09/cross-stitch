// Hand tracking via MediaPipe Tasks-Vision HandLandmarker.
//
// The MediaPipe runtime + model are loaded from a CDN ON DEMAND (dynamic import
// with @vite-ignore) so they never enter the Vite bundle or npm-audit surface —
// the camera is only ever spun up when the user turns hand-draw on. Inference
// runs entirely in the browser (WASM/WebGL); no video frame ever leaves the
// machine.
//
// getUserMedia requires a secure context: works on http://localhost, but a
// physical device over LAN needs HTTPS.

const VISION_CDN =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18'
const WASM_CDN = `${VISION_CDN}/wasm`
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'

let _vision = null // { HandLandmarker, DrawingUtils, FilesetResolver, fileset }

// Load and cache the MediaPipe module + WASM fileset (once per page).
async function loadVision() {
  if (_vision) return _vision
  const mod = await import(/* @vite-ignore */ `${VISION_CDN}`)
  const fileset = await mod.FilesetResolver.forVisionTasks(WASM_CDN)
  _vision = {
    HandLandmarker: mod.HandLandmarker,
    DrawingUtils: mod.DrawingUtils,
    HAND_CONNECTIONS: mod.HandLandmarker.HAND_CONNECTIONS,
    fileset,
  }
  return _vision
}

// Create a tracker bound to a <video> element.
//   onResult(landmarks|null)  — fired every frame; landmarks is the first hand's
//                               21-point array of {x,y,z} (normalized 0..1,
//                               x already in the un-mirrored camera space) or
//                               null when no hand is present.
//   onError(err), onReady()   — lifecycle.
// Returns { start, stop, getVision }.
export function createHandTracker({ video, onResult, onError, onReady }) {
  let landmarker = null
  let stream = null
  let raf = 0
  let running = false
  let lastVideoTime = -1

  async function start() {
    if (running) return
    running = true
    try {
      const v = await loadVision()
      landmarker = await v.HandLandmarker.createFromOptions(v.fileset, {
        baseOptions: { modelAssetPath: MODEL_URL, delegate: 'GPU' },
        runningMode: 'VIDEO',
        numHands: 1,
        // a touch lower than default so the tracker holds the hand instead of
        // dropping it on a slightly ambiguous frame (loss-debounce in HandDraw
        // absorbs the noise this lets through)
        minHandDetectionConfidence: 0.4,
        minHandPresenceConfidence: 0.3,
        minTrackingConfidence: 0.3,
      })
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 640, height: 480, facingMode: 'user' },
        audio: false,
      })
      if (!running) {
        // stop() was called mid-await — tear the stream back down
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      video.srcObject = stream
      await video.play()
      onReady?.()
      loop()
    } catch (err) {
      running = false
      onError?.(err)
    }
  }

  function loop() {
    if (!running) return
    raf = requestAnimationFrame(loop)
    if (!landmarker || video.readyState < 2) return
    if (video.currentTime === lastVideoTime) return
    lastVideoTime = video.currentTime
    let res
    try {
      res = landmarker.detectForVideo(video, performance.now())
    } catch {
      return
    }
    const hand = res?.landmarks?.[0] || null
    onResult?.(hand)
  }

  function stop() {
    running = false
    cancelAnimationFrame(raf)
    if (stream) {
      stream.getTracks().forEach((t) => t.stop())
      stream = null
    }
    if (video) video.srcObject = null
    // keep `landmarker` + cached module so re-enabling is instant
  }

  return { start, stop, getVision: () => _vision }
}
