/** Shared owner-session and /mcp helpers for the MCP debug access suites. */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { AUTH_PATH, LOCKOUT_PATH, MCP_LOCKOUT_PATH, RUNTIME_DIR, SECURITY_DIR } from "../../src/config";
import { mcpRequestContext } from "../../src/mcp_context";
import { loadMcpServer, saveMcpServer } from "../../src/mcp_server";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

export const ROUTE = "/api/settings/mcp-debug-access";
export const OWNER = "McpDebugOwner-1!";
export const STATE_DIR = join(SECURITY_DIR, "mcp_debug_access");
export const STATE_FILE = join(STATE_DIR, "mcp_debug_access.json");
const PIN = join(RUNTIME_DIR, "app_pin.json");

export type Status = {
  enabled: boolean;
  pinRequired?: boolean;
  changedAt: number | null;
  changedBy: string | null;
  audit?: Array<Record<string, unknown>>;
};

export function ownerHeaders(token: string): Record<string, string> {
  const csrf = "csrf-mcp-debug-test";
  return {
    "content-type": "application/json",
    cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
    origin: "http://127.0.0.1",
    [CSRF_HEADER]: csrf,
  };
}

/**
 * Owner settings must run outside any leftover MCP AsyncLocalStorage.
 * A prior /mcp call can leave getMcpRequestContext() set (enterWith / leaked
 * run), and setMcpDebugAccess then correctly refuses with 403.
 */
export function withoutMcpRequestContext<T>(fn: () => T): T {
  return mcpRequestContext.exit(fn);
}

/** Drop a leaked MCP actor so the next owner Settings call is not treated as MCP. */
export function clearLeakedMcpRequestContext(): void {
  mcpRequestContext.enterWith(undefined as never);
}

export function call(path: string, method: string, headers: Record<string, string>, body?: unknown) {
  return withoutMcpRequestContext(() =>
    app.request(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    ),
  );
}

export async function ownerToken(): Promise<string> {
  return (await auth.issueJwt({ kind: "session" })).token;
}

export async function setToggle(enabled: boolean) {
  const token = await ownerToken();
  return withoutMcpRequestContext(() =>
    call(ROUTE, "POST", ownerHeaders(token), {
      enabled,
      ...(enabled ? { ownerPassword: OWNER } : {}),
    }),
  );
}

export async function readToggle(): Promise<Status> {
  const token = await ownerToken();
  const res = await withoutMcpRequestContext(() =>
    call(`${ROUTE}?audit=1`, "GET", ownerHeaders(token)),
  );
  if (res.status !== 200) throw new Error(`settings route returned ${res.status}`);
  return (await res.json()) as Status;
}

export async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  try {
    const res = await app.request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const raw = await res.text();
    let text = raw;
    let isError = res.status !== 200;
    try {
      const msg = JSON.parse(raw) as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: unknown };
      if (msg.error) isError = true;
      if (msg.result) {
        isError = msg.result.isError === true;
        text = msg.result.content?.[0]?.text || "";
      }
    } catch {
      isError = true;
    }
    let body: Record<string, any> = {};
    try {
      body = JSON.parse(text);
    } catch {
      /* plain text */
    }
    return { status: res.status, isError, text, body };
  } finally {
    // /mcp scopes context with run(); still drop a leak so later owner
    // Settings calls in this file are not treated as an MCP request.
    clearLeakedMcpRequestContext();
  }
}

export function clearToggle(): void {
  clearLeakedMcpRequestContext();
  rmSync(STATE_DIR, { recursive: true, force: true });
}

/** Install a known owner password and return a restore function. */
export function installOwner(): () => void {
  const saved = [AUTH_PATH, LOCKOUT_PATH, MCP_LOCKOUT_PATH, PIN].map(
    (p) => [p, existsSync(p) ? readFileSync(p) : null] as const,
  );
  const prevMcp = loadMcpServer();
  for (const [p] of saved) rmSync(p, { force: true });
  auth.bootstrapPassword(OWNER);
  saveMcpServer({ enabled: true, features: { factory: true, projects: true, homeAccess: true, bots: true } });
  clearToggle();
  return () => {
    clearToggle();
    saveMcpServer({ enabled: prevMcp.enabled, features: prevMcp.features });
    for (const [p, data] of saved) {
      if (data) writeFileSync(p, data, { mode: 0o600 });
      else rmSync(p, { force: true });
    }
  };
}
