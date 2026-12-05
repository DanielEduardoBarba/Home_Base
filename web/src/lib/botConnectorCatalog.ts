/**
 * 1.26.5 — curated bot connector type presets (Grok-style catalog).
 * UI-only: guided draft + secret NAMES. No fake OAuth browser flows.
 */
import {
  EMPTY_CONNECTOR_DRAFT,
  type ConnectorDraft,
} from './botConnectorForm'

export type ConnectorCatalogSecretField = {
  /** Stored secret name (UPPER_SNAKE). */
  name: string
  label: string
  placeholder?: string
}

export type ConnectorCatalogPreset = {
  id: string
  label: string
  /** Short glyph for the catalog tile (not emoji clutter). */
  glyph: string
  blurb: string
  /** When true, open the freeform custom form (no prefilled target). */
  custom?: boolean
  draft: ConnectorDraft
  secrets: ConnectorCatalogSecretField[]
}

function stdio(
  name: string,
  command: string,
  args: string,
  envSecrets: string,
): ConnectorDraft {
  return {
    ...EMPTY_CONNECTOR_DRAFT,
    name,
    transport: 'stdio',
    command,
    args,
    envSecrets,
  }
}

function http(
  name: string,
  url: string,
  headers: string,
  oauthClientId = '',
): ConnectorDraft {
  return {
    ...EMPTY_CONNECTOR_DRAFT,
    name,
    transport: 'http',
    url,
    headers,
    oauthClientId,
  }
}

/** Curated connector types operators can browse and fill credentials for. */
export const BOT_CONNECTOR_CATALOG: ConnectorCatalogPreset[] = [
  {
    id: 'github',
    label: 'GitHub',
    glyph: 'GH',
    blurb: 'Repos and issues via the official GitHub MCP server (local command).',
    draft: stdio('github', 'npx', '-y\n@modelcontextprotocol/server-github', 'GITHUB_TOKEN'),
    secrets: [{ name: 'GITHUB_TOKEN', label: 'GitHub token', placeholder: 'ghp_…' }],
  },
  {
    id: 'linear',
    label: 'Linear',
    glyph: 'Ln',
    blurb: 'Issues and projects over Linear’s remote HTTPS MCP endpoint.',
    draft: http('linear', 'https://mcp.linear.app/mcp', 'Authorization: Bearer ${LINEAR_API_KEY}'),
    secrets: [{ name: 'LINEAR_API_KEY', label: 'Linear API key' }],
  },
  {
    id: 'notion',
    label: 'Notion',
    glyph: 'No',
    blurb: 'Pages and databases via the Notion MCP server (local command).',
    draft: stdio('notion', 'npx', '-y\n@notionhq/notion-mcp-server', 'NOTION_TOKEN'),
    secrets: [{ name: 'NOTION_TOKEN', label: 'Notion integration token' }],
  },
  {
    id: 'slack',
    label: 'Slack',
    glyph: 'Sl',
    blurb: 'Channels and messages via the Slack MCP server (local command).',
    draft: stdio(
      'slack',
      'npx',
      '-y\n@modelcontextprotocol/server-slack',
      'SLACK_BOT_TOKEN,SLACK_TEAM_ID',
    ),
    secrets: [
      { name: 'SLACK_BOT_TOKEN', label: 'Bot token', placeholder: 'xoxb-…' },
      { name: 'SLACK_TEAM_ID', label: 'Team ID' },
    ],
  },
  {
    id: 'custom-http',
    label: 'Custom remote HTTPS',
    glyph: 'URL',
    blurb: 'Any MCP server over HTTPS — URL plus header templates with ${SECRET}.',
    custom: true,
    draft: http('', '', 'Authorization: Bearer ${API_TOKEN}'),
    secrets: [{ name: 'API_TOKEN', label: 'API token / bearer' }],
  },
  {
    id: 'custom-stdio',
    label: 'Custom local command',
    glyph: 'CLI',
    blurb: 'Run a local MCP command (stdio) and pass secrets as env var names.',
    custom: true,
    draft: stdio('', '', '', ''),
    secrets: [],
  },
]

export function connectorCatalogById(id: string): ConnectorCatalogPreset | undefined {
  return BOT_CONNECTOR_CATALOG.find((p) => p.id === id)
}

/** Clone a preset into an editable draft (custom http/stdio leave name blank). */
export function draftFromCatalogPreset(preset: ConnectorCatalogPreset): ConnectorDraft {
  return { ...preset.draft }
}
