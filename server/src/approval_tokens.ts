/**
 * 1.27 (H4) — one-time approval tokens.
 *
 * Approving a parked unattended card mints a token for that exact action
 * (kind + tool + command/detail hash, and the bot). The approval hook consumes
 * it the first time the same action is asked for again, so the gate passes
 * once. A different action, another bot, a second try, or an expired token
 * is still gated. Tokens are on disk (0600), so they survive a restart.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";

const STORE_PATH = join(RUNTIME_DIR, "approval_tokens.json");
export const APPROVAL_TOKEN_TTL_MS = 30 * 60_000;

export type ApprovalToken = {
  id: string;
  cardId: string;
  kind: string;
  tool: string;
  argsHash: string;
  botId?: string;
  createdAt: number;
  expiresAt: number;
};

export function approvalArgsHash(a: { kind: string; tool: string; command?: string; detail?: string }): string {
  const text = String(a.command || a.detail || "").trim();
  return createHash("sha256")
    .update(JSON.stringify([String(a.kind || ""), String(a.tool || ""), text]))
    .digest("hex");
}

function read(): ApprovalToken[] {
  ensureRuntimeDirs();
  if (!existsSync(STORE_PATH)) return [];
  try {
    const raw = JSON.parse(readFileSync(STORE_PATH, "utf8")) as { tokens?: ApprovalToken[] };
    return Array.isArray(raw.tokens) ? raw.tokens : [];
  } catch {
    return [];
  }
}

function write(tokens: ApprovalToken[]): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, tokens }, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STORE_PATH);
  try {
    chmodSync(STORE_PATH, 0o600);
  } catch {
    /* ignore */
  }
}

export function mintApprovalToken(input: {
  cardId: string;
  kind: string;
  tool: string;
  command?: string;
  detail?: string;
  botId?: string;
  now?: number;
  ttlMs?: number;
}): ApprovalToken | null {
  // 1.27: no bot, no token (a bot-less token would match any bot).
  if (!input.botId) return null;
  const now = input.now ?? Date.now();
  const t: ApprovalToken = {
    id: randomBytes(12).toString("hex"),
    cardId: input.cardId,
    kind: input.kind,
    tool: input.tool,
    argsHash: approvalArgsHash(input),
    ...(input.botId ? { botId: input.botId } : {}),
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? APPROVAL_TOKEN_TTL_MS),
  };
  write([...read().filter((x) => x.expiresAt > now), t]);
  return t;
}

/** Use a token for exactly this action. Returns it (and removes it) or null. */
export function consumeApprovalToken(a: {
  kind: string;
  tool: string;
  command?: string;
  detail?: string;
  botId?: string;
  now?: number;
}): ApprovalToken | null {
  const now = a.now ?? Date.now();
  const all = read();
  const hash = approvalArgsHash(a);
  const live = all.filter((x) => x.expiresAt > now);
  // 1.27: a token is bound to one bot; a token (or a caller) without a botId never matches.
  const caller = String(a.botId || "");
  const i = caller ? live.findIndex((x) => x.argsHash === hash && !!x.botId && x.botId === caller) : -1;
  if (i < 0) {
    if (live.length !== all.length) write(live);
    return null;
  }
  const [hit] = live.splice(i, 1);
  write(live);
  return hit!;
}

export function revokeApprovalTokensForCard(cardId: string): void {
  const all = read();
  const rest = all.filter((x) => x.cardId !== cardId);
  if (rest.length !== all.length) write(rest);
}

export function approvalTokenPendingForCard(cardId: string): boolean {
  const now = Date.now();
  return read().some((x) => x.cardId === cardId && x.expiresAt > now);
}

export function _resetApprovalTokensForTests(): void {
  write([]);
}
