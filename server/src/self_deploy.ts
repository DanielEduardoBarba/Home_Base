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
  renameSync,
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
  grantSeatBrowserRuntimeAccess,
} from "./config";
import { recordActivity } from "./activity_audit";
import { MCP_DEBUG_ACCESS_DENIED, touchesMcpDebugAccess } from "./mcp_debug_guard";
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

const DEPLOY_REF = "development_grok";
/** Only repo the root helper may clone. Never read from the seat checkout. */
export const HOMEBASE_DEPLOY_ORIGIN = "https://github.com/DanielEduardoBarba/Home_Base.git";

/** Root-only directory for the gate. Seat users must not be able to read or replace it. */
export function selfDeployDir(): string {
  const override = (process.env.HOMEBASE_SELF_DEPLOY_DIR || "").trim();
  if (testMode() && override) return resolve(override);
  if (testMode()) return join(RUNTIME_DIR, "self-deploy");
  // Not under .runtime: that tree has been observed owned by the seat uid,
  // and a directory owner can replace children even when the child is root-owned.
  return "/var/lib/homebased-self-deploy";
}

export function selfDeploySrcDir(): string {
  return join(selfDeployDir(), "src");
}

function gatePath(): string {
  return join(selfDeployDir(), "enabled");
}
function auditPath(): string {
  return join(selfDeployDir(), "audit.jsonl");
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
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    appendTrace("warn", `self-deploy chmod failed for ${basename(path)}: ${detail}`, "self-deploy");
    throw err instanceof Error ? err : new Error(detail);
  }
}

function chownRoot(path: string): void {
  if (!isRoot()) {
    throw new Error("Self-deploy protections require Home Base to run as root");
  }
  chownSync(path, 0, 0);
}

function requireRoot(action: string): void {
  if (!isRoot()) {
    throw new Error(
      `${action} refused: Home Base is not running as root, so the self-deploy protections cannot be applied`,
    );
  }
}

function statOwnerMode(path: string): { uid: number; mode: number } {
  const st = statSync(path);
  return { uid: st.uid, mode: st.mode & 0o777 };
}

/** Drop any leftover reusable-password files from 1.29.60. */
export function purgeLegacySelfDeployPassword(): void {
  for (const name of LEGACY_NAMES) {
    try {
      const p = join(RUNTIME_DIR, name);
      if (existsSync(p)) unlinkSync(p);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      appendTrace("warn", `self-deploy legacy purge failed for ${name}: ${detail}`, "self-deploy");
    }
  }
}

/**
 * When homebased is root, keep session-minting secrets unreadable by the seat
 * user. A stolen jwt_secret would let a job forge a GUI session and flip the
 * switch. Always force root:root 0600.
 */
export function sealGuiSessionSecrets(): void {
  if (!isRoot()) return;
  for (const p of [JWT_SECRET_PATH, AUTH_PATH]) {
    try {
      if (!existsSync(p)) continue;
      chownSync(p, 0, 0);
      chmodSync(p, 0o600);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      appendTrace("error", `self-deploy secret seal failed for ${basename(p)}: ${detail}`, "self-deploy");
      throw err instanceof Error ? err : new Error(detail);
    }
  }
  preserveRuntimeDirAccess();
}

/**
 * Keep Isolated Chrome's seat traverse ACL. When root, reclaim RUNTIME_DIR
 * as 0:0 first so a uid-1000 owner cannot replace jwt_secret. chmod 0700
 * only when other bits are open — 0710 is the ACL mask, and chmod 0700
 * would clear mask::---. Re-apply the seat ACL after any chown/chmod.
 */
export function preserveRuntimeDirAccess(): void {
  try {
    if (!existsSync(RUNTIME_DIR)) return;
    if (isRoot()) chownSync(RUNTIME_DIR, 0, 0);
    const mode = statSync(RUNTIME_DIR).mode & 0o777;
    const otherOpen = (mode & 0o007) !== 0;
    if (otherOpen) chmodSync(RUNTIME_DIR, 0o700);
    grantSeatBrowserRuntimeAccess();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    appendTrace("error", `self-deploy runtime ACL restore failed: ${detail}`, "self-deploy");
    throw err instanceof Error ? err : new Error(detail);
  }
}

function assertRootFile(path: string, mode: number, label: string): void {
  if (!existsSync(path)) throw new Error(`${label} is missing`);
  const st = statOwnerMode(path);
  if (st.uid !== 0) throw new Error(`${label} is not root-owned`);
  if (st.mode !== mode) throw new Error(`${label} mode is ${st.mode.toString(8)}, expected ${mode.toString(8)}`);
}

