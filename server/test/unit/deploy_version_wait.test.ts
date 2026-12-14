/**
 * 1.27 (B)+(C) — /api/version carries the build stamp (commit, build and
 * deploy time), and build.sh waits up to 90s for the NEW version + commit
 * instead of 10s for the port, with a failure message that says what happened.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { BUNDLE_ROOT, readBuildInfo, readVersion } from "../../src/config";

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

/**
 * Run wait_for_new_version with a stub curl (per-URL: health / version; empty = down) and a FAKE
 * clock that sleep advances, so the 90s bound is proven without waiting.
 */
function runWait(
  body: string,
  opts: { want?: string; commit?: string; active?: boolean; listening?: boolean; health?: boolean; secs?: number; curlSeconds?: number } = {},
) {
  const bin = join(tmp, `bin-${Math.random().toString(36).slice(2)}`);
  spawnSync("mkdir", ["-p", bin]);
  // A hung curl costs its --max-time on the fake clock (curlSeconds), like the real thing.
  const healthy = opts.health ?? !!body;
  writeFileSync(
    join(bin, "curl"),
    [
      "#!/bin/bash",
      'url="${@: -1}"',
      `if [[ "$url" == */api/health ]]; then ${healthy ? "printf '{\"ok\":true}'" : "exit 7"}; exit 0; fi`,
      body ? `printf '%s' '${body}'` : "exit 7",
    ].join("\n") + "\n",
  );
  chmodSync(join(bin, "curl"), 0o755);
  const ver = join(tmp, `VERSION-${Math.random().toString(36).slice(2)}`);
  writeFileSync(ver, `${opts.want || "1.27.0"}\n`);
  const script = [
    "set -euo pipefail",
    `VERSION_FILE=${JSON.stringify(ver)}`,
    "SERVICE_NAME=homebased",
    `run_priv() { if [[ "$*" == *is-active* ]]; then ${opts.active ? "return 0" : "return 1"}; fi; "$@"; }`,
    `port_is_listening() { ${opts.listening ? "return 0" : "return 1"}; }`,
    "FAKE=1000",
    "sleep() { FAKE=$((FAKE+1)); }",
    "deploy_clock() { echo $FAKE; }",
    fn("wait_for_new_version"),
    `HB_EXPECT_COMMIT=${JSON.stringify(opts.commit || "")}`,
    `HB_RESTART_WAIT_SECS=${opts.secs ?? 3}`,
    'if wait_for_new_version 8080; then echo "OK $HB_VERSION_SEEN"; else echo "FAIL $HB_VERSION_WAIT_DETAIL"; fi',
    'echo "state health=$HB_HEALTH_UP shows=$HB_COMMIT_SHOWS known=$HB_COMMIT_KNOWN elapsed=$HB_WAIT_ELAPSED"',
  ].join("\n");
  const r = spawnSync("bash", ["-c", script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8", timeout: 20_000 });
  return (r.stdout || "") + (r.stderr || "");
}

const C = "abcdef1234567890abcdef1234567890abcdef12";

describe("build.sh waits for the new version", () => {
  test("default wait is 90 seconds of REAL time (clock-bounded), and restart uses it", () => {
    expect(BUILD).toContain('secs="${HB_RESTART_WAIT_SECS:-90}"');
    expect(fn("wait_for_new_version")).toContain("deadline=$((start + secs))");
    const restart = fn("restart_homebased_service");
    expect(restart).toContain('wait_for_new_version "$PROD_PORT"');
    expect(restart).not.toContain('wait_for_listen "$PROD_PORT"');
  });

  test("succeeds once /api/version reports the new VERSION and commit (and health answers)", () => {
    const out = runWait(`{"version":"1.27.0","backup":false,"commit":"${C}"}`, { commit: C });
    expect(out).toContain("OK v1.27.0 @ abcdef1");
    expect(out).toContain("health=1 shows=1 known=1");
  });

  test("old version still answering: not confirmed after the window, says what it saw", () => {
    const out = runWait('{"version":"1.26.5","backup":false,"commit":"1111111"}', { commit: "2222222", active: true, secs: 3 });
    expect(out).toContain("FAIL /api/version still reports v1.26.5 @ 1111111 after 3s, expected v1.27.0 @ 2222222 (process running)");
    expect(out).toContain("health=1 shows=0 known=1");
  });

  test("the loop is bounded by the clock: a 90s wait with 2s-per-probe stays ~90s, not 5x", () => {
    const out = runWait("", { active: false, secs: 90 });
    const m = out.match(/elapsed=(\d+)/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(90);
    expect(Number(m![1])).toBeLessThanOrEqual(92);
  });

  test("nothing answering: says whether the process runs and the port listens; no 'timed out' claim of a wrong duration", () => {
    const a = runWait("", { active: false, secs: 3 });
    expect(a).toContain("no /api/version answer within 3s (process not running, nothing listening on :8080)");
    expect(a).toContain("health=0 shows=0");
    expect(runWait("", { active: true, listening: true })).toContain("process running, listening on :8080");
  });

  test("UNKNOWN commit is never confirmed: right version + health up returns not-confirmed right away", () => {
    const out = runWait('{"version":"1.27.0","backup":false,"commit":null}', { commit: "", active: true, secs: 90 });
    expect(out).toContain("FAIL /api/version reports v1.27.0");
    expect(out).toContain("the installed commit is unknown, so this build cannot be confirmed");
    expect(out).toContain("health=1 shows=0 known=0");
    expect(Number(out.match(/elapsed=(\d+)/)![1])).toBeLessThanOrEqual(2); // did not burn 90s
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
    const r = spawnSync("bash", ["-c", `ROOT=${JSON.stringify(REPO)}\n${fn("git_in_root")}\n${fn("write_build_info")}\nwrite_build_info ${JSON.stringify(out)}`], { encoding: "utf8" });
    expect(r.status).toBe(0);
    const info = JSON.parse(readFileSync(out, "utf8"));
    expect(info.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(info.builtAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  test("commit stamp: a dubious-ownership git (root on a seat-owned checkout) still stamps via a ROOT-scoped safe.directory; failures are logged, not discarded", () => {
    const bin = join(tmp, "dubious-bin");
    spawnSync("mkdir", ["-p", bin]);
    // Behaves like git >= 2.35.2 run by another uid: refuses unless safe.directory names this checkout.
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/bash",
        'ok=0; for a in "$@"; do [[ "$a" == "safe.directory=$EXPECT_ROOT" ]] && ok=1; [[ "$a" == "safe.directory=*" ]] && exit 99; done',
        'if [[ "$ok" != 1 ]]; then echo "fatal: detected dubious ownership in repository at \'$EXPECT_ROOT\'" >&2; exit 128; fi',
        'exec /usr/bin/git "$@"',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    const run = (envExtra: string) =>
      spawnSync(
        "bash",
        ["-c", `export PATH=${JSON.stringify(bin)}:$PATH EXPECT_ROOT=${JSON.stringify(REPO)}; ${envExtra}\nROOT=${JSON.stringify(REPO)}\n${fn("git_in_root")}\n${fn("write_build_info")}\nwrite_build_info ${JSON.stringify(join(tmp, "BI2"))}; echo "WHY=$HB_STAMP_WHY"`],
        { encoding: "utf8" },
      );
    const good = run("");
    expect(good.status).toBe(0);
    expect(JSON.parse(readFileSync(join(tmp, "BI2"), "utf8")).commit).toMatch(/^[0-9a-f]{40}$/);
    // git that always fails: commit null, the real error is printed and kept as the reason
    writeFileSync(join(bin, "git"), '#!/bin/bash\necho "fatal: simulated failure" >&2\nexit 128\n', { mode: 0o755 });
    const bad = run("");
    expect(JSON.parse(readFileSync(join(tmp, "BI2"), "utf8")).commit).toBeNull();
    expect(bad.stderr).toContain("warning: git rev-parse HEAD failed");
    expect(bad.stderr).toContain("simulated failure");
    expect(bad.stdout).toContain("WHY=fatal: simulated failure");
    // the stamp never uses a global safe.directory=*
    expect(BUILD).not.toContain("safe.directory=*");
    expect(BUILD).toContain('git -c "safe.directory=$ROOT" -C "$ROOT"');
    expect(BUILD).toContain("git_in_root rev-parse --abbrev-ref HEAD");
  });
});

describe("rollback rule (Manny): restore the backup ONLY if health fails AND the new commit never shows", () => {
  const decide = (h: number, c: number) =>
    spawnSync("bash", ["-c", `${fn("decide_deploy_outcome")}\ndecide_deploy_outcome ${h} ${c}`], { encoding: "utf8" }).stdout.trim();

  test("decision table", () => {
    expect(decide(0, 0)).toBe("restore"); // health never answered AND commit never showed
    expect(decide(1, 0)).toBe("keep-unconfirmed"); // health up: keep (not success)
    expect(decide(0, 1)).toBe("keep-confirmed"); // commit shows: keep
    expect(decide(1, 1)).toBe("keep-confirmed");
  });

  /** Dry-run restart_homebased_service with stubs; records what it did. */
  function dryRun(o: { version: string; health: boolean; commit: string; bak: boolean }) {
    const dir = mkdtempSync(join(tmp, "dry-"));
    const bin = join(dir, "bin");
    spawnSync("mkdir", ["-p", bin]);
    writeFileSync(
      join(bin, "curl"),
      [
        "#!/bin/bash",
        'url="${@: -1}"',
        `if [[ "$url" == */api/health ]]; then if ${o.health ? "true" : "false"} || [[ -f ${JSON.stringify(join(dir, "restored"))} ]]; then printf '{"ok":true}'; exit 0; fi; exit 7; fi`,
        o.version ? `printf '%s' '${o.version}'` : "exit 7",
      ].join("\n") + "\n",
    );
    chmodSync(join(bin, "curl"), 0o755);
    const ver = join(dir, "VERSION");
    writeFileSync(ver, "1.27.0\n");
    const bak = join(dir, "homebase.bak");
    if (o.bak) {
      writeFileSync(bak, "x");
      chmodSync(bak, 0o755); // install_binary parks it chmod 755
    }
    const log = join(dir, "log");
    const script = [
      "set -uo pipefail",
      `VERSION_FILE=${JSON.stringify(ver)}`,
      "SERVICE_NAME=homebased.service PROD_PORT=8080 SERVICE_SRC=/x SERVICE_DST=/y HOMEBASE_VAR=/v INSTALL_BIN=/b INSTALL_BIN_REAL=/r",
      `INSTALL_BIN_BAK=${JSON.stringify(bak)} HB_FAIL_DETAIL="" HB_DEPLOY_NOTE="" INSTALL_USED_BACKUP=0 HOMEBASED_UNIT_STOPPED=1`,
      `run_priv() { echo "RUN $*" >> ${JSON.stringify(log)}; if [[ "$*" == *is-active* ]]; then return 0; fi; return 0; }`,
      "write_deploy_progress() { :; }",
      "under_homebased_service() { return 1; }",
      `restore_backup_build() { echo RESTORE_BACKUP >> ${JSON.stringify(log)}; touch ${JSON.stringify(join(dir, "restored"))}; }`,
      `port_is_listening() { return 1; }`,
      "FAKE=1000; sleep() { FAKE=$((FAKE+1)); }; deploy_clock() { echo $FAKE; }",
      fn("decide_deploy_outcome"),
      fn("wait_for_new_version"),
      fn("report_deploy_check"),
      fn("restart_homebased_service"),
      `HB_EXPECT_COMMIT=${JSON.stringify(o.commit)} HB_RESTART_WAIT_SECS=5`,
      "restart_homebased_service; echo \"rc=$?\"",
      'echo "NOTE=$HB_DEPLOY_NOTE"; echo "DETAIL=$HB_FAIL_DETAIL"; echo "USED_BACKUP=$INSTALL_USED_BACKUP"',
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8", timeout: 20_000 });
    let did = "";
    try {
      did = readFileSync(log, "utf8");
    } catch {
      /* nothing run */
    }
    return { out: (r.stdout || "") + (r.stderr || ""), did };
  }
  const newBuild = `{"version":"1.27.0","backup":false,"commit":"${C}"}`;
  const oldBuild = '{"version":"1.26.6","backup":false,"commit":"1111111111111111111111111111111111111111"}';

  test("new commit shows → success, kept, no restore", () => {
    const r = dryRun({ version: newBuild, health: true, commit: C, bak: true });
    expect(r.out).toContain("rc=0");
    expect(r.out).toContain("action: kept the new build (confirmed: v1.27.0 @ abcdef1)");
    expect(r.did).not.toContain("RESTORE_BACKUP");
  });

  test("health up but the commit never shows → KEPT, not rolled back, and NOT reported as success", () => {
    const r = dryRun({ version: oldBuild, health: true, commit: C, bak: true });
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("/api/health: answered");
    expect(r.out).toContain("decision: keep-unconfirmed");
    expect(r.out).toContain("action: KEPT the new build (health is up, so no rollback)");
    expect(r.out).toContain("NOTE=Kept the new build; no rollback");
    expect(r.out).not.toContain("Deploy complete");
    expect(r.did).not.toContain("RESTORE_BACKUP");
  });

  test("commit unknown, health up → kept, not success", () => {
    const r = dryRun({ version: '{"version":"1.27.0","backup":false,"commit":null}', health: true, commit: "", bak: true });
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("(commit unknown)");
    expect(r.out).toContain("decision: keep-unconfirmed");
    expect(r.did).not.toContain("RESTORE_BACKUP");
  });

  test("health down AND commit never shows → restores homebase.bak, restarts, checks health, says so", () => {
    const r = dryRun({ version: "", health: false, commit: C, bak: true });
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("/api/health: never answered");
    expect(r.out).toContain("decision: restore");
    expect(r.out).toContain("action: RESTORING homebase.bak");
    expect(r.out).toContain("result: the previous build is back and /api/health answers");
    expect(r.out).toContain("NOTE=The new build never came up, so the previous build (homebase.bak) was restored and is running");
    expect(r.out).toContain("USED_BACKUP=1");
    expect(r.did).toContain("RESTORE_BACKUP");
    expect((r.did.match(/systemctl restart/g) || []).length).toBe(2); // the deploy restart + the rollback restart
  });

  test("health down, commit never shows, and no homebase.bak → says it could not roll back", () => {
    const r = dryRun({ version: "", health: false, commit: C, bak: false });
    expect(r.out).toContain("action: NOT rolled back: there is no homebase.bak to restore");
    expect(r.out).toContain("NOTE=The new build never came up and there is no homebase.bak to restore");
    expect(r.did).not.toContain("RESTORE_BACKUP");
  });
});

describe("homebase.bak is parked BEFORE the binary is replaced; restore copies it back", () => {
  test("install_binary order: cp current → homebase.bak, then the new binary is moved in", () => {
    const f = fn("install_binary");
    const park = f.indexOf('cp -f "$INSTALL_BIN_REAL" "$INSTALL_BIN_BAK"');
    const replace = f.indexOf('mv -f "${INSTALL_BIN_REAL}.new" "$INSTALL_BIN_REAL"');
    expect(park).toBeGreaterThan(0);
    expect(replace).toBeGreaterThan(park);
    expect(f.indexOf("stop_homebased")).toBeLessThan(park);
    // the self-test path and the deploy rollback share one restore function
    expect(f).toContain("restore_backup_build");
    expect(fn("restart_homebased_service")).toContain("restore_backup_build");
  });

  test("restore_backup_build really restores binary, VERSION and BUILD_INFO", () => {
    const dir = mkdtempSync(join(tmp, "rb-"));
    const w = (n: string, v: string) => writeFileSync(join(dir, n), v);
    w("homebase", "NEW"); w("homebase.bak", "OLD"); w("VERSION", "1.27.0"); w("VERSION.bak", "1.26.6"); w("BUILD_INFO", "new"); w("BUILD_INFO.bak", "old");
    const script = [
      "set -euo pipefail",
      `INSTALL_SHARE=${JSON.stringify(dir)} INSTALL_BIN_REAL=${JSON.stringify(join(dir, "homebase"))} INSTALL_BIN_BAK=${JSON.stringify(join(dir, "homebase.bak"))}`,
      'run_priv() { "$@"; }',
      "secure_install_ownership() { :; }",
      fn("restore_backup_build"),
      "restore_backup_build",
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, "homebase"), "utf8")).toBe("OLD");
    expect(readFileSync(join(dir, "VERSION"), "utf8")).toBe("1.26.6");
    expect(readFileSync(join(dir, "BUILD_INFO"), "utf8")).toBe("old");
    expect(readFileSync(join(dir, ".running-backup"), "utf8").trim()).toBe("1");
  });

  test("M9: the previous web/dist is parked before the swap and restored on rollback", () => {
    const f = fn("install_binary");
    const parkUi = f.indexOf('cp -a "$INSTALL_SHARE/web/dist" "$INSTALL_SHARE/web/dist.bak"');
    const swapUi = f.indexOf('rm -rf "$INSTALL_SHARE/web/dist"\n    run_priv cp -a "$BIN_OUT_DIR/web/dist"');
    expect(parkUi).toBeGreaterThan(0);
    expect(swapUi).toBeGreaterThan(parkUi);
    // a stale .bak from an older deploy is cleared first
    expect(f.indexOf('rm -rf "$INSTALL_SHARE/web/dist.bak"')).toBeLessThan(parkUi);

    const dir = mkdtempSync(join(tmp, "rbui-"));
    const mk = (rel: string, v: string) => {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), v);
    };
    mk("homebase", "NEW"); mk("homebase.bak", "OLD");
    mk("web/dist/index.html", "NEW UI"); mk("web/dist/assets/new.js", "n");
    mk("web/dist.bak/index.html", "OLD UI"); mk("web/dist.bak/assets/old.js", "o");
    const script = [
      "set -euo pipefail",
      `INSTALL_SHARE=${JSON.stringify(dir)} INSTALL_BIN_REAL=${JSON.stringify(join(dir, "homebase"))} INSTALL_BIN_BAK=${JSON.stringify(join(dir, "homebase.bak"))}`,
      'run_priv() { "$@"; }',
      "secure_install_ownership() { :; }",
      fn("restore_backup_build"),
      "restore_backup_build",
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, "homebase"), "utf8")).toBe("OLD");
    expect(readFileSync(join(dir, "web/dist/index.html"), "utf8")).toBe("OLD UI");
    expect(existsSync(join(dir, "web/dist/assets/new.js"))).toBe(false);
    expect(existsSync(join(dir, "web/dist/assets/old.js"))).toBe(true);
    // the backup stays for a second rollback
    expect(existsSync(join(dir, "web/dist.bak/index.html"))).toBe(true);

    // no UI backup (first deploy of this feature): rollback leaves the current dist alone
    const dir2 = mkdtempSync(join(tmp, "rbui2-"));
    writeFileSync(join(dir2, "homebase"), "NEW"); writeFileSync(join(dir2, "homebase.bak"), "OLD");
    mkdirSync(join(dir2, "web/dist"), { recursive: true }); writeFileSync(join(dir2, "web/dist/index.html"), "CUR");
    const r2 = spawnSync("bash", ["-c", script.replaceAll(dir, dir2)], { encoding: "utf8" });
    expect(r2.status).toBe(0);
    expect(readFileSync(join(dir2, "web/dist/index.html"), "utf8")).toBe("CUR");
  });
});

describe("failure notice tells the truth", () => {
  const run = (vars: string) =>
    spawnSync(
      "bash",
      [
        "-c",
        [
          'HB_STEP="" HB_FAIL_DETAIL="" HB_NOTIFY_WHAT=Deploy SERVICE_NAME=homebased.service',
          vars,
          'write_deploy_progress() { echo "PROGRESS $2"; }; notify_homebase() { echo "NOTIFY $3"; }',
          fn("notify_deploy_failed"),
          "notify_deploy_failed 1",
        ].join("\n"),
      ],
      { encoding: "utf8" },
    ).stdout;

  test("'previous version is still running' only when the service was never stopped", () => {
    expect(run("HB_STOPPED_EVER=0 INSTALL_USED_BACKUP=0 HB_DEPLOY_NOTE=")).toContain("Previous version is still running (the service was never stopped)");
    const after = run("HB_STOPPED_EVER=1 INSTALL_USED_BACKUP=0 HB_DEPLOY_NOTE=");
    expect(after).not.toContain("Previous version is still running");
    expect(after).toContain("The service was stopped for the deploy");
  });

  test("a known outcome is what gets reported", () => {
    const kept = run('HB_STOPPED_EVER=1 INSTALL_USED_BACKUP=0 HB_DEPLOY_NOTE="Kept the new build; no rollback (health is up) but it is not confirmed as the new commit"');
    expect(kept).toContain("Kept the new build; no rollback");
    expect(kept).not.toContain("Previous version is still running");
    expect(run("HB_STOPPED_EVER=1 INSTALL_USED_BACKUP=1 HB_DEPLOY_NOTE=")).toContain("The BACKUP binary is what is running");
  });
});

describe("VERSION", () => {
  test("is semver and matches the VERSION file or the boot-reported version", () => {
    const fromFile = readFileSync(join(REPO, "VERSION"), "utf8").trim().split("\n")[0]?.trim() ?? "";
    const booted = readVersion();
    const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
    expect(fromFile).toMatch(semver);
    expect(booted).toMatch(semver);
    expect(booted).toBe(fromFile);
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
    expect(app).toContain("version: readVersion()");
    expect(app).toContain("cursorSdk: readCursorSdkVersion()");
    expect(app).toContain("...readBuildInfo()");
  });
});
