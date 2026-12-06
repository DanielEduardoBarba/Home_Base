/**
 * 1.27 — one delete path for a Home Base Bot, shared by the web route and the
 * MCP tool (the MCP tool used to skip cleanup and leave an orphan spend record).
 * Each cleanup step is independent: one failing never blocks the others.
 */
import { deleteBot, getBot } from "./bots";

export const BOT_DELETE_CLEANUP_STEPS = [
  "transcript-grants",
  "tasks",
  "operator-read-grant",
  "browser-profile",
  "connectors",
  "secrets",
  "triggers",
  "workers",
  "mailbox",
  "spend",
  "connector-gate",
] as const;

export async function deleteBotFully(botIdOrName: string): Promise<ReturnType<typeof deleteBot> & { cleanupFailed?: string[] }> {
  const realBotId = getBot(botIdOrName)?.id || botIdOrName;
  const result = deleteBot(botIdOrName);
  const failed: string[] = [];
  const step = async (name: string, run: () => unknown | Promise<unknown>) => {
    try {
      await run();
    } catch {
      failed.push(name);
    }
  };
  await step("transcript-grants", async () => (await import("./bot_transcript_grants")).deleteBotTranscriptGrants(realBotId));
  await step("tasks", async () => (await import("./bot_tasks")).deleteBotTasks(realBotId));
  await step("operator-read-grant", async () => (await import("./bot_chat_read")).revokeOperatorChatRead(realBotId));
  await step("browser-profile", async () => (await import("./browser_session")).deleteBotBrowserProfile(realBotId));
  await step("connectors", async () => (await import("./bot_connectors")).deleteAllBotConnectors(realBotId));
  await step("secrets", async () => (await import("./bot_secrets")).deleteAllBotSecrets(realBotId));
  await step("triggers", async () => (await import("./bot_triggers")).deleteAllBotTriggers(realBotId));
  await step("workers", async () => (await import("./bot_workers")).cancelAllBotWorkers(realBotId));
  await step("mailbox", async () => (await import("./bot_mailbox")).deleteBotMailbox(realBotId));
  await step("spend", async () => (await import("./bot_spend")).deleteBotSpend(realBotId));
  await step("connector-gate", async () => (await import("./connector_gate")).closeGateUpstreams(realBotId));
  return failed.length ? { ...result, cleanupFailed: failed } : result;
}
