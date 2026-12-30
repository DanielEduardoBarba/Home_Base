/**
 * Denylist for the owner-only MCP debug access toggle.
 * No imports from auth or tool code, so every indirect write path can use it.
 */
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { SECURITY_DIR } from "./config";

export const MCP_DEBUG_ACCESS_ROUTE = "/api/settings/mcp-debug-access";
export const MCP_DEBUG_ACCESS_FILE = "mcp_debug_access.json";
export const MCP_DEBUG_ACCESS_AUDIT_FILE = "mcp_debug_access.audit.jsonl";
export const MCP_DEBUG_ACCESS_ROOT_DIR = "/var/lib/homebased-mcp-debug";
export const MCP_DEBUG_ACCESS_DENIED =
  "MCP debug access is owner-only and can be changed only in Settings";

/** Tool names that may never exist on any AI or MCP surface. */
export const MCP_DEBUG_ACCESS_DENIED_TOOLS = [
  "homebase_mcp_debug_access",
  "homebase_mcp_debug_access_get",
  "homebase_mcp_debug_access_set",
  "homebase_mcp_debug_access_toggle",
  "homebase_set_mcp_debug_access",
  "homebase_get_mcp_debug_access",
  "homebase_toggle_mcp_debug_access",
] as const;

/** Root keeps the gate outside .runtime, where the seat user cannot replace it. */
export function mcpDebugAccessDir(): string {
  const root = typeof process.getuid === "function" && process.getuid() === 0;
  if (root && process.env.NODE_ENV !== "test") return MCP_DEBUG_ACCESS_ROOT_DIR;
  return join(SECURITY_DIR, "mcp_debug_access");
}

const KEY_RE = /mcp[\s_.-]*debug[\s_.-]*access/i;
// The storage dir, its files, and the route. Source module names stay editable.
const LOCATION_RE = /homebased-mcp-debug|mcp_debug_access(?![a-z_]|\.test|\.ts)|\/api\/+settings\/+mcp-debug-access/i;

function normalize(text: string): string {
  let s = String(text || "");
  for (let i = 0; i < 2 && s.includes("%"); i++) {
    try {
      s = decodeURIComponent(s);
    } catch {
      s = s.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    }
  }
  return s.normalize("NFKC").replace(/[\u200B-\u200F\u2060-\u2064\uFEFF]/g, "");
}

export function isMcpDebugAccessKey(key: string): boolean {
  return KEY_RE.test(normalize(key));
}

export function isMcpDebugAccessToolName(name: string): boolean {
  return (
    (MCP_DEBUG_ACCESS_DENIED_TOOLS as readonly string[]).includes(name) ||
    isMcpDebugAccessKey(name)
  );
}

/** True when text names the gate's storage or its settings route. */
export function touchesMcpDebugAccess(text: string): boolean {
  const s = normalize(text);
  return LOCATION_RE.test(s) || s.includes(mcpDebugAccessDir());
}

function realOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isMcpDebugAccessPath(absPath: string): boolean {
  const abs = resolve(String(absPath || ""));
  for (const dir of [MCP_DEBUG_ACCESS_ROOT_DIR, mcpDebugAccessDir()]) {
    for (const d of [resolve(dir), realOrResolve(dir)]) {
      if (abs === d || abs.startsWith(d + "/")) return true;
    }
  }
  return false;
}

/** Walk a JSON-like value. Overly deep indirect payloads fail closed. */
function scan(value: unknown, values: boolean, depth = 0): boolean {
  if (depth > 32) return values;
  if (typeof value === "string") return values && touchesMcpDebugAccess(value);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((v) => scan(v, values, depth + 1));
  return Object.entries(value as Record<string, unknown>).some(
    ([k, v]) => isMcpDebugAccessKey(k) || scan(v, values, depth + 1),
  );
}

/** Tools whose string arguments become commands, hooks, URLs, or paths. */
const INDIRECT_TOOL_RE =
  /^homebase_(access_|run_action|project_upsert|project_link_folder|create_mcp_workspace|bot_connector_|bot_routine_|bot_trigger_|bot_set_run_prefs|bot_spend_set|bot_mailbox_set|bot_update|bot_create|bot_group_|bot_section_|browser_(open|navigate)|webhook_test_ping|unity_call|github_connect_workspace)/;

/** Why a tool call may not run, or null. */
export function mcpDebugAccessToolRefusal(name: string, args: unknown): string | null {
  if (isMcpDebugAccessToolName(name)) return MCP_DEBUG_ACCESS_DENIED;
  if (scan(args, INDIRECT_TOOL_RE.test(name))) return MCP_DEBUG_ACCESS_DENIED;
  const cb = (args as { callbackUrl?: unknown } | null)?.callbackUrl;
  if (typeof cb === "string" && touchesMcpDebugAccess(cb)) return MCP_DEBUG_ACCESS_DENIED;
  return null;
}

/** Generic settings bodies and stored hooks/actions. */
export function mentionsMcpDebugAccess(value: unknown, opts?: { values?: boolean }): boolean {
  return scan(value, opts?.values === true);
}
