import { describe, expect, test } from 'bun:test'
import {
  mcpAuthCanAuthorize,
  mcpAuthDisplayName,
  mcpAuthMissingSecrets,
  mcpAuthServerName,
} from './botMcpAuthCard'
import type { PendingApproval } from './chatTypes'

describe('mcp_auth connect card helpers', () => {
  test('parses server name from tool', () => {
    expect(mcpAuthServerName('mcp_auth:linear')).toBe('linear')
    expect(mcpAuthServerName('mcp_auth:GitHub')).toBe('GitHub')
    expect(mcpAuthServerName('shell')).toBe('')
  })

  test('display name prefers connector meta', () => {
    const ap: PendingApproval = {
      id: '1',
      kind: 'mcp_auth',
      tool: 'mcp_auth:lin',
      detail: 'x',
      connector: { connectorName: 'linear' },
    }
    expect(mcpAuthDisplayName(ap)).toBe('linear')
    expect(mcpAuthDisplayName({ ...ap, connector: undefined })).toBe('lin')
  })

  test('missing secrets + authorize gate (values never asserted beyond presence)', () => {
    const ap: PendingApproval = {
      id: '1',
      kind: 'mcp_auth',
      tool: 'mcp_auth:github',
      detail: 'x',
      connector: { missingSecrets: ['github_token', 'GITHUB_TOKEN', ''] },
    }
    expect(mcpAuthMissingSecrets(ap)).toEqual(['GITHUB_TOKEN'])
    expect(mcpAuthCanAuthorize(['GITHUB_TOKEN'], {})).toBe(false)
    expect(mcpAuthCanAuthorize(['GITHUB_TOKEN'], { GITHUB_TOKEN: 'x' })).toBe(true)
    expect(mcpAuthCanAuthorize([], {})).toBe(true)
  })
})
