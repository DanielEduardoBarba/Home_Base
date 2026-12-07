/**
 * Pure helpers for the side-instance live-check kit.
 * No server import, no secrets, no process spawn.
 */
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/sk-[A-Za-z0-9_\-]{8,}/g, "sk-[redacted]"],
  [/ghp_[A-Za-z0-9]{8,}/g, "ghp_[redacted]"],
  [/github_pat_[A-Za-z0-9_]{8,}/g, "github_pat_[redacted]"],
  [/xox[baprs]-[A-Za-z0-9-]{8,}/g, "xox[redacted]"],
  [/AKIA[0-9A-Z]{12,}/g, "AKIA[redacted]"],
  [/Bearer\s+[A-Za-z0-9._\-~+/]{8,}/gi, "Bearer [redacted]"],
  [/(CURSOR_API_KEY|HOMEBASE_JWT_SECRET|HB_CSRF|password|csrfToken)\s*[=:]\s*\S+/gi, "$1=[redacted]"],
  [/ticket=[^&\s"']+/gi, "ticket=[redacted]"],
];

/** Remove secret-shaped text. Safe to print. */
export function scrubText(input: string): string {
  let out = String(input ?? "");
  for (const [re, repl] of SECRET_PATTERNS) {
    out = out.replace(re, repl);
  }
  return out;
}

function within(parent: string, child: string): boolean {
  const p = resolve(parent);
  const c = resolve(child);
  return c === p || c.startsWith(p + sep);
}

function existingReal(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Why this directory must not be used as the side instance's data dir.
 * Null means it is a temp directory that does not contain or sit inside
 * the repo or a homebased data directory.
 */
export function dataDirProblem(candidate: string, repoRoot: string): string | null {
  const abs = resolve(candidate);
  const real = existingReal(abs);
  const repo = resolve(repoRoot);
  const repoReal = existingReal(repo);
  const banned = [
    "/var/lib/homebased",
    "/var/lib/homebase",
    "/usr/share/homebased",
    repo,
    repoReal,
  ];
  for (const b of banned) {
    if (!b) continue;
    if (within(b, real) || within(b, abs)) return `data dir is inside ${b}`;
    if (within(real, b) || within(abs, b)) return `data dir contains ${b}`;
  }
  const tmp = existingReal(tmpdir());
  if (!within(tmp, real) && !within(tmp, abs)) {
    return "data dir is not under the system temp directory";
  }
  if (abs === tmp || real === tmp) return "data dir must be a fresh subdirectory of temp, not temp itself";
  return null;
}

export type RunMode = "live" | "stub";

export function resolveRunMode(
  argv: string[],
  env: { CURSOR_API_KEY?: string },
): { mode: RunMode; keyPresent: boolean } | { error: string } {
  const stub = argv.includes("--stub");
  const live = argv.includes("--live");
  const keyPresent = Boolean((env.CURSOR_API_KEY || "").trim());
  if (stub && live) return { error: "--stub and --live cannot be combined" };
  if (live && !keyPresent) {
    return { error: "--live requires CURSOR_API_KEY in the environment (the value is not printed)" };
  }
  if (stub) return { mode: "stub", keyPresent };
  if (keyPresent) return { mode: "live", keyPresent };
  return { mode: "stub", keyPresent };
}

export function boundedMs(raw: string | undefined, fallback: number, cap: number): number {
  const n = Number(String(raw ?? "").trim());
  if (!Number.isFinite(n) || n < 1000) return fallback;
  return Math.min(cap, Math.floor(n));
}

/** A recorded hook line counts only when the real gate allowed it. */
export function hookEventPassed(row: {
  ok?: unknown;
  permission?: unknown;
  synthetic?: unknown;
}): boolean {
  return row.synthetic !== true && row.ok === true && String(row.permission || "") === "allow";
}

export function assertSafeDataDir(candidate: string, repoRoot: string): void {
  const problem = dataDirProblem(candidate, repoRoot);
  if (problem) throw new Error(problem);
  if (!isAbsolute(resolve(candidate))) throw new Error("data dir must be absolute");
}
