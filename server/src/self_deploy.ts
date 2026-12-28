/**
 * Owner-only gate for MCP / bot self-deploy of Home Base.
 *
 * A reusable sudo password cannot be kept from the seat user: agents, Cursor
 * jobs, Chat PTYs, and MCP actions run as that user, and on some installs
 * `.runtime` is owned by that same uid. This gate stores no password.
 *
 * Dan turns the switch on in the Web GUI. Homebased (root) then installs a
 * root-owned helper and a sudoers rule that allows the seat user to run only
 * that helper. The helper refuses unless a root-owned gate file says the
 * switch is on, then runs Home Base deploy as root. Turning the switch off
 * removes the rule immediately.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  AUTH_PATH,
  JWT_SECRET_PATH,
  RUNTIME_DIR,
  ensureRuntimeDirs,
  loadProjects,
} from "./config";
import { recordActivity } from "./activity_audit";
import { appendTrace } from "./trace";
import { redactSecrets } from "./redact";
import { detectSeatUser } from "./shell_env";

const LEGACY_NAMES = [
  "self_deploy.key",
  "self_deploy.pass.enc",
  "self_deploy.json",
  "self_deploy.audit.jsonl",
];

const MAX_AUDIT_LINES = 200;

export type SelfDeployAttempt = {
  at: number;
  who: string;
  source: string;
  result: "allowed" | "refused" | "started" | "failed";
  reason: string;
};

function testMode(): boolean {
  return process.env.HOMEBASE_SELF_DEPLOY_TEST === "1";
}

function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/** Root-only directory for the gate. Seat users must not be able to read it. */
export function selfDeployDir(): string {
  const override = (process.env.HOMEBASE_SELF_DEPLOY_DIR || "").trim();
  if (override) return resolve(override);
  return join(RUNTIME_DIR, "self-deploy");
}

function gatePath(): string {
  return join(selfDeployDir(), "enabled");
}
function auditPath(): string {
  return join(selfDeployDir(), "audit.jsonl");
}
function targetPath(): string {
  return join(selfDeployDir(), "target.json");
}

export function selfDeployHelperPath(): string {
  const override = (process.env.HOMEBASE_SELF_DEPLOY_HELPER || "").trim();
  if (override) return resolve(override);
  if (testMode()) return join(selfDeployDir(), "homebase-self-deploy");
  return "/usr/share/homebased/homebase-self-deploy";
}

function sudoersPath(): string {
  const override = (process.env.HOMEBASE_SELF_DEPLOY_SUDOERS || "").trim();
  if (override) return resolve(override);
  if (testMode()) return join(selfDeployDir(), "sudoers");
  return "/etc/sudoers.d/homebase-self-deploy";
}

function chmodMode(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    /* ignore */
  }
}

function chownRoot(path: string): void {
  if (!isRoot()) return;
  try {
    chownSync(path, 0, 0);
  } catch {
    /* ignore */
  }
}

