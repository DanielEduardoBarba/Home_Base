/**
 * One place that builds @cursor/sdk Agent.create / Agent.resume options so
 * the in-process path (cursor.ts) and the owner worker (cursor_sdk_worker.ts)
 * pass the same things. Per-bot connectors ride as inline `mcpServers`
 * (never settingSources — "user" would load the host's own MCP config).
 *
 * The SDK refuses a resume that has fewer options than the original send
 * (resume_options_missing), so create and resume always get the same set.
 */
import type { InlineMcpServer } from "./bot_connectors";
import type { McpAuthDecisionLike, McpAuthRequestLike } from "./bot_connector_auth";

export type SdkAgentOptionsInput = {
  apiKey: string;
  model: unknown;
  cwd: string;
  customTools: Record<string, unknown>;
  mode: string;
  mcpServers?: Record<string, InlineMcpServer>;
  onMcpAuthRequest?: (req: McpAuthRequestLike) => Promise<McpAuthDecisionLike | undefined>;
};

export function buildSdkAgentOptions(input: SdkAgentOptionsInput): {
  create: Record<string, unknown>;
  resume: Record<string, unknown>;
} {
  const local: Record<string, unknown> = { cwd: input.cwd, customTools: input.customTools };
  if (input.onMcpAuthRequest) local.onMcpAuthRequest = input.onMcpAuthRequest;
  const sdkMode = input.mode === "plan" ? "plan" : "agent";
  const servers =
    input.mcpServers && Object.keys(input.mcpServers).length ? input.mcpServers : undefined;
  const base: Record<string, unknown> = {
    apiKey: input.apiKey,
    model: input.model,
    local,
    mode: sdkMode,
    ...(servers ? { mcpServers: servers } : {}),
  };
  return { create: { ...base }, resume: { ...base } };
}
