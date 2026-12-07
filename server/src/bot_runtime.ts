/**
 * Test-only bot runtime stub (Factory phase 1 J3+J4).
 *
 * Enable in non-production clones: HB_BOT_RUNTIME=stub
 * Default: off. Production/packaged builds ignore the env and stay off.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BUNDLE_ROOT } from "./config";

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
 * production — stubs may run there when HB_BOT_RUNTIME=stub.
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
 * Stub runtime is usable only when explicitly requested AND not production.
 * Even if HB_BOT_RUNTIME=stub is set on a packaged box, this returns false.
 */
export function isBotRuntimeStubEnabled(): boolean {
  if (isProductionBuild()) return false;
  return String(process.env.HB_BOT_RUNTIME || "").trim().toLowerCase() === "stub";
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
