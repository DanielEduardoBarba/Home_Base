import type { RefObject } from 'react'
import { ConsoleIcon } from './ConsoleIcon'

/** Local navigation within a scroll pane. No location hash or app history entry. */
export function SectionJump({
  label,
  sections,
  scrollPane,
}: {
  label: string
  sections: { id: string; name: string }[]
  scrollPane?: RefObject<HTMLElement | null>
}) {
  return (
    <label className="hb-section-jump">
      <ConsoleIcon name="list" />
      {label}
      <ConsoleIcon name="down" />
      <select
        aria-label={label}
        value=""
        onChange={(event) => {
          const target = document.getElementById(event.target.value)
          if (!target) return
          const reveal = () => {
            const pane = scrollPane?.current
            if (pane) {
              // Keep a nested panel's index and Close button on screen.
              const inset = parseFloat(getComputedStyle(pane).scrollPaddingTop) || 0
              const distance = target.getBoundingClientRect().top - pane.getBoundingClientRect().top
              pane.scrollTo({
                top: target.id === sections[0]?.id ? 0 : pane.scrollTop + distance - inset,
              })
              pane.scrollIntoView({ block: 'nearest' })
            } else {
              target.scrollIntoView({ block: 'start', inline: 'nearest' })
            }
          }
          if (target instanceof HTMLDetailsElement && !target.open) {
            // A disclosure can mount its content on toggle, changing the scroll range.
            target.addEventListener('toggle', () => requestAnimationFrame(reveal), { once: true })
            target.open = true
          } else {
            reveal()
          }
          const focus = target.querySelector<HTMLElement>(':scope > summary') || target
          focus.focus({ preventScroll: true })
        }}
      >
        <option value="" disabled>
          {label}
        </option>
        {sections.map(({ id, name }) => (
          <option value={id} key={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  )
}
