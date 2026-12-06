/**
 * 1.27 — operator read of a bot's (or room's) chat for QA. Read-only,
 * operator MCP only (seatmates are denied: it would bypass transcript grants).
 * Injected secret values are scrubbed; long messages are clipped.
 */
import { redactSecrets } from "./redact";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";

/**
 * Scope (1.27 D): only bots created as test bots (isTest, never by name) or bots the operator granted one at a
 * time (web route, not MCP, so the MCP token cannot grant itself). The QA
 * harness counts as the DevCon1 side, so a personal-side bot is readable only
 * through a grant made with an explicit cross-side confirm — never by name.
 */
export const QA_READER_SIDE = "devcon1";
type Grant = { botId: string; crossSide?: boolean; grantedAt: number };
const GRANTS = () => join(RUNTIME_DIR, "bot_operator_read_grants.json");

function readGrants(): Grant[] {
  ensureRuntimeDirs();
  if (!existsSync(GRANTS())) return [];
  try {
    const raw = JSON.parse(readFileSync(GRANTS(), "utf8")) as { grants?: Grant[] };
    return Array.isArray(raw.grants) ? raw.grants : [];
  } catch {
    return [];
  }
}
function writeGrants(g: Grant[]): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmp = `${GRANTS()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, grants: g }, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, GRANTS());
  try {
    chmodSync(GRANTS(), 0o600);
  } catch {
    /* ignore */
  }
}

export function listOperatorReadGrants(): Grant[] {
  return readGrants();
}

export function grantOperatorChatRead(botId: string, opts: { confirmCrossSide?: boolean } = {}): Grant {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const bots = require("./bots") as typeof import("./bots");
  const bot = bots.getBot(botId);
  if (!bot) throw new HttpError(404, "bot not found");
  const cross = (bot.side || "unassigned") === "personal";
  if (cross && opts.confirmCrossSide !== true) {
    throw new HttpError(409, `${bot.name} is a personal bot; QA chat reads are DevCon1-side. Granting needs an explicit operator confirm (confirmCrossSide: true).`);
  }
  const g = readGrants().filter((x) => x.botId !== bot.id);
  const grant: Grant = { botId: bot.id, ...(cross ? { crossSide: true } : {}), grantedAt: Date.now() };
  writeGrants([...g, grant]);
  return grant;
}

export function revokeOperatorChatRead(botId: string): { ok: true; removed: boolean } {
  const g = readGrants();
  const next = g.filter((x) => x.botId !== botId);
  writeGrants(next);
  return { ok: true, removed: next.length !== g.length };
}

/** Why a bot's chat may not be read by the operator QA tool ("" = allowed). */
export function operatorReadRefusal(bot: { id: string; name: string; side?: string; isTest?: boolean }): string {
  const grant = readGrants().find((x) => x.botId === bot.id);
  const personal = (bot.side || "unassigned") === "personal";
  if (personal) {
    return grant?.crossSide
      ? ""
      : `${bot.name} is a personal bot: reading it needs a one-at-a-time operator grant with the cross-side confirm.`;
  }
  // The flag is set only when the operator created the bot as a test bot; the name never counts.
  if (bot.isTest === true || grant) return "";
  return `${bot.name} is not a test bot (created with isTest) and has no operator read grant.`;
}

export function _resetOperatorReadGrantsForTests(): void {
  writeGrants([]);
}

export const CHAT_READ_DEFAULT = 50;
export const CHAT_READ_MAX = 200;
const MAX_TEXT = 4000;

export type ChatReadMessage = {
  id: string;
  role: string;
  text: string;
  at?: number;
  bot?: string;
  note?: string;
  model?: string;
  steps?: number;
};

export function readBotChatForOperator(input: { botId?: string; groupId?: string; chatId?: string; limit?: number }): {
  ok: true;
  projectId: string;
  chatId: string;
  total: number;
  messages: ChatReadMessage[];
} {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const bots = require("./bots") as typeof import("./bots");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const cursor = require("./cursor") as typeof import("./cursor");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { scrubBotSecretValues } = require("./bot_secrets") as typeof import("./bot_secrets");
  let projectId = "";
  let chatId = "";
  let scrubIds: string[] = [];
  if (input.groupId) {
    const g = bots.getBotGroup(String(input.groupId));
    if (!g) throw new HttpError(404, "group not found");
    for (const id of g.botIds) {
      const member = bots.getBot(id);
      const why = member ? operatorReadRefusal(member) : "";
      if (why) throw new HttpError(403, `room not readable: ${why}`);
    }
    projectId = g.projectId;
    chatId = g.chatId;
    scrubIds = g.botIds;
  } else {
    const bot = bots.getBot(String(input.botId || ""));
    if (!bot) throw new HttpError(404, "bot not found");
    const why = operatorReadRefusal(bot);
    if (why) throw new HttpError(403, why);
    projectId = bot.projectId;
    chatId = String(input.chatId || "") || bot.primaryChatId;
    scrubIds = [bot.id];
  }
  const tab = cursor.getWorkspace(projectId).tabs.find((t) => t.id === chatId);
  if (!tab) throw new HttpError(404, "chat not found");
  const limit = Math.min(CHAT_READ_MAX, Math.max(1, Math.floor(Number(input.limit) || CHAT_READ_DEFAULT)));
  const all = tab.messages || [];
  // Registered secret values first, then anything that LOOKS like a key/token (pasted keys,
  // tool-output echoes, other bots' secrets in a room).
  const scrub = (s: string) => scrubSecretShapes(scrubIds.reduce((acc, id) => scrubBotSecretValues(id, acc), s));
  const messages = all.slice(-limit).map((m) => {
    const raw = m as unknown as Record<string, unknown>;
    const text = scrub(String(raw.text || ""));
    const out: ChatReadMessage = {
      id: String(raw.id || ""),
      role: String(raw.role || ""),
      text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text,
    };
    if (typeof raw.at === "number") out.at = raw.at;
    const b = raw.bot as { name?: string } | undefined;
    if (b?.name) out.bot = b.name;
    if (raw.note) out.note = String(raw.note);
    if (raw.model) out.model = String(raw.model);
    if (Array.isArray(raw.steps)) out.steps = raw.steps.length;
    return out;
  });
  return { ok: true, projectId, chatId, total: all.length, messages };
}

const SECRET_SHAPES: RegExp[] = [
  /\bsk-[A-Za-z0-9_\-]{16,}/g, // OpenAI-style
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /\bxox[abprs]-[A-Za-z0-9\-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[0-9A-Za-z_\-]{30,}/g, // Google API key
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
];

/** Pattern-based redaction for chat text read by an operator (M3). */
export function scrubSecretShapes(text: string): string {
  let s = redactSecrets(String(text || ""));
  for (const re of SECRET_SHAPES) s = s.replace(re, "[redacted]");
  return s;
}