/** Drop any leftover reusable-password files from 1.29.60. */
export function purgeLegacySelfDeployPassword(): void {
  for (const name of LEGACY_NAMES) {
    try {
      const p = join(RUNTIME_DIR, name);
      if (existsSync(p)) unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
}

/**
 * When homebased is root, keep session-minting secrets unreadable by the seat
 * user. A stolen jwt_secret would let a job forge a GUI session and flip the
 * switch.
 */
export function sealGuiSessionSecrets(): void {
  if (!isRoot()) return;
  for (const p of [JWT_SECRET_PATH, AUTH_PATH]) {
    try {
      if (!existsSync(p)) continue;
      chownSync(p, 0, 0);
      chmodSync(p, 0o600);
    } catch {
      /* ignore */
    }
  }
}

function ensureGateDir(): void {
  ensureRuntimeDirs();
  const dir = selfDeployDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodMode(dir, 0o700);
  chownRoot(dir);
}

export function selfDeployEnabled(): boolean {
  try {
    if (!existsSync(gatePath())) return false;
    return readFileSync(gatePath(), "utf8").trim() === "1";
  } catch {
    return false;
  }
}

export function selfDeployPrivilegeInstalled(): boolean {
  try {
    if (!existsSync(selfDeployHelperPath())) return false;
    if (!existsSync(sudoersPath())) return false;
    const st = statSync(selfDeployHelperPath());
    if ((st.mode & 0o022) !== 0) return false;
    if (isRoot() && st.uid !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

/** Public GUI status. There is no password to return. */
export function selfDeployStatus(): {
  enabled: boolean;
  privilegeInstalled: boolean;
  passwordSaved: boolean;
  attempts: SelfDeployAttempt[];
} {
  purgeLegacySelfDeployPassword();
  sealGuiSessionSecrets();
  const privilegeInstalled = selfDeployPrivilegeInstalled();
  return {
    enabled: selfDeployEnabled() && privilegeInstalled,
    privilegeInstalled,
    // Kept so older GUI builds see "not saved" rather than a secret.
    passwordSaved: false,
    attempts: listSelfDeployAttempts(20),
  };
}

function writeGate(on: boolean): void {
  ensureGateDir();
  writeFileSync(gatePath(), on ? "1\n" : "0\n", { mode: 0o600 });
  chmodMode(gatePath(), 0o600);
  chownRoot(gatePath());
}

function homebaseProjectPath(): string {
  const pinned = existsSync(targetPath())
    ? (() => {
        try {
          const raw = JSON.parse(readFileSync(targetPath(), "utf8")) as { path?: string };
          return String(raw.path || "").trim();
        } catch {
          return "";
        }
      })()
    : "";
  if (pinned) return pinned;
  const p = loadProjects().get("homebase");
  return String(p?.path || "").trim();
}

function writeTarget(path: string): void {
  ensureGateDir();
  writeFileSync(targetPath(), JSON.stringify({ path }) + "\n", { mode: 0o600 });
  chmodMode(targetPath(), 0o600);
  chownRoot(targetPath());
}

function helperScript(projectPath: string): string {
  const gate = gatePath();
  const build = join(projectPath, "build.sh");
  return `#!/bin/bash
# Home Base self-deploy helper. Root-owned. No arguments. No password.
set -euo pipefail
if [[ "$#" -ne 0 ]]; then
  echo "refused: helper takes no arguments" >&2
  exit 1
fi
if [[ "$(id -u)" -ne 0 ]]; then
  echo "refused: helper must run as root" >&2
  exit 1
fi
GATE=${JSON.stringify(gate)}
if [[ ! -f "$GATE" ]] || [[ "$(tr -d '[:space:]' < "$GATE")" != "1" ]]; then
  echo "refused: self-deploy switch is off" >&2
  exit 1
fi
BUILD=${JSON.stringify(build)}
if [[ ! -f "$BUILD" ]]; then
  echo "refused: Home Base build.sh is missing" >&2
  exit 1
fi
cd ${JSON.stringify(projectPath)}
exec /bin/bash "$BUILD" --deploy
`;
}

function safeSeatName(name: string): string {
  const n = String(name || "").trim();
  if (!/^[a-z_][a-z0-9_-]*$/.test(n) || n === "root") {
    throw new Error("seat user name is not safe for a sudoers rule");
  }
  return n;
}

function installPrivilege(): void {
  if (!isRoot() && !testMode()) {
    throw new Error("Self-deploy privilege can only be installed while homebased is root");
  }
  const projectPath = homebaseProjectPath();
  if (!projectPath || !projectPath.startsWith("/")) {
    throw new Error("Home Base project path is not registered");
  }
  writeTarget(projectPath);
  const helper = selfDeployHelperPath();
  mkdirSync(resolve(helper, ".."), { recursive: true });
  writeFileSync(helper, helperScript(projectPath), { mode: 0o755 });
  chmodMode(helper, 0o755);
  chownRoot(helper);

  const seat = safeSeatName(detectSeatUser().name);
  const sudoers = sudoersPath();
  const body =
    `# Home Base MCP/bot self-deploy. Exact helper only. No password.\n` +
    `${seat} ALL=(root) NOPASSWD: ${helper}\n`;
  mkdirSync(resolve(sudoers, ".."), { recursive: true });
  const tmp = `${sudoers}.tmp`;
  writeFileSync(tmp, body, { mode: 0o440 });
  chmodMode(tmp, 0o440);
  chownRoot(tmp);
  if (!testMode()) {
    const visudo = spawnSync("visudo", ["-cf", tmp], { encoding: "utf8" });
    if (visudo.status !== 0) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      throw new Error("sudoers check failed; self-deploy privilege was not installed");
    }
  }
  writeFileSync(sudoers, body, { mode: 0o440 });
  chmodMode(sudoers, 0o440);
  chownRoot(sudoers);
  try {
    unlinkSync(tmp);
  } catch {
    /* ignore */
  }
}

function removePrivilege(): void {
  for (const p of [sudoersPath(), selfDeployHelperPath()]) {
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
}

export function setSelfDeployEnabled(enabled: boolean): ReturnType<typeof selfDeployStatus> {
  purgeLegacySelfDeployPassword();
  sealGuiSessionSecrets();
  if (enabled) {
    installPrivilege();
    writeGate(true);
  } else {
    writeGate(false);
    removePrivilege();
  }
  recordSelfDeployAttempt({
    who: "owner",
    source: "gui",
    result: "allowed",
    reason: enabled ? "switch on" : "switch off",
  });
  return selfDeployStatus();
}

/** Remove the deploy privilege and turn the switch off. */
export function removeSelfDeployPrivilege(): ReturnType<typeof selfDeployStatus> {
  return setSelfDeployEnabled(false);
}

export function canAutoSelfDeploy(): boolean {
  return selfDeployEnabled() && selfDeployPrivilegeInstalled();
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
  if (s.includes(selfDeployHelperPath()) || /\bhomebase-self-deploy\b/.test(s)) return true;
  if (!/\bbuild\.sh\b/.test(s)) return false;
  return /(^|[\s'"=])--deploy(?:-api|-web)?\b/.test(s);
}

export function touchesSelfDeploySecret(text: string): boolean {
  const s = String(text || "");
  if (/(?:^|[\s'"`=:\\/])self-deploy(?:\/|\b)/.test(s)) return true;
  if (/(?:^|[\s'"`=:\\/])self_deploy\.(?:key|pass\.enc|json|audit\.jsonl)\b/.test(s)) return true;
  if (/homebase-self-deploy/.test(s) && /\bsudoers\b/.test(s)) return true;
  if (/\/etc\/sudoers/.test(s)) return true;
  return false;
}

export function isSelfDeploySecretPath(absPath: string): boolean {
  const abs = resolve(String(absPath || ""));
  const dir = resolve(selfDeployDir());
  if (abs === dir || abs.startsWith(dir + "/")) return true;
  const runtime = resolve(RUNTIME_DIR);
  if (LEGACY_NAMES.includes(basename(abs)) && (abs === join(runtime, basename(abs)) || abs.startsWith(runtime + "/"))) {
    return true;
  }
  if (abs === resolve(selfDeployHelperPath()) || abs === resolve(sudoersPath())) return true;
  return false;
}

export function assertSelfDeployPathAllowed(absPath: string): void {
  if (isSelfDeploySecretPath(absPath)) {
    throw new Error("Permission denied — self-deploy secrets are Settings-only");
  }
}

/**
 * Permission boundary: gate dir is owner-only, and when this process is root
 * the gate is root-owned so uid 1000 cannot read it.
 */
export function selfDeployPermissionBoundary(): {
  ok: boolean;
  dir: string;
  mode: number;
  uid: number;
  detail: string;
} {
  ensureGateDir();
  const dir = selfDeployDir();
  const st = statSync(dir);
  const mode = st.mode & 0o777;
  const uid = st.uid;
  if ((mode & 0o077) !== 0) {
    return { ok: false, dir, mode, uid, detail: "self-deploy dir is group/other accessible" };
  }
  if (isRoot() && uid !== 0) {
    return { ok: false, dir, mode, uid, detail: "self-deploy dir is not root-owned" };
  }
  return { ok: true, dir, mode, uid, detail: "owner-only" };
}

function refuseReason(): string {
  if (!selfDeployEnabled() || !selfDeployPrivilegeInstalled()) {
    return "MCP self-deploy is off. Dan must turn on Settings → Self-deploy.";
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

/** Command MCP/bot deploy runs. Seat user may sudo only this helper, and only while the switch is on. */
export function selfDeployCommand(): string[] {
  return ["sudo", "-n", "--", selfDeployHelperPath()];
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
    ensureGateDir();
    appendFileSync(auditPath(), JSON.stringify(row) + "\n", { mode: 0o600 });
    chmodMode(auditPath(), 0o600);
    chownRoot(auditPath());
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
    chmodMode(auditPath(), 0o600);
    chownRoot(auditPath());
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
    // Allow the gated helper invocation itself; deny reads/writes of the gate.
    const helperOnly =
      command.trim() === selfDeployCommand().join(" ") ||
      (command.includes(selfDeployHelperPath()) &&
        !/sudoers|self-deploy\/enabled|self_deploy\./.test(command));
    if (!helperOnly) {
      return {
        permission: "deny",
        user_message: "Blocked: self-deploy gate is Settings-only",
        agent_message:
          "Blocked by Home Base (self-deploy gate is Settings-only); do not retry.",
      };
    }
  }
  const shell = event.toLowerCase().includes("shell") || /shell|terminal/.test(tool);
  const helperCmd = command.includes(selfDeployHelperPath()) || /\bhomebase-self-deploy\b/.test(command);
  const buildDeploy =
    /\bbuild\.sh\b/.test(command) && /(^|[\s'"=])--deploy(?:-api|-web)?\b/.test(command);
  if (shell && opts.unattended && buildDeploy) {
    recordSelfDeployAttempt({
      who: "bot",
      source: "bot",
      result: "refused",
      reason: "unattended deploy must use the self-deploy helper",
    });
    return {
      permission: "deny",
      user_message: "Blocked: unattended Home Base deploy must use the Settings self-deploy helper",
      agent_message:
        "Blocked by Home Base (use homebase_self_deploy; do not run build.sh --deploy); do not retry.",
    };
  }
  if (shell && opts.unattended && helperCmd && !canAutoSelfDeploy()) {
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
  return null;
}

/** Test helper: remove gate files created by this suite. */
export function _resetSelfDeployForTests(): void {
  try {
    rmSync(selfDeployDir(), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  purgeLegacySelfDeployPassword();
}
