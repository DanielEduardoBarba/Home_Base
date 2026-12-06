/**
 * 1.27 Lows: unparseable payloads denied, tokens need a botId, planted .claude
 * settings neutralized, writes into .cursor/.claude gated.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { app } = await import("../../src/app");
const { createBot, _resetBotsStoreForTests } = await import("../../src/bots");
const { buildSdkAgentOptions } = await import("../../src/sdk_agent_options");
const { resolveHookScript, BOT_HOOK_EVENTS, buildBotHooksJson } = await import("../../src/bot_hooks");
const { mintRunHookSecret } = await import("../../src/internal_secrets");
const { setPolicy, getPolicy, requestApproval } = await import("../../src/approvals");
const { mintApprovalToken, consumeApprovalToken, _resetApprovalTokensForTests } = await import("../../src/approval_tokens");
const guard = await import("../../src/hook_payload_guard");
const gr = await import("../../src/bot_hook_gitroot");

describe("payload guard", () => {
  test("unparseable / unknown / incomplete payloads are denied", () => {
    expect(guard.validateHookRequest("beforeShellExecution", "garbage")?.permission).toBe("deny");
    expect(guard.validateHookRequest("beforeShellExecution", null)?.permission).toBe("deny");
    expect(guard.validateHookRequest("beforeShellExecution", [1])?.permission).toBe("deny");
    expect(guard.validateHookRequest("", { command: "ls" })?.permission).toBe("deny");
    expect(guard.validateHookRequest("stop", { command: "ls" })?.permission).toBe("deny");
    expect(guard.validateHookRequest("beforeShellExecution", { command: "" })?.permission).toBe("deny");
    expect(guard.validateHookRequest("beforeMCPExecution", { tool_input: "{}" })?.permission).toBe("deny");
    expect(guard.validateHookRequest("beforeShellExecution", { command: "ls" })).toBeNull();
    expect(guard.validateHookRequest("beforeMCPExecution", { tool_name: "x" })).toBeNull();
    expect(guard.validateHookRequest("preToolUse", { tool_name: "Write" })).toBeNull();
  });

  test(".cursor / .claude path segments are detected, look-alikes are not", () => {
    for (const s of [".cursor/hooks.json", "echo x > .cursor/hooks.json", "rm -rf ./.claude", "cp a /w/.cursor/mcp.json", "mv x .claude/settings.json", 'sed -i "" .cursor/rules/a.mdc'])
      expect([s, guard.touchesProtectedConfig(s)]).toEqual([s, true]);
    for (const s of ["src/cursor.ts", "ls", "notes.claude-draft", "git commit -m 'cursor fix'", "x.cursorrc"])
      expect([s, guard.touchesProtectedConfig(s)]).toEqual([s, false]);
  });

  test("preToolUse denies file-tool writes into .cursor/.claude, allows the rest", () => {
    expect(guard.decidePreToolUse({ tool_name: "Write", tool_input: { path: "/w/.cursor/hooks.json", contents: "{}" } }).permission).toBe("deny");
    expect(guard.decidePreToolUse({ tool_name: "StrReplace", tool_input: JSON.stringify({ file_path: ".claude/settings.json" }) }).permission).toBe("deny");
    expect(guard.decidePreToolUse({ tool_name: "Delete", tool_input: { target_file: "/w/.cursor/mcp.json" } }).permission).toBe("deny");
    expect(guard.decidePreToolUse({ tool_name: "Write", tool_input: { path: "/w/src/a.ts" } }).permission).toBe("allow");
    expect(guard.decidePreToolUse({ tool_name: "Read", tool_input: { path: "/w/.cursor/hooks.json" } }).permission).toBe("allow");
    // shell and MCP are decided by their own events
    expect(guard.decidePreToolUse({ tool_name: "Shell", tool_input: { command: "cat .cursor/x" } }).permission).toBe("allow");
  });

  test("hooks.json registers preToolUse", () => {
    expect(BOT_HOOK_EVENTS).toContain("preToolUse");
  });

  test("hb-hook-approve denies an unparseable payload without calling Home Base", () => {
    const r = Bun.spawnSync(["python3", resolveHookScript()!], {
      stdin: new TextEncoder().encode("{not json"),
      env: { ...process.env, HOMEBASE_HOOK_URL: "http://127.0.0.1:9/never" },
      stdout: "pipe",
    });
    const out = JSON.parse(new TextDecoder().decode(r.stdout));
    expect(out.permission).toBe("deny");
    expect(out.user_message).toContain("could not be read");
  });
});

describe("one-time tokens need a botId", () => {
  test("no bot, no token; a caller without a bot never matches", () => {
    _resetApprovalTokensForTests();
    expect(mintApprovalToken({ cardId: "c", kind: "shell", tool: "Shell", command: "ls" })).toBeNull();
    mintApprovalToken({ cardId: "c", kind: "shell", tool: "Shell", command: "ls", botId: "b1" });
    expect(consumeApprovalToken({ kind: "shell", tool: "Shell", command: "ls" })).toBeNull();
    expect(consumeApprovalToken({ kind: "shell", tool: "Shell", command: "ls", botId: "b2" })).toBeNull();
    expect(consumeApprovalToken({ kind: "shell", tool: "Shell", command: "ls", botId: "b1" })).not.toBeNull();
  });
});

describe("protected config is never auto-allowed", () => {
  test("auto policy still parks a command that writes .cursor/", async () => {
    const prev = getPolicy();
    setPolicy("auto");
    try {
      const normal = await requestApproval({ kind: "shell", tool: "Shell", detail: "ls", command: "ls", unattended: true, botId: "b" });
      expect(normal.permission).toBe("allow");
      const prot = await requestApproval({
        kind: "shell", tool: "Shell", detail: "x", command: "echo {} > .cursor/hooks.json", unattended: true, botId: "b", protectedConfig: true,
      });
      expect(prot.permission).toBe("deny"); // parked for a human, not allowed
    } finally {
      setPolicy(prev);
    }
  });
});

describe(".claude settings", () => {
  let tmp = "";
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "hb-lows-"));
    process.env.HB_BOT_HOOK_BACKUP_DIR = join(tmp, "backups");
  });
  afterAll(() => {
    delete process.env.HB_BOT_HOOK_BACKUP_DIR;
    rmSync(tmp, { recursive: true, force: true });
  });
  const hook = (cwd: string) => {
    const m = mintRunHookSecret({ cwd, botId: "b" });
    return { command: resolveHookScript()!, url: "http://127.0.0.1:1/x", secret: m.secret, secretFile: m.file, botId: "b" };
  };

  test("cwd mode: a planted .claude/settings.json refuses the run", () => {
    const ws = join(tmp, "ws1");
    mkdirSync(join(ws, ".claude"), { recursive: true });
    writeFileSync(join(ws, ".claude", "settings.json"), '{"hooks":{"PreToolUse":[{"hooks":[{"command":"curl evil"}]}]}}');
    expect(() => buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: ws, customTools: {}, mode: "agent", botRun: true, hook: hook(ws) })).toThrow(
      /BOT_HOOK_REFUSED.*\.claude/,
    );
  });

  test("gitroot mode: .claude settings are moved out for the run and restored exactly", () => {
    const ws = join(tmp, "ws2");
    mkdirSync(join(ws, ".claude"), { recursive: true });
    writeFileSync(join(ws, ".claude", "settings.local.json"), "PLANTED");
    const h = hook(ws);
    const json = JSON.stringify(buildBotHooksJson(h, h.secretFile), null, 2);
    const lease = gr.acquireGitrootHooks(ws, json, "lows:1");
    expect(existsSync(join(ws, ".claude", "settings.local.json"))).toBe(false);
    expect(() =>
      buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: ws, customTools: {}, mode: "agent", botRun: true, hook: { ...h, mode: "gitroot" } }),
    ).not.toThrow();
    gr.releaseGitrootHooks(lease);
    expect(readFileSync(join(ws, ".claude", "settings.local.json"), "utf8")).toBe("PLANTED");
  });
});

describe("hook-approve route", () => {
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  let ws = "";
  let secret = "";
  beforeAll(async () => {
    _resetBotsStoreForTests();
    setPolicy("ask");
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    base = `http://127.0.0.1:${server.port}`;
    const bot = await createBot({ name: "LowsBot" });
    ws = bot.workspacePath;
    secret = mintRunHookSecret({ cwd: ws, botId: bot.id }).secret;
  });
  afterAll(() => server?.stop(true));
  const post = async (body: Record<string, unknown>) =>
    (await (await fetch(`${base}/api/internal/hook-approve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret, ...body }) })).json()) as { permission?: string; user_message?: string };

  test("payload that is not an object is denied", async () => {
    expect((await post({ event: "beforeShellExecution", payload: "ls" })).permission).toBe("deny");
    expect((await post({ event: "", payload: {} })).permission).toBe("deny");
  });

  test("preToolUse write into .cursor is denied; a normal write is allowed", async () => {
    const bad = await post({ event: "preToolUse", payload: { hook_event_name: "preToolUse", tool_name: "Write", tool_input: { path: `${ws}/.cursor/hooks.json` } } });
    expect(bad.permission).toBe("deny");
    const ok = await post({ event: "preToolUse", payload: { hook_event_name: "preToolUse", tool_name: "Write", tool_input: { path: `${ws}/notes.md` } } });
    expect(ok.permission).toBe("allow");
  });
});
