'use client'

import { FACTORY_STAGES, stageTitle } from '../../lib/factoryView'
import {
  LEDGER_FILTER_KINDS,
  ledgerKindLabel,
  ledgerRowView,
  ledgerShowsNote,
  ledgerTimeLabel,
} from '../../lib/factoryProgress'
import type { FactoryLedgerEntry } from '../../lib/factoryApi'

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
          {LEDGER_FILTER_KINDS.map((k) => (
            <option key={k} value={k}>
              {ledgerKindLabel(k)}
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
              {stageTitle(s)}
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
            {entries.map((entry, index) => {
              const row = ledgerRowView(entry)
              const showNote = ledgerShowsNote(entries, index)
              return (
                <li key={entry.id} id={`ledger-${entry.id}`} data-testid="floor-ledger-row" className="text-xs break-words min-w-0">
                  <p>
                    <a className="underline underline-offset-2" href={`#ledger-${entry.id}`}>
                      {ledgerKindLabel(row.kind)}
                    </a>
                    {row.stage ? ` · ${stageTitle(row.stage)}` : ''}
                  </p>
                  <p className="text-mute">
                    {row.actor} · <time dateTime={row.time}>{ledgerTimeLabel(entry.ts)}</time>
                  </p>
                  {showNote && row.note ? <p className="break-words">{row.note}</p> : null}
                  {row.evidence.length ? (
                    <ul>
                      {row.evidence.map((ref) => (
                        <li key={ref} className="break-all">
                          {ref}
                        </li>
                      ))}
                    </ul>
                  ) : null}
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
