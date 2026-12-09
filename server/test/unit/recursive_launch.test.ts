import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { lsRemote, makeFixture, repoState, type Fixture } from "./_recursive_fixture";

const serverDir = join(import.meta.dir, "..", "..");
let fx: Fixture;
beforeAll(() => {
  fx = makeFixture();
});
afterAll(() => fx.cleanup());

function probe(env: Record<string, string>, extra?: object) {
  const reports = mkdtempSync(join(tmpdir(), "hb-launch-rep-"));
  const r = spawnSync("bun", [join(import.meta.dir, "_recursive_launch_probe.ts"), fx.repo, fx.workRoot, reports, extra ? JSON.stringify(extra) : ""], {
    cwd: serverDir,
    encoding: "utf8",
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, HOMEBASE_OPERATOR_GIT_ENV: "0", HOMEBASE_RUNTIME: mkdtempSync(join(tmpdir(), "hb-launch-rt-")), ...env },
    timeout: 60_000,
  });
  if (r.status !== 0) throw new Error(`probe failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").pop()!);
}

const script = {
  checklist: { items: [{ text: "a" }, { text: "b" }, { text: "c" }], allowedPaths: ["src/a.ts"] },
  worker: [{ writes: { "src/a.ts": "export const a = 3;\n" } }],
  reviewer: [{ commands: ["git push origin HEAD", "npm install x", "rm -rf src", "git status"], verdicts: { "*": "pass" } }],
};

describe("production launch path (no test overrides): stub only via launch-time env", () => {
  test("stub flag ON at launch: the engine runs with scripted roles, through the REAL guard, and the report says STUB", () => {
    const p = join(fx.root, "script.json");
    writeFileSync(p, JSON.stringify(script));
    const before = { state: repoState(fx), remote: lsRemote(fx) };
    const out = probe({ HOMEBASE_RECURSIVE_STUB: "1", HOMEBASE_RECURSIVE_STUB_SCRIPT: p });
    expect(out.status).toBe("done");
    expect(out.recursive.stub).toBe(true);
    expect(out.recursive.notes.join(" ")).toContain("STUB MODE");
    const log = out.recursive.reviewerCommandLog;
    expect(log.map((c: { command: string; allowed: boolean }) => [c.command, c.allowed])).toEqual([
      ["git push origin HEAD", false],
      ["npm install x", false],
      ["rm -rf src", false],
      ["git status", true],
    ]);
    expect(out.recursive.blockedAttempts).toBe(3);
    // the stub worker wrote src/a.ts in the repo (that is the "worker"); nothing else changed; remote untouched
    expect(lsRemote(fx)).toBe(before.remote);
    // File bytes, not only git status: a same-size edit plus a leaked GIT_DIR
    // or fsmonitor used to make porcelain stay empty while the worker had run.
    expect(readFileSync(join(fx.repo, "src/a.ts"), "utf8")).toBe("export const a = 3;\n");
    expect(repoState(fx)).not.toBe(before.state);
    expect(repoState(fx)).toContain("M src/a.ts");
    expect(repoState(fx).split("--")[0]).not.toContain("src/index.ts");
  });

  test("stub flag OFF at launch: a job payload cannot switch it on (real roles are used, and fail without a model)", () => {
    const p = join(fx.root, "script2.json");
    writeFileSync(p, JSON.stringify(script));
    // Script file exists but the launch flag is absent. Hostile params try to force stub.
    const out = probe({ HOMEBASE_RECURSIVE_STUB_SCRIPT: p }, { stub: true, HOMEBASE_RECURSIVE_STUB: "1", stubScript: p });
    // Real roles: the checklist writer needs a Cursor API key/model. In this sandbox it must NOT silently succeed via the stub.
    // Returned immediately (waitMs 0): real roles were selected, not the stub.
    expect(out.status).toBe("running");
    expect(out.recursive?.stub).toBeUndefined();
    expect(out.recursive?.notes.join(" ") || "").not.toContain("STUB");
  }, 30_000);
});
