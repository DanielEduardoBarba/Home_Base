/**
 * 1.27 (B1) — Home Base's approval hook for bot runs.
 *
 * @cursor/sdk 1.5.5 has no programmatic `hooks` option. Hooks only load from
 * hooks.json files, and only for the layers named in `settingSources`
 * (project | user | mdm). Without any of them the SDK does not even create
 * its hooks adapter, so scripts/hb-hook-approve never ran for a bot run.
 *
 * The narrowest layer is "project": `<cwd>/.cursor/hooks.json`. Home Base
 * writes that file itself before every bot run, with only its own hook, and
 * passes `settingSources: ["project"]`. The user layer is never enabled (it
 * would load Dan's own hooks and MCP config). The only other thing "project"
 * loads for a Home Base bot workspace is `.cursor/mcp.json` / `.mcp.json`,
 * so those are moved aside before each run (a project MCP server would
 * bypass the connector gate).
 *
 * Residual: the bot's workspace is writable by the bot, so a bot could edit
 * hooks.json mid-run. The file is rewritten before every run, and editing it
 * is itself a shell action that goes through the shell hook.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { mintRunHookSecret } from "./internal_secrets";
import { ancestorGitProblems, lookupSdkProjectRoot, sdkRootDriftProblems } from "./bot_hook_gitroot";
import { gitResolutionProblems } from "./trusted_git";

export type BotHookConfig = {
  /** Absolute path of hb-hook-approve. */
  command: string;
  /** Loopback URL of /api/internal/hook-approve. */
  url: string;
  /** Per-run hook secret (never the admin/gate key; never written into the workspace). */
  secret: string;
  /** Absolute path of the 0600 secret file, always outside the bot workspace. */
  secretFile?: string;
  botId?: string;
  /**
   * Option (c), only when HB_BOT_HOOK_MODE=gitroot: the parent already wrote
   * hooks.json at the SDK project root (bot_hook_gitroot.ts) and holds a lease;
   * the builder must not write in the cwd and inspects the root instead.
   */
  mode?: "gitroot";
};

/**
 * preToolUse (1.27 Lows): file-tool writes into .cursor/ or .claude/ are denied
 * (those folders hold the hook, MCP and rules config the SDK loads).
 */
export const BOT_HOOK_EVENTS = ["beforeShellExecution", "beforeMCPExecution", "preToolUse"] as const;

/** `.claude` files the SDK project layer reads hooks from (index.js:2752). */
export const CLAUDE_SETTINGS_FILES = [".claude/settings.json", ".claude/settings.local.json"] as const;
export const BOT_HOOK_TIMEOUT_SECS = 600;

