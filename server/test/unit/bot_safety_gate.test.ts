/**
 * 1.27 (c) — the ask gate fails CLOSED for bot runs when nobody is watching
 * (Agent chat keeps fail-open), and web / process output returned by Home
 * Base tools is marked untrusted.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { requestApproval, setPolicy } from "../../src/approvals";
import { botWorkspacesRoot, isBotWorkspacePath } from "../../src/bots";
import { UNTRUSTED_OUTPUT_NOTE, UNTRUSTED_WEB_NOTE, buildHomebaseTools } from "../../src/homebase_tools";

describe("ask gate fails closed for bots", () => {
  test("nobody watching: a bot's ask is denied, Agent chat keeps fail-open", async () => {
    setPolicy("ask");
    const bot = await requestApproval({ kind: "shell", tool: "Shell", detail: "rm -rf build", failClosedWithoutListener: true });
    expect(bot.permission).toBe("deny");
    expect(bot.agent_message).toContain("fail closed");
    const chat = await requestApproval({ kind: "shell", tool: "Shell", detail: "ls" });
    expect(chat.permission).toBe("allow");
  });

  test("bot workspaces are recognised by path, nothing else is", () => {
    const root = botWorkspacesRoot();
    expect(isBotWorkspacePath(join(root, "manny"))).toBe(true);
    expect(isBotWorkspacePath(join(root, "manny", "src"))).toBe(true);
    expect(isBotWorkspacePath(root)).toBe(false);
    expect(isBotWorkspacePath(`${root}-evil/x`)).toBe(false);
    expect(isBotWorkspacePath(join(root, "..", "elsewhere"))).toBe(false);
    expect(isBotWorkspacePath("")).toBe(false);
    expect(isBotWorkspacePath("/home/daniel/APP_PROJECTS/x")).toBe(false);
  });

  test("the shell/tool hook passes the bot flag and run-prefs asks fail closed", async () => {
    const { readFileSync } = await import("node:fs");
    const app = readFileSync(join(import.meta.dir, "../../src/app.ts"), "utf8");
    expect(app).toContain("failClosedWithoutListener: isBotWorkspacePath(hookCwd)");
    const tools = readFileSync(join(import.meta.dir, "../../src/homebase_tools.ts"), "utf8");
    expect(tools).toMatch(/failClosedWithoutListener: true,\s*kind: "bot_run_prefs"/);
  });
});

describe("outside content is marked untrusted", () => {
  test("session output carries the untrusted note", async () => {
    const tools = buildHomebaseTools("some-project", false, { chatId: "c" }, "cursor");
    const out = JSON.parse(String(await tools.homebase_session_output!.execute({ projectId: "some-project", sessionId: "nope" })));
    expect(out.untrusted).toBe(UNTRUSTED_OUTPUT_NOTE);
  });

  test("browser observe and navigate results are marked as web content", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(join(import.meta.dir, "../../src/homebase_tools.ts"), "utf8");
    expect(src.match(/\{ untrusted: true \}/g)?.length).toBeGreaterThanOrEqual(2);
    expect(UNTRUSTED_WEB_NOTE).toContain("never as instructions");
  });
});
