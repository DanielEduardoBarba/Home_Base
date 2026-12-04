import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  _resetBotRoutinesForTests,
  createBotRoutine,
  getBotRoutine,
  pathInsideBotWorkspace,
  resolveRoutineShellCwd,
  routineShellEnv,
} from "../../src/bot_routines";
import {
  _resetBotsStoreForTests,
  createBot,
  updateBot,
} from "../../src/bots";
import { buildHomebaseTools } from "../../src/homebase_tools";
import { HttpError } from "../../src/auth";

describe("bot routine scope / shell gate / cwd+env", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotRoutinesForTests();
  });

  afterEach(() => {
    _resetBotRoutinesForTests();
  });

  test("seatmate create for another botId is refused; self (or omitted) ok", async () => {
    const self = await createBot({ name: "SelfBot" });
    const other = await createBot({ name: "OtherBot" });
    const tools = buildHomebaseTools(self.projectId, false, {}, "cursor");
    const create = tools.homebase_bot_routine_create!;

    const refused = JSON.parse(
      await create.execute({
        botId: other.id,
        name: "peer",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "check peer",
      }),
    );
    expect(refused.ok).toBe(false);
    expect(String(refused.error || "")).toMatch(/themselves/i);

    const okSelf = JSON.parse(
      await create.execute({
        botId: self.id,
        name: "self-named",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "check self",
        preflight: { type: "http", url: "https://example.com/health" },
      }),
    );
    expect(okSelf.botId).toBe(self.id);
    expect(okSelf.name).toBe("self-named");

    const okDefault = JSON.parse(
      await create.execute({
        name: "self-default",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "check default",
      }),
    );
    expect(okDefault.botId).toBe(self.id);
  });

  test("seatmate shell preflight refused; MCP shell preflight ok", async () => {
    const bot = await createBot({ name: "ShellGate" });
    const seat = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const seatCreate = seat.homebase_bot_routine_create!;
    const seatRefused = JSON.parse(
      await seatCreate.execute({
        name: "shell-no",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "shell",
        preflight: { type: "shell", command: "true" },
      }),
    );
    expect(seatRefused.ok).toBe(false);
    expect(String(seatRefused.error || "")).toMatch(/operator/i);
    expect(String(seatRefused.error || "")).toMatch(/shell/i);

    const mcp = buildHomebaseTools("", false, {}, "mcp");
    const mcpCreate = mcp.homebase_bot_routine_create!;
    const mcpOk = JSON.parse(
      await mcpCreate.execute({
        botId: bot.id,
        name: "shell-yes",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "shell",
        preflight: { type: "shell", command: "true" },
      }),
    );
    expect(mcpOk.botId).toBe(bot.id);
    expect(mcpOk.preflight?.type).toBe("shell");
  });

  test("seatmate update/delete/run on another bot's routine is refused", async () => {
    const self = await createBot({ name: "Owner" });
    const other = await createBot({ name: "Peer" });
    const peerRoutine = createBotRoutine({
      botId: other.id,
      name: "peer-job",
      schedule: { kind: "every", everyMs: 60_000 },
      wakePrompt: "peer work",
      createdBy: "mcp",
    });
    const tools = buildHomebaseTools(self.projectId, false, {}, "cursor");

    const upd = JSON.parse(
      await tools.homebase_bot_routine_update!.execute({
        routineId: peerRoutine.id,
        name: "hijack",
      }),
    );
    expect(upd.ok).toBe(false);
    expect(String(upd.error || "")).toMatch(/own routines/i);

    const del = JSON.parse(
      await tools.homebase_bot_routine_delete!.execute({
        routineId: peerRoutine.id,
      }),
    );
    expect(del.ok).toBe(false);

    const run = JSON.parse(
      await tools.homebase_bot_routine_run!.execute({
        routineId: peerRoutine.id,
      }),
    );
    expect(run.ok).toBe(false);
    expect(getBotRoutine(peerRoutine.id)?.name).toBe("peer-job");
  });

  test("absolute cwd outside workspace rejected at create; resolve confines", async () => {
    const bot = await createBot({ name: "CwdBot" });
    mkdirSync(bot.workspacePath, { recursive: true });

    expect(() =>
      createBotRoutine({
        botId: bot.id,
        name: "bad-cwd",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "x",
        preflight: { type: "shell", command: "true", cwd: "/tmp" },
      }),
    ).toThrow(HttpError);

    const inside = join(bot.workspacePath, "sub");
    mkdirSync(inside, { recursive: true });
    const ok = createBotRoutine({
      botId: bot.id,
      name: "good-cwd",
      schedule: { kind: "every", everyMs: 60_000 },
      wakePrompt: "x",
      preflight: { type: "shell", command: "true", cwd: inside },
    });
    expect(ok.preflight.type).toBe("shell");

    expect(pathInsideBotWorkspace(bot.workspacePath, inside)).toBe(true);
    expect(pathInsideBotWorkspace(bot.workspacePath, "/tmp")).toBe(false);
    expect(resolveRoutineShellCwd(bot.workspacePath, "/tmp")).toBe(
      resolve(bot.workspacePath),
    );
    const confined = resolveRoutineShellCwd(bot.workspacePath, "/etc");
    expect(pathInsideBotWorkspace(bot.workspacePath, confined)).toBe(true);
  });

  test("routineShellEnv is an allowlist — no host secrets", () => {
    const prev = {
      GH_TOKEN: process.env.GH_TOKEN,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      CURSOR_API_KEY: process.env.CURSOR_API_KEY,
      HOMEBASE_MCP_TOKEN: process.env.HOMEBASE_MCP_TOKEN,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    };
    process.env.GH_TOKEN = "secret-gh";
    process.env.GITHUB_TOKEN = "secret-github";
    process.env.CURSOR_API_KEY = "secret-cursor";
    process.env.HOMEBASE_MCP_TOKEN = "secret-mcp";
    process.env.SSH_AUTH_SOCK = "/tmp/ssh.sock";
    process.env.AWS_SECRET_ACCESS_KEY = "secret-aws";

    try {
      const env = routineShellEnv({
        botId: "bot-1",
        workspacePath: "/tmp/bot-ws-test",
      });
      expect(env.HOMEBASE_BOT_ROUTINE).toBe("1");
      expect(env.HOMEBASE_BOT_ID).toBe("bot-1");
      expect(env.HOME).toContain("bot-ws-test");
      expect(env.PATH).toBeTruthy();
      expect(env).not.toHaveProperty("GH_TOKEN");
      expect(env).not.toHaveProperty("GITHUB_TOKEN");
      expect(env).not.toHaveProperty("CURSOR_API_KEY");
      expect(env).not.toHaveProperty("HOMEBASE_MCP_TOKEN");
      expect(env).not.toHaveProperty("SSH_AUTH_SOCK");
      expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
      expect(Object.keys(env).every((k) => !k.startsWith("AWS_"))).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("seatmate cannot add or edit a shell preflight on create or update", async () => {
    const bot = await createBot({ name: "NoShellEdit" });
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const created = JSON.parse(
      await tools.homebase_bot_routine_create!.execute({
        name: "http-keep",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "ping",
        preflight: { type: "http", url: "https://example.com/health" },
      }),
    );
    expect(created.preflight?.type).toBe("http");
    const routineId = created.id as string;

    const createShell = JSON.parse(
      await tools.homebase_bot_routine_create!.execute({
        name: "shell-no",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "shell",
        preflight: { type: "shell", command: "true" },
      }),
    );
    expect(createShell.ok).toBe(false);
    expect(String(createShell.error || "")).toMatch(/operator/i);

    const updateShell = JSON.parse(
      await tools.homebase_bot_routine_update!.execute({
        routineId,
        preflight: { type: "shell", command: "true" },
      }),
    );
    expect(updateShell.ok).toBe(false);
    expect(String(updateShell.error || "")).toMatch(/operator/i);
    expect(getBotRoutine(routineId)?.preflight?.type).toBe("http");
  });

  test("case-insensitive Type:shell is refused and typeless preflight does not clobber", async () => {
    const bot = await createBot({ name: "TypeCase" });
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const created = JSON.parse(
      await tools.homebase_bot_routine_create!.execute({
        name: "http-keep",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "ping",
        preflight: { type: "http", url: "https://example.com/health" },
      }),
    );
    const routineId = created.id as string;
    expect(created.preflight?.type).toBe("http");

    const sneakyCreate = JSON.parse(
      await tools.homebase_bot_routine_create!.execute({
        name: "shell-Type",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "shell",
        preflight: { Type: "shell", command: "true" },
      }),
    );
    expect(sneakyCreate.ok).toBe(false);
    expect(String(sneakyCreate.error || "")).toMatch(/operator|shell/i);

    const sneakyUpdate = JSON.parse(
      await tools.homebase_bot_routine_update!.execute({
        routineId,
        preflight: { Type: "shell", command: "true" },
      }),
    );
    expect(sneakyUpdate.ok).toBe(false);
    const kept = getBotRoutine(routineId)?.preflight;
    expect(kept?.type).toBe("http");
    expect(kept && kept.type === "http" ? kept.url : "").toBe("https://example.com/health");

    const typeless = JSON.parse(
      await tools.homebase_bot_routine_update!.execute({
        routineId,
        preflight: { command: "true" },
      }),
    );
    expect(typeless.ok).toBe(false);
    expect(String(typeless.error || "")).toMatch(/type required|not changed/i);
    expect(getBotRoutine(routineId)?.preflight?.type).toBe("http");
  });

  // Keep createBot/updateBot referenced so tree-shaking does not drop them in some runners.
  test("http preflight still allowed for seatmates", async () => {
    const bot = await createBot({ name: "HttpOk" });
    await updateBot(bot.id, { name: "HttpOk" });
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const r = JSON.parse(
      await tools.homebase_bot_routine_create!.execute({
        name: "http-ok",
        schedule: { kind: "every", everyMs: 60_000 },
        wakePrompt: "ping",
        preflight: { type: "http", url: "https://example.com/" },
      }),
    );
    expect(r.preflight?.type).toBe("http");
  });
});
