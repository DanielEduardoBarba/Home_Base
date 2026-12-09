/**
 * Wires scripts/hb-auditor-claim into a Floor Auditor run the same way
 * botHookConfigFor wires scripts/hb-hook-approve: a per-run secret file
 * outside the workspace, and a command in the run that exports that file
 * path (never the secret) before exec.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { findBotByProjectId, findBotByWorkspacePath } from "../bots";
import { bindPort } from "../config";

export const AUDITOR_CLAIM_WRAPPER = ".cursor/hb-auditor-claim";

export const AUDITOR_CLAIM_PROMPT =
  "After you judge a claim, record it by running .cursor/hb-auditor-claim with the claim JSON on stdin. " +
  "Include commit, step, ask, claim, and evidence. " +
  "One evidence ref must have type commit and its ref must be exactly that commit. " +
  "Do not put a secret or your bot id in the JSON. " +
  "The helper sends Authorization: Bearer from the run secret file and never prints the secret.";

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Absolute path of hb-auditor-claim, installed beside hb-hook-approve or in the checkout. */
export function resolveAuditorClaimScript(): string | null {
  const here = typeof import.meta.dir === "string" ? import.meta.dir : "";
  const candidates = [
    (process.env.HOMEBASE_AUDITOR_CLAIM_COMMAND || "").trim(),
    "/usr/share/homebased/hb-auditor-claim",
    here ? resolve(here, "../../../scripts/hb-auditor-claim") : "",
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

function claimUrl(floorId: string): string {
  const baked = (process.env.HOMEBASE_AUDITOR_CLAIM_URL || "").trim();
  if (baked) return baked;
  return `http://127.0.0.1:${bindPort()}/api/factory/floors/${floorId}/claims`;
}

export type InstalledAuditorClaim = {
  wrapper: string;
  command: string;
  url: string;
  secretFile: string;
};

/**
 * Write the Auditor run's claim helper. No-op unless this workspace is the
 * Floor Auditor. The wrapper holds the secret file path, not the secret.
 */
export function installAuditorClaimHelper(input: {
  projectId: string;
  cwd: string;
  secretFile: string;
}): InstalledAuditorClaim | null {
  const bot = findBotByProjectId(input.projectId) || findBotByWorkspacePath(input.cwd);
  const floorId = String(bot?.factoryFloorId || "").trim();
  if (!bot || bot.factoryRole !== "auditor" || !floorId) return null;
  const command = resolveAuditorClaimScript();
  const secretFile = String(input.secretFile || "").trim();
  if (!command || !secretFile) return null;
  const url = claimUrl(floorId);
  const dir = join(input.cwd, ".cursor");
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "hb-auditor-claim");
  const body = [
    "#!/bin/sh",
    "# Home Base Auditor claim helper. Does not contain the run secret.",
    `export HOMEBASE_HOOK_SECRET_FILE=${shq(secretFile)}`,
    `export HOMEBASE_AUDITOR_CLAIM_URL=${shq(url)}`,
    `export HOMEBASE_AUDITOR_CLAIM=${shq(command)}`,
    `export HOMEBASE_AUDITOR_FLOOR=${shq(floorId)}`,
    "unset HOMEBASE_HOOK_SECRET",
    'exec "$HOMEBASE_AUDITOR_CLAIM"',
    "",
  ].join("\n");
  writeFileSync(wrapper, body, { mode: 0o755 });
  try {
    chmodSync(wrapper, 0o755);
  } catch {
    /* best effort */
  }
  return { wrapper, command, url, secretFile };
}

function runWrapper(
  wrapper: string,
  payload: unknown,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(wrapper, [], { env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

/**
 * Stubbed Auditor run: mint the run secret the way botHookConfigFor does,
 * install the helper, and record the claim JSON through that helper.
 * A prompt that is not a claim is ignored.
 */
export async function recordStubAuditorClaim(
  bot: {
    id: string;
    projectId: string;
    workspacePath: string;
    factoryRole?: string;
    factoryFloorId?: string;
  },
  prompt: string,
): Promise<void> {
  if (bot.factoryRole !== "auditor") return;
  let payload: unknown;
  try {
    payload = JSON.parse(prompt);
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  if (typeof (payload as { commit?: unknown }).commit !== "string") return;
  const { botHookConfigFor } = await import("../bot_hooks");
  const hooked = await botHookConfigFor(bot.projectId, bot.workspacePath);
  const secretFile = hooked.hook?.secretFile;
  if (!secretFile) throw new Error("auditor run secret was not minted");
  const installed = installAuditorClaimHelper({
    projectId: bot.projectId,
    cwd: bot.workspacePath,
    secretFile,
  });
  if (!installed) throw new Error("auditor claim helper was not installed");
  const result = await runWrapper(installed.wrapper, payload);
  if (result.code !== 0) {
    throw new Error(`auditor claim helper failed (${result.code})`);
  }
}