/** Throws unless every production protection is present and root-owned. */
export function verifySelfDeployProtections(opts?: { requireEnabled?: boolean }): void {
  requireRoot("Self-deploy verification");
  const dir = selfDeployDir();
  assertRootFile(dir, 0o700, "self-deploy gate directory");
  if (opts?.requireEnabled !== false) {
    assertRootFile(gatePath(), 0o600, "self-deploy gate");
    if (readFileSync(gatePath(), "utf8").trim() !== "1") {
      throw new Error("self-deploy switch is off");
    }
  }
  const helper = selfDeployHelperPath();
  if (!existsSync(helper)) throw new Error("self-deploy helper is missing");
  const hs = statOwnerMode(helper);
  if (hs.uid !== 0) throw new Error("self-deploy helper is not root-owned");
  if ((hs.mode & 0o022) !== 0) throw new Error("self-deploy helper is writable by group or other");
  const sudoers = sudoersPath();
  assertRootFile(sudoers, 0o440, "self-deploy sudoers");
  const visudoBin = existsSync("/usr/sbin/visudo") ? "/usr/sbin/visudo" : "visudo";
  const visudo = spawnSync(visudoBin, ["-cf", sudoers], { encoding: "utf8" });
  if (visudo.status !== 0) throw new Error("self-deploy sudoers failed visudo -c");
  if (existsSync(RUNTIME_DIR)) {
    const rt = statOwnerMode(RUNTIME_DIR);
    if (rt.uid !== 0) throw new Error("runtime directory is not root-owned");
  }
  for (const [path, label] of [
    [JWT_SECRET_PATH, "jwt_secret"],
    [AUTH_PATH, "auth.json"],
  ] as const) {
    if (!existsSync(path)) continue;
    const st = statOwnerMode(path);
    if (st.uid !== 0 || (st.mode & 0o077) !== 0) {
      throw new Error(`${label} is not resealed root-owned 0600`);
    }
  }
}

