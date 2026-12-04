/**
 * 1.26 — a bot that prints an injected secret: the value never reaches the
 * live stream (even split across chunks), the saved chat, or the logs.
 *
 * Pure scrubber tests run in the full suite; the run-path test fakes only the
 * Cursor SDK and runs when this file owns its runtime (like bot_team_runs).
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, mock, test } from "bun:test";

const runtime = mkdtempSync(join(tmpdir(), "hb-secret-stream-rt-"));
const botRoot = mkdtempSync(join(tmpdir(), "hb-secret-stream-ws-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, '{"projects":[]}\n');

const SECRET = "sk_live_STREAM_9f8e7d6c";
const SHORT = "Zq9!";
let updates: Array<Record<string, unknown>> = [];

const { RUNTIME_DIR } = await import("../../src/config");
const OWNS_RUNTIME = RUNTIME_DIR === runtime;

if (OWNS_RUNTIME)
  mock.module("@cursor/sdk", () => ({
    Agent: {
      create: async () => ({
        agentId: "agent-secret-1",
        send: async (_m: unknown, o: { onDelta?: (a: { update: Record<string, unknown> }) => Promise<void> | void }) => {
          for (const u of updates) await o.onDelta?.({ update: u });
          return {
            id: "run-1",
            wait: async () => ({ status: "finished", result: "done" }),
            cancel: async () => undefined,
            stream: async function* () {},
          };
        },
      }),
      resume: async () => {
        throw new Error("no resume in this test");
      },
      listRuns: async () => ({ items: [] }),
      cancelRun: async () => undefined,
    },
    Cursor: { models: { list: async () => [] } },
  }));

const secrets = await import("../../src/bot_secrets");

describe("secret stream scrubber (pure)", () => {
  const entries = [
    { name: "API_KEY", value: SECRET },
    { name: "PIN", value: SHORT },
  ];
  test("a value split across any chunking never appears in the concatenated output", () => {
    const text = `before ${SECRET} middle ${SHORT} after ${SECRET}`;
    for (const size of [1, 2, 3, 5, 7, 11]) {
      const sc = new secrets.SecretStreamScrubber(entries);
      let out = "";
      for (let i = 0; i < text.length; i += size) out += sc.push(text.slice(i, i + size));
      out += sc.flush();
      expect(out).toBe("before [bot secret API_KEY] middle [bot secret PIN] after [bot secret API_KEY]");
      // No prefix of the secret longer than 3 chars was ever emitted mid-stream either.
      expect(out).not.toContain(SECRET.slice(0, 8));
    }
  });
  test("held-back text that never becomes a secret is released on flush", () => {
    const sc = new secrets.SecretStreamScrubber(entries);
    expect(sc.push("price is sk_li")).toBe("price is ");
    expect(sc.push("ttle")).toBe("sk_little");
    expect(sc.push(" Zq")).toBe(" ");
    expect(sc.flush()).toBe("Zq");
  });
  test("snapshots drop a trailing partial value; payload scrub leaves originals untouched", () => {
    expect(secrets.scrubSnapshot(`x ${SECRET} y sk_live_ST`, entries)).toBe("x [bot secret API_KEY] y ");
  });
});

describe("short secrets (4+ scrubbed, <4 refused for injection)", () => {
  test("3-char values cannot be injected; 4-char values are scrubbed", async () => {
    const { _resetBotsStoreForTests, createBot } = await import("../../src/bots");
    _resetBotsStoreForTests();
    secrets._resetBotSecretsForTests();
    const bot = await createBot({ name: "ShortBot" });
    expect(() => secrets.setBotSecret(bot.id, "TINY", "abc", { inject: true })).toThrow(/at least 4/);
    secrets.setBotSecret(bot.id, "TINY", "abc");
    expect(() => secrets.setBotSecretInject(bot.id, "TINY", true)).toThrow(/at least 4/);
    secrets.setBotSecret(bot.id, "PIN", SHORT, { inject: true });
    expect(secrets.scrubBotSecretValues(bot.id, `pin=${SHORT}.`)).toBe("pin=[bot secret PIN].");
    const { redactSecrets } = await import("../../src/redact");
    expect(redactSecrets(`code ${SHORT}`)).not.toContain(SHORT);
  });
});

const describeIso = OWNS_RUNTIME ? describe : describe.skip;

afterAll(() => {
  rmSync(runtime, { recursive: true, force: true });
  rmSync(botRoot, { recursive: true, force: true });
});

describeIso("a bot printing its injected secret, through the real run path", () => {
  test("never in the live stream, the saved chat, or the logs", async () => {
    const saved = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "test-key-never-sent";
    try {
      const bots = await import("../../src/bots");
      const cursor = await import("../../src/cursor");
      const { appendTrace, listTrace } = await import("../../src/trace");
      await cursor._botSecretsReadyForTests();
      const bot = await bots.createBot({ name: "LeakyBot" });
      const other = await bots.createBot({ name: "OtherBot" });
      secrets.setBotSecret(bot.id, "STRIPE_KEY", SECRET, { inject: true });
      secrets.setBotSecret(bot.id, "PIN", SHORT, { inject: true });
      secrets.setBotSecret(other.id, "STRIPE_KEY", "sk_other_bot_value_1", { inject: true });

      const split = (s: string, n: number) => s.match(new RegExp(`.{1,${n}}`, "g"))!;
      updates = [
        ...split(`Thinking about ${SECRET}`, 4).map((text) => ({ type: "thinking-delta", text })),
        ...split(`Your key is ${SECRET} and pin ${SHORT}.`, 3).map((text) => ({ type: "text-delta", text })),
        {
          type: "tool-call-started",
          callId: "sh1",
          toolCall: { type: "shell", args: { command: "env | grep STRIPE" } },
        },
        ...split(`STRIPE_KEY=${SECRET}\n`, 5).map((text) => ({ type: "shell-output-delta", callId: "sh1", text })),
        {
          type: "tool-call-completed",
          callId: "sh1",
          toolCall: { type: "shell", args: { command: "env | grep STRIPE" }, result: { stdout: `STRIPE_KEY=${SECRET}` } },
        },
      ];
      const events: unknown[] = [];
      const stop = cursor.subscribeCursor(bot.projectId, (e) => events.push(JSON.parse(JSON.stringify(e))));
      appendTrace("info", `sdk-worker: printed ${SECRET} and ${SHORT}`, "cursor");
      await cursor.startCursorRun(bot.projectId, {
        chatId: bot.primaryChatId,
        prompt: "print your env",
        model: "auto",
        mode: "agent",
        cwd: bot.workspacePath,
      });
      stop();

      const wire = JSON.stringify(events);
      expect(events.length).toBeGreaterThan(5);
      expect(wire).not.toContain(SECRET);
      expect(wire).not.toContain(SHORT);
      // Concatenated deltas (what a client appends) never rebuild the value.
      const concat = (type: string) =>
        events
          .filter((e) => (e as { type?: string }).type === type)
          .map((e) => String((e as { text?: string }).text || ""))
          .join("");
      for (const t of ["text-delta", "thinking-delta", "shell-delta"]) {
        expect(concat(t)).not.toContain(SECRET);
        expect(concat(t)).not.toContain(SECRET.slice(0, 10));
      }
      expect(concat("text-delta")).toContain("[bot secret STRIPE_KEY]");
      expect(wire).toContain("[bot secret PIN]");

      // Saved chat on disk.
      const chatFiles = readdirSync(join(runtime, "chats")).map((f) => readFileSync(join(runtime, "chats", f), "utf8"));
      const disk = chatFiles.join("\n");
      expect(disk).toContain("[bot secret STRIPE_KEY]");
      expect(disk).not.toContain(SECRET);
      expect(disk).not.toContain(SHORT);

      // Logs / trace.
      const trace = JSON.stringify(listTrace(1000).items);
      expect(trace).not.toContain(SECRET);
      expect(trace).not.toContain(SHORT);

      // Snapshot + history reads a reconnecting client would get.
      const snap = JSON.stringify(cursor.clientWorkspace(bot.projectId));
      expect(snap).not.toContain(SECRET);

      // Bot B's env never gets bot A's values, and vice versa.
      expect(secrets.botInjectedSecretEnv(other.id)).toEqual({ STRIPE_KEY: "sk_other_bot_value_1" });
      expect(Object.values(secrets.botInjectedSecretEnv(bot.id))).not.toContain("sk_other_bot_value_1");
    } finally {
      if (saved === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = saved;
    }
  });
});
