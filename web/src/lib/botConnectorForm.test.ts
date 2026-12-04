import { describe, expect, test } from 'bun:test'
import {
  EMPTY_CONNECTOR_DRAFT,
  connectorDraftToBody,
  missingSecretNames,
  parseHeadersField,
  parseSecretNames,
} from './botConnectorForm'

describe('bot connector form', () => {
  test('stdio draft -> body with args per line and secret names', () => {
    const body = connectorDraftToBody({
      ...EMPTY_CONNECTOR_DRAFT,
      name: 'GitHub',
      command: 'npx',
      args: '-y\n@modelcontextprotocol/server-github\n',
      envSecrets: 'github_token, other',
    })
    expect(body).toEqual({
      name: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      envSecrets: ['GITHUB_TOKEN', 'OTHER'],
    })
  })

  test('http draft -> url + header templates, no stdio fields', () => {
    const body = connectorDraftToBody({
      ...EMPTY_CONNECTOR_DRAFT,
      name: 'linear',
      transport: 'http',
      url: ' https://mcp.linear.app/mcp ',
      headers: 'Authorization: Bearer ${LINEAR_TOKEN}\nbad line',
    })
    expect(body).toEqual({
      name: 'linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      headers: { Authorization: 'Bearer ${LINEAR_TOKEN}' },
    })
  })

  test('helpers', () => {
    expect(parseSecretNames('a b\nA')).toEqual(['A', 'B'])
    expect(parseHeadersField('X-Key: ${K}')).toEqual({ 'X-Key': '${K}' })
    expect(
      missingSecretNames({ envSecrets: ['A'], headers: { Authorization: 'Bearer ${B}' } }, ['A']),
    ).toEqual(['B'])
  })
})