function ensureGateDir(): void {
  ensureRuntimeDirs();
  const dir = selfDeployDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodMode(dir, 0o700);
  if (isRoot()) chownRoot(dir);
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

const SELF_DEPLOY_LOG = "/var/lib/homebased-self-deploy/last-deploy.log";
const SELF_DEPLOY_STATUS_FILE = "/var/lib/homebased-self-deploy/last-deploy.json";

function selfDeployLogPath(): string {
  if (testMode()) return join(selfDeployDir(), "last-deploy.log");
  return SELF_DEPLOY_LOG;
}

function selfDeployStatusPath(): string {
  if (testMode()) return join(selfDeployDir(), "last-deploy.json");
  return SELF_DEPLOY_STATUS_FILE;
}

/** Last detached deploy log, redacted. Safe for MCP. */
export function readSelfDeployLog(maxLines = 200): {
  exitCode: number | null;
  step: string;
  version: string;
  kind: string;
  reason: string;
  lines: string[];
} {
  let exitCode: number | null = null;
  let step = "";
  let version = "";
  let kind = "";
  let reason = "";
  try {
    const raw = readFileSync(selfDeployStatusPath(), "utf8");
    const parsed = JSON.parse(raw) as {
      exitCode?: number;
      step?: string;
      version?: string;
      kind?: string;
      reason?: string;
    };
    if (typeof parsed.exitCode === "number") exitCode = parsed.exitCode;
    step = redactSecrets(String(parsed.step || ""));
    version = redactSecrets(String(parsed.version || ""));
    kind = redactSecrets(String(parsed.kind || ""));
    reason = redactSecrets(String(parsed.reason || ""));
  } catch {
    /* no status file yet */
  }
  let lines: string[] = [];
  try {
    const text = redactSecrets(readFileSync(selfDeployLogPath(), "utf8"));
    lines = text.split("\n").filter((line, i, all) => line.length > 0 || i < all.length - 1);
    if (lines.length > maxLines) lines = lines.slice(-maxLines);
  } catch {
    lines = [];
  }
  return { exitCode, step, version, kind, reason, lines };
}

/** Public GUI status. There is no password to return. */
export function selfDeployStatus(): {
  enabled: boolean;
  privilegeInstalled: boolean;
    attempts: SelfDeployAttempt[];
  } {
    const privilegeInstalled = selfDeployPrivilegeInstalled();
    return {
      enabled: selfDeployEnabled() && privilegeInstalled,
      privilegeInstalled,
      attempts: listSelfDeployAttempts(20),
    };
  }

function writeGate(on: boolean): void {
  ensureGateDir();
  writeFileSync(gatePath(), on ? "1\n" : "0\n", { mode: 0o600 });
  chmodMode(gatePath(), 0o600);
  if (isRoot()) chownRoot(gatePath());
}

export function assertGithubOriginUrl(url: string): string {
  const u = String(url || "").trim().replace(/\/$/, "");
  const pinned = HOMEBASE_DEPLOY_ORIGIN.replace(/\.git$/, "");
  const normalized = u.replace(/\.git$/, "");
  if (normalized !== pinned) {
    throw new Error("Self-deploy origin must be https://github.com/DanielEduardoBarba/Home_Base.git");
  }
  return HOMEBASE_DEPLOY_ORIGIN;
}

/** Gate check used by tests and mirrored by the helper. */
export function assertSelfDeployGateOpen(): void {
  if (!existsSync(gatePath()) || readFileSync(gatePath(), "utf8").trim() !== "1") {
    throw new Error("self-deploy switch is off");
  }
}

/** Helper text. Deploy runs only from a root-owned export of origin/development_grok. */
export function renderSelfDeployHelper(originUrl: string, seatUserName?: string): string {
  const origin = assertGithubOriginUrl(originUrl);
  const seat = safeSeatName(seatUserName ?? detectSeatUser().name);
  const gateDir = selfDeployDir();
  const gate = gatePath();
  const helper = selfDeployHelperPath();
  const sudoers = sudoersPath();
  const src = selfDeploySrcDir();
  const jwt = JWT_SECRET_PATH;
  const auth = AUTH_PATH;
  const runtime = RUNTIME_DIR;
  return `#!/bin/bash
# Home Base self-deploy helper. Root-owned. No arguments. No password.
# Deploys only a verified origin/${DEPLOY_REF} export. Never the writable checkout.
set -euo pipefail
PATH="/usr/sbin:/usr/bin:/sbin:/bin"
export PATH
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_SYSTEM=/dev/null
refuse() { echo "refused: $*" >&2; exit 1; }
if [[ "$#" -ne 0 ]]; then refuse "helper takes no arguments"; fi
# Dry-run is for tests only. Production sudoers uses env_reset, so this cannot
# be passed through sudo. It still refuses before any clone.
if [[ "\${HOMEBASE_SELF_DEPLOY_HELPER_DRY:-}" == "1" ]]; then
  if [[ ! -f ${JSON.stringify(gate)} ]]; then refuse "self-deploy switch is off"; fi
  [[ "$(/usr/bin/tr -d '[:space:]' < ${JSON.stringify(gate)})" == "1" ]] || refuse "self-deploy switch is off"
  refuse "dry run stops before clone"
fi
if [[ "$(/usr/bin/id -u)" -ne 0 ]]; then refuse "helper must run as root"; fi

need_root_mode() {
  local path="$1" mode="$2" label="$3"
  [[ -e "$path" ]] || refuse "$label is missing"
  local uid perm
  uid="$(/usr/bin/stat -c '%u' "$path")"
  perm="$(/usr/bin/stat -c '%a' "$path")"
  [[ "$uid" == "0" ]] || refuse "$label is not root-owned"
  [[ "$perm" == "$mode" ]] || refuse "$label mode is $perm, expected $mode"
}

need_root_mode ${JSON.stringify(gateDir)} 700 "gate directory"
need_root_mode ${JSON.stringify(gate)} 600 "gate"
need_root_mode ${JSON.stringify(helper)} 755 "helper"
need_root_mode ${JSON.stringify(sudoers)} 440 "sudoers"
[[ "$(/usr/bin/tr -d '[:space:]' < ${JSON.stringify(gate)})" == "1" ]] || refuse "self-deploy switch is off"
/usr/sbin/visudo -cf ${JSON.stringify(sudoers)} >/dev/null || refuse "sudoers failed visudo -c"
if [[ -e ${JSON.stringify(runtime)} ]]; then
  [[ "$(/usr/bin/stat -c '%u' ${JSON.stringify(runtime)})" == "0" ]] || refuse "runtime directory is not root-owned"
fi
for secret in ${JSON.stringify(jwt)} ${JSON.stringify(auth)}; do
  [[ -e "$secret" ]] || continue
  [[ "$(/usr/bin/stat -c '%u' "$secret")" == "0" ]] || refuse "$secret is not root-owned"
  perm="$(/usr/bin/stat -c '%a' "$secret")"
  [[ "$perm" == "600" ]] || refuse "$secret is not mode 600"
done

ORIGIN=${JSON.stringify(origin)}
REF=${JSON.stringify(DEPLOY_REF)}
SRC=${JSON.stringify(src)}
case "$REF" in
  development_grok) ;;
  *) refuse "only development_grok may be deployed" ;;
esac

/bin/rm -rf "$SRC"
/bin/mkdir -p "$SRC"
/bin/chown root:root "$SRC"
/bin/chmod 700 "$SRC"
# Ignore hooks and host git config. Clone only the pinned GitHub repo and ref.
/usr/bin/git -c core.hooksPath=/dev/null clone --branch "$REF" --single-branch "$ORIGIN" "$SRC/repo"
got="$(/usr/bin/git -c core.hooksPath=/dev/null -C "$SRC/repo" rev-parse HEAD)"
remote="$(/usr/bin/git -c core.hooksPath=/dev/null ls-remote "$ORIGIN" "refs/heads/$REF" | /usr/bin/awk '{print $1}')"
[[ -n "$got" && -n "$remote" && "$got" == "$remote" ]] || refuse "could not verify origin/$REF commit"
branch="$(/usr/bin/git -C "$SRC/repo" rev-parse --abbrev-ref HEAD)"
[[ "$branch" == "$REF" ]] || refuse "export is not $REF"
# -h so symlink inodes are root-owned. chmod cannot change symlink mode 777.
/bin/chown -hR root:root "$SRC"
/bin/chmod -R go-w "$SRC"
# Symlinks are always mode 777; check group/other write only on non-symlinks.
if /usr/bin/find "$SRC" \\( ! -user root -o \\( ! -type l -perm /022 \\) \\) -print -quit | /bin/grep -q .; then
  refuse "export is not root-owned and non-writable by the seat user"
fi
repo_real="$(/usr/bin/realpath -m "$SRC/repo")"
while IFS= read -r -d '' link; do
  resolved="$(/usr/bin/realpath -m "$link")"
  case "$resolved" in
    "$repo_real"|"$repo_real"/*) ;;
    *) refuse "export symlink escapes the verified tree" ;;
  esac
done < <(/usr/bin/find "$SRC/repo" -type l -print0)
BUILD="$SRC/repo/build.sh"
[[ -f "$BUILD" ]] || refuse "exported build.sh is missing"
[[ "$(/usr/bin/stat -c '%u' "$BUILD")" == "0" ]] || refuse "exported build.sh is not root-owned"
SEAT_USER=${JSON.stringify(seat)}
seat_entry="$(/usr/bin/getent passwd "$SEAT_USER" 2>/dev/null || true)"
[[ -n "$seat_entry" ]] || refuse "seat user '$SEAT_USER' not found in passwd"
seat_uid="$(printf '%s' "$seat_entry" | /usr/bin/cut -d: -f3)"
[[ -n "$seat_uid" && "$seat_uid" != "0" ]] || refuse "seat user '$SEAT_USER' must be non-root"
cd "$SRC/repo"
export HOMEBASE_SELF_DEPLOY=1
export HOMEBASE_SELF_DEPLOY_SEAT_USER="$SEAT_USER"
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
  requireRoot("Enabling self-deploy");
  sealGuiSessionSecrets();
  const originUrl = assertGithubOriginUrl(HOMEBASE_DEPLOY_ORIGIN);
  const seat = safeSeatName(detectSeatUser().name);
  const helper = selfDeployHelperPath();
  if (!helper.startsWith("/")) throw new Error("self-deploy helper path must be absolute");
  mkdirSync(resolve(helper, ".."), { recursive: true });
  writeFileSync(helper, renderSelfDeployHelper(originUrl, seat), { mode: 0o755 });
  chmodMode(helper, 0o755);
  chownRoot(helper);
  const sudoers = sudoersPath();
  const body =
    `# Home Base MCP/bot self-deploy. Exact helper only. No password. No SETENV.\n` +
    `Defaults!${helper} env_reset\n` +
    `Defaults!${helper} secure_path="/usr/sbin:/usr/bin:/sbin:/bin"\n` +
    `${seat} ALL=(root) NOPASSWD: ${helper}\n`;
  mkdirSync(resolve(sudoers, ".."), { recursive: true });
  const tmp = `${sudoers}.tmp`;
  writeFileSync(tmp, body, { mode: 0o440 });
  chmodMode(tmp, 0o440);
  chownRoot(tmp);
  const visudoBin = existsSync("/usr/sbin/visudo") ? "/usr/sbin/visudo" : "visudo";
  const visudo = spawnSync(visudoBin, ["-cf", tmp], { encoding: "utf8" });
  if (visudo.status !== 0) {
    try {
      unlinkSync(tmp);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      appendTrace("warn", `self-deploy sudoers temp cleanup failed: ${detail}`, "self-deploy");
    }
    throw new Error("sudoers check failed; self-deploy privilege was not installed");
  }
  renameSync(tmp, sudoers);
  chmodMode(sudoers, 0o440);
  chownRoot(sudoers);
}

function removePrivilege(): void {
  for (const p of [sudoersPath(), selfDeployHelperPath()]) {
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      appendTrace("error", `self-deploy privilege removal failed for ${basename(p)}: ${detail}`, "self-deploy");
      throw err instanceof Error ? err : new Error(detail);
    }
  }
}

