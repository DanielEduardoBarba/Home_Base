/**
 * Operator MCP Factory tools. Reads plus create/start/advance (lifecycle).
 * Payloads call the same store/lifecycle functions as the Floor UI.
 */
import { HttpError } from "../auth";
import { listFloorBots } from "./bots";
import { getFloor, listFloors } from "./floors";
import { readClaims } from "./claims";
import { readEntries, verifyChain } from "./ledger";
import {
  advanceFactoryFloor,
  createFactoryFloor,
  MCP_ACTOR,
  startFactoryFloor,
} from "./lifecycle";
import { getProgress } from "./progress";

export function factoryFloorListPayload(opts?: { includeArchived?: boolean }) {
  const floors = listFloors({ includeArchived: opts?.includeArchived === true }).map((floor) => {
    const progress = getProgress(floor.id);
    return {
      id: floor.id,
      name: floor.name,
      slug: floor.slug,
      status: floor.status,
      isDevcon1: floor.isDevcon1,
      stage: floor.stage,
      spendCap: floor.spendCap ?? null,
      progress: {
        percentVerified: progress.percentVerified,
        eta: progress.eta,
      },
    };
  });
  return { floors };
}

export function factoryFloorGetPayload(idOrSlug: string) {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  const progress = getProgress(floor.id);
  const team = listFloorBots(floor.id).map((b) => ({
    id: b.id,
    role: b.factoryRole || "",
    name: b.name,
  }));
  return {
    floor,
    team,
    progress: {
      percentVerified: progress.percentVerified,
      eta: progress.eta,
      drops: progress.drops,
    },
    ledgerIntegrity: verifyChain(floor.id),
    spendCap: floor.spendCap ?? null,
  };
}

export function factoryLedgerReadPayload(
  idOrSlug: string,
  opts?: { afterSeq?: number; limit?: number; kind?: string; stage?: string; actor?: string },
) {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  const afterSeq = Number(opts?.afterSeq || 0) || 0;
  const limit = Math.min(Math.max(Number(opts?.limit || 50) || 50, 1), 200);
  const kind = String(opts?.kind || "").trim();
  const stage = String(opts?.stage || "").trim();
  const actor = String(opts?.actor || "").trim();
  let entries = readEntries(floor.id).filter((e) => e.seq > afterSeq);
  if (kind) entries = entries.filter((e) => e.kind === kind);
  if (stage) entries = entries.filter((e) => e.stage === stage);
  if (actor) entries = entries.filter((e) => e.actor.id === actor || e.actor.type === actor);
  return { floorId: floor.id, entries: entries.slice(0, limit), ledgerIntegrity: verifyChain(floor.id) };
}

export function factoryClaimsReadPayload(
  idOrSlug: string,
  opts?: { afterSeq?: number; limit?: number; step?: string; verdict?: string },
) {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  const afterSeq = Number(opts?.afterSeq || 0) || 0;
  const limit = Math.min(Math.max(Number(opts?.limit || 50) || 50, 1), 200);
  const step = String(opts?.step || "").trim();
  const verdict = String(opts?.verdict || "").trim();
  let claims = readClaims(floor.id).filter((row) => row.seq > afterSeq);
  if (step) claims = claims.filter((row) => row.step === step);
  if (verdict) claims = claims.filter((row) => row.verdict === verdict);
  return { floorId: floor.id, claims: claims.slice(0, limit) };
}

export function factoryFloorCreatePayload(input: {
  projectId: string;
  title: string;
  brief: string;
}) {
  const floor = createFactoryFloor({
    projectId: String(input.projectId || ""),
    title: String(input.title || ""),
    brief: String(input.brief || ""),
    actor: MCP_ACTOR,
  });
  return {
    floor,
    manager: listFloorBots(floor.id).find((b) => b.factoryRole === "floor_manager") ?? null,
  };
}

export async function factoryFloorStartPayload(floorId: string) {
  return startFactoryFloor({ floorId: String(floorId || ""), actor: MCP_ACTOR });
}

export function factoryFloorAdvancePayload(
  floorId: string,
  opts?: { toStage?: string },
) {
  return advanceFactoryFloor({
    floorId: String(floorId || ""),
    actor: MCP_ACTOR,
    ...(opts?.toStage ? { toStage: opts.toStage as never } : {}),
  });
}
