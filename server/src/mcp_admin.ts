/**
 * Admin-MCP-only guards for operator read tools.
 * A run hook secret, connector-gate (bot) token, or admin hook secret must not
 * work as a Bearer on /mcp (403), and must not unlock these tools.
 */
import { HttpError } from "./auth";
import { getMcpRequestContext } from "./mcp_context";

/** Why this bearer is a Home Base secret that is not an admin MCP token, or null. */
export function forbiddenMcpBearerReason(token: string | undefined | null): string | null {
  const raw = String(token || "").trim();
  if (!raw) return null;
  try {
    const { verifyRunHookSecret } = require("./internal_secrets") as typeof import("./internal_secrets");
    if (verifyRunHookSecret(raw)) return "run hook secret is not an admin MCP token";
  } catch {
    /* ignore */
  }
  try {
    const { verifyAdminSecret } = require("./internal_secrets") as typeof import("./internal_secrets");
    if (verifyAdminSecret(raw)) return "admin hook secret is not an admin MCP token";
  } catch {
    /* ignore */
  }
  try {
    const { isAnyGateToken } = require("./connector_gate") as typeof import("./connector_gate");
    if (isAnyGateToken(raw)) return "bot connector-gate token is not an admin MCP token";
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * For operator read tools: must be inside an admin MCP request context.
 * Extra args (approve, decline, replay, secret, token, …) are ignored for
 * effect — but a run-secret / bot token slipped in as `secret`/`token` is 403.
 */
export function requireAdminMcp(args?: Record<string, unknown>): void {
  if (!getMcpRequestContext()) {
    throw new HttpError(403, "admin MCP token required");
  }
  const slipped = args && (args.secret ?? args.token ?? args.authorization ?? args.bearer);
  if (typeof slipped === "string" && forbiddenMcpBearerReason(slipped)) {
    throw new HttpError(403, "admin MCP token required");
  }
}

/** Operator read tools that must not accept a run secret or bot token in args. */
export const ADMIN_MCP_ONLY_TOOLS = new Set([
  "homebase_bot_chat_read",
  "homebase_bot_approvals_list",
  "homebase_cursor_usage_get",
  "homebase_factory_floor_list",
  "homebase_factory_floor_get",
  "homebase_factory_floor_create",
  "homebase_factory_floor_start",
  "homebase_factory_floor_advance",
  "homebase_factory_ledger_read",
  "homebase_factory_claims_read",
  "homebase_factory_claims_repair",
  "homebase_factory_floor_state",
  "homebase_factory_items_register",
  "homebase_factory_item_evidence",
  "homebase_factory_stage_evidence",
  "homebase_factory_item_attest",
]);

/** If this tools/call slipped a run hook secret or bot token into args, why (else null). */
export function forbiddenAdminReadToolArgs(
  name: string,
  args: Record<string, unknown> | null | undefined,
): string | null {
  if (!ADMIN_MCP_ONLY_TOOLS.has(String(name || ""))) return null;
  const slipped = args && (args.secret ?? args.token ?? args.authorization ?? args.bearer);
  if (typeof slipped !== "string") return null;
  return forbiddenMcpBearerReason(slipped);
}
