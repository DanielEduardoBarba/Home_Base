'use client'

import { useState } from 'react'
import {
  addDanCheck,
  approveDesignLock,
  fetchDanChecks,
  fetchDesign,
  fetchPhase3Settings,
  postDesign,
  postFeasibility,
  postSpec,
  runScreenshotJudge,
  savePhase3Settings,
  specFromForm,
  spikeFromForm,
  type DesignCheck,
  type Phase3Settings,
  type SpecValidation,
} from '../../lib/factoryPhase3'
import { StylePlayground } from './StylePlayground'

const EMPTY_SETTINGS: Phase3Settings = {
  specStage: false,
  designPack: false,
  stylePlayground: false,
  screenshotJudge: false,
  visionModelJudge: false,
  caps: { specRevisions: 0, designRevisions: 0, screenshotRuns: 0, visionJudgeRuns: 0 },
}

export function SpecDesignPanel({ floorId }: { floorId: string }) {
  const [open, setOpen] = useState(false)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [settings, setSettings] = useState<Phase3Settings>(EMPTY_SETTINGS)
  const [requests, setRequests] = useState('')
  const [featureTitle, setFeatureTitle] = useState('')
  const [featureSummary, setFeatureSummary] = useState('')
  const [stack, setStack] = useState('')
  const [dataModel, setDataModel] = useState('')
  const [apis, setApis] = useState('')
  const [services, setServices] = useState('')
  const [acceptance, setAcceptance] = useState('')
  const [screens, setScreens] = useState('')
  const [validation, setValidation] = useState<SpecValidation | null>(null)
  const [claims, setClaims] = useState('')
  const [questions, setQuestions] = useState('')
  const [packText, setPackText] = useState('')
  const [designCheck, setDesignCheck] = useState<DesignCheck | null>(null)
  const [options, setOptions] = useState<Array<{ id: string; name: string }>>([])
  const [specVersion, setSpecVersion] = useState(0)
  const [designVersion, setDesignVersion] = useState(0)
  const [optionId, setOptionId] = useState('plain')
  const [refsText, setRefsText] = useState('')
  const [correction, setCorrection] = useState('')
  const [checks, setChecks] = useState<Array<{ id: string; text: string }>>([])
  const [judgeNote, setJudgeNote] = useState('')
  const [busy, setBusy] = useState(false)

  async function load() {
    setError('')
    try {
      const [settingsRes, designRes, checksRes] = await Promise.all([
        fetchPhase3Settings(floorId),
        fetchDesign(floorId),
        fetchDanChecks(floorId),
      ])
      setSettings(settingsRes.settings)
      if (designRes.proposal) setPackText(JSON.stringify(designRes.proposal, null, 2))
      setOptions(designRes.pack?.options || [])
      setDesignVersion(designRes.version || 0)
      setChecks(checksRes.checks)
      setReady(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load spec and design')
    }
  }

  async function run(task: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await task()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <details
      className="hb-surface p-3 min-w-0 max-w-full"
      data-testid="phase3-panel"
      onToggle={(event) => {
        const next = (event.currentTarget as HTMLDetailsElement).open
        setOpen(next)
        if (next && !ready) void load()
      }}
    >
      <summary className="cursor-pointer text-sm font-semibold">Spec and design</summary>
      {open ? (
        <div className="mt-3 flex flex-col gap-4 min-w-0">
          {error ? (
            <p className="text-sm text-danger break-words" role="alert">
              {error}
            </p>
          ) : null}
          <section className="flex flex-col gap-2 min-w-0">
            <h3 className="text-sm font-semibold">Phase 3 settings</h3>
            <p className="text-xs text-mute">These default off. Caps default to 0. Vision judging stays off until you turn it on.</p>
            {(
              [
                ['specStage', 'Spec stage'],
                ['designPack', 'Design pack'],
                ['stylePlayground', 'Style playground'],
                ['screenshotJudge', 'Screenshot judge'],
                ['visionModelJudge', 'Vision model judge'],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={settings[key]}
                  onChange={(event) => setSettings({ ...settings, [key]: event.target.checked })}
                />
                {label}
              </label>
            ))}
            <label className="text-sm">
              Screenshot run cap
              <input
                className="ml-2 w-20 rounded border px-2 py-1"
                inputMode="numeric"
                value={String(settings.caps.screenshotRuns)}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    caps: { ...settings.caps, screenshotRuns: Number(event.target.value) || 0 },
                  })
                }
              />
            </label>
            <button
              type="button"
              className="hb-btn text-sm w-fit"
              disabled={busy}
              onClick={() => void run(() => savePhase3Settings(floorId, settings).then((res) => setSettings(res.settings)))}
            >
              Save phase 3 settings
            </button>
          </section>

          <section className="flex flex-col gap-2 min-w-0">
            <h3 className="text-sm font-semibold">Spec part 1</h3>
            <Field label="Request items" value={requests} onChange={setRequests} rows={3} />
            <Field label="Feature title" value={featureTitle} onChange={setFeatureTitle} />
            <Field label="Feature summary" value={featureSummary} onChange={setFeatureSummary} />
            <Field label="Stack" value={stack} onChange={setStack} />
            <Field label="Data" value={dataModel} onChange={setDataModel} />
            <Field label="APIs" value={apis} onChange={setApis} />
            <Field label="Services" value={services} onChange={setServices} />
            <Field label="Acceptance criteria" value={acceptance} onChange={setAcceptance} rows={3} />
            <Field label="Screens" value={screens} onChange={setScreens} rows={3} />
            <button
              type="button"
              className="hb-btn text-sm w-fit"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const saved = await postSpec(
                    floorId,
                    specFromForm({
                      requests,
                      featureTitle,
                      featureSummary,
                      stack,
                      data: dataModel,
                      apis,
                      services,
                      acceptance,
                      screens,
                    }),
                  )
                  setSpecVersion(saved.version)
                  setValidation(saved.validation)
                })
              }
            >
              Save spec
            </button>
            {validation ? (
              <div className="text-xs break-words">
                <p>{validation.ok ? 'Spec checks passed.' : 'Spec checks found gaps.'}</p>
                {validation.vague.map((item) => (
                  <p key={item.id}>
                    Vague {item.id}: {item.reasons.join(', ')}
                  </p>
                ))}
                {validation.requestItemsWithoutSpec.map((item) => (
                  <p key={item.id}>No spec item for {item.id}</p>
                ))}
                {validation.specItemsWithoutRequest.map((item) => (
                  <p key={item.id}>No request item for {item.id}</p>
                ))}
              </div>
            ) : null}
          </section>

          <section className="flex flex-col gap-2 min-w-0">
            <h3 className="text-sm font-semibold">Feasibility spike</h3>
            <Field label="Claims (text :: source ref)" value={claims} onChange={setClaims} rows={3} />
            <Field label="Questions (text :: yes or no :: answer)" value={questions} onChange={setQuestions} rows={3} />
            <button
              type="button"
              className="hb-btn text-sm w-fit"
              disabled={busy}
              onClick={() => void run(() => postFeasibility(floorId, spikeFromForm(claims, questions)).then(() => undefined))}
            >
              Save spike
            </button>
          </section>

          <section className="flex flex-col gap-2 min-w-0">
            <h3 className="text-sm font-semibold">Spec part 2</h3>
            <button
              type="button"
              className="hb-btn text-sm w-fit"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const res = await fetchDesign(floorId)
                  setPackText(JSON.stringify(res.proposal, null, 2))
                })
              }
            >
              Propose a design pack
            </button>
            <Field label="Design pack" value={packText} onChange={setPackText} rows={8} />
            <button
              type="button"
              className="hb-btn text-sm w-fit"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const saved = await postDesign(floorId, JSON.parse(packText) as unknown)
                  setDesignVersion(saved.version)
                  setDesignCheck(saved.check)
                  setOptions(saved.pack.options)
                  if (saved.pack.options[0]) setOptionId(saved.pack.options[0].id)
                })
              }
            >
              Save design pack
            </button>
            {designCheck ? (
              <p className="text-xs break-words">
                {designCheck.ok
                  ? 'Design pack checks passed.'
                  : [...designCheck.missing, ...designCheck.iconProblems, ...designCheck.contrastProblems, ...designCheck.mockupProblems].join(' ')}
              </p>
            ) : null}
            {settings.stylePlayground
              ? options.map((option) => (
                  <StylePlayground key={option.id} floorId={floorId} optionId={option.id} name={option.name} />
                ))
              : null}
          </section>

          <section className="flex flex-col gap-2 min-w-0">
            <h3 className="text-sm font-semibold">What Dan checks: UI</h3>
            <Field label="Correction" value={correction} onChange={setCorrection} />
            <button
              type="button"
              className="hb-btn text-sm w-fit"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await addDanCheck(floorId, correction)
                  setCorrection('')
                  const res = await fetchDanChecks(floorId)
                  setChecks(res.checks)
                })
              }
            >
              Add correction
            </button>
            <ul className="text-sm break-words">
              {checks.map((check) => (
                <li key={check.id}>{check.text}</li>
              ))}
            </ul>
          </section>

          <section className="flex flex-col gap-2 min-w-0">
            <h3 className="text-sm font-semibold">Diamond 1</h3>
            <p className="text-xs text-mute">A human approves both spec parts. A bot cannot approve this.</p>
            <label className="text-sm">
              Style option
              <input className="ml-2 rounded border px-2 py-1" value={optionId} onChange={(event) => setOptionId(event.target.value)} />
            </label>
            <Field label="Reference shots (JSON)" value={refsText} onChange={setRefsText} rows={4} />
            <button
              type="button"
              className="hb-btn text-sm w-fit"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  approveDesignLock(floorId, {
                    specVersion,
                    designVersion,
                    chosenOptionId: optionId,
                    referenceScreenshots: JSON.parse(refsText) as unknown,
                  }).then(() => undefined),
                )
              }
            >
              Approve design lock
            </button>
            <button
              type="button"
              className="hb-btn text-sm w-fit"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const report = await runScreenshotJudge(floorId)
                  setJudgeNote(
                    report.pass
                      ? 'Screenshot judge passed.'
                      : `Screenshot judge found gaps. Vision: ${report.vision.ran ? 'ran' : report.vision.reason || 'off'}`,
                  )
                })
              }
            >
              Run screenshot judge
            </button>
            {judgeNote ? <p className="text-sm break-words">{judgeNote}</p> : null}
          </section>
        </div>
      ) : null}
    </details>
  )
}

function Field({
  label,
  value,
  onChange,
  rows = 1,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  rows?: number
}) {
  const className = 'w-full min-w-0 rounded border px-2 py-1 text-sm'
  return (
    <label className="flex flex-col gap-1 text-sm min-w-0">
      {label}
      {rows > 1 ? (
        <textarea className={className} rows={rows} value={value} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <input className={className} value={value} onChange={(event) => onChange(event.target.value)} />
      )}
    </label>
  )
}
