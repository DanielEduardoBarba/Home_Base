import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RecursiveChecklistPanel } from './RecursiveRunView'
import type { CursorJobRow } from '../lib/types'

function job(over: Partial<CursorJobRow['recursive']> & Pick<NonNullable<CursorJobRow['recursive']>, 'status' | 'items'>): CursorJobRow {
  return {
    id: 'j1',
    projectId: 'p',
    chatId: 'c',
    status: 'done',
    prompt: 'change src/a.ts',
    startedAt: 1,
    recursive: {
      roundsUsed: 1,
      maxRounds: 3,
      budget: { percent: 10, roundsUsed: 1, roundsAllowed: 3, msUsed: 1, msAllowed: null },
      workerModel: 'm',
      reviewerModel: 'm',
      locked: true,
      allowedPaths: ['src/a.ts'],
      openItems: [],
      notes: [],
      blockedAttempts: 0,
      ...over,
    },
  }
}

describe('RecursiveRunView criterion ids', () => {
  test('checklist, round, and evidence rows show a criterion id when the row carries one', () => {
    const html = renderToStaticMarkup(
      createElement(RecursiveChecklistPanel, {
        projectId: 'p',
        job: job({
          status: 'pass',
          items: [
            { id: 'c1', text: 'tests pass', kind: 'RUNNABLE', verdict: 'pass', evidence: 'npm test ok', criterionId: 'AC12' },
            { id: 'c2', text: 'build ok', kind: 'RUNNABLE', verdict: 'pass', evidence: 'built' },
          ],
          rounds: [
            {
              round: 1,
              workerMs: 1000,
              workerOk: true,
              items: [
                { id: 'c1', verdict: 'pass', evidence: 'npm test ok', criterionId: 'AC12' },
                { id: 'c2', verdict: 'pass', evidence: 'built' },
              ],
              blockedAttempts: 0,
              scope: { ok: true, offending: [] },
              commandLog: [],
            },
          ],
        }),
      }),
    )
    expect(html).toContain('tests pass')
    expect(html).toContain('AC12')
    const marks = html.match(/data-testid="criterion-id"/g) || []
    // checklist row, checklist evidence, round row, round evidence
    expect(marks.length).toBe(4)
    const checklistEvidence = [...html.matchAll(/data-testid="checklist-evidence"[\s\S]*?<\/details>/g)].map((m) => m[0])
    expect(checklistEvidence).toHaveLength(2)
    expect(checklistEvidence[0]).toContain('AC12')
    expect(checklistEvidence[0]).toContain('data-testid="criterion-id"')
    expect(checklistEvidence[1]).toContain('built')
    expect(checklistEvidence[1]).not.toContain('data-testid="criterion-id"')
    const roundEvidence = [...html.matchAll(/data-testid="round-evidence"[\s\S]*?<\/div>/g)].map((m) => m[0])
    expect(roundEvidence).toHaveLength(2)
    expect(roundEvidence[0]).toContain('AC12')
    expect(roundEvidence[1]).not.toContain('data-testid="criterion-id"')
    const roundItems = [...html.matchAll(/data-testid="round-item"[\s\S]*?<\/li>/g)].map((m) => m[0])
    expect(roundItems[0]).toContain('AC12')
    expect(roundItems[0]).toContain('tests pass')
    expect(roundItems[1]).not.toContain('data-testid="criterion-id"')
  })

  test('the approval checklist row shows the criterion id', () => {
    const html = renderToStaticMarkup(
      createElement(RecursiveChecklistPanel, {
        projectId: 'p',
        job: job({
          status: 'running',
          locked: false,
          roundsUsed: 0,
          awaitingApproval: { since: 1, deadline: Date.now() + 60_000 },
          items: [
            { id: 'c1', text: 'tests pass', kind: 'RUNNABLE', verdict: 'unverified', evidence: '', criterionId: 'AC12' },
            { id: 'c2', text: 'build ok', kind: 'RUNNABLE', verdict: 'unverified', evidence: '' },
            { id: 'c3', text: 'matches prompt', kind: 'RUNNABLE', verdict: 'unverified', evidence: '' },
          ],
        }),
      }),
    )
    expect(html).toContain('data-testid="recursive-approval"')
    expect(html).toContain('AC12')
    expect(html.match(/data-testid="criterion-id"/g)?.length).toBe(1)
    expect(html).toContain('build ok')
  })
})
