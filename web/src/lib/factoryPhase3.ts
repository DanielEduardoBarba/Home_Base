/**
 * Same-origin client for the spec and design stages.
 */
import { getCsrfToken } from './auth'

export type Phase3Caps = {
  specRevisions: number
  designRevisions: number
  screenshotRuns: number
  visionJudgeRuns: number
}

export type Phase3Settings = {
  specStage: boolean
  designPack: boolean
  stylePlayground: boolean
  screenshotJudge: boolean
  visionModelJudge: boolean
  caps: Phase3Caps
}

export type SpecValidation = {
  ok: boolean
  structural: string[]
  vague: Array<{ id: string; statement: string; reasons: string[] }>
  requestItemsWithoutSpec: Array<{ id: string; text: string }>
  specItemsWithoutRequest: Array<{ id: string; kind: string; text: string }>
}

export type DesignCheck = {
  ok: boolean
  missing: string[]
  iconProblems: string[]
  contrastProblems: string[]
  mockupProblems: string[]
}

export function playgroundSrc(floorId: string, optionId: string): string {
  return `/api/factory/floors/${encodeURIComponent(floorId)}/playground/${encodeURIComponent(optionId)}`
}

export function phase3DefaultsOff(settings: Phase3Settings): boolean {
  const caps = settings.caps
  return (
    !settings.specStage &&
    !settings.designPack &&
    !settings.stylePlayground &&
    !settings.screenshotJudge &&
    !settings.visionModelJudge &&
    caps.specRevisions === 0 &&
    caps.designRevisions === 0 &&
    caps.screenshotRuns === 0 &&
    caps.visionJudgeRuns === 0
  )
}

function lines(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

export function specFromForm(input: {
  requests: string
  featureTitle: string
  featureSummary: string
  stack: string
  data: string
  apis: string
  services: string
  acceptance: string
  screens: string
}): {
  requestItems: Array<{ id: string; text: string }>
  features: Array<{ id: string; title: string; summary: string; requestIds: string[] }>
  architecture: { stack: string[]; data: string[]; apis: string[]; services: string[] }
  acceptance: Array<{ id: string; statement: string; requestIds: string[] }>
  screens: Array<{ id: string; name: string; requestIds: string[] }>
} {
  const requestItems = lines(input.requests).map((text, index) => ({ id: `req_${index + 1}`, text }))
  const requestIds = requestItems.map((item) => item.id)
  return {
    requestItems,
    features: [
      {
        id: 'feat_1',
        title: input.featureTitle.trim(),
        summary: input.featureSummary.trim(),
        requestIds,
      },
    ],
    architecture: {
      stack: lines(input.stack),
      data: lines(input.data),
      apis: lines(input.apis),
      services: lines(input.services),
    },
    acceptance: lines(input.acceptance).map((statement, index) => ({
      id: `ac_${index + 1}`,
      statement,
      requestIds,
    })),
    screens: lines(input.screens).map((name, index) => ({
      id: `screen_${index + 1}`,
      name,
      requestIds,
    })),
  }
}

export function spikeFromForm(claims: string, questions: string): {
  claims: Array<{ id: string; text: string; source: { type: 'note'; ref: string } }>
  questions: Array<{ id: string; text: string; answered: boolean; answer?: string }>
} {
  return {
    claims: lines(claims).map((line, index) => {
      const [text, ref] = line.split('::').map((part) => part.trim())
      return {
        id: `claim_${index + 1}`,
        text: text || '',
        source: { type: 'note' as const, ref: ref || '' },
      }
    }),
    questions: lines(questions).map((line, index) => {
      const [text, flag, answer] = line.split('::').map((part) => part.trim())
      const answered = flag?.toLowerCase() === 'yes'
      return {
        id: `q_${index + 1}`,
        text: text || '',
        answered,
        ...(answer ? { answer } : {}),
      }
    }),
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const csrf = getCsrfToken()
  const m = method.toUpperCase()
  if (csrf && m !== 'GET' && m !== 'HEAD') headers['X-CSRF-Token'] = csrf
  const res = await fetch(path, {
    method,
    credentials: 'include',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    let detail: unknown = res.statusText
    try {
      detail = await res.json()
    } catch {
      /* ignore */
    }
    const payload =
      typeof detail === 'object' && detail && 'detail' in detail
        ? (detail as { detail: unknown }).detail
        : detail
    const message =
      typeof payload === 'string'
        ? payload
        : payload && typeof payload === 'object' && 'message' in payload
          ? String((payload as { message: unknown }).message)
          : JSON.stringify(payload)
    throw new Error(message)
  }
  return (await res.json()) as T
}

const floorPath = (floorId: string, rest: string) =>
  `/api/factory/floors/${encodeURIComponent(floorId)}${rest}`

export const fetchPhase3Settings = (floorId: string) =>
  call<{ settings: Phase3Settings; defaultsOff: boolean }>('GET', floorPath(floorId, '/phase3-settings'))

export const savePhase3Settings = (floorId: string, body: Partial<Phase3Settings>) =>
  call<{ settings: Phase3Settings }>('POST', floorPath(floorId, '/phase3-settings'), body)

export const fetchSpec = (floorId: string) =>
  call<{ version: number; spec: unknown; validation: SpecValidation | null }>('GET', floorPath(floorId, '/spec'))

export const postSpec = (floorId: string, spec: unknown) =>
  call<{ version: number; validation: SpecValidation }>('POST', floorPath(floorId, '/spec'), { spec })

export const fetchSpike = (floorId: string) =>
  call<{ version: number; spike: unknown }>('GET', floorPath(floorId, '/feasibility'))

export const postFeasibility = (floorId: string, spike: unknown) =>
  call<{ version: number; report: { unanswered: unknown[] } }>('POST', floorPath(floorId, '/feasibility'), { spike })

export const fetchDesign = (floorId: string) =>
  call<{ version: number; pack: { options?: Array<{ id: string; name: string }> } | null; proposal: unknown }>(
    'GET',
    floorPath(floorId, '/design'),
  )

export const postDesign = (floorId: string, pack: unknown) =>
  call<{ version: number; check: DesignCheck; pack: { options: Array<{ id: string; name: string }> } }>(
    'POST',
    floorPath(floorId, '/design'),
    { pack },
  )

export const fetchDanChecks = (floorId: string) =>
  call<{ checks: Array<{ id: string; text: string }> }>('GET', floorPath(floorId, '/dan-checks'))

export const addDanCheck = (floorId: string, text: string) =>
  call<{ check: { id: string; text: string } }>('POST', floorPath(floorId, '/dan-checks'), { text })

export const approveDesignLock = (
  floorId: string,
  body: { specVersion: number; designVersion: number; chosenOptionId: string; referenceScreenshots: unknown },
) => call<{ kit: { optionId: string } }>('POST', floorPath(floorId, '/design-lock'), body)

export const runScreenshotJudge = (floorId: string) =>
  call<{ pass: boolean; vision: { ran: boolean; reason?: string } }>('POST', floorPath(floorId, '/screenshot-judge'), {})
