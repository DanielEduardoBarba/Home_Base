'use client'

import { useRef, type ReactNode } from 'react'

/**
 * iPhone-style switch. Click/tap toggles once; a short lock prevents
 * double-fire from touch+click or layout-shift ghost clicks (on → off).
 */
export function IosToggle({
  checked,
  onChange,
  disabled = false,
  label,
  hint,
  title,
  testId,
  className = '',
}: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  label: ReactNode
  hint?: ReactNode
  title?: string
  testId?: string
  className?: string
}) {
  const lockUntil = useRef(0)
  const lastCommitted = useRef(checked)
  lastCommitted.current = checked

  function apply(next: boolean, e: { preventDefault(): void; stopPropagation(): void }) {
    e.preventDefault()
    e.stopPropagation()
    if (disabled) return
    const now = Date.now()
    if (now < lockUntil.current) return
    if (lastCommitted.current === next) return
    lockUntil.current = now + 450
    lastCommitted.current = next
    onChange(next)
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      title={title}
      disabled={disabled}
      data-testid={testId}
      onClick={(e) => apply(!lastCommitted.current, e)}
      className={`hb-ios-toggle-row ${checked ? 'hb-ios-toggle-row--on' : ''} ${
        disabled ? 'hb-ios-toggle-row--disabled' : ''
      } ${className}`.trim()}
    >
      <span className="hb-ios-toggle-copy min-w-0">
        <span className="hb-ios-toggle-label">{label}</span>
        {hint ? <span className="hb-ios-toggle-hint">{hint}</span> : null}
      </span>
      <span className={`hb-ios-switch ${checked ? 'hb-ios-switch--on' : ''}`} aria-hidden>
        <span className="hb-ios-switch-knob" />
      </span>
    </button>
  )
}
