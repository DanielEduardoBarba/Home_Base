'use client'

import { useState } from 'react'
import { ConsoleIcon } from '../ConsoleIcon'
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
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filters = [kind, stage, actor].filter(Boolean).length
  return (
    <section className="hb-surface hb-floor-panel" aria-label="Ledger" id="floor-log" tabIndex={-1}>
      <div className="hb-panel-head">
        <h2>
          Ledger <span className="hb-tag">{entries.length}</span>
        </h2>
        <button
          type="button"
          className="hb-btn hb-btn-sm"
          aria-expanded={filtersOpen}
          aria-controls="floor-ledger-filters"
          onClick={() => setFiltersOpen((v) => !v)}
        >
          <ConsoleIcon name="filter" /> Filters{filters > 0 && ` (${filters})`}
        </button>
      </div>
      <div className="hb-ledger-filters" id="floor-ledger-filters" hidden={!filtersOpen}>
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
        <button
          type="button"
          className="hb-btn"
          disabled={!filters}
          onClick={() => onChange({ kind: '', stage: '', actor: '' })}
        >
          Reset filters
        </button>
      </div>
      <div
        className="hb-factory-ledger"
        data-testid="floor-ledger"
        tabIndex={0}
        role="region"
        aria-label="Ledger entries"
      >
        {entries.length ? (
          <ul>
            {entries.map((entry, index) => {
              const row = ledgerRowView(entry)
              const showNote = ledgerShowsNote(entries, index)
              return (
                <li key={entry.id} id={`ledger-${entry.id}`} data-testid="floor-ledger-row">
                  <p>
                    <a href={`#ledger-${entry.id}`}>{ledgerKindLabel(row.kind)}</a>
                    {row.stage ? ` · ${stageTitle(row.stage)}` : ''}
                  </p>
                  <span className="text-mute">{row.actor}</span>
                  <time dateTime={row.time}>{ledgerTimeLabel(entry.ts)}</time>
                  {showNote && row.note ? <p className="hb-ledger-note">{row.note}</p> : null}
                  {row.evidence.length > 0 && (
                    <ul className="hb-ledger-note font-mono text-xs">
                      {row.evidence.map((ref) => (
                        <li key={ref}>{ref}</li>
                      ))}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="text-sm text-mute">
            {filters ? 'No entries match these filters.' : 'No ledger rows.'}
          </p>
        )}
      </div>
    </section>
  )
}
