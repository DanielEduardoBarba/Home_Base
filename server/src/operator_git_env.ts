/**
 * Run git/gh with the operator (seat) login environment.
 *
 * homebased often runs as root under systemd (HOME=/root). Dan's gh/git
 * credentials live under the seat user's HOME + keyring. When enabled
 * (default), we spawn via setpriv/runuser as the seat user with their
 * login PATH/HOME — argv arrays only, never a shell string.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { RUNTIME_DIR, ensureRuntimeDirs, loadProjects } from "./config";
import {
  detectSeatUser,
  loginEnvForUser,
  wrapArgvForUser,
  type SeatUser,
} from "./shell_env";
import { resolveProjectOwner } from "./project_owner";

const STATE_PATH = join(RUNTIME_DIR, "git_github.json");

export type OperatorGitSettings = {
  /** Run git/gh as the seat user with their login env (default true). */
  useOperatorLoginEnv: boolean;
  updatedAt?: number;
};

export type OperatorCmdResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  argv: string[];
};

const ALLOWED_BINS = new Set(["git", "gh"]);

function writeJsonAtomic(path: string, data: unknown): void {
  ensureRuntimeDirs();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, path);
}

export function loadOperatorGitSettings(): OperatorGitSettings {
  if (!existsSync(STATE_PATH)) {
    return { useOperatorLoginEnv: true };
  }
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf8")) as Partial<OperatorGitSettings>;
    return {
      useOperatorLoginEnv: raw.useOperatorLoginEnv !== false,
      updatedAt: Number(raw.updatedAt) || undefined,
    };
  } catch {
    return { useOperatorLoginEnv: true };
  }
}

export function saveOperatorGitSettings(
  patch: Partial<Pick<OperatorGitSettings, "useOperatorLoginEnv">>,
): OperatorGitSettings {
  const cur = loadOperatorGitSettings();
  const next: OperatorGitSettings = {
    useOperatorLoginEnv:
      typeof patch.useOperatorLoginEnv === "boolean"
        ? patch.useOperatorLoginEnv
        : cur.useOperatorLoginEnv !== false,
    updatedAt: Date.now(),
  };
  writeJsonAtomic(STATE_PATH, next);
  return next;
}

export function operatorLoginEnvEnabled(): boolean {
  // Test harness escape hatch: root-owned 0700 temp dirs are not readable after setpriv.
  if (process.env.HOMEBASE_OPERATOR_GIT_ENV === "0") return false;
  return loadOperatorGitSettings().useOperatorLoginEnv !== false;
}

/**
 * Refuse shell metacharacters in argv (defense in depth).
 * Destructive git flags stay in git.ts / github.ts allow-lists — this layer
 * only ensures we never open a shell-injection surface when spawning.
 */