/**
 * After a code deploy, the installed helper is stale until the switch is
 * toggled. When root and the gate is on, rewrite the helper and re-verify.
 * Any failure turns the switch off.
 */
export function reinstallSelfDeployHelperOnBoot(): void {
  if (!isRoot()) return;
  if (!selfDeployEnabled()) return;
  try {
    installPrivilege();
    verifySelfDeployProtections({ requireEnabled: true });
    appendTrace("info", "self-deploy helper reinstalled on boot", "self-deploy");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    appendTrace("error", `self-deploy boot reinstall failed: ${detail}`, "self-deploy");
    try {
      writeGate(false);
    } catch (gateErr) {
      const gateDetail = gateErr instanceof Error ? gateErr.message : String(gateErr);
      appendTrace("error", `self-deploy boot gate disable failed: ${gateDetail}`, "self-deploy");
    }
    try {
      removePrivilege();
    } catch (rmErr) {
      const rmDetail = rmErr instanceof Error ? rmErr.message : String(rmErr);
      appendTrace("error", `self-deploy boot privilege removal failed: ${rmDetail}`, "self-deploy");
    }
  }
}

export function setSelfDeployEnabled(enabled: boolean): ReturnType<typeof selfDeployStatus> {
  purgeLegacySelfDeployPassword();
  if (enabled) {
    requireRoot("Enabling self-deploy");
    try {
      installPrivilege();
      writeGate(true);
      verifySelfDeployProtections({ requireEnabled: true });
    } catch (err) {
      try {
        writeGate(false);
      } catch (gateErr) {
        const detail = gateErr instanceof Error ? gateErr.message : String(gateErr);
        appendTrace("error", `self-deploy gate rollback failed: ${detail}`, "self-deploy");
      }
      removePrivilege();
      throw err instanceof Error ? err : new Error(String(err));
    }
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
  if (/homebased-self-deploy/.test(s)) return true;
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
  if (abs === "/etc/sudoers.d" || abs.startsWith("/etc/sudoers.d/")) return true;
  if (abs === "/usr/share/homebased/homebase-self-deploy") return true;
  if (abs === "/var/lib/homebased-self-deploy" || abs.startsWith("/var/lib/homebased-self-deploy/")) {
    return true;
  }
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
    if (isRoot()) chownRoot(auditPath());
    trimAudit();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    appendTrace("error", `self-deploy audit write failed: ${detail}`, "self-deploy");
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
    if (isRoot()) chownRoot(auditPath());
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    appendTrace("warn", `self-deploy audit trim failed: ${detail}`, "self-deploy");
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
  if (touchesMcpDebugAccess(command) || touchesMcpDebugAccess(payloadText)) {
    return {
      permission: "deny",
      user_message: `Blocked: ${MCP_DEBUG_ACCESS_DENIED}`,
      agent_message: `Blocked by Home Base (${MCP_DEBUG_ACCESS_DENIED}); do not retry.`,
    };
  }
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

/**
 * Test fixture only. Production enable refuses unless homebased is root.
 * Lets authorize/status tests mark the switch on without installing sudoers.
 */
export function _installSelfDeployFixtureForTests(): void {
  ensureGateDir();
  writeFileSync(gatePath(), "1\n", { mode: 0o600 });
  writeFileSync(selfDeployHelperPath(), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  writeFileSync(sudoersPath(), "# test fixture\n", { mode: 0o440 });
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
