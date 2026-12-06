/**
 * 1.27 (B)+(C) — /api/version carries the build stamp (commit, build and
 * deploy time), and build.sh waits up to 90s for the NEW version + commit
 * instead of 10s for the port, with a failure message that says what happened.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { BUNDLE_ROOT, readBuildInfo } from "../../src/config";

const REPO = join(import.meta.dir, "../../..");
const BUILD = readFileSync(join(REPO, "build.sh"), "utf8");
const tmp = mkdtempSync(join(tmpdir(), "hb-verwait-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function fn(name: string): string {
  const start = BUILD.indexOf(`${name}() {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = BUILD.indexOf("\n}\n", start);
  return BUILD.slice(start, end + 3);
}

/** Run wait_for_new_version with a stub curl that prints `body` (empty = down). */
function runWait(body: string, opts: { want?: string; commit?: string; active?: boolean; listening?: boolean } = {}) {
  const bin = join(tmp, `bin-${Math.random().toString(36).slice(2)}`);
  spawnSync("mkdir", ["-p", bin]);
  writeFileSync(join(bin, "curl"), body ? `#!/bin/sh\nprintf '%s' '${body}'\n` : "#!/bin/sh\nexit 7\n");
  chmodSync(join(bin, "curl"), 0o755);
  const ver = join(tmp, `VERSION-${Math.random().toString(36).slice(2)}`);
  writeFileSync(ver, `${opts.want || "1.27.0"}\n`);
  const script = [
    "set -euo pipefail",
    `VERSION_FILE=${JSON.stringify(ver)}`,
    'SERVICE_NAME=homebased',
    `run_priv() { if [[ "$*" == *is-active* ]]; then ${opts.active ? "return 0" : "return 1"}; fi; "$@"; }`,
    `port_is_listening() { ${opts.listening ? "return 0" : "return 1"}; }`,
    'sleep() { :; }',
    fn("wait_for_new_version"),
    `HB_EXPECT_COMMIT=${JSON.stringify(opts.commit || "")}`,
    "HB_RESTART_WAIT_SECS=2",
    'if wait_for_new_version 8080; then echo "OK $HB_VERSION_SEEN"; else echo "FAIL $HB_VERSION_WAIT_DETAIL"; fi',
  ].join("\n");
  const r = spawnSync("bash", ["-c", script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
  return (r.stdout || "") + (r.stderr || "");
}

describe("build.sh waits for the new version", () => {
  test("default wait is 90 seconds and restart uses it (not the 10s port wait)", () => {
    expect(BUILD).toContain('secs="${HB_RESTART_WAIT_SECS:-90}"');
    const restart = fn("restart_homebased_service");
    expect(restart).toContain('wait_for_new_version "$PROD_PORT"');
    expect(restart).not.toContain('wait_for_listen "$PROD_PORT"');
  });

  test("succeeds once /api/version reports the new VERSION and commit", () => {
    const c = "abcdef1234567890abcdef1234567890abcdef12";
    expect(runWait(`{"version":"1.27.0","backup":false,"commit":"${c}"}`, { commit: c })).toContain("OK v1.27.0 @ abcdef1");
  });

  test("old version still answering: times out and says what it saw", () => {
    const out = runWait('{"version":"1.26.5","backup":false,"commit":"1111111"}', { commit: "2222222", active: true });
    expect(out).toContain("FAIL timed out after 2s: /api/version reports v1.26.5 @ 1111111, expected v1.27.0 @ 2222222 (process running)");
  });

  test("nothing answering: says whether the process runs and the port listens", () => {
    expect(runWait("", { active: false })).toContain("process not running, nothing listening on :8080");
    expect(runWait("", { active: true, listening: true })).toContain("process running, listening on :8080");
  });

  test("a BACKUP binary answering is handed to the existing self-test restore path", () => {
    expect(runWait('{"version":"1.26.5","backup":true,"commit":null}')).toContain("OK BACKUP binary v1.26.5");
    expect(BUILD).toContain('cp -f "$INSTALL_SHARE/BUILD_INFO.bak" "$INSTALL_SHARE/BUILD_INFO"');
    expect(BUILD).toContain("new binary failed self-test; running the BACKUP binary");
  });

  test("build stamp: written at binary build, installed with the deploy time", () => {
    expect(BUILD).toContain('write_build_info "$BIN_OUT_DIR/BUILD_INFO"');
    expect(BUILD).toContain("install_build_info || true");
    const out = join(tmp, "BUILD_INFO");
    const r = spawnSync("bash", ["-c", `ROOT=${JSON.stringify(REPO)}\n${fn("write_build_info")}\nwrite_build_info ${JSON.stringify(out)}`], { encoding: "utf8" });
    expect(r.status).toBe(0);
    const info = JSON.parse(readFileSync(out, "utf8"));
    expect(info.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(info.builtAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});

describe("/api/version build info", () => {
  test("reads commit, build and deploy time from BUILD_INFO; invalid commit is null", () => {
    const p = join(BUNDLE_ROOT, "BUILD_INFO");
    let existed = false;
    try {
      existed = !!readFileSync(p, "utf8");
    } catch {
      /* none */
    }
    if (existed) return; // never overwrite a real stamp
    try {
      writeFileSync(p, JSON.stringify({ commit: "0123456789abcdef0123456789abcdef01234567", builtAt: "2026-12-06T03:00:00Z", deployedAt: "2026-12-06T03:05:00Z" }));
      expect(readBuildInfo()).toEqual({
        commit: "0123456789abcdef0123456789abcdef01234567",
        builtAt: "2026-12-06T03:00:00Z",
        deployedAt: "2026-12-06T03:05:00Z",
      });
      writeFileSync(p, JSON.stringify({ commit: "not-a-sha" }));
      expect(readBuildInfo().commit).toBeNull();
    } finally {
      rmSync(p, { force: true });
    }
  });

  test("the route returns the stamp fields", () => {
    const app = readFileSync(join(REPO, "server/src/app.ts"), "utf8");
    expect(app).toContain("c.json({ version: readVersion(), backup: isBackupBinary(), ...readBuildInfo() })");
  });
});
