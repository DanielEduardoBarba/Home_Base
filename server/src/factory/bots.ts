/**
 * Factory Bots / Floor Manager (phase 1 J4 / F1-AC28).
 * Floor create adds one idle, hidden Floor Manager bot.
 */
import { HttpError } from "../auth";
import {
  createHiddenFactoryBot,
  FACTORY_BOTS_PER_FLOOR,
  findBotByProjectId,
  findFactoryBot,
  listFactoryBotsForFloor,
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
import { AUDITOR_CLAIM_PROMPT } from "./auditor_claim_run";
import { isSecretShaped, REDACTED, scrubText } from "./scrub";

export const FLOOR_MANAGER_ROLE = "floor_manager" as const;
export const AUDITOR_ROLE = "auditor" as const;

/** These roles may appear more than once on a Floor. Every other role is unique. */
const REPEATABLE_FACTORY_ROLES = new Set(["developer", "qa_tester"]);

function floorBotSide(floor: Floor): "devcon1" | "unassigned" {
  return floor.isDevcon1 ? "devcon1" : "unassigned";
}

export { FACTORY_BOTS_PER_FLOOR };

/**
 * Per-floor create queue. Concurrent addFactoryBot calls share one chain so
 * the cap check and the insert cannot both observe the same count.
 */
const floorCreateTail = new Map<string, Promise<void>>();

function withFloorBotCreateLock<T>(floorId: string, fn: () => T): Promise<T> {
  const prev = floorCreateTail.get(floorId) ?? Promise.resolve();
  const run = prev.then(() => fn());
  floorCreateTail.set(
    floorId,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

/**
 * Factory seats on a Floor (includes the hidden Floor Manager).
 * The Auditor is not a seat: it stays off this list and off the cap of 12.
 */
export function listFloorBots(floorId: string): BotProfile[] {
  return listFactoryBotsForFloor(floorId).filter((b) => b.factoryRole !== AUDITOR_ROLE);
}

/** Seats plus the hidden Auditor, for Floor team lists. Cap checks still use listFloorBots. */
export function listFloorTeam(floorId: string): BotProfile[] {
  const seats = listFloorBots(floorId);
  const auditor = getFloorAuditor(floorId);
  return auditor ? [...seats, auditor] : seats;
}

export function getFloorManager(floorId: string): BotProfile | null {
  return (
    listFloorBots(floorId).find((b) => b.factoryRole === FLOOR_MANAGER_ROLE) ||
    null
  );
}

export function getFloorAuditor(floorId: string): BotProfile | null {
  return (
    listFactoryBotsForFloor(floorId).find((b) => b.factoryRole === AUDITOR_ROLE) ||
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
    side: floorBotSide(floor),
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
 * One hidden read-only Auditor per Floor. Not a Factory Bot seat.
 * Idempotent: returns the existing Auditor when present.
 */
export function ensureFloorAuditor(floor: Floor): BotProfile {
  const existing = getFloorAuditor(floor.id);
  if (existing) return existing;

  const slugBase = `fa-${floor.slug}`.toLowerCase().slice(0, 48);
  const name = `Auditor · ${scrubText(floor.name).slice(0, 40)}`;
  const bot = createHiddenFactoryBot({
    name,
    slug: slugBase,
    label: "Auditor",
    instructions: [
      "You are the Floor Auditor. You may read the ask, the artifacts, and the raw evidence. You do not edit code or artifacts. A producer summary is not evidence.",
      AUDITOR_CLAIM_PROMPT,
    ].join("\n"),
    factoryFloorId: floor.id,
    factoryRole: AUDITOR_ROLE,
    avatar: "AU",
    chatMode: "ask",
    side: floorBotSide(floor),
  });

  const entry = appendEntry({
    floorId: floor.id,
    kind: "bot_added",
    actor: { type: "system", id: "factory" },
    evidence: [],
    evidenceNote: "Auditor created",
    data: {
      botId: bot.id,
      role: AUDITOR_ROLE,
      hidden: true,
      readOnly: true,
    },
    source: "human",
  });
  _replaceFloorRecord(
    scrubFloor({
      ...(getFloor(floor.id) || floor),
      ledgerHead: { seq: entry.seq, hash: entry.hash },
      updatedAt: Date.now(),
    }),
  );

  return bot;
}

/**
 * Add a Factory bot on this Floor. The hidden Floor Manager counts toward the
 * cap of 12. A 13th add is refused. Creates for one Floor are serialized.
 */
export function addFactoryBot(
  floor: Floor,
  role: string,
  opts?: { name?: string },
): Promise<BotProfile> {
  const floorId = String(floor?.id || "").trim();
  if (!floorId || !getFloor(floorId)) throw new HttpError(404, "floor not found");
  const rawRole = String(role || "").trim();
  if (!rawRole) throw new HttpError(400, "role required");
  if (isSecretShaped(rawRole)) throw new HttpError(400, "role looks like a secret");
  const scrubbedRole = scrubText(rawRole);
  if (!scrubbedRole || scrubbedRole === REDACTED || isSecretShaped(scrubbedRole)) {
    throw new HttpError(400, "role looks like a secret");
  }
  const cleanRole = scrubbedRole.trim().toLowerCase();
  if (!cleanRole) throw new HttpError(400, "role required");
  if (cleanRole === FLOOR_MANAGER_ROLE) {
    throw new HttpError(409, "Floor Manager is created with the Floor");
  }
  if (cleanRole === AUDITOR_ROLE) {
    throw new HttpError(409, "Auditor is created with the Floor");
  }
  const roleSlug = cleanRole.replace(/[^a-z0-9._-]/g, "").slice(0, 24);
  if (!roleSlug || isSecretShaped(roleSlug)) throw new HttpError(400, "role looks like a secret");
  return withFloorBotCreateLock(floorId, () => {
    const rawName = String(opts?.name || cleanRole).trim().slice(0, 64);
    const name = scrubText(rawName).slice(0, 64);
    if (!name || name === REDACTED) throw new HttpError(400, "name looks like a secret");
    const slug = `fx-${floor.slug}-${roleSlug}`
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, "")
      .slice(0, 48);
    if (
      !REPEATABLE_FACTORY_ROLES.has(roleSlug) &&
      listFloorBots(floorId).some((b) => b.factoryRole === roleSlug)
    ) {
      throw new HttpError(409, "that role is already on this Floor");
    }
    return createHiddenFactoryBot({
      name: name || roleSlug,
      slug: slug || `fx-${roleSlug}`,
      label: roleSlug.slice(0, 48),
      factoryFloorId: floorId,
      factoryRole: roleSlug,
      instructions: `Factory ${roleSlug} for this Floor.`,
      side: floorBotSide(floor),
    });
  });
}

/**
 * Run the Floor Manager through the stub runtime (or refuse without stub).
 * Used by gating tests — no Cursor key. Requires both stub env vars.
 */
export function runFloorManagerStub(
  floorId: string,
  prompt: string,
): StubBotRunResult & { botId: string; gate: ReturnType<typeof evaluateStageGate> } {
  if (!isBotRuntimeStubEnabled()) {
    throw new HttpError(
      503,
      "Floor Manager stub run requires HB_BOT_RUNTIME=stub and HB_ALLOW_STUB_RUNTIME=1 in a non-production build",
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

/** Floor id for a bot workspace project. Empty when the project is not a Floor bot. */
export function projectFloorId(projectId: string): string {
  return String(findBotByProjectId(projectId)?.factoryFloorId || "").trim();
}

export function floorManagerChatExists(botId: string): boolean {
  const bot = findFactoryBot(botId);
  if (!bot || bot.factoryRole !== FLOOR_MANAGER_ROLE) return false;
  return Boolean(bot.primaryChatId);
}
