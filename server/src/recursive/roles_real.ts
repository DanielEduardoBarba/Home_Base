/**
 * Recursive mode: REAL roles (live Cursor agents). NOT exercised by the unit
 * tests (needs a model); see PHASE1-NOTES.md "Not verified".
 *
 * - Checklist writer: one-shot SDK agent in `plan` mode, no custom tools.
 * - Reviewer: one-shot SDK agent in `plan` mode with sandbox enabled, running
 *   in the throwaway worktree, given ONLY the guarded tools hb_review_cmd and
 *   hb_review_read. The guard (./guard.ts) is what enforces read-only.
 * - Worker: supplied by cursor_jobs.ts (the normal chat run in `agent` mode).
 *
 * The existing ask/debug -> SDK `agent` mapping (KG1) is untouched.
 */
import { loadCursorApiKey } from "../secrets_vault";
import { createOwnerSdkAgentHandle, shouldRunSdkAsOwner } from "../cursor_sdk_host";
import { resolveProjectOwner } from "../project_owner";
import { buildChecklistWriterPrompt, parseChecklistWriterText } from "./checklist";
import type { GuardedTools, ReviewerAgent } from "./guard";
import type { ChecklistWriterInput, ChecklistWriterOutput } from "./types";

type ToolDef = {
  description?: string;
  inputSchema?: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<string>;
};

export async function runOneShotAgent(opts: {
  cwd: string;
  model: string;
  mode: "plan" | "agent";
  prompt: string;
  tools?: Record<string, ToolDef>;
  sandbox?: boolean;
  signal?: AbortSignal;
}): Promise<{ text: string }> {
  const apiKey = loadCursorApiKey() || (process.env.CURSOR_API_KEY || "").trim();
  const tools = opts.tools || {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let agent: any;
  if (shouldRunSdkAsOwner(opts.cwd)) {
    const owner = resolveProjectOwner(opts.cwd);
    const h = await createOwnerSdkAgentHandle({
      cwd: opts.cwd,
      apiKey,
      model: opts.model,
      mode: opts.mode,
      tools: tools as never,
      owner,
      isolateRuntime: true,
    });
    agent = h.agent;
  } else {
    const { Agent } = await import("@cursor/sdk");
    const { hardenProcessEnvForSdk } = await import("../bot_hook_gitroot");
    const { BotHookError } = await import("../bot_hooks");
    // Same refusal as the worker/in-process bot path: never start Agent.create if the
    // trusted git is unavailable (hardenProcessEnvForSdk is otherwise best-effort).
    const hardened = hardenProcessEnvForSdk();
    if (hardened.problem) {
      throw new BotHookError(`the trusted git is not available (${hardened.problem})`);
    }
    agent = await Agent.create({
      apiKey,
      model: { id: opts.model },
      local: { cwd: opts.cwd, customTools: tools },
      mode: opts.mode,
      ...(opts.sandbox ? { sandboxOptions: { enabled: true } } : {}),
    } as never);
  }
  try {
    const run = await agent.send(opts.prompt);
    const onAbort = () => {
      try {
        void run.cancel?.();
      } catch {
        /* ignore */
      }
      try {
        void agent?.close?.();
      } catch {
        /* ignore */
      }
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    const res = await run.wait();
    opts.signal?.removeEventListener("abort", onAbort);
    const status = String(res?.status || "").toLowerCase();
    if (status === "error" || status === "failed") {
      throw new Error(String(res?.error?.message || `agent run ended with status ${status}`));
    }
    if (status === "cancelled") throw new Error("agent run cancelled");
    return { text: typeof res?.result === "string" ? res.result : "" };
  } finally {
    try {
      await agent?.close?.();
    } catch {
      /* ignore */
    }
  }
}

function guardedToolDefs(tools: GuardedTools): Record<string, ToolDef> {
  return {
    hb_review_cmd: {
      description:
        "Run ONE read-only verification command in the review copy of the project (test runner, build, lint, type-check, git diff/status/log, ls/cat/grep). Anything else is refused and logged.",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string", description: "One command line, no pipes/redirects/chaining." } },
        required: ["command"],
      },
      execute: async (args) => {
        const r = await tools.runCommand(String(args.command ?? ""));
        return r.allowed ? `exit=${r.exitCode}\n${r.output.slice(0, 8000)}` : r.output;
      },
    },
    hb_review_read: {
      description: "Read a file inside the review copy of the project.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      execute: async (args) => {
        const r = await tools.readFile(String(args.path ?? ""));
        return r.ok ? String(r.text) : `REFUSED: ${r.reason}`;
      },
    },
  };
}

/** The real reviewer. Handed to runGuardedReview by the engine (never called directly). */
export const realReviewerAgent: ReviewerAgent = async (ctx) => {
  return runOneShotAgent({
    cwd: ctx.worktree,
    model: ctx.model,
    mode: "plan",
    sandbox: true,
    prompt: ctx.prompt,
    tools: guardedToolDefs(ctx.tools),
    signal: ctx.signal,
  });
};

export function makeRealChecklistWriter(cwd: string) {
  return async (input: ChecklistWriterInput): Promise<ChecklistWriterOutput> => {
    const out = await runOneShotAgent({
      cwd,
      model: input.model,
      mode: "plan",
      prompt: buildChecklistWriterPrompt({ prompt: input.prompt, profileChecks: input.profileChecks }),
      signal: input.signal,
    });
    const parsed = parseChecklistWriterText(out.text);
    if (parsed) return parsed;
    return {
      items: [],
      allowedPaths: [],
      notes: ["Checklist writer output could not be parsed; generic and profile items were used."],
    };
  };
}
