/**
 * Release checks for e4d246b: SDK pin, frozen install, boot health, app.ts, VERSION.
 * Does not call api.cursor.com.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const root = mkdtempSync(join(tmpdir(), "hb-qa-release-"));
process.env.HOMEBASE_HOME = root;
process.env.HOMEBASE_RUNTIME = join(root, ".runtime");
delete process.env.CURSOR_API_KEY;
delete process.env.HOMEBASE_TRUSTED_PROXIES;

const repo = join(import.meta.dir, "../..");

describe("2ce66f3 release checks", () => {
  test("VERSION is 1.27.2", async () => {
    const version = (await Bun.file(join(repo, "VERSION")).text()).trim();
    expect(version).toBe("1.27.2");
  });

  test("@cursor/sdk is exactly 1.4.2 in package.json and the lockfile", async () => {
    const pkg = JSON.parse(await Bun.file(join(repo, "server/package.json")).text()) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies["@cursor/sdk"]).toBe("1.4.2");
    const lock = await Bun.file(join(repo, "server/bun.lock")).text();
    expect(lock.includes("1.5.5")).toBe(false);
    expect(lock.includes("1.3.1")).toBe(false);
    expect(lock.includes("@cursor/sdk@1.4.2")).toBe(true);
    const installed = JSON.parse(
      await Bun.file(join(repo, "server/node_modules/@cursor/sdk/package.json")).text(),
    ) as { version: string };
    expect(installed.version).toBe("1.4.2");
  });

  test("build.sh installs server dependencies with --frozen-lockfile", async () => {
    const text = await Bun.file(join(repo, "build.sh")).text();
    expect(text.includes("bun install --frozen-lockfile")).toBe(true);
    expect(text.includes("refusing to install without --frozen-lockfile")).toBe(true);
    const serverFn = text.slice(text.indexOf("ensure_bun_server()"), text.indexOf("sdk_pin_min()"));
    expect(serverFn.includes("bun install)")).toBe(false);
    const visitor = text.slice(text.indexOf("setup_homevisitor_app()"), text.indexOf("maybe_setup_homevisitor_app"));
    expect(visitor.includes("bun install --frozen-lockfile")).toBe(true);
    expect(visitor.includes("&& bun install)")).toBe(false);
    const script = await Bun.file(join(repo, "scripts/build-homevisitor.sh")).text();
    expect(script.includes("bun install --frozen-lockfile")).toBe(true);
    expect(script.includes("\n    bun install\n") || script.includes("bun install\n")).toBe(false);
  });

  test("app.ts has no conflict markers and still exposes the bot approval hook", async () => {
    const app = await Bun.file(join(repo, "server/src/app.ts")).text();
    expect(app.includes("<<<<<<<")).toBe(false);
    expect(app.includes(">>>>>>>")).toBe(false);
    expect(app.includes('import { getBotHookPublicStatus } from "./bot_hooks"')).toBe(true);
    expect(app.includes("botApprovalHook: getBotHookPublicStatus()")).toBe(true);
    expect(app.includes("cloudAgents: cloudAgentsHealth()")).toBe(true);
    expect(app.includes("cursorSdk: readCursorSdkVersion()")).toBe(true);
    const entry = await Bun.file(join(repo, "server/src/entry.ts")).text();
    expect(entry.includes("selfCheckBotHooks")).toBe(true);
    const options = await Bun.file(join(repo, "server/src/sdk_agent_options.ts")).text();
    expect(options.includes("installBotHooks")).toBe(true);
    expect(options.includes('settingSources = ["project"]')).toBe(true);
    const cloud = await Bun.file(join(repo, "server/src/cloud_agents.ts")).text();
    expect(/from ["']@cursor\/sdk["']/.test(cloud)).toBe(false);
    expect(/require\(["']@cursor\/sdk["']\)/.test(cloud)).toBe(false);
  });

  test("boot health shows cloudAgents and cursorSdk 1.4.2", async () => {
    const { _resetCursorSdkVersionCacheForTests } = await import("../../server/src/cursor_sdk_version");
    _resetCursorSdkVersionCacheForTests();
    const { app } = await import("../../server/src/app");
    const res = await app.request(new Request("http://127.0.0.1/api/health"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      version?: string;
      cloudAgents?: { ok?: boolean; keyCheck?: string };
      cursorSdk?: string;
      botApprovalHook?: { ok?: boolean | null };
    };
    expect(body.version).toBe("1.27.2");
    expect(body.cloudAgents?.keyCheck).toBe("unknown");
    expect(body.cursorSdk).toBe("1.4.2");
    expect(body.botApprovalHook).toBeTruthy();
    const text = JSON.stringify(body);
    expect(text.includes("qa-cursor-key-marker")).toBe(false);
  });
});
