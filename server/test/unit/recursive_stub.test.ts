import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { LAUNCH_STUB, readStubConfig } from "../../src/recursive/stub";
import { DEFAULT_SETTINGS, resolveRecursiveOptions } from "../../src/recursive/settings";

const serverDir = join(import.meta.dir, "..", "..");
const srcDir = join(serverDir, "src");
const webSrc = join(serverDir, "..", "web", "src");

function tmpScript(body = "{}"): string {
  const d = mkdtempSync(join(tmpdir(), "hb-stub-"));
  const p = join(d, "script.json");
  writeFileSync(p, body);
  return p;
}

describe("stub hook gating (Ops/QA constraints)", () => {
  test("OFF by default", () => {
    expect(readStubConfig({})).toEqual({ enabled: false });
    expect(readStubConfig({ HOMEBASE_RECURSIVE_STUB: "0" })).toEqual({ enabled: false });
    expect(readStubConfig({ HOMEBASE_RECURSIVE_STUB: "true" }).enabled).toBe(false); // only "1"
    expect(LAUNCH_STUB.enabled).toBe(false); // this test process was not launched with the flag
  });

  test("flag without a usable script stays OFF and says why", () => {
    const a = readStubConfig({ HOMEBASE_RECURSIVE_STUB: "1" });
    expect(a.enabled).toBe(false);
    expect((a as { error?: string }).error).toContain("SCRIPT");
    expect(readStubConfig({ HOMEBASE_RECURSIVE_STUB: "1", HOMEBASE_RECURSIVE_STUB_SCRIPT: "/nope/x.json" }).enabled).toBe(false);
    expect(readStubConfig({ HOMEBASE_RECURSIVE_STUB: "1", HOMEBASE_RECURSIVE_STUB_SCRIPT: tmpScript("{not json") }).enabled).toBe(false);
  });

  test("ON only with the launch flag AND a valid script file", () => {
    const p = tmpScript("{}");
    const c = readStubConfig({ HOMEBASE_RECURSIVE_STUB: "1", HOMEBASE_RECURSIVE_STUB_SCRIPT: p });
    expect(c).toEqual({ enabled: true, scriptPath: p });
  });

  function launch(env: Record<string, string>, after: string): string {
    const r = spawnSync(
      "bun",
      [
        "-e",
        `import { LAUNCH_STUB } from "./src/recursive/stub"; ${after}; console.log(JSON.stringify(LAUNCH_STUB.enabled));`,
      ],
      { cwd: serverDir, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env }, encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  }

  test("flag is captured once at launch: setting env AFTER import cannot turn it on", () => {
    const p = tmpScript("{}");
    expect(launch({}, `process.env.HOMEBASE_RECURSIVE_STUB="1"; process.env.HOMEBASE_RECURSIVE_STUB_SCRIPT=${JSON.stringify(p)}`)).toBe("false");
  });

  test("flag launched ON is ON; clearing env afterwards does not matter either way", () => {
    const p = tmpScript("{}");
    const env = { HOMEBASE_RECURSIVE_STUB: "1", HOMEBASE_RECURSIVE_STUB_SCRIPT: p };
    expect(launch(env, "")).toBe("true");
    expect(launch(env, "delete process.env.HOMEBASE_RECURSIVE_STUB")).toBe("true");
  });

  test("no MCP/UI/job-payload path can carry a stub switch: option resolution drops unknown fields", () => {
    const o = resolveRecursiveOptions({
      settings: DEFAULT_SETTINGS,
      mcp: { stub: true, HOMEBASE_RECURSIVE_STUB: "1", stubScript: "/x", reviewerReadOnlyCommands: false, maxRounds: 2 } as never,
      projectId: "p",
    });
    expect(JSON.stringify(o)).not.toMatch(/stub/i);
    expect((o as Record<string, unknown>).reviewerReadOnlyCommands).toBeUndefined(); // no guard off switch exists anywhere
    expect(o.maxRounds).toBe(2);
  });

  function walk(dir: string, out: string[] = []): string[] {
    for (const n of readdirSync(dir)) {
      if (n === "node_modules" || n === ".next" || n === "out") continue;
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(ts|tsx)$/.test(n)) out.push(p);
    }
    return out;
  }

  test("source audit: stub symbols are referenced only by stub.ts and the job wiring (not MCP tools, not the web UI)", () => {
    const re = /HOMEBASE_RECURSIVE_STUB|LAUNCH_STUB|createStubRoles|loadStubScript|recursive\/stub/;
    const hits = [...walk(srcDir), ...walk(webSrc)]
      .filter((f) => re.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(f.indexOf("/src/") + 5))
      .sort();
    expect(hits).toEqual(["cursor_jobs.ts", "recursive/stub.ts"]);
  });

  test("source audit: the stub reuses the real guard (one copy): engine imports runGuardedReview, stub imports no guard code, roles have no review slot", () => {
    const engine = readFileSync(join(srcDir, "recursive", "engine.ts"), "utf8");
    expect(engine).toMatch(/import \{[^}]*runGuardedReview[^}]*\} from "\.\/guard"/);
    expect(engine.match(/runGuardedReview\(/g)!.length).toBe(1);
    const roles = engine.slice(engine.indexOf("export type EngineRoles"), engine.indexOf("export type EngineDeps"));
    expect(roles).toContain("reviewerAgent");
    expect(roles).not.toMatch(/review\(|runGuardedReview|snapshot|guard/i);
    const stub = readFileSync(join(srcDir, "recursive", "stub.ts"), "utf8");
    const runtimeGuardImports = stub.split("\n").filter((l) => /from "\.\/guard"/.test(l) && !/^import type/.test(l));
    expect(runtimeGuardImports).toEqual([]);
    expect(stub).not.toMatch(/classifyReviewerCommand|takeSnapshot|compareSnapshots|createReviewWorktree/);
    // only ONE definition of the command allow-list in the whole server
    const defs = walk(srcDir).filter((f) => /export function classifyReviewerCommand/.test(readFileSync(f, "utf8")));
    expect(defs.length).toBe(1);
    // homebase_tools (MCP) never touches the stub or guard internals
    const tools = readFileSync(join(srcDir, "homebase_tools.ts"), "utf8");
    expect(tools).not.toMatch(/recursive\/(stub|guard)/);
  });
});
