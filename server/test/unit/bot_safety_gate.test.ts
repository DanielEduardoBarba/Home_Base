/**
 * 1.27 (c) — the ask gate fails CLOSED for bot runs when nobody is watching
 * (Agent chat keeps fail-open), and web / process output returned by Home
 * Base tools is marked untrusted.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { _reloadApprovalPolicyForTests, _setUnattendedWaitForTests, listPending, requestApproval, resolveApproval, setPolicy } from "../../src/approvals";
import { botWorkspacesRoot, isBotWorkspacePath } from "../../src/bots";
import { UNTRUSTED_OUTPUT_NOTE, UNTRUSTED_WEB_NOTE, buildHomebaseTools } from "../../src/homebase_tools";

describe("ask gate fails closed for bots", () => {
  test("nobody watching: a bot's ask is queued as a card (not denied silently); Agent chat is held too (no fail-open)", async () => {
    setPolicy("ask");
    _setUnattendedWaitForTests(5_000);
    const waiting = requestApproval({ kind: "shell", tool: "Shell", detail: "rm -rf build", failClosedWithoutListener: true });
    await new Promise((r) => setTimeout(r, 30));
    const card = listPending().find((p) => p.tool === "Shell" && p.detail === "rm -rf build");
    expect(card).toBeDefined();
    resolveApproval(card!.id, true);
    expect((await waiting).permission).toBe("allow");
    const chat = await requestApproval({ kind: "shell", tool: "Shell", detail: "ls" });
    expect(chat.permission).toBe("deny"); // B: held as a 24 h card, never allowed with no UI
    _setUnattendedWaitForTests(null);
  });

  test("unattended ask: decline and expiry are final, the run is told, the operator is notified", async () => {
    setPolicy("ask");
    const { listNotifications } = await import("../../src/notifications");
    _setUnattendedWaitForTests(5_000);
    const declined = requestApproval({ kind: "shell", tool: "Shell", detail: "deploy now", failClosedWithoutListener: true });
    await new Promise((r) => setTimeout(r, 30));
    resolveApproval(listPending().find((p) => p.detail === "deploy now")!.id, false);
    const d = await declined;
    expect(d.permission).toBe("deny");
    expect(d.agent_message).toContain("final");
    _setUnattendedWaitForTests(40);
    const expired = await requestApproval({ kind: "shell", tool: "Shell", detail: "wire money", failClosedWithoutListener: true });
    expect(expired.permission).toBe("deny");
    expect(expired.agent_message).toContain("expired");
    expect(expired.agent_message).toContain("final");
    expect(listPending().some((p) => p.detail === "wire money")).toBe(false);
    const titles = listNotifications({ limit: 50 }).items.map((n) => n.title);
    expect(titles).toContain("A bot is waiting for your approval");
    expect(titles).toContain("A bot's approval expired");
    _setUnattendedWaitForTests(null);
  });

  test("the ask/auto setting survives a restart", () => {
    setPolicy("auto");
    expect(_reloadApprovalPolicyForTests()).toBe("auto");
    setPolicy("ask");
    expect(_reloadApprovalPolicyForTests()).toBe("ask");
  });

  test("Auto policy still allows without asking", async () => {
    setPolicy("auto");
    const r = await requestApproval({ kind: "shell", tool: "Shell", detail: "ls", failClosedWithoutListener: true });
    expect(r.permission).toBe("allow");
    setPolicy("ask");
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
