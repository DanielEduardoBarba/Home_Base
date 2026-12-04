import { describe, expect, test } from 'bun:test'
import { duplicateNotice, normalizeSlugInput } from './botCloneView'

describe('botCloneView', () => {
  test('duplicate notice lists the secret names to add', () => {
    expect(duplicateNotice({ bot: { name: 'A copy' }, connectorsCopied: 2, secretsToSet: ['GH_TOKEN'] })).toBe(
      'Created A copy. 2 connectors copied. Secret values are never copied — add these in its Connectors: GH_TOKEN.',
    )
    expect(duplicateNotice({ bot: { name: 'B copy' }, connectorsCopied: 0, secretsToSet: [] })).toBe('Created B copy.')
  })
  test('slug input', () => {
    expect(normalizeSlugInput('  My  Bot ')).toBe('My-Bot')
  })
})
