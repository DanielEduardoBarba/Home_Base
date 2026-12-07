'use client'

import { useState } from 'react'
import { canAddFactoryBot } from '../../lib/factoryView'
import type { FactoryTeamBot } from '../../lib/factoryApi'

const ROLES = ['developer', 'qa_tester', 'spec_writer', 'designer', 'planner', 'qa_manager', 'secrets', 'release']

export function FloorTeam({
  team,
  onAdd,
}: {
  team: FactoryTeamBot[]
  onAdd: (role: string, name: string) => Promise<void>
}) {
  const [role, setRole] = useState('developer')
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const open = canAddFactoryBot(team.length)
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">Team</h3>
      <ul className="flex flex-col gap-1">
        {team.map((bot) => (
          <li key={bot.id} data-testid="floor-team-bot" className="text-sm flex justify-between gap-2">
            <span className="truncate">{bot.name}</span>
            <span className="text-mute shrink-0">{bot.role}</span>
          </li>
        ))}
      </ul>
      {open ? (
        <form
          className="flex flex-col sm:flex-row gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            setError('')
            void onAdd(role, name.trim()).catch((err: unknown) =>
              setError(err instanceof Error ? err.message : 'Could not add'),
            )
          }}
        >
          <select className="hb-input" value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <input
            className="hb-input flex-1"
            placeholder="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" className="hb-btn">
            Add bot
          </button>
        </form>
      ) : (
        <p className="text-sm text-mute">12 Factory Bots is the maximum on this Floor, including the Floor Manager.</p>
      )}
      {error ? <p className="text-sm text-red-600">{error}</p> : null}
    </section>
  )
}
