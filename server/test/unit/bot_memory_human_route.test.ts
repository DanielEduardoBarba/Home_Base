/**
 * Human POST /api/bots/:botId/memory must refuse secret-like text the same
 * way the seatmate tool does. Both go through looksLikeSecret (refuseSecretMemory).
 * Real HTTP on a throwaway port, real bots.json under the test runtime.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests, createBot, looksLikeSecret } from "../../src/bots";
import { RUNTIME_DIR } from "../../src/config";
import { buildHomebaseTools } from "../../src/homebase_tools";

const PASSWORD = "Human-memory-route-1!";
const SECRET = "the admin password is hunter2!";
const NOTE = "Operator prefers short status notes";

let server: ReturnType<typeof Bun.serve>;
let base = "";
let token = "";

beforeAll(async () => {
  _resetBotsStoreForTests();
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
  token = (await auth.issueJwt({ kind: "session", subject: "dan" })).token;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => app.fetch(req),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  _resetBotsStoreForTests();
});

function storeText(): string {
  return readFileSync(join(RUNTIME_DIR, "bots.json"), "utf8");
}

async function humanPost(botId: string, text: string) {
  const res = await fetch(`${base}/api/bots/${encodeURIComponent(botId)}/memory`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ text, kind: "fact" }),
  });
  const body = (await res.json()) as { detail?: string; item?: { text?: string; id?: string } };
  return { status: res.status, body };
}

async function humanGet(botId: string) {
  const res = await fetch(`${base}/api/bots/${encodeURIComponent(botId)}/memory`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { bot: Array<{ text: string }>; shared: Array<{ text: string }> };
}

function texts(mem: { bot: Array<{ text: string }>; shared: Array<{ text: string }> }): string[] {
  return [...mem.bot, ...mem.shared].map((row) => row.text);
}

test("human memory route refuses a secret-like placeholder and still saves a normal note", async () => {
  expect(looksLikeSecret(SECRET)).toBe(true);
  expect(looksLikeSecret(NOTE)).toBe(false);

  const bot = await createBot({ name: "MemoryRoute" });
  const tools = buildHomebaseTools(bot.projectId, false, { chatId: bot.primaryChatId }, "cursor");
  const agentRemember = async (text: string) =>
    JSON.parse(String(await tools.homebase_bot_remember!.execute({ text, kind: "fact" }))) as {
      ok: boolean;
      error?: string;
    };

  const denied = await humanPost(bot.id, SECRET);
  expect(denied.status).toBeGreaterThanOrEqual(400);
  expect(denied.status).toBeLessThan(500);
  const afterSecret = await humanGet(bot.id);
  expect(texts(afterSecret).some((row) => row.includes("hunter2"))).toBe(false);
  expect(storeText()).not.toContain("hunter2");

  const agentSecret = await agentRemember(SECRET);
  expect(agentSecret.ok).toBe(false);
  expect(agentSecret.ok).toBe(!looksLikeSecret(SECRET));
  expect(denied.status >= 400 && denied.status < 500).toBe(looksLikeSecret(SECRET));
  expect(agentSecret.error).toBe(denied.body.detail);
  expect(texts(await humanGet(bot.id)).some((row) => row.includes("hunter2"))).toBe(false);
  expect(storeText()).not.toContain("hunter2");

  const saved = await humanPost(bot.id, NOTE);
  expect(saved.status).toBe(200);
  expect(saved.body.item?.text).toBe(NOTE);
  const afterNote = await humanGet(bot.id);
  expect(texts(afterNote)).toContain(NOTE);
  expect(texts(afterNote).some((row) => looksLikeSecret(row))).toBe(false);

  const agentNote = await agentRemember(NOTE);
  expect(agentNote.ok).toBe(true);
  expect(agentNote.ok).toBe(!looksLikeSecret(NOTE));
  expect(saved.status < 400).toBe(!looksLikeSecret(NOTE));
  const finalMem = await humanGet(bot.id);
  expect(finalMem.bot.filter((row) => row.text === NOTE)).toHaveLength(1);
  expect(texts(finalMem).some((row) => row.includes("hunter2"))).toBe(false);
  expect(storeText()).not.toContain("hunter2");
  expect(storeText()).toContain(NOTE);
});
