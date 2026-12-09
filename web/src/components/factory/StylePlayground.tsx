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
    <iframe
      title={`Style playground ${name}`}
      src={playgroundSrc(floorId, optionId)}
      className="w-full min-w-0 border-0 rounded"
      style={{ minHeight: '40rem' }}
      data-testid="style-playground"
    />
  )
}
