/**
 * 1.26 — duplicate a bot and rename its slug.
 *
 * Duplicate copies the profile (role, look, model, mode, presence form),
 * skills, its spending cap and its connector config. It never copies secret
 * VALUES (the copy lists the secret names it needs), connector sign-in
 * approvals, chat history, memory, triggers (they carry signing secrets),
 * the mailbox (its password secret is per bot) or routines.
 *
 * Rename keeps the bot id, project id and chat ids; it moves the folder,
 * repoints the project, rebases chat cwds and routine paths, and starts fresh
 * SDK sessions (they were opened in the old folder) with a visible note.
 */
import { HttpError } from "./auth";
import { createBot, getBot, renameBotSlugInStore, type BotProfile } from "./bots";
import { createBotConnector, listBotConnectors } from "./bot_connectors";
import { getBotSpendCap, setBotSpendCap } from "./bot_spend";

/** Secret names a connector row references (envSecrets + ${NAME} in headers). */
export function connectorSecretNames(row: { envSecrets?: string[]; headers?: Record<string, string> }): string[] {
  const names = new Set<string>(row.envSecrets || []);
  for (const v of Object.values(row.headers || {})) {
    for (const m of String(v).matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)) names.add(m[1]!);
  }
  return [...names].sort();
}

function copyName(base: string, taken: (n: string) => boolean): string {
  const stem = base.slice(0, 56);
  for (let i = 1; i < 100; i++) {
    const n = i === 1 ? `${stem} copy` : `${stem} copy ${i}`;
    if (!taken(n)) return n;
  }
  throw new HttpError(409, "could not pick a free name for the copy");
}

export async function duplicateBot(
  sourceId: string,
  input: { name?: string; slug?: string } = {},
  listNames: () => string[] = () => [],
): Promise<{ bot: BotProfile; connectorsCopied: number; secretsToSet: string[] }> {
  const src = getBot(sourceId);
  if (!src) throw new HttpError(404, "bot not found");
  const names = new Set(listNames().map((n) => n.toLowerCase()));
  const name = String(input.name || "").trim() || copyName(src.name, (n) => names.has(n.toLowerCase()));
  const bot = await createBot({
    name,
    slug: input.slug,
    label: src.label,
    color: src.color,
    avatar: src.avatar,
    instructions: src.instructions,
    sectionId: src.sectionId ?? null,
    model: src.model,
    chatMode: src.chatMode,
    form: src.form,
    skills: { ...src.skills },
    // Same setting, but a fresh empty profile: cookies/sign-ins are never copied.
    browserProfile: src.browserProfile,
    side: src.side,
  });
  let copied = 0;
  const secrets = new Set<string>();
  for (const c of listBotConnectors(src.id)) {
    createBotConnector(
      bot.id,
      {
        name: c.name,
        transport: c.transport,
        enabled: c.enabled,
        command: c.command,
        args: c.args,
        envSecrets: c.envSecrets,
        url: c.url,
        headers: c.headers,
        oauthClientId: c.oauthClientId,
        oauthScopes: c.oauthScopes,
        allowOauthWrites: c.allowOauthWrites,
      },
      "human",
    );
    for (const s of connectorSecretNames(c)) secrets.add(s);
    copied += 1;
  }
  const cap = getBotSpendCap(src.id);
  if (cap) setBotSpendCap(bot.id, { period: cap.period, maxTokens: cap.maxTokens, maxTurns: cap.maxTurns });
  return { bot, connectorsCopied: copied, secretsToSet: [...secrets].sort() };
}

export type RenameDeps = {
  isProjectRunning: (projectId: string) => boolean;
  runningWorkers: (botId: string) => number;
  rebaseChats: (projectId: string, oldRoot: string, newRoot: string) => number;
  rebaseRoutines: (botId: string, oldRoot: string, newRoot: string) => number;
};

async function defaultRenameDeps(): Promise<RenameDeps> {
  const cursor = await import("./cursor");
  const routines = await import("./bot_routines");
  const workers = await import("./bot_workers");
  return {
    isProjectRunning: cursor.isProjectRunning,
    runningWorkers: (botId) =>
      workers.listBotWorkers(botId).filter((w) => w.status === "running").length,
    rebaseChats: cursor.rebaseProjectChats,
    rebaseRoutines: routines.rebaseBotRoutinePaths,
  };
}

export async function renameBot(
  botId: string,
  slug: unknown,
  deps?: RenameDeps,
): Promise<{ bot: BotProfile; oldPath: string; newPath: string; chatsUpdated: number; routinesUpdated: number }> {
  const d = deps || (await defaultRenameDeps());
  const cur = getBot(botId);
  if (!cur) throw new HttpError(404, "bot not found");
  if (d.isProjectRunning(cur.projectId)) throw new HttpError(409, "this bot is working right now; rename it when it's idle");
  if (d.runningWorkers(cur.id) > 0) throw new HttpError(409, "this bot has background workers running; rename it when they finish");
  const r = renameBotSlugInStore(cur.id, slug);
  if (r.oldPath === r.newPath) return { ...r, chatsUpdated: 0, routinesUpdated: 0 };
  const chatsUpdated = d.rebaseChats(r.bot.projectId, r.oldPath, r.newPath);
  const routinesUpdated = d.rebaseRoutines(r.bot.id, r.oldPath, r.newPath);
  return { ...r, chatsUpdated, routinesUpdated };
}
