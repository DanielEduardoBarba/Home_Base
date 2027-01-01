/**
 * Env for every git spawn. Lives in a leaf module so callers that git.ts
 * already imports (operator_push) can use it without a cycle.
 *
 * homebased often runs as root while project trees are seat-owned; without
 * safe.directory git reports "dubious ownership".
 *
 * `git ls-remote` on a local path starts `git-upload-pack`, which unsets
 * GIT_CONFIG_COUNT. The same safe.directory=* is also written into a
 * GIT_CONFIG_GLOBAL wrapper so that helper still trusts the repo.
 */
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { logError } from "./console_log";
import { pinHomebaseGitEnv } from "./operator_git_env";

const writtenContent = new Map<string, string>();
let exitUnlinkHooked = false;

function unlinkSafeDirectoryConfig(dest: string): void {
  try {
    unlinkSync(dest);
  } catch {
    /* best effort */
  }
}

function hookSafeDirectoryCleanup(dest: string): void {
  if (exitUnlinkHooked) return;
  exitUnlinkHooked = true;
  process.on("exit", () => unlinkSafeDirectoryConfig(dest));
}

function gitConfigQuote(path: string): string {
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function originalGlobalConfigs(env: NodeJS.ProcessEnv, dest: string): string[] {
  const destAbs = resolve(dest);
  const found: string[] = [];
  const add = (path: string) => {
    const abs = resolve(path);
    if (abs === destAbs || !existsSync(abs) || found.includes(abs)) return;
    found.push(abs);
  };
  const prior = String(env.GIT_CONFIG_GLOBAL || "").trim();
  if (prior) add(prior);
  else {
    const home = String(env.HOME || "").trim();
    // Git reads XDG first; ~/.gitconfig is included later so it wins.
    const xdg = String(env.XDG_CONFIG_HOME || "").trim() || (home ? join(home, ".config") : "");
    if (xdg) add(join(xdg, "git", "config"));
    if (home) add(join(home, ".gitconfig"));
  }
  return found;
}

function safeDirectoryConfigContent(env: NodeJS.ProcessEnv, dest: string): string {
  const lines: string[] = [];
  for (const path of originalGlobalConfigs(env, dest)) {
    lines.push("[include]", `\tpath = ${gitConfigQuote(path)}`);
  }
  lines.push("[safe]", "\tdirectory = *", "");
  return lines.join("\n");
}

function writeAtomic(dest: string, content: string): void {
  const tmp = `${dest}.${randomUUID()}`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, dest);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* temp may not exist */
    }
    throw err;
  }
}

function pinSafeDirectoryGlobal(env: NodeJS.ProcessEnv): void {
  const dest = join(tmpdir(), `homebase-git-safe-${process.pid}.config`);
  const content = safeDirectoryConfigContent(env, dest);
  try {
    if (writtenContent.get(dest) !== content || !existsSync(dest)) {
      writeAtomic(dest, content);
      writtenContent.set(dest, content);
    }
    hookSafeDirectoryCleanup(dest);
    env.GIT_CONFIG_GLOBAL = dest;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logError(`gitSpawnEnv: failed to write safe.directory config: ${detail}`);
  }
}

export function gitSpawnEnv(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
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
  pinHomebaseGitEnv(env);
  pinSafeDirectoryGlobal(env);
  return env;
}
