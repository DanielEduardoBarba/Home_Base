'use client'

import type { FactoryTeamBot } from '../../lib/factoryApi'
import { roleLabel } from '../../lib/factoryView'
import { BotPresenceBlob } from '../bots/BotPresenceBlob'

/** A Floor bot's face, as drawn on the Bots list. A ring turns only while it has a run going. */
export function FloorBotFace({
  bot,
  size = 36,
  live = false,
}: {
  bot: Pick<FactoryTeamBot, 'id' | 'name' | 'role' | 'color' | 'form'>
  size?: number
  live?: boolean
}) {
  return (
    <span
      className="hb-floor-face"
      data-live={live ? 'true' : undefined}
      role="img"
      aria-label={`${bot.name}, ${roleLabel(bot.role)}${live ? ', working' : ''}`}
      style={{ width: size + 8, height: size + 8 }}
    >
      {live && <span className="hb-floor-face-ring hb-spinner" aria-hidden />}
      <BotPresenceBlob
        id={bot.id}
        color={bot.color || '#64748b'}
        form={bot.form}
        size={size}
        streaming={live}
        phase={live ? 'thinking' : 'idle'}
      />
    </span>
  )
}
