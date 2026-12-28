/**
 * Owner-only gate for MCP / bot self-deploy of Home Base.
 *
 * The switch and the sudo password live in GUI-only Settings. MCP tokens
 * cannot call /api. Bots and agents never receive the password, the key, or
 * a tool that can flip the switch. The password is AES-256-GCM at rest.
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { recordActivity } from "./activity_audit";
import { appendTrace } from "./trace";
import { redactSecrets } from "./redact";

const KEY_NAME = "self_deploy.key";
const PASS_NAME = "self_deploy.pass.enc";
const META_NAME = "self_deploy.json";
const AUDIT_NAME = "self_deploy.audit.jsonl";

const SECRET_NAMES = new Set([KEY_NAME, PASS_NAME, META_NAME, AUDIT_NAME]);

const ARM_TTL_MS = 15 * 60 * 1000;
const MAX_AUDIT_LINES = 200;

export type SelfDeployAttempt = {
  at: number;
  who: string;
  source: string;
  result: "allowed" | "refused" | "started" | "failed";
  reason: string;
};

type Meta = { enabled: boolean };

type ArmState = {
  source: string;
  actor: string;
  sessionId: string;
  until: number;
  fedSessionSudo: boolean;
};

let arm: ArmState | null = null;
let exitHooked = false;

function keyPath(): string {
  return join(RUNTIME_DIR, KEY_NAME);
}
function passPath(): string {
  return join(RUNTIME_DIR, PASS_NAME);
}
function metaPath(): string {
  return join(RUNTIME_DIR, META_NAME);
}
function auditPath(): string {
  return join(RUNTIME_DIR, AUDIT_NAME);
}

function chmod600(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

function vaultKey(): Buffer {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const path = keyPath();
  if (existsSync(path)) {
    const raw = readFileSync(path);
    if (raw.length >= 32) return raw.subarray(0, 32);
  }
  const key = randomBytes(32);
  writeFileSync(path, key, { mode: 0o600 });
  chmod600(path);
  return key;
}

function encryptSecret(plain: string): string {
  const key = vaultKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0);
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  });
}

function decryptSecret(blob: string): string | null {
  try {
    const o = JSON.parse(blob) as {
      v?: number;
      iv?: string;
      tag?: string;
      ct?: string;
    };
    if (o.v !== 1 || !o.iv || !o.tag || !o.ct) return null;
    const key = vaultKey();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(o.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(o.tag, "base64"));
    const pt = Buffer.concat([
      decipher.update(Buffer.from(o.ct, "base64")),
      decipher.final(),
    ]);
    key.fill(0);
    const plain = pt.toString("utf8");
    pt.fill(0);
    return plain;
  } catch {
    return null;
  }
}

function loadMeta(): Meta {
  if (!existsSync(metaPath())) return { enabled: false };
  try {
    const raw = JSON.parse(readFileSync(metaPath(), "utf8")) as { enabled?: unknown };
    return { enabled: raw.enabled === true };
  } catch {
    return { enabled: false };
  }
}

function saveMeta(meta: Meta): void {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(metaPath(), JSON.stringify({ enabled: meta.enabled === true }) + "\n", {
    mode: 0o600,
  });
  chmod600(metaPath());
}

export function selfDeployPasswordSaved(): boolean {
  return existsSync(passPath());
}

export function selfDeployEnabled(): boolean {
  return loadMeta().enabled === true;
}

/** Public GUI status. Never includes the password or ciphertext. */
export function selfDeployStatus(): {
  enabled: boolean;
  passwordSaved: boolean;
  attempts: SelfDeployAttempt[];
} {
  return {
    enabled: selfDeployEnabled(),
    passwordSaved: selfDeployPasswordSaved(),
    attempts: listSelfDeployAttempts(20),
  };
}

export function setSelfDeployEnabled(enabled: boolean): ReturnType<typeof selfDeployStatus> {
  saveMeta({ enabled: enabled === true });
  if (!enabled) disarmSelfDeploy("switch off");
  recordSelfDeployAttempt({
    who: "owner",
    source: "gui",
    result: "allowed",
    reason: enabled ? "switch on" : "switch off",
  });
  return selfDeployStatus();
}

export function saveSelfDeployPassword(password: string): ReturnType<typeof selfDeployStatus> {
  const plain = String(password || "");
  if (!plain) throw new Error("password required");
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const blob = encryptSecret(plain);
  writeFileSync(passPath(), blob + "\n", { mode: 0o600 });
  chmod600(passPath());
  recordSelfDeployAttempt({
    who: "owner",
    source: "gui",
    result: "allowed",
    reason: "password saved",
  });
  return selfDeployStatus();
}

export function deleteSelfDeployPassword(): ReturnType<typeof selfDeployStatus> {
  try {
    if (existsSync(passPath())) unlinkSync(passPath());
  } catch {
    /* ignore */
  }
  disarmSelfDeploy("password deleted");
  recordSelfDeployAttempt({
    who: "owner",
    source: "gui",
    result: "allowed",
    reason: "password deleted",
  });
  return selfDeployStatus();
}

