/**
 * 1.26 (21) — bot sides (devcon1 / personal / unassigned) pick the Chrome
 * profile: one per side, isolated for unassigned, own on request; Agent chat
 * and MCP keep the operator's shared profile. Migration guesses sides and
 * never deletes the shared profile.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../../src/config";
import {
  _resetBotsStoreForTests,
  botBrowserProfileKey,
  botSideMigrationReport,
  botSideReport,
  buildBotPromptContext,
  createBot,
  getBot,
  inferBotSide,
  listBotRoster,
  updateBot,
} from "../../src/bots";
import { botBrowserProfileDir } from "../../src/browser_session";
import { duplicateBot } from "../../src/bot_clone";

describe("bot sides", () => {
  beforeEach(() => _resetBotsStoreForTests());

  test("inference from names, labels, rooms and instructions", () => {
    expect(inferBotSide({ name: "DevCon1 Developer" })).toBe("devcon1");
    expect(inferBotSide({ name: "Manny" })).toBe("devcon1");
    expect(inferBotSide({ name: "QA Tester Ana", label: "QA Tester" })).toBe("devcon1");
    expect(inferBotSide({ name: "Home Life Advisor" })).toBe("personal");
    expect(inferBotSide({ name: "Chief · Trading Desk" })).toBe("personal");
    expect(inferBotSide({ name: "Scout" })).toBe("personal");
    expect(inferBotSide({ name: "Helper" }, ["Development Team"])).toBe("devcon1");
    expect(inferBotSide({ name: "Helper" }, ["Live Trading Floor"])).toBe("personal");
    expect(inferBotSide({ name: "Helper", instructions: "Track the household budget." })).toBe("personal");
    expect(inferBotSide({ name: "Helper" })).toBe("unassigned");
    expect(inferBotSide({ name: "DevCon1 Trading" })).toBe("unassigned"); // both → ask
  });

  test("profile key: side profile, isolated when unassigned, own on request — never the shared one", () => {
    expect(botBrowserProfileKey({ id: "aaaaaa1111", side: "devcon1" })).toBe("side-devcon1");
    expect(botBrowserProfileKey({ id: "aaaaaa1111", side: "personal" })).toBe("side-personal");
    expect(botBrowserProfileKey({ id: "aaaaaa1111", side: "unassigned" })).toBe("aaaaaa1111");
    expect(botBrowserProfileKey({ id: "aaaaaa1111" })).toBe("aaaaaa1111");
    expect(botBrowserProfileKey({ id: "aaaaaa1111", side: "devcon1", browserProfile: "own" })).toBe("aaaaaa1111");
    const d = botBrowserProfileDir("side-devcon1");
    const p = botBrowserProfileDir("side-personal");
    expect(d).not.toBe(p);
    expect(d.endsWith(join("browser", "profiles", "side-devcon1"))).toBe(true);
    expect(() => botBrowserProfileDir("side-other")).toThrow();
  });

  test("set, validate, report, prompt, duplicate keeps side", async () => {
    const a = await createBot({ name: "Alpha", side: "devcon1" });
    const b = await createBot({ name: "Bravo" });
    expect(a.side).toBe("devcon1");
    expect(b.side).toBe("unassigned");
    expect(() => updateBot(b.id, { side: "work" })).toThrow(/side must be/);
    updateBot(b.id, { side: "personal" });
    expect(getBot(b.id)!.side).toBe("personal");
    expect(buildBotPromptContext(a.id)).toContain("DevCon1 Chrome profile");
    expect(buildBotPromptContext(b.id)).toContain("personal Chrome profile");
    const c = await createBot({ name: "Charlie" });
    expect(buildBotPromptContext(c.id)).toContain("isolated to you");
    expect(botSideReport()).toEqual({ devcon1: ["Alpha"], personal: ["Bravo"], unassigned: ["Charlie"] });
    const dup = await duplicateBot(a.id, {}, () => ["Alpha"]);
    expect(dup.bot.side).toBe("devcon1");
  });

  test("migration guesses sides once, folds 'shared' into side mode, and never deletes the shared profile", async () => {
    // Shared operator profile with a cookie in it.
    const shared = join(RUNTIME_DIR, "browser", "profile");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "Cookies"), "operator-session");
    // An old store (no side fields, no migration flag).
    const now = Date.now();
    const mk = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
      id, name, slug: name.replace(/\W+/g, "-"), color: "#000", avatar: "X", instructions: "",
      pinned: false, hidden: false, projectId: `hb-bot-${id}`, workspacePath: `/tmp/${id}`,
      primaryChatId: "c", skills: { browser: true }, createdAt: now, updatedAt: now, ...extra,
    });
    writeFileSync(
      join(RUNTIME_DIR, "bots.json"),
      JSON.stringify({
        version: 1,
        levelsMigratedV1252: true,
        sections: [],
        bots: [
          mk("aaaaaa0001", "DevCon1 QA Manager"),
          mk("aaaaaa0002", "Home Life Advisor", { browserProfile: "shared" }),
          mk("aaaaaa0003", "Moses"),
          mk("aaaaaa0004", "Helper", { side: "personal" }),
          mk("aaaaaa0005", "Writer"),
        ],
        groups: [{ id: "g", name: "Development Team", botIds: ["aaaaaa0005", "aaaaaa0001"], projectId: "p", chatId: "c", createdAt: now, updatedAt: now }],
        sharedMemory: [],
        memoryByBotId: {},
      }),
    );
    const roster = listBotRoster({ includeHidden: true }).bots;
    const side = (n: string) => roster.find((b) => b.name === n)!.side;
    expect(side("DevCon1 QA Manager")).toBe("devcon1");
    expect(side("Home Life Advisor")).toBe("personal");
    expect(side("Moses")).toBe("unassigned");
    expect(side("Helper")).toBe("personal"); // kept
    expect(side("Writer")).toBe("devcon1"); // from its room
    expect(roster.find((b) => b.name === "Home Life Advisor")!.browserProfile).toBeUndefined();
    const rep = botSideMigrationReport();
    expect(rep.unassigned).toEqual(["Moses"]);
    expect(rep.guessed["Helper"]).toBeUndefined();
    // Runs once: a later manual change sticks.
    updateBot("aaaaaa0003", { side: "devcon1" });
    expect(getBot("aaaaaa0003")!.side).toBe("devcon1");
    expect(JSON.parse(readFileSync(join(RUNTIME_DIR, "bots.json"), "utf8")).sidesMigrated).toBe(true);
    // Shared operator profile untouched.
    expect(existsSync(join(shared, "Cookies"))).toBe(true);
    expect(readFileSync(join(shared, "Cookies"), "utf8")).toBe("operator-session");
  });

  test("seat browser actor uses the side profile; Agent chat / MCP stay on the shared profile", async () => {
    const { buildHomebaseTools } = await import("../../src/homebase_tools");
    const bs = await import("../../src/browser_session");
    await bs.__resetBrowserSessionForTests();
    const bot = await createBot({ name: "SideSeat", side: "personal" });
    const seat = buildHomebaseTools(bot.projectId, false, { chatId: "c" }, "cursor");
    // release is unleased but resolves the actor; use a leased tool that fails fast without Chrome.
    const status = seat.homebase_browser_close;
    expect(status).toBeDefined();
    if (status) {
      await status.execute({});
      expect(bs._browserActiveProfileForTests().owner).toBe("side-personal");
    }
    bs.browserReleaseDriver();
    const agent = buildHomebaseTools("some-project", false, { chatId: "c" }, "cursor");
    expect(agent.homebase_browser_close).toBeDefined();
    if (agent.homebase_browser_close) {
      await agent.homebase_browser_close.execute({});
      expect(bs._browserActiveProfileForTests().owner).toBeNull();
    }
    bs.browserReleaseDriver();
    await bs.__resetBrowserSessionForTests();
  });
});
