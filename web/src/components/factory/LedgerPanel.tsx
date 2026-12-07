'use client'

import { FACTORY_STAGES } from '../../lib/factoryView'
import { ledgerRowView } from '../../lib/factoryProgress'
import type { FactoryLedgerEntry } from '../../lib/factoryApi'

const KINDS = [
  'floor_created',
  'setting_changed',
  'bot_added',
  'claim',
  'signoff',
  'note',
  'item_verified',
  'item_failed',
  'item_reopened',
]

export function LedgerPanel({
  entries,
  kind,
  stage,
  actor,
  onChange,
}: {
  entries: FactoryLedgerEntry[]
  kind: string
  stage: string
  actor: string
  onChange: (next: { kind: string; stage: string; actor: string }) => void
}) {
  return (
    <section className="min-w-0 max-w-full" aria-label="Ledger">
      <h3 className="text-sm font-medium mb-1">Ledger</h3>
      <div className="flex flex-wrap gap-2 mb-2">
        <select
          className="hb-input text-sm max-w-full"
          aria-label="Filter by kind"
          value={kind}
          onChange={(e) => onChange({ kind: e.target.value, stage, actor })}
        >
          <option value="">All kinds</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
        <select
          className="hb-input text-sm max-w-full"
          aria-label="Filter by stage"
          value={stage}
          onChange={(e) => onChange({ kind, stage: e.target.value, actor })}
        >
          <option value="">All stages</option>
          {FACTORY_STAGES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <select
          className="hb-input text-sm max-w-full"
          aria-label="Filter by actor"
          value={actor}
          onChange={(e) => onChange({ kind, stage, actor: e.target.value })}
        >
          <option value="">All actors</option>
          <option value="human">human</option>
          <option value="bot">bot</option>
          <option value="system">system</option>
        </select>
      </div>
      <div className="hb-factory-ledger" data-testid="floor-ledger">
        {entries.length ? (
          <ul className="flex flex-col gap-2">
            {entries.map((entry) => {
              const row = ledgerRowView(entry)
              return (
                <li key={entry.id} data-testid="floor-ledger-row" className="text-xs break-words min-w-0">
                  <p>
                    {row.actor} · {row.time}
                  </p>
                  <p className="text-mute">
                    {row.kind}
                    {row.stage ? ` · ${row.stage}` : ''}
                  </p>
                  {row.evidence.length ? (
                    <ul>
                      {row.evidence.map((ref) => (
                        <li key={ref} className="break-all">
                          {ref}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-mute">No evidence refs</p>
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="text-sm text-mute">No ledger rows.</p>
        )}
      </div>
    </section>
  )
}
