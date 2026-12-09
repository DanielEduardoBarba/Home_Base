/**
 * 1.27 (B1) — the approval hook is really registered for bot runs.
 *
 * Everything here goes through buildSdkAgentOptions, the one builder every bot
 * run uses (in-process and owner worker). The hooks.json it writes is executed
 * the way the SDK executes a command hook: `sh -c <command>`, JSON on stdin.
 * Not covered (needs a model key): the SDK's own dispatch call.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";

const { app } = await import("../../src/app");
const { createBot, _resetBotsStoreForTests } = await import("../../src/bots");
const { createBotConnector, _resetBotConnectorsForTests } = await import("../../src/bot_connectors");
const { buildSdkAgentOptions, inspectSdkAgentHooks } = await import("../../src/sdk_agent_options");
const { BOT_HOOK_EVENTS, botHookConfigFor, getBotHookHealth, resolveHookScript, selfCheckBotHooks } = await import(
  "../../src/bot_hooks"
);
const { ensureHookSecret, listPending } = await import("../../src/approvals");
const { mintRunHookSecret, ensureAdminSecret } = await import("../../src/internal_secrets");

function runHook(command: string, payload: Record<string, unknown>, env: Record<string, string> = {}): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    const p = spawn("sh", ["-c", command], { env: { ...process.env, ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", reject);
    p.on("close", () => {
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error(`hook printed: ${out}`));
      }
    });
    p.stdin.end(JSON.stringify(payload));
  });
}

describe("bot approval hook is attached to the real SDK options", () => {
  let server: ReturnType<typeof Bun.serve>;
  let url = "";
  let botId = "";
  let ws = "";

  beforeAll(async () => {
    _resetBotsStoreForTests();
    _resetBotConnectorsForTests();
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    url = `http://127.0.0.1:${server.port}/api/internal/hook-approve`;
    const bot = await createBot({ name: "HookBot" });
    botId = bot.id;
    ws = bot.workspacePath;
    createBotConnector(
      botId,
      { name: "gmail", transport: "http", url: "https://gmail.example/mcp", oauthClientId: "cid" } as never,
      "human",
    );
  });
  afterAll(() => server?.stop(true));

  const build = (cwd = ws, over: Record<string, unknown> = {}) =>
    buildSdkAgentOptions({
      apiKey: "k",
      model: { id: "auto" },
      cwd,
      customTools: {},
      mode: "agent",
      botRun: true,
      hook: (() => {
        const minted = mintRunHookSecret({ cwd, botId });
        return { command: resolveHookScript()!, url, secret: minted.secret, secretFile: minted.file, botId };
      })(),
      ...over,
    } as never);

  test("create and resume both carry settingSources [project] only, and the isolated hooks.json", () => {
    // a project MCP file a bot dropped in would bypass the connector gate
    mkdirSync(join(ws, ".cursor"), { recursive: true });
    writeFileSync(join(ws, ".cursor", "mcp.json"), "{}");
    writeFileSync(join(ws, ".mcp.json"), "{}");
    const o = build();
    for (const opts of [o.create, o.resume]) {
      const local = opts.local as Record<string, unknown>;
      expect(local.settingSources).toEqual(["project"]);
      expect(local.loadParentRules).toBe(false);
      expect((opts as { settingSources?: unknown }).settingSources).toBeUndefined();
      expect(inspectSdkAgentHooks(opts).ok).toBe(true);
    }
    const doc = JSON.parse(readFileSync(join(ws, ".cursor", "hooks.json"), "utf8"));
    expect(doc.version).toBe(1);
    expect(Object.keys(doc.hooks).sort()).toEqual([...BOT_HOOK_EVENTS].sort());
    for (const ev of BOT_HOOK_EVENTS) {
      expect(doc.hooks[ev][0].failClosed).toBe(true);
      expect(doc.hooks[ev][0].command).toContain("hb-hook-approve");
    }
    // H7: the per-run secret is outside the workspace, never in hooks.json, never the admin key
    const cmd = String(doc.hooks.beforeShellExecution[0].command);
    const secretFile = /HOMEBASE_HOOK_SECRET_FILE='([^']+)'/.exec(cmd)?.[1];
    expect(secretFile).toBeTruthy();
    expect(secretFile!.startsWith(ws + "/") || secretFile === ws).toBe(false);
    expect(existsSync(join(ws, ".cursor", ".hb-hook-secret"))).toBe(false);
    const runSecret = readFileSync(secretFile!, "utf8").trim();
    expect(JSON.stringify(doc)).not.toContain(runSecret);
    expect(JSON.stringify(doc)).not.toContain(ensureHookSecret());
    expect(runSecret).not.toBe(ensureAdminSecret());
    expect(statSync(secretFile!).mode & 0o777).toBe(0o600);
    // nothing else the project layer reads is left in the workspace
    expect(existsSync(join(ws, ".cursor", "mcp.json"))).toBe(false);
    expect(existsSync(join(ws, ".mcp.json"))).toBe(false);
    expect(readdirSync(join(ws, ".cursor")).sort()).toEqual(["hooks.json", "mcp.json.homebase-disabled"].sort());
  });

  test("a bot run with no hook available is refused, not built ungated; Agent chat is unchanged", () => {
    expect(() =>
      buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: ws, customTools: {}, mode: "agent", botRun: true }),
    ).toThrow(/BOT_HOOK_REFUSED/);
    const plain = buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: "/x", customTools: {}, mode: "agent" });
    expect((plain.create.local as Record<string, unknown>).settingSources).toBeUndefined();
  });

  test("the inspector catches a user source, a missing event and a non-failClosed hook", () => {
    const o = build();
    const bad = JSON.parse(JSON.stringify(o.create));
    bad.local.settingSources = ["project", "user"];
    expect(inspectSdkAgentHooks(bad).problems.join(" ")).toContain("settingSources");
    const none = JSON.parse(JSON.stringify(o.create));
    delete none.local.settingSources;
    expect(inspectSdkAgentHooks(none).ok).toBe(false);
    const p = join(ws, ".cursor", "hooks.json");
    const doc = JSON.parse(readFileSync(p, "utf8"));
    delete doc.hooks.beforeMCPExecution;
    doc.hooks.beforeShellExecution[0].failClosed = false;
    writeFileSync(p, JSON.stringify(doc));
    const r = inspectSdkAgentHooks(o.create);
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toContain("beforeMCPExecution");
    expect(r.problems.join(" ")).toContain("not failClosed");
    build(); // rewritten on the next run
    expect(inspectSdkAgentHooks(o.create).ok).toBe(true);
  });

  test("the installed SDK really loads hooks this way (contract with @cursor/sdk 1.4.2)", () => {
    const src = readFileSync(join(import.meta.dir, "../../node_modules/@cursor/sdk/dist/esm/977.js"), "utf8");
    // hooks adapter only when project / user / mdm is on
    expect(src).toContain('kB(i,"project")||kB(i,"user")||kB(i,"mdm")');
    // project layer reads <root>/.cursor/hooks.json
    expect(src).toContain('(0,s.join)(r,".cursor","hooks.json")');
    // user layer reads ~/.cursor/hooks.json (so "user" must stay off)
    expect(src).toContain('(0,s.join)((0,o.homedir)(),".cursor","hooks.json")');
    for (const ev of BOT_HOOK_EVENTS) expect(src).toContain(`${ev}:"${ev}"`);
    expect(src).toContain("failClosed");
  });

  test("end to end: the generated hook command reaches the real route and refuses an OAuth write", async () => {
    const o = build();
    const doc = JSON.parse(readFileSync(join((o.create.local as { cwd: string }).cwd, ".cursor", "hooks.json"), "utf8"));
    const mcp = doc.hooks.beforeMCPExecution[0].command as string;
    const shell = doc.hooks.beforeShellExecution[0].command as string;
    // SDK-shaped beforeMCPExecution payload: tool + server url, no cwd, workspace_roots only.
    const base = { hook_event_name: "beforeMCPExecution", workspace_roots: [ws], url: "https://gmail.example/mcp" };
    const write = await runHook(mcp, { ...base, tool_name: "send_email", tool_input: "{}" });
    expect(write.permission).toBe("deny");
    expect(write.agent_message).toContain("draft in chat");
    const read = await runHook(mcp, { ...base, tool_name: "list_messages", tool_input: "{}" });
    expect(read.permission).toBe("allow");
    // unmatched MCP (no mcp_server_name, unknown command) is denied — fail closed (H8)
    const other = await runHook(mcp, { hook_event_name: "beforeMCPExecution", workspace_roots: [ws], command: "npx", tool_name: "send_email" });
    expect(other.permission).toBe("deny");
    // a real-shaped OAuth write (mcp_server_name, no cwd, no annotations) is also denied
    const real = await runHook(mcp, {
      hook_event_name: "beforeMCPExecution",
      workspace_roots: [ws],
      tool_name: "send_email",
      tool_input: "{}",
      tool_use_id: "tu-1",
      mcp_server_name: "gmail",
      mcp_server_url: "https://gmail.example/mcp",
      url: "https://gmail.example/mcp",
    });
    expect(real.permission).toBe("deny");
    // shell: unattended bot run, nobody watching, ask policy -> not allowed, a 24h card is parked
    const before = listPending().length;
    const sh = await runHook(shell, { hook_event_name: "beforeShellExecution", command: "rm -rf /tmp/x", cwd: ws });
    expect(sh.permission).toBe("deny");
    expect(listPending().length).toBe(before + 1);
  });

  test("a wrong or missing secret fails closed", async () => {
    const o = build();
    const cmd = JSON.parse(readFileSync(join(ws, ".cursor", "hooks.json"), "utf8")).hooks.beforeShellExecution[0].command as string;
    const secretFile = /HOMEBASE_HOOK_SECRET_FILE='([^']+)'/.exec(cmd)?.[1];
    expect(secretFile).toBeTruthy();
    writeFileSync(secretFile!, "wrong", { mode: 0o600 });
    const r = await runHook(cmd, { hook_event_name: "beforeShellExecution", command: "ls", cwd: ws });
    expect(r.permission).toBe("deny");
    // a leftover workspace secret file is itself a problem
    writeFileSync(join(ws, ".cursor", ".hb-hook-secret"), "leftover", { mode: 0o600 });
    expect(inspectSdkAgentHooks(o.create).ok).toBe(false);
    expect(inspectSdkAgentHooks(o.create).problems.join(" ")).toContain("inside the workspace");
    rmSync(join(ws, ".cursor", ".hb-hook-secret"));
    rmSync(secretFile!);
    expect(inspectSdkAgentHooks(o.create).ok).toBe(false);
    build();
  });

  test("boot self-check goes through the same builder and is exposed read-only on /api/health and /api/version", async () => {
    const h = await selfCheckBotHooks();
    expect(h.ok).toBe(true);
    expect(h.source).toBe("boot");
    expect(h.settingSources).toEqual(["project"]);
    const loggedOut = (await (await fetch(`http://127.0.0.1:${server.port}/api/health`)).json()) as { botApprovalHook?: { ok: boolean } };
    expect(loggedOut.botApprovalHook).toBeUndefined();
    const { bootstrapPassword, issueJwt, passwordIsSet } = await import("../../src/auth");
    if (!passwordIsSet()) bootstrapPassword("Health-test-pass-1!");
    const session = await issueJwt({ kind: "session" });
    const hz = (await (await fetch(`http://127.0.0.1:${server.port}/api/health`, {
      headers: { authorization: `Bearer ${session.token}` },
    })).json()) as { botApprovalHook?: { ok: boolean } };
    expect(hz.botApprovalHook?.ok).toBe(true);
    const v = (await (await fetch(`http://127.0.0.1:${server.port}/api/version`)).json()) as { botApprovalHook?: { ok: boolean } };
    expect(v.botApprovalHook?.ok).toBe(true);
    expect(getBotHookHealth().problems).toEqual([]);
  });

  test("botHookConfigFor: bot workspaces are bot runs, other folders are not", async () => {
    expect((await botHookConfigFor("p_x", ws)).botRun).toBe(true);
    expect((await botHookConfigFor("p_x", "/tmp/not-a-bot")).botRun).toBe(false);
  });
});