export function canAutoSelfDeploy(): boolean {
  return selfDeployEnabled() && selfDeployPasswordSaved();
}

export function isHomeBaseSelfDeployAction(
  project: {
    id?: string;
    name?: string;
    actions?: Array<{ id?: string; script?: string; args?: string[] }>;
  },
  actionId: string,
  extraArgs: string[] = [],
): boolean {
  const id = String(project.id || "").trim();
  const name = String(project.name || "").trim();
  const homebase = id === "homebase" || /^home\s*base$/i.test(name);
  if (!homebase) return false;
  const action = (project.actions || []).find((a) => a.id === actionId);
  const args = [...(action?.args || []), ...extraArgs];
  const script = String(action?.script || "");
  const deployFlag = args.some((a) => a === "--deploy" || a.startsWith("--deploy-"));
  if (actionId === "deploy" && (deployFlag || /build\.sh/.test(script) || !action)) {
    return true;
  }
  return deployFlag && /build\.sh/.test(script);
}

export function looksLikeHomeBaseDeployCommand(command: string): boolean {
  const s = String(command || "");
  if (!/\bbuild\.sh\b/.test(s)) return false;
  return /(^|[\s'"=])--deploy(?:-api|-web)?\b/.test(s);
}

export function touchesSelfDeploySecret(text: string): boolean {
  const s = String(text || "");
  return /(?:^|[\s'"`=:\\/])self_deploy\.(?:key|pass\.enc|json|audit\.jsonl)\b/.test(s);
}

export function isSelfDeploySecretPath(absPath: string): boolean {
  const abs = resolve(String(absPath || ""));
  const runtime = resolve(RUNTIME_DIR);
  if (abs !== runtime && !abs.startsWith(runtime + "/")) {
    return SECRET_NAMES.has(basename(abs)) && abs.includes(`${runtime}`);
  }
  return SECRET_NAMES.has(basename(abs));
}

export function assertSelfDeployPathAllowed(absPath: string): void {
  if (isSelfDeploySecretPath(absPath)) {
    throw new Error("Permission denied — self-deploy secrets are Settings-only");
  }
}

function refuseReason(): string {
  if (!selfDeployEnabled()) {
    return "MCP self-deploy is off. Dan must turn on Settings → Self-deploy.";
  }
  if (!selfDeployPasswordSaved()) {
    return "No self-deploy sudo password is saved. Dan must save one in Settings → Self-deploy.";
  }
  return "MCP self-deploy refused";
}

export function authorizeAiSelfDeploy(opts: {
  source: string;
  actor?: string;
  project: {
    id?: string;
    name?: string;
    actions?: Array<{ id?: string; script?: string; args?: string[] }>;
  };
  actionId: string;
  extraArgs?: string[];
}): { ok: true } | { ok: false; error: string } {
  if (!isHomeBaseSelfDeployAction(opts.project, opts.actionId, opts.extraArgs || [])) {
    return { ok: true };
  }
  const who = String(opts.actor || opts.source || "ai").slice(0, 80);
  if (!canAutoSelfDeploy()) {
    const error = refuseReason();
    recordSelfDeployAttempt({
      who,
      source: opts.source,
      result: "refused",
      reason: error,
    });
    return { ok: false, error };
  }
  recordSelfDeployAttempt({
    who,
    source: opts.source,
    result: "allowed",
    reason: "gate open",
  });
  return { ok: true };
}

function hookExitOnce(): void {
  if (exitHooked) return;
  exitHooked = true;
  void import("./pty")
    .then(({ onSessionExit }) => {
      onSessionExit((sessionId) => {
        if (arm?.sessionId && arm.sessionId === sessionId) {
          disarmSelfDeploy("deploy session ended");
        }
      });
    })
    .catch(() => {
      exitHooked = false;
    });
}

export function armSelfDeploy(opts: {
  source: string;
  actor?: string;
  sessionId?: string;
}): void {
  hookExitOnce();
  arm = {
    source: String(opts.source || "ai").slice(0, 40),
    actor: String(opts.actor || opts.source || "ai").slice(0, 80),
    sessionId: String(opts.sessionId || ""),
    until: Date.now() + ARM_TTL_MS,
    fedSessionSudo: false,
  };
}

export function bindSelfDeploySession(sessionId: string): void {
  if (!arm) return;
  arm.sessionId = String(sessionId || "");
}

export function disarmSelfDeploy(_reason?: string): void {
  const fed = arm?.fedSessionSudo;
  arm = null;
  if (fed) {
    void import("./sudo")
      .then(({ clearSudo }) => {
        clearSudo();
      })
      .catch(() => undefined);
  }
}

export function selfDeployArmed(): boolean {
  if (!arm) return false;
  if (Date.now() > arm.until) {
    disarmSelfDeploy("arm expired");
    return false;
  }
  if (!canAutoSelfDeploy()) {
    disarmSelfDeploy("gate closed");
    return false;
  }
  return true;
}

/**
 * If an MCP/bot deploy is armed, decrypt the saved password into the short
 * askpass session cache. Returns whether sudo was fed. Never returns the password.
 */
export async function tryAutoFeedSelfDeploySudo(): Promise<boolean> {
  if (!selfDeployArmed()) return false;
  let password = "";
  try {
    if (!existsSync(passPath())) return false;
    password = decryptSecret(readFileSync(passPath(), "utf8")) || "";
    if (!password) return false;
    const { setSudo } = await import("./sudo");
    setSudo(password, 90);
    if (arm) arm.fedSessionSudo = true;
    recordSelfDeployAttempt({
      who: arm?.actor || "ai",
      source: arm?.source || "ai",
      result: "started",
      reason: "sudo injected for deploy",
    });
    appendTrace("info", "self-deploy sudo injected for armed deploy (password not logged)", "sudo");
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    appendTrace("warn", `self-deploy sudo inject failed: ${redactSecrets(detail)}`, "sudo");
    recordSelfDeployAttempt({
      who: arm?.actor || "ai",
      source: arm?.source || "ai",
      result: "failed",
      reason: "sudo inject failed",
    });
    return false;
  } finally {
    password = "";
  }
}

export function recordSelfDeployAttempt(opts: {
  who: string;
  source: string;
  result: SelfDeployAttempt["result"];
  reason: string;
}): void {
  const row: SelfDeployAttempt = {
    at: Date.now(),
    who: String(opts.who || "unknown").slice(0, 80),
    source: String(opts.source || "unknown").slice(0, 40),
    result: opts.result,
    reason: redactSecrets(String(opts.reason || "")).slice(0, 240),
  };
  try {
    ensureRuntimeDirs();
    mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
    appendFileSync(auditPath(), JSON.stringify(row) + "\n", { mode: 0o600 });
    chmod600(auditPath());
    trimAudit();
  } catch {
    /* ignore */
  }
  try {
    recordActivity({
      source: opts.source === "mcp" ? "mcp" : opts.source === "gui" ? "web" : "system",
      kind: "self_deploy",
      summary: `Self-deploy ${row.result}: ${row.reason}`,
      actor: row.who,
      detail: { result: row.result, source: row.source },
    });
  } catch {
    /* ignore */
  }
}

function trimAudit(): void {
  try {
    if (!existsSync(auditPath())) return;
    const lines = readFileSync(auditPath(), "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length <= MAX_AUDIT_LINES) return;
    writeFileSync(auditPath(), lines.slice(-MAX_AUDIT_LINES).join("\n") + "\n", {
      mode: 0o600,
    });
    chmod600(auditPath());
  } catch {
    /* ignore */
  }
}

export function listSelfDeployAttempts(limit = 20): SelfDeployAttempt[] {
  try {
    if (!existsSync(auditPath())) return [];
    const lines = readFileSync(auditPath(), "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const out: SelfDeployAttempt[] = [];
    for (const line of lines.slice(-Math.max(1, limit))) {
      try {
        const row = JSON.parse(line) as SelfDeployAttempt;
        if (!row || typeof row !== "object") continue;
        out.push({
          at: Number(row.at) || 0,
          who: String(row.who || "").slice(0, 80),
          source: String(row.source || "").slice(0, 40),
          result: row.result,
          reason: String(row.reason || "").slice(0, 240),
        });
      } catch {
        /* skip */
      }
    }
    return out.reverse();
  } catch {
    return [];
  }
}

export function decideSelfDeployHook(opts: {
  event: string;
  tool: string;
  command: string;
  payload: Record<string, unknown>;
  unattended: boolean;
}): { permission: "allow" | "deny"; user_message: string; agent_message: string } | null {
  const event = String(opts.event || "");
  const tool = String(opts.tool || "").toLowerCase();
  const command = String(opts.command || "");
  const payloadText = JSON.stringify(opts.payload || {});
  if (touchesSelfDeploySecret(command) || touchesSelfDeploySecret(payloadText)) {
    return {
      permission: "deny",
      user_message: "Blocked: self-deploy secrets are Settings-only",
      agent_message:
        "Blocked by Home Base (self-deploy secrets are Settings-only); do not retry.",
    };
  }
  const shell = event.toLowerCase().includes("shell") || /shell|terminal/.test(tool);
  if (shell && looksLikeHomeBaseDeployCommand(command)) {
    if (opts.unattended) {
      if (!canAutoSelfDeploy()) {
        recordSelfDeployAttempt({
          who: "bot",
          source: "bot",
          result: "refused",
          reason: refuseReason(),
        });
        return {
          permission: "deny",
          user_message: refuseReason(),
          agent_message: `Blocked by Home Base (${refuseReason()}); do not retry.`,
        };
      }
      armSelfDeploy({ source: "bot", actor: "bot" });
      return null;
    }
  }
  return null;
}

/** Test helper: drop in-memory arm without touching disk. */
export function _resetSelfDeployArmForTests(): void {
  arm = null;
}
