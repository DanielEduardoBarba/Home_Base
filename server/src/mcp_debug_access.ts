/**
 * Owner-only "MCP debug access" toggle.
 *
 * While it is on, an authenticated MCP token may run the few owner-only setup
 * steps listed in McpDebugAction. Every gate asks this module. Only the
 * owner settings route (mcp_debug_access_routes.ts) may call setMcpDebugAccess.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { recordActivity } from "./activity_audit";
import { desktopNotify } from "./desktop_notify";
import { HttpError, authEpoch, jwtSecret } from "./auth";
import { logError } from "./console_log";
import { getMcpRequestContext } from "./mcp_context";
import {
  MCP_DEBUG_ACCESS_AUDIT_FILE,
  MCP_DEBUG_ACCESS_FILE,
  mcpDebugAccessDir,
} from "./mcp_debug_guard";
import { redactSecrets } from "./redact";

export type McpDebugAction =
  | "factory.verifier.register"
  | "factory.spec.approve"
  | "expo.credentials.set"
  | "expo.submit_allow.set";

export type McpDebugAuditEntry = {
  at: number;
  timestamp: string;
  kind: "toggle" | "action";
  /** Owner subject for a toggle change, MCP token id for an action. */
  actorId: string;
  actorLabel: string;
  action: string;
  target: string;
  result: "ok" | "error";
  error?: string;
  from?: boolean;
  to?: boolean;
  peerIp?: string;
};

type Stored = { v: 1; enabled: boolean; changedAt: number; changedBy: string; mac: string };

const MAX_AUDIT_LINES = 2000;
const OFF_MESSAGE =
  "MCP debug access is off. Only the owner can turn it on in Settings.";

const statePath = () => join(mcpDebugAccessDir(), MCP_DEBUG_ACCESS_FILE);
const auditPath = () => join(mcpDebugAccessDir(), MCP_DEBUG_ACCESS_AUDIT_FILE);

function mac(s: Omit<Stored, "mac">): string {
  return createHmac("sha256", jwtSecret())
    .update(JSON.stringify(["mcp-debug-access", s.v, s.enabled, s.changedAt, s.changedBy, authEpoch()]))
    .digest("hex");
}

function privateOwned(path: string, dir: boolean): boolean {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || (dir ? !st.isDirectory() : !st.isFile())) return false;
  if ((st.mode & 0o077) !== 0) return false;
  return typeof process.getuid !== "function" || st.uid === process.getuid();
}

function ensureDir(): void {
  const dir = mcpDebugAccessDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new HttpError(500, "MCP debug access directory is not a plain directory");
  }
  chmodSync(dir, 0o700);
}

/** Missing, corrupt, tampered, or loosely permissioned state reads as null. */
function readState(): Stored | null {
  try {
    if (!privateOwned(mcpDebugAccessDir(), true) || !privateOwned(statePath(), false)) return null;
    const raw = JSON.parse(readFileSync(statePath(), "utf8")) as Partial<Stored> | null;
    if (!raw || typeof raw !== "object" || raw.v !== 1) return null;
    if (typeof raw.enabled !== "boolean" || !Number.isFinite(raw.changedAt)) return null;
    if (typeof raw.changedBy !== "string" || typeof raw.mac !== "string") return null;
    const s = raw as Stored;
    const want = Buffer.from(mac(s), "hex");
    const got = Buffer.from(s.mac, "hex");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    return s;
  } catch {
    return null;
  }
}

/** The one shared switch. Off unless the owner turned it on. */
export function mcpDebugAccessEnabled(): boolean {
  return readState()?.enabled === true;
}

function clean(text: unknown, max = 240): string {
  return redactSecrets(String(text ?? "")).slice(0, max);
}

function appendAudit(entry: Omit<McpDebugAuditEntry, "at" | "timestamp">): void {
  const at = Date.now();
  const row: McpDebugAuditEntry = {
    at,
    timestamp: new Date(at).toISOString(),
    ...entry,
    actorId: clean(entry.actorId, 80),
    actorLabel: clean(entry.actorLabel, 80),
    target: clean(entry.target),
    ...(entry.error != null ? { error: clean(entry.error) } : {}),
  };
  ensureDir();
  const path = auditPath();
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error("audit file is a symlink");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  appendFileSync(path, JSON.stringify(row) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  if (lines.length > MAX_AUDIT_LINES) {
    writeFileSync(path, lines.slice(-MAX_AUDIT_LINES).join("\n") + "\n", { mode: 0o600 });
  }
  recordActivity({
    source: row.kind === "toggle" ? "web" : "mcp",
    kind: row.kind === "toggle" ? "mcp_debug_access_toggle" : "mcp_debug_access_action",
    summary:
      row.kind === "toggle"
        ? `MCP debug access ${row.from ? "on" : "off"} → ${row.to ? "on" : "off"} by ${row.actorId}`
        : `MCP debug access: ${row.action} on ${row.target} → ${row.result}`,
    actor: row.actorId,
    peerIp: row.peerIp,
    detail: { ...row },
  });
}

export function listMcpDebugAudit(limit = 50): McpDebugAuditEntry[] {
  try {
    const out: McpDebugAuditEntry[] = [];
    for (const line of readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).slice(-limit)) {
      try {
        out.push(JSON.parse(line) as McpDebugAuditEntry);
      } catch {
        /* skip a torn line */
      }
    }
    return out.reverse();
  } catch {
    return [];
  }
}

