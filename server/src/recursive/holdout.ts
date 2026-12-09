/**
 * Recursive mode: hidden holdout scenarios.
 * One JSON file per project under the Home Base runtime directory, outside the job checkout.
 * The engine runs them after a worker round. Scenario source stays in that file.
 * Removal is not implemented.
 */
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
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

function holdoutChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  env.HISTFILE = "/dev/null";
  env.HISTSIZE = "0";
  env.HISTFILESIZE = "0";
  env.BASH_ENV = "";
  delete env.ENV;
  return env;
}

function collect(stream: NodeJS.ReadableStream | null, cap: number): Promise<string> {
  return new Promise((resolve) => {
    if (!stream) return resolve("");
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    stream.on("data", (b: Buffer) => {
      if (size >= cap) return;
      const buf = Buffer.from(b);
      const room = cap - size;
      chunks.push(buf.subarray(0, room));
      size += Math.min(buf.length, room);
    });
    stream.on("end", done);
    stream.on("close", done);
    stream.on("error", done);
  });
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** Run one scenario in the job directory. The result has no command, output, or path. */
export async function runHoldoutScenario(scenario: HoldoutScenario, cwd: string): Promise<HoldoutRoundResult> {
  const timeoutMs = scenario.timeoutMs;
  let killed = false;
  try {
    const child = spawn("bash", ["-c", scenario.command], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: holdoutChildEnv(),
    });
    const outputP = Promise.all([collect(child.stdout, MAX_CAPTURE), collect(child.stderr, MAX_CAPTURE)]).then(
      ([out, err]) => `${out}\n${err}`,
    );
    const timer = setTimeout(() => {
      killed = true;
      killGroup(child.pid);
    }, timeoutMs);
    const closed = await new Promise<{ code: number | null }>((resolve) => {
      let done = false;
      const finish = (code: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({ code });
      };
      child.on("close", (code) => finish(code));
      child.on("error", () => finish(null));
    });
    if (killed) return { id: scenario.id, pass: false, reason: "timeout" };
    const output = await outputP;
    if (closed.code !== scenario.expectedExit) return { id: scenario.id, pass: false, reason: "exit" };
    if (scenario.expectedOutput && !output.includes(scenario.expectedOutput)) {
      return { id: scenario.id, pass: false, reason: "output" };
    }
    return { id: scenario.id, pass: true };
  } catch {
    return { id: scenario.id, pass: false, reason: "error" };
  }
}

export function holdoutFileMode(path: string): number {
  return statSync(path).mode & 0o777;
}