export function assertSafeOperatorArgv(args: string[]): string | null {
  for (const a of args) {
    if (typeof a !== "string" || a.includes("\0")) return "invalid argument";
    if (/[;|&`$]/.test(a)) return "shell metacharacters are not allowed";
  }
  return null;
}

function resolveBin(name: string, pathEnv: string): string | null {
  if (!ALLOWED_BINS.has(name)) return null;
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  // Fall back to well-known absolute paths (still argv, never shell).
  for (const candidate of [`/usr/bin/${name}`, `/bin/${name}`, `/usr/local/bin/${name}`]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export type BuiltOperatorCmd = {
  file: string;
  args: string[];
  /** Full argv including setpriv wrapper when used (for diagnostics/tests). */
  argv: string[];
  env: NodeJS.ProcessEnv;
  seat: SeatUser;
  usedLoginEnv: boolean;
  wrappedForSeat: boolean;
};

/**
 * Build spawn argv + env for git/gh. Never joins into a shell string.
 * When `cwd` is set, drop privileges to that checkout's owner (HB-OWN-01).
 * Exported for unit tests.
 *
 * Home Base git keeps the user's commit.gpgsign setting. core.fsmonitor is
 * forced off so a host fsmonitor program cannot stall status, commit, or push.
 * Signing programs, core.sshCommand, and core.hooksPath come from the user's
 * global/system config (or git's defaults), never from a repo's local, include,
 * or worktree config — a worker can write those. When this command will sign,
 * gpg.program, gpg.ssh.program, and gpg.x509.program are wrapped so a signer
 * that does not finish is killed after 10s. Commit and push themselves are not.
 */
export function pinHomebaseGitEnv(env: NodeJS.ProcessEnv): void {
  const pins: Array<[string, string]> = [["core.fsmonitor", "false"]];
  let n = Number(env.GIT_CONFIG_COUNT || "0");
  if (!Number.isFinite(n) || n < 0) n = 0;
  for (const [key, value] of pins) {
    let slot = -1;
    for (let i = 0; i < n; i++) {
      if (env[`GIT_CONFIG_KEY_${i}`] === key) slot = i;
    }
    if (slot >= 0) {
      env[`GIT_CONFIG_VALUE_${slot}`] = value;
      continue;
    }
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n += 1;
  }
  env.GIT_CONFIG_COUNT = String(n);
}

export function buildOperatorCmd(
  cmd: string,
  args: string[],
  opts: { forceLoginEnv?: boolean; cwd?: string; extraEnv?: NodeJS.ProcessEnv } = {},
): BuiltOperatorCmd | { error: string } {
  if (!ALLOWED_BINS.has(cmd)) {
    return { error: `binary not allow-listed: ${cmd}` };
  }
  const bad = assertSafeOperatorArgv(args);
  if (bad) return { error: bad };

  const useLogin =
    typeof opts.forceLoginEnv === "boolean"
      ? opts.forceLoginEnv
      : operatorLoginEnvEnabled();
  const seat =
    opts.cwd && String(opts.cwd).trim()
      ? resolveProjectOwner(opts.cwd)
      : detectSeatUser();

  let env: NodeJS.ProcessEnv;
  if (useLogin) {
    const login = loginEnvForUser(seat);
    env = {
      ...login,
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
      GIT_OPTIONAL_LOCKS: "0",
      HOME: seat.home,
      USER: seat.name,
      LOGNAME: seat.name,
      SHELL: seat.shell || login.SHELL || "/bin/bash",
    };
  } else {
    env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
      GIT_OPTIONAL_LOCKS: "0",
    };
  }

  // Prefer additive GIT_CONFIG_* safe.directory (seat-owned trees under root).
  const existing = Number(env.GIT_CONFIG_COUNT || "0");
  let hasSafe = false;
  for (let i = 0; i < existing; i++) {
    if (env[`GIT_CONFIG_KEY_${i}`] === "safe.directory") {
      hasSafe = true;
      break;
    }
  }
  if (!hasSafe) {
    const n = Number.isFinite(existing) && existing > 0 ? existing : 0;
    env.GIT_CONFIG_COUNT = String(n + 1);
    env[`GIT_CONFIG_KEY_${n}`] = "safe.directory";
    env[`GIT_CONFIG_VALUE_${n}`] = "*";
  }
  if (cmd === "git") pinHomebaseGitEnv(env);
  if (opts.extraEnv) Object.assign(env, opts.extraEnv);
  if (cmd === "git") {
    // A worker-written GIT_GRAFT_FILE or .git/info/grafts must not rewrite history.
    env.GIT_GRAFT_FILE = emptyGraftFile();
    args = [...operatorGitPins(opts.cwd, args, env), ...args];
  }

  const bin = resolveBin(cmd, env.PATH || process.env.PATH || "") || cmd;
  let argv = [bin, ...args];
  let wrappedForSeat = false;
  if (useLogin) {
    const wrapped = wrapArgvForUser(seat, argv);
    if (wrapped.length !== argv.length || wrapped[0] !== argv[0]) {
      wrappedForSeat = true;
      argv = wrapped;
    }
  }

  return {
    file: argv[0]!,
    args: argv.slice(1),
    argv,
    env,
    seat,
    usedLoginEnv: useLogin,
    wrappedForSeat,
  };
}

export type OperatorCmdRunner = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; forceLoginEnv?: boolean; extraEnv?: NodeJS.ProcessEnv },
) => OperatorCmdResult;

const SIGNER_TIMEOUT_SEC = 10;

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Kill this signer after 10s. The real program is the user's, or gpg / ssh-keygen. */
function signerTimeoutWrapper(realProgram: string): string {
  const dir = join(tmpdir(), "homebase-signer-wrappers");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = createHash("sha256").update(realProgram).digest("hex").slice(0, 16);
  const path = join(dir, `sign-${id}.sh`);
  // Any status >= 124 is a timeout or a signal (124, 137, 143, …).
  // Do not pass --foreground: that leaves the signer's children (sleep) running.
  const body = `#!/bin/sh
timeout -k 1s ${SIGNER_TIMEOUT_SEC}s ${shQuote(realProgram)} "$@"
code=$?
if [ "$code" -ge 124 ]; then
  echo "commit signing timed out" >&2
  exit 1
fi
exit "$code"
`;
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function emptyGraftFile(): string {
  const path = join(tmpdir(), "homebase-empty-grafts");
  if (!existsSync(path)) writeFileSync(path, "");
  return path;
}

function gitConfigGet(cwd: string | undefined, key: string, env: NodeJS.ProcessEnv): string {
  const args = ["-c", "core.fsmonitor=", "config", "--includes", "--get", key];
  if (cwd) args.unshift("-C", cwd);
  const r = spawnSync("git", args, { encoding: "utf8", timeout: 3_000, env });
  return String(r.stdout || "").trim();
}

function gitBool(cwd: string | undefined, key: string, env: NodeJS.ProcessEnv): boolean {
  const args = ["-c", "core.fsmonitor=", "config", "--includes", "--bool", "--get", key];
  if (cwd) args.unshift("-C", cwd);
  const r = spawnSync("git", args, { encoding: "utf8", timeout: 3_000, env });
  return String(r.stdout || "").trim() === "true";
}

function gitPrimarySubcommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") break;
    if (a === "-c" || a === "-C" || a === "--git-dir" || a === "--work-tree" || a === "--namespace" || a === "--config-env") {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a;
  }
  return "";
}

function argvConfigValue(args: string[], key: string): string | undefined {
  const prefix = `${key.toLowerCase()}=`;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "-c") {
      const next = (args[i + 1] ?? "").toLowerCase();
      if (next.startsWith(prefix)) return args[i + 1]!.slice(prefix.length);
    } else if (a.toLowerCase().startsWith(`-c${prefix}`)) {
      return a.slice(2 + prefix.length);
    }
  }
  return undefined;
}

/** Commit -S / --gpg-sign, tag -s / -u, and push --signed. `commit -s` is signoff, not gpg. */
function argvRequestsSigning(args: string[]): boolean {
  const sub = gitPrimarySubcommand(args);
  let seen = false;
  for (const a of args) {
    if (!seen) {
      if (a === sub) seen = true;
      continue;
    }
    if (a === "--") break;
    if (sub === "tag") {
      if (a === "-s" || a === "-u" || a === "--sign" || a === "--local-user" || a.startsWith("--local-user=")) return true;
      if (/^-[^-]*[su]/.test(a)) return true;
    } else if (sub === "push") {
      if (a === "--signed" || a === "--signed=true" || a === "--signed=yes" || a === "--signed=if-asked") return true;
    } else if (a === "-S" || a.startsWith("-S") || a === "--gpg-sign" || a.startsWith("--gpg-sign=")) {
      return true;
    }
  }
  return false;
}

const SIGNING_SUBCOMMANDS = new Set([
  "commit", "merge", "rebase", "cherry-pick", "revert", "am", "pull", "tag", "push",
]);

function commandWillSign(cwd: string | undefined, args: string[], env: NodeJS.ProcessEnv): boolean {
  if (argvRequestsSigning(args)) return true;
  const sub = gitPrimarySubcommand(args);
  if (!SIGNING_SUBCOMMANDS.has(sub)) return false;
  const fromArgv = argvConfigValue(args, "commit.gpgsign");
  if (sub !== "tag" && sub !== "push") {
    if (fromArgv !== undefined) return fromArgv.toLowerCase() === "true";
    if (gitBool(cwd, "commit.gpgsign", env)) return true;
  }
  if (sub === "tag") {
    const tagArg = argvConfigValue(args, "tag.gpgsign");
    if (tagArg !== undefined) return tagArg.toLowerCase() === "true";
    if (gitBool(cwd, "tag.gpgSign", env)) return true;
  }
  if (sub === "push") {
    const pushArg = argvConfigValue(args, "push.gpgsign");
    const push = (pushArg ?? gitConfigGet(cwd, "push.gpgSign", env)).toLowerCase();
    if (push === "true" || push === "yes" || push === "if-asked") return true;
  }
  return false;
}

const LOCAL_DRIVER_KEY =
  /^(?:filter\.[^.]+\.(?:clean|smudge|process|required)|diff\.[^.]+\.(?:command|textconv)|diff\.external)$/i;

/** Commands that live in the repo's git dir, a submodule module, or config.worktree. */
const REPO_COMMAND_KEY = /^(?:alias\..+|merge\.[^.]+\.driver)$/i;

function parseOriginLines(blob: string): Array<{ origin: string; key: string; value: string }> {
  const out: Array<{ origin: string; key: string; value: string }> = [];
  for (const line of blob.split("\n")) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    const origin = tab >= 0 ? line.slice(0, tab) : "";
    const body = tab >= 0 ? line.slice(tab + 1) : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    out.push({ origin, key: body.slice(0, eq).trim(), value: body.slice(eq + 1) });
  }
  return out;
}

function repoGitOrigin(origin: string): boolean {
  const path = origin.replace(/^file:/, "");
  return path.includes("/.git/") || path.startsWith(".git/");
}

function gitProbe(args: string[], env: NodeJS.ProcessEnv): string {
  const r = spawnSync("git", args, { encoding: "utf8", timeout: 3_000, env });
  return r.status === 0 ? String(r.stdout || "") : "";
}

function parseConfigLines(blob: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  for (const line of blob.split("\n")) {
    const body = line.includes("\t") ? line.slice(line.indexOf("\t") + 1) : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    out.push({ key: body.slice(0, eq).trim(), value: body.slice(eq + 1) });
  }
  return out;
}

let trustedCache: { id: string; map: Map<string, string> } | null = null;

/** Global then system. Repo-local, include, and worktree values are not trusted. */
function trustedConfigMap(env: NodeJS.ProcessEnv): Map<string, string> {
  const id = [env.HOME, env.GIT_CONFIG_GLOBAL, env.GIT_CONFIG_NOSYSTEM, env.GIT_CONFIG_SYSTEM].join("\0");
  if (trustedCache?.id === id) return trustedCache.map;
  const probe: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(probe)) {
    if (key === "GIT_CONFIG_COUNT" || key === "GIT_CONFIG_PARAMETERS" || key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) {
      delete probe[key];
    }
  }
  const map = new Map<string, string>();
  for (const scope of ["--system", "--global"]) {
    const blob = gitProbe(["-c", "core.fsmonitor=", "config", scope, "--show-origin", "--list", "--includes"], probe);
    for (const row of parseConfigLines(blob)) map.set(row.key.toLowerCase(), row.value);
  }
  trustedCache = { id, map };
  return map;
}

function repoCommonDir(cwd: string, env: NodeJS.ProcessEnv): string {
  return gitProbe(
    ["-C", cwd, "-c", "core.fsmonitor=", "rev-parse", "--path-format=absolute", "--git-common-dir"],
    env,
  ).trim();
}

function localDriverPins(cwd: string, env: NodeJS.ProcessEnv, trusted: Map<string, string>): string[] {
  const guard = ["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "core.sshCommand=ssh", "-c", "diff.external="];
  const blobs = [
    gitProbe(["-C", cwd, ...guard, "config", "--show-origin", "--list", "--includes"], env),
    gitProbe(["-C", cwd, ...guard, "config", "--worktree", "--show-origin", "--list"], env),
  ];
  const seen = new Set<string>();
  const pins: string[] = [];
  for (const blob of blobs) {
    for (const row of parseOriginLines(blob)) {
      const localDriver = LOCAL_DRIVER_KEY.test(row.key);
      const repoCommand = repoGitOrigin(row.origin) && REPO_COMMAND_KEY.test(row.key);
      if (!localDriver && !repoCommand) continue;
      if (/\.required$/i.test(row.key) && !repoGitOrigin(row.origin)) continue;
      const id = row.key.toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      if (repoCommand) {
        pins.push("-c", `${row.key}=`);
        continue;
      }
      if (/\.required$/i.test(row.key)) {
        pins.push("-c", `${row.key}=false`);
        continue;
      }
      const trustedValue = trusted.get(id);
      pins.push("-c", trustedValue !== undefined ? `${row.key}=${trustedValue}` : `${row.key}=`);
    }
  }
  return pins;
}

/**
 * -c pins for one git command. Signing programs, sshCommand, and hooksPath are
 * the user's global/system values or git's defaults. Filter and textconv
 * drivers that the repo (including includes and config.worktree) defines are
 * blanked, unless the same key is set in global/system config.
 */
function operatorGitPins(cwd: string | undefined, args: string[], env: NodeJS.ProcessEnv): string[] {
  const trusted = trustedConfigMap(env);
  const pick = (key: string, fallback: string) => trusted.get(key.toLowerCase()) || fallback;
  let gpg = pick("gpg.program", "gpg");
  let openpgp = pick("gpg.openpgp.program", gpg);
  let sshProg = pick("gpg.ssh.program", "ssh-keygen");
  let x509 = pick("gpg.x509.program", "gpgsm");
  if (commandWillSign(cwd, args, env)) {
    gpg = signerTimeoutWrapper(gpg);
    openpgp = signerTimeoutWrapper(openpgp);
    sshProg = signerTimeoutWrapper(sshProg);
    x509 = signerTimeoutWrapper(x509);
  }
  const common = cwd ? repoCommonDir(cwd, env) : "";
  const hooks = trusted.get("core.hookspath") || (common ? join(common, "hooks") : "");
  const sshCmd = trusted.get("core.sshcommand") || "ssh";
  const format = trusted.get("gpg.format") || "openpgp";
  const pins = [
    "-c", "core.fsmonitor=false",
    "-c", "core.sparseCheckout=false",
    "-c", "advice.graftFileDeprecated=false",
    "-c", `gpg.format=${format}`,
    "-c", `gpg.program=${gpg}`,
    "-c", `gpg.openpgp.program=${openpgp}`,
    "-c", `gpg.ssh.program=${sshProg}`,
    "-c", `gpg.x509.program=${x509}`,
    "-c", `core.sshCommand=${sshCmd}`,
  ];
  if (hooks) pins.push("-c", `core.hooksPath=${hooks}`);
  if (common) pins.push(...localDriverPins(cwd!, env, trusted));
  return pins;
}

const SIGNATURE_MARK = /-----BEGIN (?:PGP SIGNATURE|PGP MESSAGE|SIGNED MESSAGE|SSH SIGNATURE)-----/;

function gitPlain(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number | null; stdout: string } {
  const r = spawnSync("git", ["-C", cwd, "-c", "core.fsmonitor=false", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 2 * 1024 * 1024,
    env,
  });
  return { status: r.status, stdout: String(r.stdout || "") };
}

function snapshotRefs(cwd: string, env: NodeJS.ProcessEnv): Map<string, string> {
  const out = new Map<string, string>();
  const listed = gitPlain(cwd, ["for-each-ref", "--format=%(objectname) %(refname)"], env);
  if (listed.status !== 0) return out;
  for (const line of listed.stdout.split("\n")) {
    const sp = line.indexOf(" ");
    if (sp <= 0) continue;
    out.set(line.slice(sp + 1).trim(), line.slice(0, sp).trim());
  }
  return out;
}

/** true = signature present, false = object has none, null = could not read. */
function objectHasSignature(cwd: string, oid: string, env: NodeJS.ProcessEnv): boolean | null {
  const kind = gitPlain(cwd, ["cat-file", "-t", oid], env);
  if (kind.status !== 0) return null;
  const body = gitPlain(cwd, ["cat-file", "-p", oid], env);
  if (body.status !== 0) return null;
  const type = kind.stdout.trim();
  const text = body.stdout;
  if (type === "commit") return /(^|\n)gpgsig /.test(text);
  if (type === "tag") return SIGNATURE_MARK.test(text);
  return true;
}

/**
 * Local branch and tag refs only. refs/remotes/* are not touched, and this
 * never runs push, push --delete, or update-ref on a remote URL.
 * A pre-existing local ref is moved back to its old object. A ref this
 * command created is deleted. Upstream config (branch.*.remote / merge) is
 * not a ref and is left alone.
 */
function isLocalHeadOrTag(ref: string): boolean {
  return ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/");
}

/**
 * git 2.43 `sign_buffer_ssh` returns the signer's positive exit code.
 * `build_tag_object` only aborts when `do_sign() < 0`, so an ssh tag
 * failure still writes an unsigned annotated tag and git exits 0.
 * openpgp/x509 return -1, which is why a hanging openpgp `-m` test
 * saw no tag. Drop any local ref this command created without a signature,
 * and put a pre-existing local ref back.
 */
function rollbackUnsignedObjects(
  cwd: string,
  before: Map<string, string>,
  env: NodeJS.ProcessEnv,
): boolean {
  const after = snapshotRefs(cwd, env);
  let removed = false;
  for (const [ref, oid] of after) {
    if (!isLocalHeadOrTag(ref)) continue;
    if (before.get(ref) === oid) continue;
    const signed = objectHasSignature(cwd, oid, env);
    if (signed !== false) continue;
    const prev = before.get(ref);
    if (prev) {
      gitPlain(cwd, ["update-ref", ref, prev], env);
    } else {
      gitPlain(cwd, ["update-ref", "-d", ref], env);
    }
    removed = true;
  }
  return removed;
}

function defaultOperatorRunner(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; forceLoginEnv?: boolean; extraEnv?: NodeJS.ProcessEnv } = {},
): OperatorCmdResult {
  const built = buildOperatorCmd(cmd, args, {
    forceLoginEnv: opts.forceLoginEnv,
    cwd: opts.cwd,
    extraEnv: opts.extraEnv,
  });
  if ("error" in built) {
    return { code: 1, stdout: "", stderr: built.error, argv: [cmd, ...args] };
  }
  const willSign = cmd === "git" && !!opts.cwd && commandWillSign(opts.cwd, args, built.env);
  const before = willSign && opts.cwd ? snapshotRefs(opts.cwd, built.env) : null;
  const r = spawnSync(built.file, built.args, {
    cwd: opts.cwd,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 180_000,
    maxBuffer: 8 * 1024 * 1024,
    env: built.env,
  });
  let stderr = (r.stderr || "").toString();
  if (!stderr && r.error) stderr = String(r.error.message);
  let stdout = (r.stdout || "").toString();
  let code = r.status;
  if (willSign && opts.cwd && before) {
    const removed = rollbackUnsignedObjects(opts.cwd, before, built.env);
    const timedOut = `${stderr}\n${stdout}`.includes("commit signing timed out");
    if (removed || (timedOut && code === 0)) {
      if (code === 0 || code === null) code = 1;
      if (gitPrimarySubcommand(args) === "tag" && !stderr.includes("tag signing failed")) {
        stderr += `${stderr.endsWith("\n") || !stderr ? "" : "\n"}tag signing failed\n`;
      } else if (!timedOut && !stderr.includes("commit signing timed out")) {
        stderr += `${stderr.endsWith("\n") || !stderr ? "" : "\n"}commit signing timed out\n`;
      }
    }
    // git tag -f prints "Updated tag" after a positive ssh signer status even
    // when the new object has no signature. Once we put the old tag back, that
    // line is not true.
    if (gitPrimarySubcommand(args) === "tag" && (removed || code !== 0)) {
      stdout = stdout
        .split("\n")
        .filter((line) => !/^Updated tag ['"]/.test(line.trim()))
        .join("\n");
    }
  }
  return {
    code,
    stdout,
    stderr,
    argv: built.argv,
  };
}

let runner: OperatorCmdRunner = defaultOperatorRunner;

/** Test-only: stub git/gh runner. Pass null to restore. */
export function _setOperatorCmdRunnerForTests(next: OperatorCmdRunner | null): void {
  runner = next || defaultOperatorRunner;
}

export function runOperatorCmd(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; forceLoginEnv?: boolean; extraEnv?: NodeJS.ProcessEnv } = {},
): OperatorCmdResult {
  return runner(cmd, args, opts);
}

function toolProbe(bin: "git" | "gh"): {
  found: boolean;
  path: string | null;
  version: string | null;
} {
  const built = buildOperatorCmd(bin, ["--version"]);
  if ("error" in built) {
    return { found: false, path: null, version: null };
  }
  const r = spawnSync(built.file, built.args, {
    encoding: "utf8",
    timeout: 8_000,
    env: built.env,
  });
  const text = `${r.stdout || ""}${r.stderr || ""}`.trim();
  const version = text.split("\n")[0]?.trim() || null;
  // Prefer the real binary path (last argv after setpriv --).
  const dashDash = built.argv.indexOf("--");
  const path =
    dashDash >= 0 && built.argv[dashDash + 1]
      ? built.argv[dashDash + 1]!
      : built.argv[0] || null;
  return {
    found: r.status === 0 && Boolean(version),
    path: path && path !== "setpriv" && path !== "runuser" ? path : resolveBin(bin, built.env.PATH || "") ,
    version: r.status === 0 ? version : null,
  };
}

export type DistroInstallPlan = {
  id: string;
  packages: string[];
  /** Fixed argv for guided install (never a shell string). */
  argv: string[];
  hint: string;
  needsConfirm: true;
};

export function detectInstallPlan(missing: Array<"git" | "gh">): DistroInstallPlan | null {
  if (!missing.length) return null;
  let id = "linux";
  try {
    const os = readFileSync("/etc/os-release", "utf8");
    if (/ubuntu|debian|pop|linuxmint/i.test(os)) id = "debian";
    else if (/fedora|rhel|centos|rocky|alma/i.test(os)) id = "fedora";
    else if (/arch|manjaro/i.test(os)) id = "arch";
  } catch {
    /* keep linux */
  }
  const pkgs = [...missing];
  if (id === "debian") {
    return {
      id,
      packages: pkgs,
      argv: ["sudo", "apt-get", "install", "-y", ...pkgs],
      hint: `Install with: sudo apt-get install -y ${pkgs.join(" ")} (confirm in Shell; never silent sudo).`,
      needsConfirm: true,
    };
  }
  if (id === "fedora") {
    return {
      id,
      packages: pkgs,
      argv: ["sudo", "dnf", "install", "-y", ...pkgs],
      hint: `Install with: sudo dnf install -y ${pkgs.join(" ")} (confirm in Shell).`,
      needsConfirm: true,
    };
  }
  if (id === "arch") {
    return {
      id,
      packages: pkgs,
      argv: ["sudo", "pacman", "-S", "--noconfirm", ...pkgs],
      hint: `Install with: sudo pacman -S ${pkgs.join(" ")} (confirm in Shell).`,
      needsConfirm: true,
    };
  }
  return {
    id,
    packages: pkgs,
    argv: ["sudo", "apt-get", "install", "-y", ...pkgs],
    hint: `Install git/gh for your distro, then re-test. Suggested: sudo apt-get install -y ${pkgs.join(" ")}`,
    needsConfirm: true,
  };
}

export type GitEnvCheck = {
  useOperatorLoginEnv: boolean;
  seat: { name: string; uid: number; home: string; shell: string };
  service: { user: string | null; home: string | null; uid: number | null };
  env: {
    HOME: string | null;
    PATH: string | null;
    USER: string | null;
    LOGNAME: string | null;
    SHELL: string | null;
    XDG_CONFIG_HOME: string | null;
    GH_CONFIG_DIR: string | null;
    wrappedForSeat: boolean;
  };
  git: { found: boolean; path: string | null; version: string | null };
  gh: { found: boolean; path: string | null; version: string | null };
  install: DistroInstallPlan | null;
  hint: string | null;
};

export function gitEnvCheck(): GitEnvCheck {
  const settings = loadOperatorGitSettings();
  const seat = detectSeatUser();
  const built = buildOperatorCmd("git", ["--version"]);
  const envSnap =
    "error" in built
      ? {
          HOME: process.env.HOME || null,
          PATH: process.env.PATH || null,
          USER: process.env.USER || null,
          LOGNAME: process.env.LOGNAME || null,
          SHELL: process.env.SHELL || null,
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || null,
          GH_CONFIG_DIR: process.env.GH_CONFIG_DIR || null,
          wrappedForSeat: false,
        }
      : {
          HOME: built.env.HOME || null,
          PATH: built.env.PATH || null,
          USER: built.env.USER || null,
          LOGNAME: built.env.LOGNAME || null,
          SHELL: built.env.SHELL || null,
          XDG_CONFIG_HOME: built.env.XDG_CONFIG_HOME || null,
          GH_CONFIG_DIR: built.env.GH_CONFIG_DIR || null,
          wrappedForSeat: built.wrappedForSeat,
        };

  const git = toolProbe("git");
  const gh = toolProbe("gh");
  const missing: Array<"git" | "gh"> = [];
  if (!git.found) missing.push("git");
  if (!gh.found) missing.push("gh");
  const install = detectInstallPlan(missing);

  const loginOn =
    process.env.HOMEBASE_OPERATOR_GIT_ENV === "0"
      ? false
      : settings.useOperatorLoginEnv !== false;

  let hint: string | null = null;
  if (missing.length) {
    hint = install?.hint || `Missing: ${missing.join(", ")}`;
  } else if (!loginOn) {
    hint =
      "Operator login env is off — git/gh may run as the service user (often root) without your gh keyring.";
  } else if (
    typeof process.getuid === "function" &&
    process.getuid() === 0 &&
    seat.uid > 0 &&
    !envSnap.wrappedForSeat
  ) {
    hint =
      "Could not wrap with setpriv/runuser — install setpriv so git/gh run as your seat user.";
  }

  return {
    useOperatorLoginEnv: loginOn,
    seat: {
      name: seat.name,
      uid: seat.uid,
      home: seat.home,
      shell: seat.shell,
    },
    service: {
      user: process.env.USER || null,
      home: process.env.HOME || null,
      uid: typeof process.getuid === "function" ? process.getuid() : null,
    },
    env: envSnap,
    git,
    gh,
    install,
    hint,
  };
}

export type ConnectionTestResult = {
  ok: boolean;
  gh: {
    ok: boolean;
    loggedIn: boolean;
    user: string | null;
    detail: string;
  };
  lsRemote: {
    ok: boolean;
    projectId: string | null;
    origin: string | null;
    detail: string;
  };
  env: GitEnvCheck;
  hint: string | null;
};

export function testGitGithubConnection(opts: {
  projectId?: string;
} = {}): ConnectionTestResult {
  const env = gitEnvCheck();
  const auth = runOperatorCmd("gh", ["auth", "status"], { timeoutMs: 15_000 });
  const text = `${auth.stdout}\n${auth.stderr}`;
  const userMatch =
    text.match(/Logged in to github\.com account (\S+)/i) ||
    text.match(/account (\S+)/i);
  const user = userMatch?.[1]?.replace(/[()]/g, "") || null;
  const loggedIn =
    auth.code === 0 &&
    /Logged in to github\.com/i.test(text) &&
    !/token .* is invalid/i.test(text) &&
    !/Failed to log in/i.test(text);

  let projectId = String(opts.projectId || "").trim() || null;
  const projects = loadProjects();
  if (!projectId) {
    projectId = projects.has("homebase")
      ? "homebase"
      : [...projects.keys()][0] || null;
  }
  const project = projectId ? projects.get(projectId) : undefined;
  let origin: string | null = null;
  let lsOk = false;
  let lsDetail = "No project selected";
  if (project) {
    const originR = runOperatorCmd("git", ["remote", "get-url", "origin"], {
      cwd: project.path,
      timeoutMs: 10_000,
    });
    origin = originR.code === 0 ? originR.stdout.trim() || null : null;
    if (origin) {
      // Strip embedded credentials from display / response.
      const safeOrigin = origin.replace(/^(https?:\/\/)[^/@]+@/i, "$1");
      const ls = runOperatorCmd("git", ["ls-remote", "--heads", "origin"], {
        cwd: project.path,
        timeoutMs: 60_000,
      });
      lsOk = ls.code === 0;
      lsDetail = lsOk
        ? `ls-remote ok (${safeOrigin})`
        : (ls.stderr || ls.stdout || "git ls-remote failed").slice(0, 300);
      origin = safeOrigin;
    } else {
      lsDetail = "No origin remote on this project";
    }
  }

  const ghOk = loggedIn;
  const ok = ghOk && (lsOk || !project);
  let hint: string | null = null;
  if (!env.git.found || !env.gh.found) {
    hint = env.hint || env.install?.hint || "Install git and gh first";
  } else if (!loggedIn) {
    hint =
      "Sign in to GitHub in Settings → Git & GitHub (opens Shell: gh auth login -h github.com)";
  } else if (project && !lsOk) {
    hint =
      "gh is signed in but git ls-remote failed — run “Use gh for git pushes” (gh auth setup-git), then re-test.";
  }

  return {
    ok,
    gh: {
      ok: ghOk,
      loggedIn,
      user,
      detail: loggedIn
        ? `Signed in as ${user}`
        : (auth.stderr || auth.stdout || "gh not signed in").slice(0, 240),
    },
    lsRemote: {
      ok: lsOk,
      projectId,
      origin,
      detail: lsDetail,
    },
    env,
    hint,
  };
}

export function runGhAuthSetupGit(): {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
} {
  const r = runOperatorCmd("gh", ["auth", "setup-git"], { timeoutMs: 30_000 });
  return {
    ok: r.code === 0,
    stdout: r.stdout,
    stderr: r.stderr,
    error: r.code === 0 ? undefined : (r.stderr || r.stdout || "gh auth setup-git failed").slice(0, 400),
  };
}

/** Fixed argv for interactive gh sign-in (human finishes in web terminal). */
export const GH_AUTH_LOGIN_ARGV = ["gh", "auth", "login", "-h", "github.com"] as const;

function pickProjectForShell(projectId?: string): { id: string; path: string } | null {
  const projects = loadProjects();
  const want = String(projectId || "").trim();
  if (want && projects.has(want)) {
    const p = projects.get(want)!;
    return { id: p.id, path: p.path };
  }
  if (projects.has("homebase")) {
    const p = projects.get("homebase")!;
    return { id: p.id, path: p.path };
  }
  const first = [...projects.values()][0];
  return first ? { id: first.id, path: first.path } : null;
}

export async function openGuidedGitShell(opts: {
  kind: "signin" | "install";
  projectId?: string;
  confirmInstall?: boolean;
}): Promise<{
  ok: boolean;
  error?: string;
  sessionId?: string;
  projectId?: string;
  argv?: string[];
  hint?: string;
}> {
  const { spawnShell } = await import("./pty");
  const project = pickProjectForShell(opts.projectId);
  if (!project) {
    return { ok: false, error: "No project available to host a Shell session" };
  }

  let argv: string[];
  let title: string;
  if (opts.kind === "signin") {
    argv = [...GH_AUTH_LOGIN_ARGV];
    title = "gh auth login";
  } else {
    const env = gitEnvCheck();
    const plan = env.install;
    if (!plan) {
      return {
        ok: false,
        error: "git and gh are already installed",
        hint: "Nothing to install",
      };
    }
    if (!opts.confirmInstall) {
      return {
        ok: false,
        error: "Install requires confirmInstall: true (never silent sudo)",
        argv: plan.argv,
        hint: plan.hint,
      };
    }
    argv = [...plan.argv];
    title = `install ${plan.packages.join(" ")}`;
  }

  // spawnShell wraps with seat setpriv + login env; argv stays an array.
  const info = spawnShell({
    projectId: project.id,
    cwd: project.path,
    kind: "shell",
    title,
    command: argv,
  });
  return {
    ok: true,
    sessionId: info.id,
    projectId: project.id,
    argv,
    hint:
      opts.kind === "signin"
        ? "Finish sign-in in the Shell tab. Home Base never stores the token."
        : "Confirm the sudo prompt in Shell if asked. Home Base does not run silent sudo.",
  };
}
