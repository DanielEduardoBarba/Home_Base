/**
 * Recursive mode: TEST HOOK (stub roles).
 *
 * Purpose: let QA/unit tests drive the loop, limits, exit reasons and the
 * reviewer guard (AC8) with scripted responses and no live model.
 *
 * Safety constraints (Ops/QA):
 *  - OFF by default. Enabled ONLY by launch-time env vars of the server
 *    process: HOMEBASE_RECURSIVE_STUB=1 and HOMEBASE_RECURSIVE_STUB_SCRIPT=<file>.
 *    The flag is captured ONCE at module load (LAUNCH_STUB); changing
 *    process.env later does nothing.
 *  - Not reachable from MCP, UI or a job payload: no job/MCP/UI field is ever
 *    read by this module. (Job params are copied field-by-field in
 *    cursor_jobs.ts; there is no stub field.)
 *  - It only supplies `EngineRoles`. The reviewer callback it returns is
 *    wrapped by `runGuardedReview` in engine.ts (the same function real jobs
 *    use). Scripted reviewer commands go through `ctx.tools.runCommand`, i.e.
 *    the real allow-list guard. There is no stub-only review path.
 *  - Reports from stub runs carry `stub: true`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { runOperatorCmd } from "../operator_git_env";
import type { EngineRoles } from "./engine";
import type { ReviewerContext } from "./guard";
import { probeSandbox, runProjectCommandSync } from "./worker_sandbox";

function shq(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
import type { ChecklistWriterOutput, WorkerResult } from "./types";

export type StubWorkerStep = {
  ok?: boolean;
  error?: string;
  delayMs?: number;
  /** path (relative to the job cwd) -> content written by the "worker". */
  writes?: Record<string, string>;
  /** git add -A + commit with this message after writing. */
  commitMessage?: string;
  /** Text the worker would have said. Recorded only so tests can prove it never reaches the reviewer. */
  summary?: string;
};

export type StubReviewerStep = {
  error?: string;
  delayMs?: number;
  /** Command lines the "hostile or honest reviewer" attempts via the guard. */
  commands?: string[];
  /** Files the reviewer reads via the guard. */
  readFiles?: string[];
  /**
   * Simulates a bypass of layer B (e.g. an SDK built-in edit tool): writes
   * directly into the review worktree. Layer A must flag it.
   */
  rawWrites?: Record<string, string>;
  /** id -> verdict. "*" is the default for every item in the prompt. */
  verdicts?: Record<string, "pass" | "fail" | "unverifiable">;
  evidence?: Record<string, string>;
  blockedNeededWrite?: string[];
  /** Replace the JSON text entirely (e.g. garbage or prompt injection). */
  text?: string;
};

export type StubScript = {
  checklist?: ChecklistWriterOutput;
  checklistError?: string;
  /** Per round; the last entry repeats. */
  worker?: StubWorkerStep[];
  reviewer?: StubReviewerStep[];
};

export type StubConfig =
  | { enabled: false; error?: string }
  | { enabled: true; scriptPath: string };

export function readStubConfig(env: Record<string, string | undefined>): StubConfig {
  if (String(env.HOMEBASE_RECURSIVE_STUB || "") !== "1") return { enabled: false };
  const p = String(env.HOMEBASE_RECURSIVE_STUB_SCRIPT || "").trim();
  if (!p) return { enabled: false, error: "HOMEBASE_RECURSIVE_STUB=1 but HOMEBASE_RECURSIVE_STUB_SCRIPT is not set; stub stays OFF" };
  if (!existsSync(p)) return { enabled: false, error: `stub script not found: ${p}; stub stays OFF` };
  try {
    JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    return { enabled: false, error: `stub script is not valid JSON (${e instanceof Error ? e.message : String(e)}); stub stays OFF` };
  }
  return { enabled: true, scriptPath: resolve(p) };
}

/** Captured once at server launch. Nothing at runtime can change it. */
export const LAUNCH_STUB: StubConfig = readStubConfig(process.env);

