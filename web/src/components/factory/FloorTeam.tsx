'use client'

import { useState } from 'react'
import {
  addableFactoryRoles,
  canAddFactoryBot,
  FACTORY_BOT_CAP,
  nameAlreadyHasRole,
  roleLabel,
} from '../../lib/factoryView'
import { developmentFocus } from '../../lib/factoryProgress'
import type { FactoryLedgerEntry, FactoryTeamBot } from '../../lib/factoryApi'
import { ConsoleIcon } from '../ConsoleIcon'
import { FloorBotFace } from './FloorBotFace'

export function FloorTeam({
  team,
  entries,
  working,
  onAdd,
}: {
  team: FactoryTeamBot[]
  entries: FactoryLedgerEntry[]
  /** Bot id → has a run going. */
  working?: Record<string, boolean>
  onAdd: (role: string, name: string) => Promise<void>
}) {
  const [role, setRole] = useState('developer')
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const open = canAddFactoryBot(team.length)
  const roles = addableFactoryRoles(team.map((bot) => bot.role))
  const selected = roles.includes(role) ? role : roles[0] || 'developer'
  return (
    <section className="hb-floor-panel hb-surface" id="floor-team" tabIndex={-1}>
      <div className="hb-panel-head">
        <h2>Team</h2>
        <span className="hb-tag">
          {team.length} / {FACTORY_BOT_CAP} bots
        </span>
      </div>
      <h3 className="hb-label">Development focus</h3>
      <ul className="hb-floor-team">
        {developmentFocus(team, entries).map((bot) => {
          const title = roleLabel(bot.role)
          return (
            <li key={bot.id} data-testid="floor-team-bot">
              <FloorBotFace bot={bot} live={working?.[bot.id] === true} />
              <span>
                <strong>{bot.name}</strong>
                {!nameAlreadyHasRole(bot.name, title) && (
                  <span className="text-mute"> · {title}</span>
                )}
                <span className="block text-mute text-xs">{bot.caption}</span>
              </span>
            </li>
          )
        })}
      </ul>
      {open ? (
        <form
          className="hb-floor-form hb-team-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (busy) return
            setError('')
            setBusy(true)
            const label = name.trim() || roleLabel(selected)
            void onAdd(selected, label)
              .then(() => setName(''))
              .catch((err: unknown) =>
                setError(err instanceof Error ? err.message : 'Could not add'),
              )
              .finally(() => setBusy(false))
          }}
        >
          <label>
            Role
            <select
              className="hb-input mt-1 w-full"
              value={selected}
              onChange={(e) => setRole(e.target.value)}
              aria-label="Role"
            >
              {roles.map((r) => (
                <option key={r} value={r}>
                  {roleLabel(r)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Bot name
            <input
              className="hb-input mt-1 w-full"
              aria-label="Bot name"
              placeholder="Optional name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <button type="submit" className="hb-btn" disabled={busy}>
            <ConsoleIcon name="add" /> {busy ? 'Adding…' : 'Add bot'}
          </button>
        </form>
      ) : (
        <p className="text-sm text-mute">
          12 Factory Bots is the maximum on this Floor, including the Floor Manager.
        </p>
      )}
      {error ? (
        <p className="text-sm text-danger break-words" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}
