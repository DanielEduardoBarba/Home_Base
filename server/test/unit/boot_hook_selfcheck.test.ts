/**
 * The real boot order (entry.ts): ensureTrustedGit -> harden PATH -> selfCheckBotHooks, run in a
 * fresh process with NO test PATH preload (the preload puts the trusted dir on PATH, which hid the
 * live "botApprovalHook.ok=false" bug where homebased's own PATH still resolved /usr/bin/git).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../../src");

function bootCheck(harden: boolean) {
  const t = mkdtempSync(join(tmpdir(), "hb-boot-"));
  const trusted = join(t, "tb");
  // PATH exactly as a service would have it: no trusted dir on it.
  const cleanPath = (process.env.PATH || "").split(":").filter((p) => p && p !== process.env.HB_TRUSTED_BIN_DIR).join(":");
  const script = `
    const { ensureTrustedGit } = await import(${JSON.stringify(join(SRC, "trusted_git"))});
    ensureTrustedGit();
    ${harden ? `const g = await import(${JSON.stringify(join(SRC, "bot_hook_gitroot"))}); const h = g.hardenProcessEnvForSdk(); if (h.problem) throw new Error(h.problem);` : ""}
    const bh = await import(${JSON.stringify(join(SRC, "bot_hooks"))});
    const r = await bh.selfCheckBotHooks();
    console.log("RESULT " + JSON.stringify({ ok: r.ok, problems: r.problems }));
  `;
  const r = Bun.spawnSync(["bun", "-e", script], {
    cwd: join(SRC, ".."),
    env: {
      PATH: cleanPath,
      HOME: process.env.HOME || t,
      HOMEBASE_RUNTIME: join(t, "rt"),
      HOMEBASE_PROJECTS: join(t, "p.json"),
      HOMEBASE_BOT_WORKSPACES_ROOT: join(t, "bw"),
      HB_TRUSTED_BIN_DIR: trusted,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = new TextDecoder().decode(r.stdout);
  const line = out.split("\n").find((l) => l.startsWith("RESULT "));
  expect([r.exitCode, new TextDecoder().decode(r.stderr).slice(0, 400)]).toEqual([0, expect.any(String)]);
  return JSON.parse(line!.slice(7)) as { ok: boolean; problems: string[] };
}

describe("boot self-check (real boot order, no PATH preload)", () => {
  test("with the PATH hardening entry.ts now does: ok, 0 problems", () => {
    const r = bootCheck(true);
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
  });

  test("control: without it, the same check fails on the git PATH guard (the live bug)", () => {
    const r = bootCheck(false);
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toMatch(/under the worker PATH, `git` resolves to .*\/git, not the trusted/);
  });

  test("entry.ts hardens PATH after ensureTrustedGit and before selfCheckBotHooks", () => {
    const src = readFileSync(join(SRC, "entry.ts"), "utf8");
    const a = src.indexOf("ensureTrustedGit()");
    const b = src.indexOf("hardenProcessEnvForSdk()");
    const c = src.indexOf("await selfCheckBotHooks()");
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
  });
});