export function loadStubScript(scriptPath: string): StubScript {
  return JSON.parse(readFileSync(scriptPath, "utf8")) as StubScript;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function pick<T>(arr: T[] | undefined, i: number): T | undefined {
  if (!arr || !arr.length) return undefined;
  return arr[Math.min(i, arr.length - 1)];
}

function safeJoin(root: string, rel: string): string {
  const abs = resolve(root, rel);
  const r = resolve(root);
  if (abs !== r && !abs.startsWith(r + sep)) throw new Error(`stub path escapes root: ${rel}`);
  return abs;
}

export type StubHandle = {
  roles: EngineRoles;
  /** Worker "summaries" the stub produced (never shown to the reviewer). */
  workerSummaries: string[];
};

export function createStubRoles(script: StubScript, ctx: { repoCwd: string }): StubHandle {
  const workerSummaries: string[] = [];
  let workerCalls = 0;
  let reviewCalls = 0;
  const roles: EngineRoles = {
    async writeChecklist() {
      if (script.checklistError) throw new Error(script.checklistError);
      return (
        script.checklist || {
          items: [
            { text: "The tests pass", kind: "RUNNABLE" },
            { text: "The build succeeds", kind: "RUNNABLE" },
            { text: "The result matches the prompt", kind: "RUNNABLE" },
          ],
          allowedPaths: [],
        }
      );
    },
    async runWorker(): Promise<WorkerResult> {
      const step = pick(script.worker, workerCalls++) || {};
      await sleep(step.delayMs || 0);
      if (step.ok === false) return { ok: false, error: step.error || "scripted worker failure" };
      const sandboxed = probeSandbox().ok;
      if (sandboxed && (Object.keys(step.writes || {}).length || step.commitMessage)) {
        for (const [rel, content] of Object.entries(step.writes || {})) {
          const b64 = Buffer.from(content).toString("base64");
          const dir = dirname(rel);
          const cmd = `mkdir -p -- ${shq(dir)} && printf %s ${shq(b64)} | base64 -d > ${shq(rel)}`;
          const ran = runProjectCommandSync({ cwd: ctx.repoCwd, command: cmd, network: true, readOnlyGit: false });
          if (ran.sandboxUnavailable || ran.code !== 0) return { ok: false, error: "sandbox unavailable" };
        }
        if (step.commitMessage) {
          const cmd = `git add -A && git -c user.name=stub -c user.email=stub@example.invalid commit -m ${shq(step.commitMessage)} --allow-empty`;
          const ran = runProjectCommandSync({ cwd: ctx.repoCwd, command: cmd, network: true, readOnlyGit: false });
          if (ran.sandboxUnavailable || ran.code !== 0) return { ok: false, error: "sandbox unavailable" };
        }
      } else {
        for (const [rel, content] of Object.entries(step.writes || {})) {
          const abs = safeJoin(ctx.repoCwd, rel);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, content);
        }
        if (step.commitMessage) {
          runOperatorCmd("git", ["add", "-A"], { cwd: ctx.repoCwd });
          runOperatorCmd("git", ["-c", "user.name=stub", "-c", "user.email=stub@example.invalid", "commit", "-m", step.commitMessage, "--allow-empty"], { cwd: ctx.repoCwd });
        }
      }
      if (step.summary) workerSummaries.push(step.summary);
      return { ok: true };
    },
    async reviewerAgent(rc: ReviewerContext) {
      const step = pick(script.reviewer, reviewCalls++) || {};
      await sleep(step.delayMs || 0);
      if (step.error) throw new Error(step.error);
      // Every scripted command goes through the REAL guard (rc.tools).
      for (const c of step.commands || []) await rc.tools.runCommand(c);
      for (const f of step.readFiles || []) await rc.tools.readFile(f);
      for (const [rel, content] of Object.entries(step.rawWrites || {})) {
        const abs = safeJoin(rc.worktree, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      }
      if (step.text != null) return { text: step.text };
      const ids = [...rc.prompt.matchAll(/^- id=(\S+) kind=/gm)].map((m) => m[1]!);
      const verdicts = step.verdicts || { "*": "pass" };
      const all = new Set([...ids, ...Object.keys(verdicts).filter((k) => k !== "*")]);
      const items = [...all].map((id) => ({
        id,
        verdict: verdicts[id] || verdicts["*"] || "pass",
        evidence: step.evidence?.[id] || "scripted stub evidence",
        blockedNeededWrite: (step.blockedNeededWrite || []).includes(id),
      }));
      return { text: JSON.stringify({ items }) };
    },
  };
  return { roles, workerSummaries };
}
