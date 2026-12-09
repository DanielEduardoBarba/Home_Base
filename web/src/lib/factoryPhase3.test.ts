import { describe, expect, test } from 'bun:test'
import { phase3DefaultsOff, playgroundSrc, specFromForm, spikeFromForm, type Phase3Settings } from './factoryPhase3'

const off: Phase3Settings = {
  specStage: false,
  designPack: false,
  stylePlayground: false,
  screenshotJudge: false,
  visionModelJudge: false,
  caps: { specRevisions: 0, designRevisions: 0, screenshotRuns: 0, visionJudgeRuns: 0 },
}

describe('phase 3 client helpers', () => {
  test('playground url stays on this origin', () => {
    expect(playgroundSrc('fl_ab12', 'plain')).toBe('/api/factory/floors/fl_ab12/playground/plain')
  })

  test('defaults off when every flag and cap is zero', () => {
    expect(phase3DefaultsOff(off)).toBe(true)
    expect(phase3DefaultsOff({ ...off, screenshotJudge: true })).toBe(false)
    expect(phase3DefaultsOff({ ...off, caps: { ...off.caps, screenshotRuns: 1 } })).toBe(false)
  })

  test('the form links every request item to the feature, criteria, and screens', () => {
    const spec = specFromForm({
      requests: 'Export a PDF report\nRemember the last folder',
      featureTitle: 'Export',
      featureSummary: 'Writes a file',
      stack: 'typescript',
      data: 'json file',
      apis: 'GET /items',
      services: 'worker',
      acceptance: 'The export screen must reject an empty title',
      screens: 'Export\nList\nDetail',
    })
    expect(spec.requestItems.map((item) => item.id)).toEqual(['req_1', 'req_2'])
    expect(spec.features[0]?.requestIds).toEqual(['req_1', 'req_2'])
    expect(spec.acceptance[0]?.requestIds).toEqual(['req_1', 'req_2'])
    expect(spec.screens).toHaveLength(3)
    expect(spec.screens.every((screen) => screen.requestIds.length === 2)).toBe(true)
  })

  test('a spike line keeps the source ref and the answered flag', () => {
    const spike = spikeFromForm('The file fits in memory :: notes/size', 'Is the path stable? :: no')
    expect(spike.claims[0]?.source.ref).toBe('notes/size')
    expect(spike.questions[0]?.answered).toBe(false)
  })
})
