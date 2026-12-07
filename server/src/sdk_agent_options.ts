/**
 * One place that builds @cursor/sdk Agent.create / Agent.resume options so
 * the in-process path (cursor.ts) and the owner worker (cursor_sdk_worker.ts)
 * pass the same things. Per-bot connectors ride as inline `mcpServers`.
 * settingSources: "user" is never used (it would load the host's own MCP
 * config and hooks). Bot runs get `["project"]` ONLY together with a
 * Home Base-written `.cursor/hooks.json` (bot_hooks.ts) — that is the one way
 * SDK 1.4.2 registers the approval hook.
 *
 * The SDK refuses a resume that has fewer options than the original send
 * (resume_options_missing), so create and resume always get the same set.
 */
import type { InlineMcpServer } from "./bot_connectors";
import { BotHookError, inspectBotHookFiles, installBotHooks, workspaceIsolationProblems, type BotHookConfig } from "./bot_hooks";
import { sdkProjectRoot } from "./bot_hook_gitroot";
import type { McpAuthDecisionLike, McpAuthRequestLike } from "./bot_connector_auth";
import { mcpAuthFailClosedReason, readCursorSdkVersion } from "./cursor_sdk_version";

export type SdkAgentOptionsInput = {
  apiKey: string;
  model: unknown;
  cwd: string;
  customTools: Record<string, unknown>;
  mode: string;
  mcpServers?: Record<string, InlineMcpServer>;
  onMcpAuthRequest?: (req: McpAuthRequestLike) => Promise<McpAuthDecisionLike | undefined>;
  /** Bot runs: register Home Base's approval hook (project layer, isolated hooks.json). */
  hook?: BotHookConfig;
  /**
   * Test seam. Omit in production so the guard uses the SDK version actually
   * loaded. Pass "1.3.1" to simulate the pre-onMcpAuthRequest surface.
   */
  sdkVersion?: string | null;
  /**
   * This is a bot run: it must have the hook. When `hook` is missing the
   * builder throws instead of returning ungated options (fail closed).
   */
  botRun?: boolean;
};

/**
 * What the SDK will actually do with these options: the same object a run
 * gets (create or resume). Used by the builder itself (every bot run), the
 * boot self-check and the tests, so there is no separate config to drift.
 * SDK 1.4.2: hooks attach only when settingSources has project/user/mdm, and
 * the project layer reads `<local.cwd>/.cursor/hooks.json`.
 */
export function inspectSdkAgentHooks(
  opts: Record<string, unknown>,
  how: { mode?: "gitroot" } = {},
): { ok: boolean; problems: string[]; hooksPath?: string } {
  const problems: string[] = [];
  const local = (opts.local && typeof opts.local === "object" ? opts.local : {}) as Record<string, unknown>;
  const ss = local.settingSources;
  if (!Array.isArray(ss) || ss.length !== 1 || ss[0] !== "project") {
    problems.push(`settingSources must be exactly ["project"] (got ${JSON.stringify(ss ?? null)}); the SDK would not register hooks, or would load user/mdm settings`);
  }
  if (opts.settingSources !== undefined) problems.push("top-level settingSources must not be set");
  if (local.loadParentRules !== false) problems.push("loadParentRules must be false (no AGENTS.md above the workspace)");
  const cwd = typeof local.cwd === "string" ? local.cwd : "";
  if (!cwd) problems.push("local.cwd missing");
  // Flag off: the cwd, as in 58dbcdf. gitroot: the root the SDK itself resolves (git toplevel, else cwd).
  const at = cwd && how.mode === "gitroot" ? sdkProjectRoot(cwd) : cwd;
  // Default mode: refuse when the SDK's project root is not the workspace, or a symlink is on the path.
  if (cwd && how.mode !== "gitroot") problems.push(...workspaceIsolationProblems(cwd));
  const files = at ? inspectBotHookFiles(at) : { problems: [], hooksPath: undefined };
  problems.push(...files.problems);
  return { ok: problems.length === 0, problems, ...(files.hooksPath ? { hooksPath: files.hooksPath } : {}) };
}

export function buildSdkAgentOptions(input: SdkAgentOptionsInput): {
  create: Record<string, unknown>;
  resume: Record<string, unknown>;
} {
  // 1.3.x cannot run the sign-in callback. Refuse before writing hooks or creating an agent.
  // Inert on 1.4.2+, which has onMcpAuthRequest.
  const sdkVersion = input.sdkVersion === undefined ? readCursorSdkVersion() : input.sdkVersion;
  const blocked = mcpAuthFailClosedReason(input.mcpServers, sdkVersion);
  if (blocked) throw new Error(blocked);
  const local: Record<string, unknown> = { cwd: input.cwd, customTools: input.customTools };
  if (input.onMcpAuthRequest) local.onMcpAuthRequest = input.onMcpAuthRequest;
  const gated = Boolean(input.botRun || input.hook);
  if (gated) {
    if (!input.hook) throw new BotHookError("the approval hook script is not available");
    // Throws when the files cannot be written: a bot run must not start un-gated.
    // gitroot (flag on): the parent already installed at the SDK root under a lease.
    if (input.hook.mode !== "gitroot") {
      try {
        installBotHooks(input.cwd, input.hook);
      } catch (e) {
        throw new BotHookError(`could not write the hook files: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    local.settingSources = ["project"];
    local.loadParentRules = false;
  }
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
  const built = { create: { ...base }, resume: { ...base } };
  if (gated) {
    for (const o of [built.create, built.resume]) {
      const r = inspectSdkAgentHooks(o, { mode: input.hook?.mode });
      if (!r.ok) throw new BotHookError(r.problems.join("; "));
    }
  }
  return built;
}
