/**
 * 1.27 — the Cursor SDK is pinned to a version that reports per-call usage
 * (model-call-completed), the lockfile is tracked, and build.sh installs when
 * the pin isn't met and fails the build if it still isn't.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const REPO = join(import.meta.dir, "../../..");
const BUILD = readFileSync(join(REPO, "build.sh"), "utf8");
const PKG = JSON.parse(readFileSync(join(REPO, "server/package.json"), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "hb-sdkpin-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const fn = (name: string) => {
  const s = BUILD.indexOf(`${name}() {`);
  expect(s).toBeGreaterThanOrEqual(0);
  return BUILD.slice(s, BUILD.indexOf("\n}\n", s) + 3);
};

function satisfied(pin: string, have: string | null): boolean {
  const dir = mkdtempSync(join(tmp, "d-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "@cursor/sdk": pin } }));
  if (have) {
    mkdirSync(join(dir, "node_modules/@cursor/sdk"), { recursive: true });
    writeFileSync(join(dir, "node_modules/@cursor/sdk/package.json"), JSON.stringify({ name: "@cursor/sdk", version: have }));
  }
  const script = ["sdk_pin_min", "installed_sdk_version", "sdk_pin_satisfied"].map(fn).join("\n") + `\nsdk_pin_satisfied ${JSON.stringify(dir)}`;
  return spawnSync("bash", ["-c", script]).status === 0;
}

describe("SDK pin", () => {
  test("package.json pins >= 1.5.5 and the lockfile is tracked", () => {
    const pin = String(PKG.dependencies["@cursor/sdk"]);
    expect(pin).toBe("^1.5.5");
    expect(readFileSync(join(REPO, ".gitignore"), "utf8")).toContain("!server/bun.lock");
    expect(readFileSync(join(REPO, "server/bun.lock"), "utf8")).toContain("@cursor/sdk@1.5");
  });

  test("the installed SDK meets the pin and really emits model-call-completed", () => {
    const v = JSON.parse(readFileSync(join(import.meta.dir, "../../node_modules/@cursor/sdk/package.json"), "utf8")).version as string;
    const [a, b, c] = v.split(".").map(Number);
    expect(a! * 1e6 + b! * 1e3 + c!).toBeGreaterThanOrEqual(1_005_005);
    const bundle = readFileSync(join(import.meta.dir, "../../node_modules/@cursor/sdk/dist/bundled/index.js"), "utf8");
    expect(bundle).toContain('type:"model-call-completed"');
  });

  test("build.sh decides: below the pin or missing = reinstall; at/above = fine", () => {
    expect(satisfied("^1.5.5", "1.3.1")).toBe(false);
    expect(satisfied("^1.5.5", "1.5.4")).toBe(false);
    expect(satisfied("^1.5.5", "1.5.5")).toBe(true);
    expect(satisfied("^1.5.5", "1.10.0")).toBe(true);
    expect(satisfied("^1.5.5", null)).toBe(false);
  });

  test("build.sh installs on lockfile/package.json change or a stale SDK, and fails if still wrong", () => {
    const ens = fn("ensure_bun_server");
    expect(ens).toContain('"$bun_dir/package.json" -nt "$stamp"');
    expect(ens).toContain('"$bun_dir/bun.lock" -nt "$stamp"');
    expect(ens).toContain("! sdk_pin_satisfied");
    expect(ens).toContain("refusing to build");
    expect(ens).toContain("exit 1");
    expect(ens).toContain("--frozen-lockfile");
  });
});
