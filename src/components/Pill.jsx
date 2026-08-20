import { useState } from 'react'
import { T } from '../theme'

// Inline-labeled input pill (signature look, spec §7.5).
// While focused it edits a local draft string, so the field can be cleared
// to type a fresh number (a clamped controlled input made that impossible);
// the real value only updates on valid input and snaps back on blur.
export function Pill({ value, label, onChange, step = 1, text = false }) {
  const [draft, setDraft] = useState(null)
  return (
    <div className="pill">
      <input
        className="pillInput"
        type={text ? 'text' : 'number'}
        value={draft !== null ? draft : value}
        step={step}
        onFocus={() => setDraft(String(value))}
        onChange={(e) => {
          const v = e.target.value
          setDraft(v)
          if (text) {
            onChange(v)
            return
          }
          const n = parseFloat(v)
          if (!Number.isNaN(n)) onChange(n)
        }}
        onBlur={() => setDraft(null)}
      />
      <span className="pillLabel">{label}</span>
      <style jsx>{`
        .pill {
          flex: 1; display: flex; align-items: baseline; gap: 4px;
          background: ${T.pill}; border: none;
          border-radius: ${T.radius}px; padding: 9px 12px; min-width: 0;
        }
        .pillInput {
          border: none; outline: none; width: 100%; min-width: 0;
          font-size: 14px; font-weight: 600; color: ${T.ink}; background: none;
          font-family: ${T.mono}; -moz-appearance: textfield;
        }
        /* remove the number-input spinner / scroll buttons (clean minimal) */
        .pillInput::-webkit-outer-spin-button,
        .pillInput::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
        .pillLabel { font-size: 9px; color: ${T.inkSoft}; font-weight: 600; flex-shrink: 0;
          font-family: ${T.mono}; text-transform: uppercase; letter-spacing: 0.08em; }
      `}</style>
    </div>
  )
}
