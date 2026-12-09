/**
 * Test-only bot runtime stub (Factory phase 1 J3+J4).
 *
 * Enable in non-production clones only when BOTH are set:
 *   HB_BOT_RUNTIME=stub
 *   HB_ALLOW_STUB_RUNTIME=1
 * Either variable alone leaves the real runtime in place.
 * Production/packaged builds ignore both and stay off.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BUNDLE_ROOT } from "./config";
import { runWorkerProcessSync, type HiddenChildResult } from "./vault_hide";

/** Deterministic stub reply + token accounting for local Factory tests. */
export type StubBotRunResult = {
  ok: true;
  runtime: "stub";
  reply: string;
  tokens: { prompt: number; completion: number; total: number };
  model: string;
};

let forceProductionForTests: boolean | null = null;

/** Test hook: force production-guard on/off. Pass null to clear. */
export function _setForceProductionBuildForTests(v: boolean | null): void {
  forceProductionForTests = v;
}

/**
 * True for packaged/deployed Home Base (no source checkout build.sh, or
 * bundle under /usr/share/homebased). Source trees with build.sh are not
 * production — stubs stay off even if both stub env vars are set.
 */
export function isProductionBuild(): boolean {
  if (forceProductionForTests != null) return forceProductionForTests;
  if (process.env.HB_FORCE_PRODUCTION_BUILD === "1") return true;
  if (BUNDLE_ROOT === "/usr/share/homebased" || BUNDLE_ROOT.startsWith("/usr/share/homebased/")) {
    return true;
  }
  // Compiled install without a checkout: no build.sh beside the bundle.
  if (!existsSync(join(BUNDLE_ROOT, "build.sh"))) {
    const exec = String(process.execPath || "");
    if (exec.includes("homebase") || exec.endsWith("/homebase")) return true;
  }
  return false;
}

/**
 * Stub runtime is usable only when both env vars are set AND this is not a
 * production build. HB_BOT_RUNTIME=stub alone does not enable it (that used
 * to fail open in a source checkout and answer every botChatSend).
 */
export function isBotRuntimeStubEnabled(): boolean {
  if (isProductionBuild()) return false;
  const runtime =
    String(process.env.HB_BOT_RUNTIME || "").trim().toLowerCase() === "stub";
  const allow = String(process.env.HB_ALLOW_STUB_RUNTIME || "").trim() === "1";
  return runtime && allow;
}

/** Same-uid stub child. The runtime directory is an empty tmpfs. */
export function runStubWorkerSync(
  cmd: string[],
  opts?: { cwd?: string; env?: Record<string, string> },
): HiddenChildResult {
  return runWorkerProcessSync(cmd, {
    cwd: opts?.cwd,
    env: {
      ...(opts?.env ?? process.env),
      HB_BOT_RUNTIME: "stub",
      HB_ALLOW_STUB_RUNTIME: "1",
    },
  });
}

export function stubBotRun(input: {
  prompt?: string;
  botId?: string;
  role?: string;
}): StubBotRunResult {
  if (!isBotRuntimeStubEnabled()) {
    throw new Error("bot runtime stub is not enabled");
  }
  const prompt = String(input.prompt || "").trim();
  const role = String(input.role || "bot").trim() || "bot";
  const botId = String(input.botId || "stub").trim() || "stub";
  const reply = `[stub:${role}:${botId}] ${prompt || "(empty)"}`;
  const promptTokens = Math.max(1, Math.ceil(prompt.length / 4));
  const completionTokens = Math.max(1, Math.ceil(reply.length / 4));
  return {
    ok: true,
    runtime: "stub",
    reply,
    tokens: {
      prompt: promptTokens,
      completion: completionTokens,
      total: promptTokens + completionTokens,
    },
    model: "stub-deterministic",
  };
}
