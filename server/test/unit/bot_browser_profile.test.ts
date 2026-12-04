/**
 * 1.26 (17) — per-bot Chrome profiles. A bot set to "own" drives the browser
 * on .runtime/browser/profiles/<botId>; everyone else (other bots, MCP,
 * Agent chat) on the shared profile. Switching happens under the driver
 * lease and keeps it. No real Chrome is launched here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  __resetBrowserSessionForTests,
  _browserActiveProfileForTests,
  botBrowserProfileDir,
  browserReleaseDriver,
  browserStatus,
  browserUseProfile,
  browserWithDriver,
  deleteBotBrowserProfile,
} from "../../src/browser_session";
import { _resetBotsStoreForTests, buildBotPromptContext, createBot, getBot, updateBot } from "../../src/bots";

describe("per-bot Chrome profiles", () => {
  beforeEach(async () => {
    await __resetBrowserSessionForTests();
    _resetBotsStoreForTests();
  });
  afterEach(async () => {
    browserReleaseDriver();
    await __resetBrowserSessionForTests();
  });

  test("profile dirs are per bot id, validated, and private (0700)", async () => {
    expect(() => botBrowserProfileDir("../etc")).toThrow();
    expect(() => botBrowserProfileDir("")).toThrow();
    const dir = botBrowserProfileDir("abc123def4");
    expect(dir.endsWith(join("browser", "profiles", "abc123def4"))).toBe(true);
    const r = await browserUseProfile("abc123def4");
    expect(r.switched).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(browserStatus().profileOwner).toBe("abc123def4");
    expect((await browserUseProfile("abc123def4")).switched).toBe(false);
    await browserUseProfile(null);
    expect(_browserActiveProfileForTests().owner).toBeNull();
    expect(String(browserStatus().profileDir).endsWith(join("browser", "profile"))).toBe(true);
  });

  test("lease: own-profile bot switches to its profile, shared actors switch back; lease kept", async () => {
    const seen: Array<string | null> = [];
    await browserWithDriver({ key: "bot:aaaaaa1111", name: "A", profileOwner: "aaaaaa1111" }, async () => {
      seen.push(_browserActiveProfileForTests().owner);
      expect((browserStatus().driver as { key: string } | null)?.key).toBe("bot:aaaaaa1111");
      return { ok: true };
    });
    browserReleaseDriver();
    await browserWithDriver({ key: "bot:bbbbbb2222", name: "B", profileOwner: null }, async () => {
      seen.push(_browserActiveProfileForTests().owner);
      return { ok: true };
    });
    browserReleaseDriver();
    await browserWithDriver({ key: "mcp:x", name: "MCP", profileOwner: null }, async () => {
      seen.push(_browserActiveProfileForTests().owner);
      return { ok: true };
    });
    expect(seen).toEqual(["aaaaaa1111", null, null]);
  });

  test("while one bot drives, another can't switch the profile under it", async () => {
    let release!: () => void;
    const holding = browserWithDriver({ key: "bot:aaaaaa1111", name: "A", profileOwner: "aaaaaa1111" }, () =>
      new Promise((r) => (release = () => r({ ok: true }))),
    );
    await Bun.sleep(10);
    const other = await browserWithDriver(
      { key: "bot:bbbbbb2222", name: "B", profileOwner: null },
      async () => ({ ok: true }),
      { waitMs: 50 },
    );
    expect(other.busy).toBe(true);
    expect(_browserActiveProfileForTests().owner).toBe("aaaaaa1111");
    release();
    await holding;
  });

  test("deleting a bot's profile removes its cookies and falls back to shared", async () => {
    await browserUseProfile("cccccc3333");
    const dir = botBrowserProfileDir("cccccc3333");
    writeFileSync(join(dir, "Cookies"), "session=1");
    await deleteBotBrowserProfile("cccccc3333");
    expect(existsSync(dir)).toBe(false);
    expect(_browserActiveProfileForTests().owner).toBeNull();
    await deleteBotBrowserProfile("../../nope"); // invalid id: no-op
  });

  test("bot setting: default shared, 'own' toggles, bad values refused, prompt says so", async () => {
    const bot = await createBot({ name: "Profiled" });
    expect(bot.browserProfile).toBeUndefined();
    expect(updateBot(bot.id, { browserProfile: "own" }).browserProfile).toBe("own");
    expect(buildBotPromptContext(bot.id)).toContain("YOUR OWN Chrome profile");
    expect(() => updateBot(bot.id, { browserProfile: "other" })).toThrow(/"side" or "own"/);
    expect(updateBot(bot.id, { browserProfile: "shared" }).browserProfile).toBeUndefined();
    expect(getBot(bot.id)!.browserProfile).toBeUndefined();
    expect(buildBotPromptContext(bot.id)).not.toContain("YOUR OWN Chrome profile");
  });
});
