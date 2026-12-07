/**
 * 1.27.2 — @cursor/sdk is pinned to exactly 1.4.2 (no caret). The lockfile is
 * tracked and build.sh installs with --frozen-lockfile only, then refuses to
 * build if the installed package is anything else. A caret range once floated
 * 1.3.1 → 1.5.5 and stalled bot IPC.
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
  test("package.json pins exactly 1.4.2 and the lock resolves 1.4.2", () => {
    const pin = String(PKG.dependencies["@cursor/sdk"]);
    expect(pin).toBe("1.4.2");
    expect(pin.startsWith("^") || pin.startsWith("~") || pin.startsWith(">")).toBe(false);
    expect(readFileSync(join(REPO, ".gitignore"), "utf8")).toContain("!server/bun.lock");
    const lock = readFileSync(join(REPO, "server/bun.lock"), "utf8");
    expect(lock).toContain('"@cursor/sdk": "1.4.2"');
    expect(lock).toContain("@cursor/sdk@1.4.2");
    expect(lock).not.toContain("@cursor/sdk@1.5");
    expect(lock).not.toContain("@cursor/sdk@1.3");
  });

  test("the installed SDK is exactly 1.4.2 and emits model-call-completed and onMcpAuthRequest", () => {
    const v = JSON.parse(readFileSync(join(import.meta.dir, "../../node_modules/@cursor/sdk/package.json"), "utf8")).version as string;
    expect(v).toBe("1.4.2");
    const bundle = readFileSync(join(import.meta.dir, "../../node_modules/@cursor/sdk/dist/bundled/index.js"), "utf8");
    expect(bundle).toContain('type:"model-call-completed"');
    expect(bundle).toContain("onMcpAuthRequest");
  });

  test("build.sh accepts only an exact match", () => {
    expect(satisfied("1.4.2", "1.4.2")).toBe(true);
    expect(satisfied("1.4.2", "1.4.1")).toBe(false);
    expect(satisfied("1.4.2", "1.4.3")).toBe(false);
    expect(satisfied("1.4.2", "1.5.5")).toBe(false);
    expect(satisfied("1.4.2", "1.3.1")).toBe(false);
    expect(satisfied("1.4.2", null)).toBe(false);
    // A caret in package.json still extracts 1.4.2; 1.5.5 must not satisfy it.
    expect(satisfied("^1.4.2", "1.5.5")).toBe(false);
  });

  test("build.sh installs with a frozen lockfile only and fails if the SDK is still wrong", () => {
    const ens = fn("ensure_bun_server");
    expect(ens).toContain('"$bun_dir/package.json" -nt "$stamp"');
    expect(ens).toContain('"$bun_dir/bun.lock" -nt "$stamp"');
    expect(ens).toContain("! sdk_pin_satisfied");
    expect(ens).toContain("refusing to build");
    expect(ens).toContain("exit 1");
    expect(ens).toContain("bun install --frozen-lockfile");
    expect(ens).not.toContain("|| bun install");
    expect(BUILD).not.toContain("bun install --frozen-lockfile || bun install");
  });
});