/** Where hb-hook-approve is installed (build.sh) or lives in a checkout. */
export function resolveHookScript(): string | null {
  const here = typeof import.meta.dir === "string" ? import.meta.dir : "";
  const candidates = [
    (process.env.HOMEBASE_HOOK_COMMAND || "").trim(),
    "/usr/share/homebased/hb-hook-approve",
    here ? resolve(here, "../../scripts/hb-hook-approve") : "",
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The hooks.json document (exported for tests). */
export function buildBotHooksJson(cfg: Pick<BotHookConfig, "command" | "url" | "botId">, secretFile: string): Record<string, unknown> {
  const env = [
    `HOMEBASE_HOOK_URL=${shq(cfg.url)}`,
    `HOMEBASE_HOOK_SECRET_FILE=${shq(secretFile)}`,
    ...(cfg.botId ? [`HOMEBASE_HOOK_BOT=${shq(cfg.botId)}`] : []),
  ].join(" ");
  const command = `env ${env} ${shq(cfg.command)}`;
  const hooks: Record<string, unknown[]> = {};
  for (const ev of BOT_HOOK_EVENTS) {
    hooks[ev] = [{ command, timeout: BOT_HOOK_TIMEOUT_SECS, failClosed: true }];
  }
  return { version: 1, hooks };
}

/**
 * Default mode (flag off): the workspace must be exactly what the SDK will treat
 * as its project root, and nothing on the way may be a symlink. Returns the
 * reasons a run must be refused (empty = fine). Never writes anything.
 *  - the SDK reads hooks at `git rev-parse --show-toplevel` from the cwd (else the
 *    cwd). If that is not the workspace itself (a `git init` in a parent, a repo
 *    planted above), the hook we write in the workspace would not load.
 *  - a symlink in the workspace path (or on .cursor / hooks.json / mcp.json) would
 *    let a write land somewhere else, or make the SDK refuse the config.
 */
export function workspaceIsolationProblems(cwd: string): string[] {
  const problems: string[] = [];
  const abs = resolve(cwd);
  // every component of the absolute path, then the files we write or move
  const parts = abs.split(sep).filter(Boolean);
  let cur: string = sep;
  const chain: string[] = [];
  for (const part of parts) {
    cur = join(cur, part);
    chain.push(cur);
  }
  for (const extra of [join(abs, ".cursor"), join(abs, ".cursor", "hooks.json"), join(abs, ".cursor", "mcp.json"), join(abs, ".mcp.json")]) chain.push(extra);
  for (const p of chain) {
    try {
      if (lstatSync(p).isSymbolicLink()) {
        problems.push(`a symlink is in the workspace path: ${p}`);
        break;
      }
    } catch {
      /* missing: fine */
    }
  }
  let real = abs;
  try {
    real = realpathSync(abs);
  } catch {
    /* missing workspace: nothing to compare */
  }
  // H9-PATH: the `git` the SDK will run (this process's PATH: the worker's own when we run
  // inside the worker right before Agent.create/resume) must be the trusted one. Checked
  // first, and nothing found on PATH is ever executed.
  const gitProblems = gitResolutionProblems(process.env);
  problems.push(...gitProblems);
  const looked = lookupSdkProjectRoot(real);
  if (looked.kind === "error") {
    problems.push(looked.reason);
  } else if (looked.kind === "repository" && resolve(looked.root) !== resolve(real)) {
    problems.push(`the git repository root the SDK would use is ${looked.root}, not the bot workspace ${real}; the hook would not load (a repo was created or planted above the workspace)`);
  }
  // Independent of git: a .git in any ancestor (dir, file, or symlink) is a refusal.
  // The workspace's own .git is allowed (root == workspace).
  problems.push(...ancestorGitProblems(cwd));
  // Second lookup with the SDK's exact env merge (as the worker will see it after
  // our stripping). Refuse if that root is not this workspace.
  if (gitProblems.length === 0) problems.push(...sdkRootDriftProblems(real));
  return problems;
}

/**
 * M14: never overwrite an existing `*.homebase-disabled`. First unused path of
 * `<p>.homebase-disabled`, then `<p>.homebase-disabled.2`, `.3`, …
 */
export function uniqueDisabledPath(p: string): string {
  const taken = (f: string): boolean => {
    try {
      lstatSync(f);
      return true;
    } catch {
      return false;
    }
  };
  const base = `${p}.homebase-disabled`;
  if (!taken(base)) return base;
  for (let i = 2; i < 10_000; i++) {
    const cand = `${p}.homebase-disabled.${i}`;
    if (!taken(cand)) return cand;
  }
  throw new BotHookError(`cannot move ${p} aside without overwriting an existing .homebase-disabled file`);
}

/** Write `<cwd>/.cursor/hooks.json` and move project MCP config aside. The per-run secret lives outside the workspace. */
export function installBotHooks(cwd: string, cfg: BotHookConfig): { hooksPath: string; movedAside: string[] } {
  // Default mode never writes anywhere the SDK will not read, nor through a symlink.
  const iso = workspaceIsolationProblems(cwd);
  if (iso.length) throw new BotHookError(iso.join("; "));
  const dir = join(cwd, ".cursor");
  mkdirSync(dir, { recursive: true });
  const abs = resolve(cwd);
  let secretFile = cfg.secretFile ? resolve(cfg.secretFile) : "";
  let secret = cfg.secret;
  if (!secretFile) {
    const minted = mintRunHookSecret({ cwd: abs, botId: cfg.botId });
    secretFile = minted.file;
    secret = minted.secret;
  }
  if (secretFile === abs || secretFile.startsWith(`${abs}/`)) {
    throw new BotHookError("the hook secret must not be stored inside the bot workspace");
  }
  // Never leave the old global secret in the workspace (H7).
  try {
    unlinkSync(join(dir, ".hb-hook-secret"));
  } catch {
    /* none */
  }
  const hooksPath = join(dir, "hooks.json");
  writeFileSync(hooksPath, JSON.stringify(buildBotHooksJson(cfg, secretFile), null, 2), { mode: 0o644 });
  const movedAside: string[] = [];
  for (const p of [join(dir, "mcp.json"), join(cwd, ".mcp.json")]) {
    if (!existsSync(p)) continue;
    const dest = uniqueDisabledPath(p);
    try {
      renameSync(p, dest);
      movedAside.push(dest);
    } catch (e) {
      throw new BotHookError(`could not move ${p} aside to ${dest}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { hooksPath, movedAside };
}

export class BotHookError extends Error {
  constructor(detail: string) {
    super(`BOT_HOOK_REFUSED: bot run not started, the approval hook is not registered (${detail})`);
    this.name = "BotHookError";
  }
}

/** Read-only view for /api/health and /api/version. */
export type BotHookHealth = {
  /** null until the boot check has run. */
  ok: boolean | null;
  checkedAt: number | null;
  /** Where the last result came from. */
  source: "boot" | "run" | null;
  problems: string[];
  hookScript: string | null;
  events: string[];
  settingSources: string[];
  runsRefused: number;
};
const health: BotHookHealth = {
  ok: null,
  checkedAt: null,
  source: null,
  problems: [],
  hookScript: null,
  events: [...BOT_HOOK_EVENTS],
  settingSources: ["project"],
  runsRefused: 0,
};
export function getBotHookHealth(): BotHookHealth {
  return { ...health, problems: [...health.problems], events: [...health.events], settingSources: [...health.settingSources] };
}
/**
 * What public endpoints (/api/health, /api/version) show: status only, no file
 * paths or problem text (those can name the script, secret dir or workspace).
 */
export type BotHookPublicStatus = {
  ok: boolean | null;
  checkedAt: number | null;
  source: "boot" | "run" | null;
  hookScriptFound: boolean;
  problemCount: number;
  runsRefused: number;
};
export function getBotHookPublicStatus(): BotHookPublicStatus {
  return {
    ok: health.ok,
    checkedAt: health.checkedAt,
    source: health.source,
    hookScriptFound: Boolean(health.hookScript),
    problemCount: health.problems.length,
    runsRefused: health.runsRefused,
  };
}
export function recordBotHookResult(ok: boolean, problems: string[], source: "boot" | "run"): void {
  health.ok = ok;
  health.problems = problems.slice(0, 8);
  health.checkedAt = Date.now();
  health.source = source;
  health.hookScript = resolveHookScript();
  if (!ok && source === "run") health.runsRefused += 1;
}

/** What the files in a workspace say (used by the options inspector). */
export function inspectBotHookFiles(cwd: string): { problems: string[]; hooksPath?: string } {
  const problems: string[] = [];
  const hooksPath = join(cwd, ".cursor", "hooks.json");
  let doc: { version?: unknown; hooks?: Record<string, unknown> } | null = null;
  try {
    doc = JSON.parse(readFileSync(hooksPath, "utf8"));
  } catch {
    problems.push(`${hooksPath} is missing or not valid JSON`);
  }
  if (doc) {
    if (doc.version !== 1) problems.push("hooks.json version must be 1");
    for (const ev of BOT_HOOK_EVENTS) {
      const list = doc.hooks?.[ev];
      const entry = (Array.isArray(list) ? list[0] : null) as { command?: unknown; failClosed?: unknown; timeout?: unknown } | null;
      if (!entry || typeof entry.command !== "string" || !entry.command.includes("hb-hook-approve")) {
        problems.push(`hooks.json has no ${ev} hook for hb-hook-approve`);
        continue;
      }
      if (entry.failClosed !== true) problems.push(`${ev} hook is not failClosed`);
      const script = /'([^']*hb-hook-approve)'\s*$/.exec(entry.command)?.[1];
      if (!script || !existsSync(script)) problems.push(`${ev} hook script does not exist`);
    }
    const extra = Object.keys(doc.hooks || {}).filter((k) => !(BOT_HOOK_EVENTS as readonly string[]).includes(k));
    if (extra.length) problems.push(`hooks.json has unexpected events: ${extra.join(",")}`);
  }
  if (existsSync(join(cwd, ".cursor", ".hb-hook-secret"))) {
    problems.push("hook secret must not be stored inside the workspace");
  }
  const first = (doc?.hooks?.["beforeShellExecution"] as unknown[] | undefined)?.[0] as { command?: unknown } | undefined;
  const cmd = typeof first?.command === "string" ? first.command : "";
  const m = /HOMEBASE_HOOK_SECRET_FILE='((?:\\'|[^'])*)'/.exec(cmd);
  const secretFile = (m && m[1]) ? m[1].replace(/\\'/g, "'") : "";
  const abs = resolve(cwd);
  if (!secretFile) problems.push("hooks.json does not point at a hook secret file");
  else if (resolve(secretFile) === abs || resolve(secretFile).startsWith(`${abs}/`)) {
    problems.push("hook secret file is inside the workspace");
  } else {
    try {
      const st = statSync(secretFile);
      if (!st.isFile() || st.size === 0) problems.push("hook secret file is empty");
      if ((st.mode & 0o077) !== 0) problems.push("hook secret file is not 0600");
    } catch {
      problems.push("hook secret file is missing");
    }
  }
  for (const p of [join(cwd, ".cursor", "mcp.json"), join(cwd, ".mcp.json")]) {
    if (existsSync(p)) problems.push(`project MCP config still present: ${p}`);
  }
  // 1.27 Lows: a planted .claude settings file could add hook commands that run
  // on every event (code outside the gate). Refuse rather than load it.
  for (const rel of CLAUDE_SETTINGS_FILES) {
    const p = join(cwd, rel);
    if (existsSync(p)) problems.push(`project .claude settings present (hooks there would run unapproved): ${p}`);
  }
  return { problems, ...(doc ? { hooksPath } : {}) };
}

/**
 * Hook config for a run. `botRun` says the run must have one: when `hook` is
 * null for a bot run, buildSdkAgentOptions refuses to build options.
 */
export async function botHookConfigFor(
  projectId: string,
  cwd: string,
): Promise<{ botRun: boolean; hook: BotHookConfig | null }> {
  const { findBotByProjectId, findBotByWorkspacePath, isBotWorkspacePath } = await import("./bots");
  const bot = findBotByProjectId(projectId) || findBotByWorkspacePath(cwd);
  if (!bot && !isBotWorkspacePath(cwd)) return { botRun: false, hook: null };
  const command = resolveHookScript();
  if (!command) return { botRun: true, hook: null };
  const { mintRunHookSecret } = await import("./internal_secrets");
  const { bindPort } = await import("./config");
  // The hook runs as the SDK worker's user. When homebased is root and the workspace owner is
  // another user, the secret goes in that user's own folder (a root-only .runtime would be unreadable).
  const { shouldRunSdkAsOwner } = await import("./cursor_sdk_host");
  const { resolveProjectOwner } = await import("./project_owner");
  const owner = shouldRunSdkAsOwner(cwd) ? resolveProjectOwner(cwd) : null;
  const minted = mintRunHookSecret({
    cwd,
    botId: bot?.id,
    ...(owner ? { owner: { uid: owner.uid, gid: owner.gid, name: owner.name, home: owner.home } } : {}),
  });
  return {
    botRun: true,
    hook: {
      command,
      url: `http://127.0.0.1:${bindPort()}/api/internal/hook-approve`,
      secret: minted.secret,
      secretFile: minted.file,
      ...(bot ? { botId: bot.id } : {}),
    },
  };
}

/**
 * Boot check: build the real SDK options for a throwaway bot workspace through
 * the same builder bot runs use, and record whether the hook is registered.
 * Logs loudly on failure; bot runs then refuse to start (the builder repeats
 * the check on every run).
 */
export async function selfCheckBotHooks(): Promise<BotHookHealth> {
  const { buildSdkAgentOptions } = await import("./sdk_agent_options");
  const { appendTrace } = await import("./trace");
  const dir = mkdtempSync(join(tmpdir(), "hb-hookcheck-"));
  try {
    const command = resolveHookScript();
    const { mintRunHookSecret } = await import("./internal_secrets");
    const { bindPort } = await import("./config");
    const minted = command ? mintRunHookSecret({ cwd: dir }) : null;
    buildSdkAgentOptions({
      apiKey: "boot-check",
      model: {},
      cwd: dir,
      customTools: {},
      mode: "agent",
      botRun: true,
      hook: command && minted
        ? { command, url: `http://127.0.0.1:${bindPort()}/api/internal/hook-approve`, secret: minted.secret, secretFile: minted.file }
        : undefined,
    });
    recordBotHookResult(true, [], "boot");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    recordBotHookResult(false, [msg], "boot");
    appendTrace("error", `!!! BOT APPROVAL HOOK NOT REGISTERED — bot runs are refused until fixed: ${msg}`, "bots");
    console.error(`[homebase] !!! BOT APPROVAL HOOK NOT REGISTERED — bot runs are refused: ${msg}`);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  return getBotHookHealth();
}