export function mcpDebugAccessStatus() {
  const s = readState();
  return {
    enabled: s?.enabled === true,
    changedAt: s?.changedAt ?? null,
    changedBy: s?.changedBy ?? null,
  };
}

/** Failed enable attempts from Settings. Does not change the stored switch. */
export function auditMcpDebugAccessFailure(input: {
  actorId: string;
  error: string;
  peerIp?: string;
}): void {
  const from = mcpDebugAccessEnabled();
  try {
    appendAudit({
      kind: "toggle",
      actorId: input.actorId,
      actorLabel: "owner",
      action: "mcp_debug_access.set",
      target: "mcpDebugAccess",
      result: "error",
      error: input.error,
      from,
      to: true,
      peerIp: input.peerIp,
    });
  } catch (err) {
    logError(`MCP debug access audit failed: ${err instanceof Error ? err.message : String(err)}`, "mcp-debug");
  }
}

/** Owner settings route only. */
export function setMcpDebugAccess(input: {
  enabled: boolean;
  changedBy: string;
  peerIp?: string;
}): ReturnType<typeof mcpDebugAccessStatus> {
  if (getMcpRequestContext()) {
    throw new HttpError(403, "MCP debug access can be changed only in Settings");
  }
  const from = mcpDebugAccessEnabled();
  const body = { v: 1 as const, enabled: input.enabled === true, changedAt: Date.now(), changedBy: input.changedBy };
  const audit = () =>
    appendAudit({
      kind: "toggle",
      actorId: input.changedBy,
      actorLabel: "owner",
      action: "mcp_debug_access.set",
      target: "mcpDebugAccess",
      result: "ok",
      from,
      to: body.enabled,
      peerIp: input.peerIp,
    });
  const write = () => {
    ensureDir();
    const tmp = `${statePath()}.${process.pid}.tmp`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify({ ...body, mac: mac(body) }) + "\n", { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, statePath());
  };
  // Turning on needs its audit row first. Turning off must never be blocked by it.
  if (body.enabled) {
    audit();
    write();
  } else {
    write();
    try {
      audit();
    } catch (err) {
      logError(`MCP debug access audit failed: ${err instanceof Error ? err.message : String(err)}`, "mcp-debug");
    }
  }
  desktopNotify(
    body.enabled ? "MCP debug access on" : "MCP debug access off",
    body.enabled ? "Owner turned MCP debug access on." : "Owner turned MCP debug access off.",
    {
      urgency: "normal",
      replaceKey: "mcp-debug-access",
      dedupeKey: `mcp-debug-access:${body.enabled ? "on" : "off"}:${body.changedAt}`,
      dedupeMs: 1_000,
      expireMs: 5_000,
      event: body.enabled ? "mcp.debug_access_on" : "mcp.debug_access_off",
    },
  );
  return mcpDebugAccessStatus();
}

type Grant = { action: McpDebugAction; principalId: string };
const grantScope = new AsyncLocalStorage<Grant>();

/**
 * Store-level gate. True only inside runMcpDebugAction for this action and
 * this token, and only while the toggle is still on.
 */
export function mcpDebugGrantActive(action: McpDebugAction, principalId: string): boolean {
  const grant = grantScope.getStore();
  return Boolean(
    grant &&
      grant.action === action &&
      principalId &&
      grant.principalId === principalId &&
      mcpDebugAccessEnabled(),
  );
}

export function assertMcpDebugAccessEnabled(): void {
  if (!mcpDebugAccessEnabled()) throw new HttpError(403, OFF_MESSAGE);
}

/** Run one owner-only step for the authenticated MCP token and audit the result. */
export async function runMcpDebugAction<T>(
  action: McpDebugAction,
  target: string,
  fn: (principalId: string) => T | Promise<T>,
): Promise<T> {
  const ctx = getMcpRequestContext();
  const principalId = String(ctx?.actorId || "").trim();
  if (!ctx || !principalId) throw new HttpError(403, "authenticated MCP principal required");
  assertMcpDebugAccessEnabled();
  const base = {
    kind: "action" as const,
    actorId: principalId,
    actorLabel: ctx.actorLabel || "MCP",
    action,
    target,
    peerIp: ctx.peerIp,
  };
  // Prove the audit log is writable before doing anything privileged.
  ensureDir();
  appendFileSync(auditPath(), "", { mode: 0o600 });
  let out: T;
  try {
    out = await grantScope.run({ action, principalId }, () => fn(principalId));
  } catch (err) {
    appendAudit({ ...base, result: "error", error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
  appendAudit({ ...base, result: "ok" });
  return out;
}

export function _resetMcpDebugAccessForTests(): void {
  rmSync(mcpDebugAccessDir(), { recursive: true, force: true });
}
