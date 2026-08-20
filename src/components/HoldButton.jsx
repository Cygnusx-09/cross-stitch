import { useRef, useState } from 'react'
import { T } from '../theme'

// Press-and-hold button: the action fires only after `duration` ms of
// continuous press (release/leave cancels). A sweeping fill shows progress —
// no confirm dialog needed, and the action is undo-able anyway.
export function HoldButton({ duration = 700, onHold, children }) {
  const timer = useRef(null)
  const [holding, setHolding] = useState(false)
  const start = (e) => {
    e.preventDefault()
    setHolding(true)
    timer.current = setTimeout(() => {
      setHolding(false)
      onHold()
    }, duration)
  }
  const cancel = () => {
    setHolding(false)
    clearTimeout(timer.current)
  }
  return (
    <button
      className={`holdBtn ${holding ? 'holding' : ''}`}
      onPointerDown={start}
      onPointerUp={cancel}
      onPointerLeave={cancel}
      onPointerCancel={cancel}
    >
      <span className="holdFill" style={{ transitionDuration: `${duration}ms` }} />
      <span className="holdLabel">{children}</span>
      <style jsx>{`
        .holdBtn {
          position: relative; overflow: hidden; touch-action: none;
          padding: 12px; border: none; background: ${T.pill}; color: ${T.inkSoft};
          border-radius: 10px; cursor: pointer; font-size: 12px; font-weight: 600;
          text-align: center; width: 100%; -webkit-user-select: none; user-select: none;
          transition: transform 140ms var(--ease-out), color 120ms ease;
        }
        .holdBtn:hover { color: ${T.ink}; }
        .holdBtn:active { transform: scale(0.98); }
        .holdFill {
          position: absolute; inset: 0; background: ${T.accent}; opacity: 0.85;
          transform: scaleX(0); transform-origin: left;
          transition-property: transform; transition-timing-function: linear;
        }
        .holdBtn.holding .holdFill { transform: scaleX(1); }
        .holdBtn.holding .holdLabel { color: #ffffff; }
        .holdLabel { position: relative; }
      `}</style>
    </button>
  )
}
