'use client'

import { playgroundSrc } from '../../lib/factoryPhase3'

/** One live page for a style option. The frame document is styled only from that option's tokens. */
export function StylePlayground({
  floorId,
  optionId,
  name,
}: {
  floorId: string
  optionId: string
  name: string
}) {
  return (
    <figure className="hb-style-preview">
      <figcaption className="hb-label">Style playground · {name}</figcaption>
      <iframe
        title={`Style playground ${name}`}
        src={playgroundSrc(floorId, optionId)}
        data-testid="style-playground"
      />
    </figure>
  )
}
