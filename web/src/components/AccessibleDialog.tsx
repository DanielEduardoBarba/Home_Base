'use client'

import { useId, useRef, type CSSProperties, type ReactNode } from 'react'
import { useAccessibleDialog, type UseAccessibleDialogOptions } from '../lib/useAccessibleDialog'

const DEFAULT_OVERLAY =
  'fixed inset-0 z-50 hb-overlay hb-dialog-overlay backdrop-blur-sm flex items-end sm:items-center justify-center'
const DEFAULT_PANEL = 'w-full max-w-sm hb-surface p-4 space-y-3 shadow-xl'

type Props = UseAccessibleDialogOptions & {
  children: ReactNode
  title?: string
  titleId?: string
  overlayClassName?: string
  panelClassName?: string
  overlayStyle?: CSSProperties
  panelStyle?: CSSProperties
  /** When false, do not close on overlay click. Default true. */
  closeOnOverlay?: boolean
}

/**
 * Overlay + panel dialog with the shared a11y behavior.
 * Renders nothing when `open` is false.
 */
export function AccessibleDialog({
  open,
  onClose,
  confirm,
  initialFocus,
  focusKey,
  children,
  title,
  titleId,
  label,
  labelledBy,
  overlayClassName = DEFAULT_OVERLAY,
  panelClassName = DEFAULT_PANEL,
  overlayStyle,
  panelStyle,
  closeOnOverlay = true,
}: Props) {
  const id = useId()
  /** A press that starts on the panel (e.g. a button) must not close via the backdrop. */
  const pressOnOverlay = useRef(false)
  const headingId = titleId || `hb-dialog-title-${id}`
  const resolvedLabelledBy = labelledBy || (title ? headingId : undefined)
  const { ref, dialogProps } = useAccessibleDialog<HTMLDivElement>({
    open,
    onClose,
    confirm,
    initialFocus,
    focusKey,
    labelledBy: resolvedLabelledBy,
    label: title ? undefined : label,
  })

  if (!open) return null

  return (
    <div
      className={overlayClassName}
      style={overlayStyle}
      role="presentation"
      onPointerDown={(e) => {
        pressOnOverlay.current = e.target === e.currentTarget
      }}
      onClick={
        closeOnOverlay
          ? (e) => {
              const fromOverlay = pressOnOverlay.current
              pressOnOverlay.current = false
              if (fromOverlay && e.target === e.currentTarget) onClose?.()
            }
          : undefined
      }
    >
      <div
        ref={ref}
        className={`hb-dialog-panel ${panelClassName}`}
        style={panelStyle}
        {...dialogProps}
        onClick={(e) => e.stopPropagation()}
      >
        {title ? (
          <h2 id={headingId} className="hb-dialog-title">
            {title}
          </h2>
        ) : null}
        {children}
      </div>
    </div>
  )
}
