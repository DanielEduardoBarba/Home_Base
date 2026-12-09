/**
 * Recursive mode: hidden holdout scenarios.
 * One JSON file per project under the Home Base runtime directory, outside the job checkout.
 * The engine runs them after a worker round. Scenario source stays in that file.
 * Removal is not implemented.
 */
import { spawnSync } from "node:child_process";
import { safeGitArgv, safeGitEnv } from "./safe_git";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { RUNTIME_DIR } from "../config";
import type { HoldoutRoundResult } from "./types";

export type HoldoutScenario = {
  id: string;
  command: string;
  expectedExit: number;
  expectedOutput?: string;
  timeoutMs: number;
  createdAt: number;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 300_000;
const MAX_SCENARIOS = 32;
const MAX_COMMAND = 2_000;
const MAX_OUTPUT = 500;
const MAX_CAPTURE = 32_000;

export function holdoutStoreDir(explicit?: string): string {
  return resolve(explicit || join(RUNTIME_DIR, "recursive_holdouts"));
}

/** True when `path` is not the checkout and not inside it. */
export function isOutsideCheckout(path: string, checkout: string): boolean {
  const file = resolve(path);
  const root = resolve(checkout);
  if (file === root) return false;
  const rel = relative(root, file);
  return rel.startsWith("..") || isAbsolute(rel);
}

function assertProjectId(id: string): string {
  const s = String(id ?? "").trim();
  if (!s || s.length > 200) throw new Error("invalid project id");
  if (/[/\\\0]/.test(s) || s.includes("..")) throw new Error("invalid project id");
  return s;
}

export function holdoutFile(projectId: string, dir?: string): string {
  const id = assertProjectId(projectId);
  const root = holdoutStoreDir(dir);
  const name = `${encodeURIComponent(id)}.json`;
  const file = join(root, name);
  const rel = relative(root, file);
  if (rel === ".." || rel.startsWith(`..${rel.includes("\\") ? "\\" : "/"}`) || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
    throw new Error("invalid project id");
  }
  return file;
}

function parseTimeout(v: unknown, fallback: number): number {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`);
  }
  return n;
}

function parseExpectedExit(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error("expectedExit must be an integer from 0 to 255");
  return n;
}

function parseCommand(v: unknown): string {
  const command = String(v ?? "").trim();
  if (!command || command.length > MAX_COMMAND || command.includes("\0")) throw new Error("command is required");
  return command;
}

function parseExpectedOutput(v: unknown): string | undefined {
  if (v == null) return undefined;
  const s = String(v);
  if (!s) return undefined;
  if (s.length > MAX_OUTPUT || s.includes("\0")) throw new Error("expectedOutput is invalid");
  return s;
}

function asScenario(raw: unknown, fallbackTimeout: number): HoldoutScenario {
  if (!raw || typeof raw !== "object") throw new Error("invalid holdout scenario");
  const r = raw as Record<string, unknown>;
  const id = String(r.id ?? "").trim();
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(id)) throw new Error("invalid holdout scenario");
  const scenario: HoldoutScenario = {
    id,
    command: parseCommand(r.command),
    expectedExit: parseExpectedExit(r.expectedExit),
    timeoutMs: parseTimeout(r.timeoutMs, fallbackTimeout),
    createdAt: Number.isFinite(Number(r.createdAt)) ? Number(r.createdAt) : Date.now(),
  };
  const expectedOutput = parseExpectedOutput(r.expectedOutput);
  if (expectedOutput) scenario.expectedOutput = expectedOutput;
  return scenario;
}

function readScenarios(file: string): HoldoutScenario[] {
  const text = readFileSync(file, "utf8");
  const parsed = JSON.parse(text) as { scenarios?: unknown };
  if (!parsed || !Array.isArray(parsed.scenarios)) throw new Error("invalid holdout store");
  return parsed.scenarios.map((s) => asScenario(s, DEFAULT_TIMEOUT_MS));
}

function tightenFile(path: string): void {
  chmodSync(path, 0o600);
}

function ensureStoreDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
}

function writeScenarios(file: string, scenarios: HoldoutScenario[]): void {
  ensureStoreDir(dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ scenarios }, null, 2), { mode: 0o600 });
  tightenFile(tmp);
  renameSync(tmp, file);
  tightenFile(file);
}

export type HoldoutLoad = { scenarios: HoldoutScenario[]; blocked?: string };

/**
 * Load scenarios for a job. A missing file means none are configured.
 * A store inside the checkout is not read. A present but unreadable file blocks the round.
 */
export function readHoldoutsForJob(projectId: string, dir: string | undefined, checkout: string): HoldoutLoad {
  let file: string;
  let storeDir: string;
  try {
    storeDir = holdoutStoreDir(dir);
    file = holdoutFile(projectId, storeDir);
  } catch {
    return { scenarios: [], blocked: "Hidden end-to-end checks could not be read, so this round cannot pass." };
  }
  const outside = isOutsideCheckout(file, checkout) && isOutsideCheckout(storeDir, checkout);
  if (!outside) {
    if (existsSync(file)) {
      return { scenarios: [], blocked: "Hidden end-to-end checks are stored inside the project checkout, so they were not run." };
    }
    return { scenarios: [] };
  }
  if (!existsSync(file)) return { scenarios: [] };
  try {
    return { scenarios: readScenarios(file) };
  } catch {
    return { scenarios: [], blocked: "Hidden end-to-end checks could not be read, so this round cannot pass." };
  }
}

export function listHoldoutScenarios(projectId: string, opts: { dir?: string; checkout: string }): HoldoutScenario[] {
  const loaded = readHoldoutsForJob(projectId, opts.dir, opts.checkout);
  if (loaded.blocked) throw new Error(loaded.blocked);
  return loaded.scenarios.map((s) => ({ ...s }));
}

export function addHoldoutScenario(
  projectId: string,
  input: unknown,
  opts: { dir?: string; checkout: string },
): HoldoutScenario {
  const storeDir = holdoutStoreDir(opts.dir);
  const file = holdoutFile(projectId, storeDir);
  if (!isOutsideCheckout(file, opts.checkout) || !isOutsideCheckout(storeDir, opts.checkout)) {
    throw new Error("holdout store must be outside the project checkout");
  }
  const body = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const scenario: HoldoutScenario = {
    id: `h${randomBytes(4).toString("hex")}`,
    command: parseCommand(body.command),
    expectedExit: parseExpectedExit(body.expectedExit),
    timeoutMs: parseTimeout(body.timeoutMs, DEFAULT_TIMEOUT_MS),
    createdAt: Date.now(),
  };
  const expectedOutput = parseExpectedOutput(body.expectedOutput);
  if (expectedOutput) scenario.expectedOutput = expectedOutput;
  const existing = existsSync(file) ? readScenarios(file) : [];
  if (existing.length >= MAX_SCENARIOS) throw new Error("too many holdout scenarios");
  writeScenarios(file, [...existing, scenario]);
  return { ...scenario };
}

export type HoldoutExec = HoldoutRoundResult | { sandboxUnavailable: string };

export type HoldoutRunOptions = {
  /** TEST SEAM: bwrap binary. Empty or missing simulates "no sandbox tool". */
  bwrapPath?: string;
  /** Extra host directories the sandbox must hide. The runtime dir is always hidden. */
  hiddenPaths?: string[];
};

/**
 * Run one scenario in the job directory, inside the sandbox, with a scrubbed
 * environment. The result has no command, output, or path. If the sandbox
 * cannot be confirmed, the command is not run.
 */
/** Throwaway project copy, including `.git`, so a holdout cannot touch the real checkout. */
export function makeHoldoutCopy(repo: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "hb-holdout-copy-"));
  for (const name of readdirSync(repo)) copyEntry(join(repo, name), join(dir, name));
  return {
    dir,
    cleanup: () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

export type GitSeal = { head: string; refs: string; hooks: string; config: string };

/** HEAD, refs, hooks, and git config of a checkout. Read-only. */
export function gitCheckoutSeal(cwd: string): GitSeal {
  const git = (args: string[]) => {
    const r = spawnSyncGit(args, cwd);
    return r;
  };
  const head = git(["rev-parse", "HEAD"]).trim();
  const refs = git(["for-each-ref", "--format=%(refname) %(objectname)"]);
  const hooksDir = join(cwd, ".git", "hooks");
  let hooks = "";
  if (existsSync(hooksDir)) {
    hooks = readdirSync(hooksDir)
      .filter((n) => !n.endsWith(".sample"))
      .sort()
      .map((n) => {
        try {
          return `${n}:${createHash("sha256").update(readFileSync(join(hooksDir, n))).digest("hex")}`;
        } catch {
          return `${n}:missing`;
        }
      })
      .join(",");
  }
  const cfgPath = join(cwd, ".git", "config");
  const config = existsSync(cfgPath) ? createHash("sha256").update(readFileSync(cfgPath)).digest("hex") : "";
  return { head, refs, hooks, config };
}

function spawnSyncGit(args: string[], cwd: string): string {
  const argv = safeGitArgv(["git", ...args], cwd);
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd, encoding: "utf8", env: safeGitEnv(process.env) });
  return r.stdout || "";
}

export function gitSealSame(a: GitSeal, b: GitSeal): boolean {
  return a.head === b.head && a.refs === b.refs && a.hooks === b.hooks && a.config === b.config;
}

export async function runHoldoutScenario(
  scenario: HoldoutScenario,
  cwd: string,
  opts: HoldoutRunOptions = {},
): Promise<HoldoutExec> {
  const copy = makeHoldoutCopy(cwd);
  try {
    const { runIsolatedBash } = await import("./guard");
    const ran = await runIsolatedBash({
      command: scenario.command,
      cwd: copy.dir,
      timeoutMs: scenario.timeoutMs,
      bwrapPath: opts.bwrapPath,
      hiddenPaths: opts.hiddenPaths,
      maxCapture: MAX_CAPTURE,
    });
    if (ran.sandboxUnavailable) return { sandboxUnavailable: ran.sandboxUnavailable };
    if (ran.timedOut) return { id: scenario.id, pass: false, reason: "timeout" };
    if (ran.code !== scenario.expectedExit) return { id: scenario.id, pass: false, reason: "exit" };
    if (scenario.expectedOutput && !ran.output.includes(scenario.expectedOutput)) {
      return { id: scenario.id, pass: false, reason: "output" };
    }
    return { id: scenario.id, pass: true };
  } catch {
    return { sandboxUnavailable: "sandbox unavailable" };
  } finally {
    copy.cleanup();
  }
}

export function holdoutFileMode(path: string): number {
  return statSync(path).mode & 0o777;
}

export type WorktreeSnap = { cwd: string; copy: string; cleanup: () => void };

function copyEntry(from: string, to: string): void {
  const st = lstatSync(from);
  if (st.isSymbolicLink()) {
    try { rmSync(to, { recursive: true, force: true }); } catch { /* none */ }
    symlinkSync(readlinkSync(from), to);
    return;
  }
  if (st.isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) copyEntry(join(from, name), join(to, name));
    return;
  }
  if (st.isFile()) {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

/** Copy the project tree, leaving `.git` in place on the live checkout. */
export function snapshotWorktree(cwd: string): WorktreeSnap {
  const root = resolve(cwd);
  const copy = mkdtempSync(join(tmpdir(), "hb-holdout-tree-"));
  for (const name of readdirSync(root)) {
    if (name === ".git") continue;
    copyEntry(join(root, name), join(copy, name));
  }
  return {
    cwd: root,
    copy,
    cleanup: () => {
      try { rmSync(copy, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

/**
 * Put the project tree back to the snapshot. `.git` is not touched, so the
 * index, HEAD, and refs stay as they were. Returns ok: false if the tree
 * could not be restored.
 */
export function restoreWorktree(snap: WorktreeSnap): { ok: boolean } {
  try {
    for (const name of readdirSync(snap.cwd)) {
      if (name === ".git") continue;
      rmSync(join(snap.cwd, name), { recursive: true, force: true });
    }
    for (const name of readdirSync(snap.copy)) {
      copyEntry(join(snap.copy, name), join(snap.cwd, name));
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
