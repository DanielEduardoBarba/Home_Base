/**
 * Live-check kit guards: temp data dir, secret scrub, hook recorder.
 * Does not boot Home Base and does not read a real API key.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  dataDirProblem,
  hookEventPassed,
  resolveRunMode,
  scrubText,
} from "../../../scripts/live-checks/lib.ts";

const REPO = resolve(import.meta.dir, "../../..");
const KIT = join(REPO, "scripts/live-checks");

describe("live-check data dir", () => {
  test("refuses homebased data, the repo, and temp itself", () => {
    expect(dataDirProblem("/var/lib/homebased", REPO)).toMatch(/homebased/);
    expect(dataDirProblem("/var/lib/homebased/.runtime", REPO)).toMatch(/homebased/);
    expect(dataDirProblem("/usr/share/homebased", REPO)).toMatch(/homebased/);
    expect(dataDirProblem(REPO, REPO)).toMatch(/inside|contains/);
    expect(dataDirProblem(join(REPO, ".runtime"), REPO)).toMatch(/inside/);
    expect(dataDirProblem(tmpdir(), REPO)).toMatch(/temp itself/);
  });

  test("accepts a fresh subdirectory of the system temp dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-live-guard-"));
    try {
      expect(dataDirProblem(dir, REPO)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("live-check mode and scrub", () => {
  test("no key means stub; --live without a key is refused; the value is not required in the result", () => {
    expect(resolveRunMode([], {})).toEqual({ mode: "stub", keyPresent: false });
    expect(resolveRunMode(["--stub"], { CURSOR_API_KEY: "present-but-not-printed" })).toEqual({
      mode: "stub",
      keyPresent: true,
    });
    expect(resolveRunMode(["--live"], {})).toEqual({
      error: "--live requires CURSOR_API_KEY in the environment (the value is not printed)",
    });
    const live = resolveRunMode([], { CURSOR_API_KEY: "present-but-not-printed" });
    expect(live).toEqual({ mode: "live", keyPresent: true });
  });

  test("scrubs secret-shaped text and does not keep the fake key", () => {
    const planted = "sk-TESTFAKE1234567890 and Bearer abcdefghijklmnop and ghp_TESTFAKE123456";
    const out = scrubText(planted);
    expect(out).not.toContain("TESTFAKE1234567890");
    expect(out).not.toContain("abcdefghijklmnop");
    expect(out).not.toContain("ghp_TESTFAKE123456");
    expect(out).toContain("[redacted]");
  });

  test("only a non-synthetic allow counts as a passed hook event", () => {
    expect(hookEventPassed({ ok: true, permission: "allow" })).toBe(true);
    expect(hookEventPassed({ ok: true, permission: "allow", synthetic: true })).toBe(false);
    expect(hookEventPassed({ ok: true, permission: "deny" })).toBe(false);
    expect(hookEventPassed({ ok: false, permission: "allow" })).toBe(false);
  });
});

describe("live-check sources", () => {
  test("kit does not restart homebased or embed a key", () => {
    const files = ["run.sh", "kit.ts", "lib.ts", "hook-wrap.py", "README.md"].map((name) =>
      readFileSync(join(KIT, name), "utf8"),
    );
    const text = files.join("\n");
    expect(text).not.toMatch(/systemctl/);
    expect(text).not.toMatch(/CURSOR_API_KEY\s*=\s*['"][^'"]+/);
    expect(text).toMatch(/\/var\/lib\/homebased/);
    expect(text).not.toMatch(/sk-[A-Za-z0-9]{20,}/);
  });
});

describe("hook wrapper", () => {
  test("records ok:true and does not echo a planted secret", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-hook-wrap-"));
    const log = join(dir, "events.jsonl");
    const real = join(dir, "allow.py");
    writeFileSync(
      real,
      "#!/usr/bin/env python3\nimport sys\nsys.stdin.read()\nsys.stdout.write('{\"permission\":\"allow\",\"user_message\":\"ok\",\"agent_message\":\"ok\"}')\n",
    );
    chmodSync(real, 0o700);
    const planted = JSON.stringify({
      hook_event_name: "beforeShellExecution",
      tool_name: "Shell",
      command: "printf sk-TESTFAKE1234567890",
    });
    const proc = spawnSync(
      "python3",
      [join(KIT, "hook-wrap.py"), "--log", log, "--real", real],
      { input: planted, encoding: "utf8" },
    );
    try {
      expect(proc.status, proc.stderr || proc.stdout).toBe(0);
      expect(proc.stdout).toContain('"permission":"allow"');
      expect(proc.stdout).not.toContain("TESTFAKE");
      expect(proc.stderr || "").not.toContain("TESTFAKE");
      const row = JSON.parse(readFileSync(log, "utf8").trim()) as {
        ok: boolean;
        permission: string;
        event: string;
        tool: string;
      };
      expect(row.ok).toBe(true);
      expect(row.permission).toBe("allow");
      expect(row.event).toBe("beforeShellExecution");
      expect(row.tool).toBe("Shell");
      expect(readFileSync(log, "utf8")).not.toContain("TESTFAKE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
