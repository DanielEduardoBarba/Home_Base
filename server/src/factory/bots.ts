/**
 * Factory Bots / Floor Manager (phase 1 J4 / F1-AC28).
 * Floor create adds one idle, hidden Floor Manager bot.
 */
import { HttpError } from "../auth";
import {
  createHiddenFactoryBot,
  getBot,
  listBotRoster,
  type BotProfile,
} from "../bots";
import {
  isBotRuntimeStubEnabled,
  stubBotRun,
  type StubBotRunResult,
} from "../bot_runtime";
import type { Floor } from "./floors";
import { getFloor, _replaceFloorRecord, scrubFloor } from "./floors";
import { appendEntry } from "./ledger";
import { evaluateStageGate } from "./signoffs";
import { scrubText } from "./scrub";

export const FLOOR_MANAGER_ROLE = "floor_manager" as const;

/** List Factory bots attached to a Floor (includes hidden). */
export function listFloorBots(floorId: string): BotProfile[] {
  const id = String(floorId || "").trim();
  if (!id) return [];
  const { bots } = listBotRoster({ includeHidden: true });
  return bots.filter((b) => b.factoryFloorId === id);
}

export function getFloorManager(floorId: string): BotProfile | null {
  return (
    listFloorBots(floorId).find((b) => b.factoryRole === FLOOR_MANAGER_ROLE) ||
    null
  );
}

/**
 * Ensure a Floor has exactly one hidden Floor Manager (idle).
 * Idempotent: returns the existing manager when present.
 */
export function ensureFloorManager(floor: Floor): BotProfile {
  const existing = getFloorManager(floor.id);
  if (existing) return existing;

  const slugBase = `fm-${floor.slug}`.toLowerCase().slice(0, 48);
  const name = `Floor Manager · ${scrubText(floor.name).slice(0, 40)}`;
  const bot = createHiddenFactoryBot({
    name,
    slug: slugBase,
    label: "Floor Manager",
    instructions:
      "You are the Floor Manager for this Factory Floor. Coordinate Factory Bots, track progress and sign-offs, and never flip Dan's gates.",
    factoryFloorId: floor.id,
    factoryRole: FLOOR_MANAGER_ROLE,
    avatar: "FM",
  });

  const entry = appendEntry({
    floorId: floor.id,
    kind: "bot_added",
    actor: { type: "system", id: "factory" },
    evidence: [],
    evidenceNote: "Floor Manager created",
    data: {
      botId: bot.id,
      role: FLOOR_MANAGER_ROLE,
      hidden: true,
    },
    source: "human",
  });
  _replaceFloorRecord(
    scrubFloor({
      ...floor,
      ledgerHead: { seq: entry.seq, hash: entry.hash },
      updatedAt: Date.now(),
    }),
  );

  return bot;
}

/**
 * Run the Floor Manager through the stub runtime (or refuse without stub).
 * Used by gating tests — no Cursor key required when HB_BOT_RUNTIME=stub.
 */
export function runFloorManagerStub(
  floorId: string,
  prompt: string,
): StubBotRunResult & { botId: string; gate: ReturnType<typeof evaluateStageGate> } {
  if (!isBotRuntimeStubEnabled()) {
    throw new HttpError(
      503,
      "Floor Manager stub run requires HB_BOT_RUNTIME=stub in a non-production build",
    );
  }
  const floor = getFloor(floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const mgr = getFloorManager(floor.id) || ensureFloorManager(floor);
  const result = stubBotRun({
    prompt,
    botId: mgr.id,
    role: FLOOR_MANAGER_ROLE,
  });
  const gate = evaluateStageGate(getFloor(floor.id) || floor);
  return { ...result, botId: mgr.id, gate };
}

export function floorManagerChatExists(botId: string): boolean {
  const bot = getBot(botId);
  if (!bot) return false;
  return Boolean(bot.primaryChatId);
}
