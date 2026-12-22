'use client'

import { useEffect, useState } from 'react'
import { fetchPhase5, type Phase5Snapshot } from '../../lib/factoryPhase5Api'
import {
  coverageSummary,
  gapSummary,
  phase5Visible,
  screenLine,
  type Phase5Lane,
  type Phase5Run,
} from '../../lib/factoryPhase5'
import { LoadState } from '../LoadState'

function latestRun(runs: Phase5Run[]): Phase5Run | null {
  return runs.length ? runs[runs.length - 1]! : null
}

export function FactoryPhase5View({
  provingOn,
  lanesOn,
  runs,
  lanes,
  specVersion,
}: {
  provingOn: boolean
  lanesOn: boolean
  runs: Phase5Run[]
  lanes: Phase5Lane[]
  specVersion: number | null
}) {
  if (!provingOn && !lanesOn) return null
  const run = latestRun(runs)
  return (
    <section data-testid="factory-phase5" className="hb-floor-activity">
      {provingOn ? (
        <div className="space-y-1" data-testid="factory-final-proving">
          <h3 className="hb-label">Final proving</h3>
          {!run ? <p className="text-sm text-mute">No final proving run yet.</p> : null}
          {run ? (
            <>
              <p className={run.pass ? 'text-ok' : 'text-warn'} data-testid="factory-proving-status">
                {run.status === 'needs_you' ? 'Needs you' : run.pass ? 'Passed' : 'Gaps'} · pass bar{' '}
                {run.passBar ?? 1} · vision judge {run.visionJudge ? 'on' : 'off'}
              </p>
              <p className="text-sm">{coverageSummary(run)}</p>
              {(run.screens || []).map((screen) => (
                <p key={screen.screenId} className="text-sm break-words" data-testid="factory-screen-score">
                  {screenLine(screen)}
                </p>
              ))}
              <p className="text-sm whitespace-pre-wrap break-words" data-testid="factory-proving-gaps">
                {gapSummary(run.gaps)}
              </p>
              {(run.journeys || [])
                .filter((journey) => journey.status === 'rerun')
                .map((journey) => (
                  <p key={journey.id} className="text-sm">
                    Re-run {journey.name}
                  </p>
                ))}
              {run.pass ? (
                <p className="text-sm">Diamond 2 stays a human approval.</p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
      {lanesOn ? (
        <div className="space-y-1" data-testid="factory-change-lanes">
          <h3 className="hb-label">Change lanes</h3>
          {specVersion != null ? <p className="text-sm">Spec version {specVersion}</p> : null}
          {lanes.length === 0 ? <p className="text-sm text-mute">No change lanes yet.</p> : null}
          {lanes.map((lane) => (
            <p key={lane.id} className="text-sm break-words" data-testid="factory-lane-row">
              {lane.title} · {lane.kind} · {lane.status}
              {lane.branchName ? ` · ${lane.branchName}` : ''}
              {lane.queuedBehind ? ` · queued behind ${lane.queuedBehind}` : ''}
              {lane.specVersion != null ? ` · spec ${lane.specVersion}` : ''}
            </p>
          ))}
        </div>
      ) : null}
    </section>
  )
}

export function FactoryPhase5Panel({
  floorId,
  settings,
  reloadToken,
}: {
  floorId: string
  settings: Record<string, unknown>
  reloadToken: number
}) {
  const visible = phase5Visible(settings)
  const [data, setData] = useState<Phase5Snapshot | null>(null)
  const [error, setError] = useState('')
  const [retryKey, setRetryKey] = useState(0)

  useEffect(() => {
    if (!visible) return
    let cancel = false
    void fetchPhase5(floorId)
      .then((snapshot) => {
        if (!cancel) {
          setData(snapshot)
          setError('')
        }
      })
      .catch((err: unknown) => {
        if (!cancel) setError(err instanceof Error ? err.message : 'Could not load phase 5')
      })
    return () => {
      cancel = true
    }
  }, [floorId, reloadToken, retryKey, visible])

  if (!visible) return null
  return (
    <LoadState
      loaded={data !== null}
      error={error}
      isEmpty={false}
      label="Loading final proving…"
      errorTitle="Couldn’t load final proving."
      onRetry={() => {
        setError('')
        setRetryKey((k) => k + 1)
      }}
      empty={null}
    >
      {data ? (
        <FactoryPhase5View
          provingOn={settings.finalProvingEnabled === true}
          lanesOn={settings.changeLanesEnabled === true}
          runs={data.runs}
          lanes={data.lanes}
          specVersion={data.specVersion}
        />
      ) : null}
    </LoadState>
  )
}
