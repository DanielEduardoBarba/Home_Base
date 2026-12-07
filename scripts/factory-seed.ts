/**
 * Factory phase 1 acceptance seed.
 *
 * Creates a deterministic throwaway set: 20 Floors, one with at least 20
 * ledger rows, one with a sign-off then a reopen, and one filled to 12 bots.
 *
 * Refuses unless HOMEBASE_RUNTIME is an absolute throwaway directory.
 * Never calls the bot runtime unless BOTH are set:
 *   HB_BOT_RUNTIME=stub
 *   HB_ALLOW_STUB_RUNTIME=1
 *
 *   HOMEBASE_RUNTIME=/tmp/hb-factory-seed bun scripts/factory-seed.ts
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

export function assertThrowawayRuntime(runtime: string | undefined): string {
  const raw = String(runtime || "").trim();
  if (!raw) {
    throw new Error("HOMEBASE_RUNTIME must point at a throwaway directory");
  }
  if (!isAbsolute(raw)) {
    throw new Error("HOMEBASE_RUNTIME must be an absolute path");
  }
  const abs = resolve(raw);
  const banned = [
    resolve("/var/lib/homebased"),
    resolve("/var/lib/homebase"),
    resolve(REPO_ROOT, ".runtime"),
  ];
  if (banned.some((p) => abs === p || abs.startsWith(`${p}/`))) {
    throw new Error("HOMEBASE_RUNTIME must not be the live Home Base runtime");
  }
  const folded = abs.toLowerCase();
  const throwaway =
    folded === "/tmp" ||
    folded.startsWith("/tmp/") ||
    folded.includes("throwaway") ||
    folded.includes("factory-seed") ||
    folded.includes("qa-factory");
  if (!throwaway) {
    throw new Error(
      "HOMEBASE_RUNTIME must be under /tmp or contain throwaway, factory-seed, or qa-factory",
    );
  }
  return abs;
}

/** Stub runtime is used only when both variables are set. One of them is not enough. */
export function stubRuntimeRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const runtime = String(env.HB_BOT_RUNTIME || "").trim().toLowerCase() === "stub";
  const allow = String(env.HB_ALLOW_STUB_RUNTIME || "").trim() === "1";
  return runtime && allow;
}

function alreadySeeded(abs: string): boolean {
  const path = join(abs, "factory_floors.json");
  if (!existsSync(path)) return false;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { floors?: Array<{ name?: string }> };
    const names = new Set((raw.floors || []).map((f) => f.name));
    return names.has("Seed Floor 01") && names.has("Seed Floor 20");
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const abs = assertThrowawayRuntime(process.env.HOMEBASE_RUNTIME);
  mkdirSync(abs, { recursive: true });
  process.env.HOMEBASE_RUNTIME = abs;
  process.env.HOMEBASE_HOME = abs;
  process.env.HOMEBASE_PROJECTS = join(abs, "config", "projects.json");
  process.env.HOMEBASE_BOT_WORKSPACES_ROOT = join(abs, "bot_workspaces");
  mkdirSync(process.env.HOMEBASE_BOT_WORKSPACES_ROOT, { recursive: true });

  if (alreadySeeded(abs)) {
    console.log(`factory seed already present in ${abs}`);
    return;
  }

  const { createFloor, listFloors } = await import("../server/src/factory/floors");
  const { verifiedHumanFromSession } = await import("../server/src/factory/session_actor");
  const { addFactoryBot, runFloorManagerStub } = await import("../server/src/factory/bots");
  const { appendEntry, readEntries } = await import("../server/src/factory/ledger");
  const { registerItems, verifyItem, reopenItem } = await import("../server/src/factory/progress");
  const { recordSignoff } = await import("../server/src/factory/signoffs");
  const { isBotRuntimeStubEnabled } = await import("../server/src/bot_runtime");

  const human = verifiedHumanFromSession({ sub: "qa-seed" });
  const actor = { type: "human" as const, id: "qa-seed" };
  const report = [{ type: "report" as const, kind: "qa_report" as const, ref: "reports/qa-seed.txt" }];

  for (let i = 1; i <= 20; i++) {
    const name = `Seed Floor ${String(i).padStart(2, "0")}`;
    const floor = createFloor({
      name,
      idea: `Deterministic Factory seed floor ${i}`,
      createdBy: actor,
      ...(i === 18 ? { spendCap: { value: 25 } } : {}),
    });
    if (i === 18) {
      const have = readEntries(floor.id).length;
      for (let n = have; n < 22; n++) {
        appendEntry({
          floorId: floor.id,
          kind: "note",
          actor,
          evidence: [],
          evidenceNote: `seed ledger row ${n + 1}`,
          source: "human",
        });
      }
    }
    if (i === 19) {
      const [item] = registerItems({
        floorId: floor.id,
        stage: "build",
        actor,
        items: [{ label: "seed item", weight: 10 }],
      });
      verifyItem({
        floorId: floor.id,
        itemId: item!.id,
        actor: human,
        evidence: [{ type: "file", ref: "evidence/seed.txt" }],
      });
      recordSignoff({
        floorId: floor.id,
        role: "qa",
        stage: "build",
        actor: human,
        evidence: report,
      });
      reopenItem({
        floorId: floor.id,
        itemId: item!.id,
        actor: human,
        reason: "fixture reopen after sign-off",
      });
    }
    if (i === 20) {
      for (let n = 1; n <= 11; n++) {
        await addFactoryBot(floor, "developer", { name: `Seed Dev ${n}` });
      }
    }
  }

  if (stubRuntimeRequested() && isBotRuntimeStubEnabled()) {
    const first = listFloors().find((f) => f.name === "Seed Floor 01");
    if (first) {
      runFloorManagerStub(first.id, "seed ping");
      console.log("stub runtime used for the Floor Manager on Seed Floor 01");
    }
  } else {
    console.log("stub runtime not used");
  }
  console.log(`factory seed wrote 20 Floors under ${abs}`);
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
