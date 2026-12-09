import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { FactoryPhase5View } from '../components/factory/FactoryPhase5Panel'
import { coverageSummary, gapSummary, phase5Visible, screenLine } from './factoryPhase5'

describe('phase 5 display', () => {
  test('the panel stays hidden while both features are off', () => {
    expect(phase5Visible({})).toBe(false)
    expect(phase5Visible({ finalProvingEnabled: false, changeLanesEnabled: false })).toBe(false)
    const hidden = renderToStaticMarkup(
      createElement(FactoryPhase5View, {
        provingOn: false,
        lanesOn: false,
        runs: [],
        lanes: [],
        specVersion: null,
      }),
    )
    expect(hidden).toBe('')
  })

  test('a gap run lists screen differences and journeys to re-run', () => {
    expect(screenLine({ screenId: 'home', similarity: 0.4, differences: ['header', 'button'] })).toBe(
      'home 40% (header, button)',
    )
    expect(gapSummary(['criterion c1 has no evidence'])).toContain('c1')
    const html = renderToStaticMarkup(
      createElement(FactoryPhase5View, {
        provingOn: true,
        lanesOn: true,
        specVersion: 2,
        runs: [
          {
            id: 'pv_1',
            status: 'gaps',
            pass: false,
            passBar: 1,
            visionJudge: false,
            gaps: ['screen home is below the pass bar'],
            screens: [{ screenId: 'home', similarity: 0.4, differences: ['header'] }],
            journeys: [{ id: 'j1', name: 'Sign up', status: 'rerun' }],
          },
        ],
        lanes: [
          {
            id: 'ln_1',
            title: 'Rename home',
            kind: 'change',
            status: 'queued',
            branchName: 'lane/fl_1/ln_1',
            queuedBehind: 'ln_0',
          },
        ],
      }),
    )
    expect(html).toContain('Final proving')
    expect(html).toContain('vision judge')
    expect(html).toContain('off')
    expect(html).toContain('home 40% (header)')
    expect(html).toContain('Re-run Sign up')
    expect(html).toContain('queued behind ln_0')
    expect(html).toContain('Spec version 2')
  })

  test('a pass names coverage and leaves diamond 2 for a human', () => {
    const run = {
      id: 'pv_2',
      status: 'passed',
      pass: true,
      visionJudge: false,
      report: { coverage: [{ criterionId: 'c1', proven: true }], diamond2: { status: 'pending', humanOnly: true } },
      screens: [{ screenId: 'home', similarity: 1, differences: [] }],
      gaps: [],
      journeys: [],
    }
    expect(coverageSummary(run)).toBe('1 of 1 criteria evidenced')
    const html = renderToStaticMarkup(
      createElement(FactoryPhase5View, {
        provingOn: true,
        lanesOn: false,
        specVersion: null,
        runs: [run],
        lanes: [],
      }),
    )
    expect(html).toContain('Diamond 2 stays a human approval.')
    expect(html).toContain('Passed')
    expect(html).not.toContain('Change lanes')
  })

  test('a damaged claims ledger is needs you', () => {
    const html = renderToStaticMarkup(
      createElement(FactoryPhase5View, {
        provingOn: true,
        lanesOn: false,
        specVersion: null,
        runs: [
          {
            id: 'pv_damaged',
            status: 'needs_you',
            pass: false,
            gaps: ['claims ledger damaged'],
            journeys: [{ id: 'j1', name: 'Sign up', status: 'rerun' }],
          },
        ],
        lanes: [],
      }),
    )
    expect(html).toContain('Needs you')
    expect(html).toContain('claims ledger damaged')
  })
})
