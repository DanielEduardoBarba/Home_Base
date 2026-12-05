import { describe, expect, test } from 'bun:test'
import {
  BOT_CONNECTOR_CATALOG,
  connectorCatalogById,
  draftFromCatalogPreset,
} from './botConnectorCatalog'
import { connectorDraftToBody, missingSecretNames } from './botConnectorForm'

describe('bot connector catalog', () => {
  test('presets have stable shape: id, label, draft transport, secret names', () => {
    expect(BOT_CONNECTOR_CATALOG.length).toBeGreaterThanOrEqual(5)
    for (const p of BOT_CONNECTOR_CATALOG) {
      expect(p.id).toBeTruthy()
      expect(p.label).toBeTruthy()
      expect(p.glyph).toBeTruthy()
      expect(p.blurb).toBeTruthy()
      expect(p.draft.transport === 'stdio' || p.draft.transport === 'http').toBe(true)
      expect(Array.isArray(p.secrets)).toBe(true)
      for (const s of p.secrets) {
        expect(s.name).toMatch(/^[A-Z][A-Z0-9_]*$/)
        expect(s.label).toBeTruthy()
      }
    }
  })

  test('named presets produce create bodies; custom ones stay editable', () => {
    const github = connectorCatalogById('github')!
    const body = connectorDraftToBody(draftFromCatalogPreset(github))
    expect(body).toMatchObject({
      name: 'github',
      transport: 'stdio',
      command: 'npx',
      envSecrets: ['GITHUB_TOKEN'],
    })

    const linear = connectorCatalogById('linear')!
    const httpBody = connectorDraftToBody(draftFromCatalogPreset(linear))
    expect(httpBody).toMatchObject({
      name: 'linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
    })
    expect(
      missingSecretNames(
        { headers: (httpBody.headers as Record<string, string>) || {} },
        [],
      ),
    ).toEqual(['LINEAR_API_KEY'])

    const custom = connectorCatalogById('custom-stdio')!
    expect(custom.custom).toBe(true)
    expect(draftFromCatalogPreset(custom).name).toBe('')
  })
})
