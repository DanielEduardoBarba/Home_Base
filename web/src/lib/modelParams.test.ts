import { describe, expect, test } from 'vitest'
import type { CursorModel } from './types'
import {
  defaultParamsForModel,
  paramLabel,
  parseContextTokens,
} from './modelParams'

describe('parseContextTokens', () => {
  test('parses k/m sizes', () => {
    expect(parseContextTokens('256k')).toBe(256_000)
    expect(parseContextTokens('1m')).toBe(1_000_000)
    expect(parseContextTokens('300k')).toBe(300_000)
  })
})

describe('defaultParamsForModel', () => {
  const grok: CursorModel = {
    id: 'grok-4.7',
    displayName: 'Grok 4.7',
    description: '',
    parameters: [
      {
        id: 'context',
        values: [
          { value: '256k', displayName: '256K' },
          { value: '500k', displayName: '500K' },
        ],
      },
      {
        id: 'reasoning_effort',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
        ],
      },
      {
        id: 'fast',
        values: [{ value: 'false' }, { value: 'true' }],
      },
    ],
    variants: [
      {
        displayName: 'Grok 4.7 Low',
        params: [
          { id: 'context', value: '256k' },
          { id: 'reasoning_effort', value: 'low' },
          { id: 'fast', value: 'false' },
        ],
      },
      {
        displayName: 'Grok 4.7 High Fast',
        isDefault: true,
        params: [
          { id: 'context', value: '500k' },
          { id: 'reasoning_effort', value: 'high' },
          { id: 'fast', value: 'true' },
        ],
      },
    ],
  }

  test('uses minimum context, fast off, and catalog effort', () => {
    expect(defaultParamsForModel(grok)).toEqual([
      { id: 'context', value: '256k' },
      { id: 'reasoning_effort', value: 'high' },
      { id: 'fast', value: 'false' },
    ])
  })

  test('composer fast defaults off even when catalog marks fast default', () => {
    const composer: CursorModel = {
      id: 'composer-2.5',
      displayName: 'Composer 2.5',
      description: '',
      parameters: [
        { id: 'fast', values: [{ value: 'false' }, { value: 'true' }] },
      ],
      variants: [
        {
          displayName: 'Composer 2.5',
          isDefault: true,
          params: [{ id: 'fast', value: 'true' }],
        },
      ],
    }
    expect(defaultParamsForModel(composer)).toEqual([{ id: 'fast', value: 'false' }])
  })

  test('labels effort-style ids as Effort', () => {
    expect(
      paramLabel({
        id: 'reasoning_effort',
        values: [{ value: 'high' }],
      }),
    ).toBe('Effort')
    expect(
      paramLabel({
        id: 'reasoning',
        values: [{ value: 'medium' }],
      }),
    ).toBe('Effort')
  })
})
