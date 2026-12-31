/**
 * External-operator MCP: drive a Floor without launching Cursor jobs.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { ROOT, upsertProjectFromInput } from "../../src/config";
import { _resetBotsStoreForTests } from "../../src/bots";
import {
  _resetCursorJobsForTests,
  _upsertCursorJobForTests,
} from "../../src/cursor_jobs";
import { getFloorAuditor, listFloorBots } from "../../src/factory/bots";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { floorWork } from "../../src/factory/driver";
import { getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { appendEntry, readEntries, verifyChain, _resetLedgerForTests } from "../../src/factory/ledger";
import {
  advanceFactoryFloor,
  approveDanGate,
  createFactoryFloor,
  MCP_ACTOR,
  startFactoryFloor,
} from "../../src/factory/lifecycle";
import { floorRefWarnings, registerFloorVerifier, _resetOperatorForTests } from "../../src/factory/operator";
import { addFactoryBot } from "../../src/factory/bots";
import { _resetProgressForTests } from "../../src/factory/progress";
import { applySettingsPatch } from "../../src/factory/settings";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { saveUsagePausePercent } from "../../src/factory/usage_pause";
import {
  MCP_FEATURE_DEFAULTS,
  buildMcpTools,
} from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";
import * as usageStats from "../../src/usage_stats";
import { mapCursorSpending } from "../../src/cursor_spending";
import { spyOn } from "bun:test";

const features = { ...MCP_FEATURE_DEFAULTS, factory: true as const };
const dan = { type: "human" as const, id: "dan" };

function asAdmin<T>(fn: () => T | Promise<T>): Promise<T> {
  return mcpRequestContext.run({ actorId: "tok_admin", actorLabel: "test-admin" }, fn) as Promise<T>;
}

function initRepo(): string {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-op-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: dir });
  execFileSync("git", ["branch", "feature/monofone"], { cwd: dir });
  return dir;
}

function repoSha(dir: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

function registerProject(repo: string, id = "monofone") {
  return upsertProjectFromInput({ path: repo, id, name: "MonoFone" });
}

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetOperatorForTests();
  _resetBotsStoreForTests();
  _resetCursorJobsForTests();
  _setFactoryInstanceForTests(false);
  saveUsagePausePercent(40);
});

describe("external operator MCP", () => {
  test("create in external mode, start and advance do not launch Cursor jobs", async () => {
    const repo = initRepo();
    const sha = repoSha(repo);
    registerProject(repo);
    mkdirSync(join(repo, "docs", "factory"), { recursive: true });
    writeFileSync(join(repo, "docs", "factory", "spec.md"), "# spec\n");
    const tools = buildMcpTools(features);
    const created = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_create!.execute({
            projectId: "monofone",
            title: "MonoFone",
            brief: "Build MonoFone on feature/monofone. Spec lives at docs/factory/spec.md.",
            executionMode: "external",
          }),
        ),
      ),
    ) as { floor: { id: string; settings: { externalOperator?: boolean } }; executionMode: string; warnings: string[] };
    expect(created.executionMode).toBe("external");
    expect(created.floor.settings.externalOperator).toBe(true);
    expect(created.warnings.some((w) => /spec file path is missing/i.test(w))).toBe(false);

    const floorId = created.floor.id;
    const started = JSON.parse(
      String(await asAdmin(() => tools.homebase_factory_floor_start!.execute({ floorId }))),
    ) as { status: string; executionMode: string; job?: unknown };
    expect(started.status).toBe("started");
    expect(started.executionMode).toBe("external");
    expect(started.job).toBeUndefined();
    expect(floorWork(getFloor(floorId)!).state).toBe("running");

    approveDanGate({ floorId, gate: "brief", actor: dan });
    const blocked = JSON.parse(
      String(await asAdmin(() => tools.homebase_factory_floor_advance!.execute({ floorId }))),
    ) as { status: string; reason?: string };
    expect(blocked.status).toBe("refused");
    expect(String(blocked.reason || "")).toMatch(/stage evidence/i);
    expect(getFloor(floorId)?.stage).toBe("feasibility");

    const submitted = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_stage_evidence!.execute({
            floorId,
            repo: "monofone",
            branch: "feature/monofone",
            commitSha: sha,
            testResults: "feasibility checks passed",
            notes: "worked outside Home Base",
          }),
        ),
      ),
    ) as { evidence: { commitSha: string } };
    expect(submitted.evidence.commitSha).toBe(sha);

    const advanced = JSON.parse(
      String(await asAdmin(() => tools.homebase_factory_floor_advance!.execute({ floorId }))),
    ) as { status: string; to?: string };
    expect(advanced.status).toBe("advanced");
    expect(getFloor(floorId)?.stage).toBe("spec1");
    expect(verifyChain(floorId).ok).toBe(true);
  });

  test("job mode MCP advance refuses without a finished run", async () => {
    const repo = initRepo();
    registerProject(repo, "jobfloor");
    const floor = createFactoryFloor({
      projectId: "jobfloor",
      title: "Job floor",
      brief: "job mode",
      actor: MCP_ACTOR,
    });
    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    const refused = advanceFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR });
    expect(refused.status).toBe("refused");
    if (refused.status === "refused") {
      expect(refused.reason).toMatch(/finished run/i);
    }
    expect(getFloor(floor.id)?.stage).toBe("feasibility");
  });

  test("missing start-job record is reported clearly", async () => {
    const repo = initRepo();
    registerProject(repo, "missjob");
    const floor = createFactoryFloor({
      projectId: "missjob",
      title: "Missing job",
      brief: "job vanished",
      actor: MCP_ACTOR,
    });
    appendEntry({
      floorId: floor.id,
      kind: "note",
      actor: MCP_ACTOR,
      evidence: [],
      evidenceNote: "Floor started",
      stage: floor.stage,
      data: { action: "start", jobId: "83b7e7d65408", branch: "feature/missjob", source: "mcp" },
      source: "human",
    });
    const tools = buildMcpTools(features);
    const state = JSON.parse(
      String(await asAdmin(() => tools.homebase_factory_floor_state!.execute({ floorId: floor.id }))),
    ) as { jobRecord: { status: string; jobId: string; error: string }; work: { error?: string } };
    expect(state.jobRecord.status).toBe("missing");
    expect(state.jobRecord.jobId).toBe("83b7e7d65408");
    expect(state.jobRecord.error).toMatch(/83b7e7d65408.*not found/);
    expect(String(state.work.error || "")).toMatch(/not found/);

    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    const advanced = JSON.parse(
      String(await asAdmin(() => tools.homebase_factory_floor_advance!.execute({ floorId: floor.id }))),
    ) as { status: string; reason?: string };
    expect(advanced.status).toBe("refused");
    expect(String(advanced.reason || "")).toMatch(/83b7e7d65408.*not found/);
  });

  test("register AC items, submit evidence, refuse self-verify, allow QA attest when toggled", async () => {
    const repo = initRepo();
    const sha = repoSha(repo);
    registerProject(repo, "acfloor");
    const floor = createFactoryFloor({
      projectId: "acfloor",
      title: "AC floor",
      brief: "acceptance",
      actor: MCP_ACTOR,
      executionMode: "external",
    });
    const tools = buildMcpTools(features);
    const registered = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_items_register!.execute({
            floorId: floor.id,
            items: [
              { id: "AC1", label: "Boots", weight: 1 },
              { id: "AC2", label: "Calls", weight: 1 },
            ],
          }),
        ),
      ),
    ) as { items: Array<{ id: string; producerBotId?: string; status: string }> };
    expect(registered.items.map((i) => i.id)).toEqual(["AC1", "AC2"]);
    expect(registered.items[0]?.producerBotId).toBe("tok_admin");
    expect(registered.items[0]?.status).toBe("open");

    await asAdmin(() =>
      tools.homebase_factory_item_evidence!.execute({
        floorId: floor.id,
        itemId: "AC1",
        commitSha: sha,
        testName: "boots.test.ts",
        logExcerpt: "pass 1",
        artifactLink: "https://example.test/ac1.log",
      }),
    );

    let denied: unknown;
    try {
      await asAdmin(() =>
        tools.homebase_factory_item_attest!.execute({
          floorId: floor.id,
          itemId: "AC1",
          verifierId: "qa-1",
        }),
      );
    } catch (err) {
      denied = err;
    }
    expect((denied as { status?: number }).status).toBe(403);

    applySettingsPatch(floor.id, { qaAttestedVerify: true }, { actor: dan });
    let self: unknown;
    try {
      await asAdmin(() =>
        tools.homebase_factory_item_attest!.execute({
          floorId: floor.id,
          itemId: "AC1",
          verifierId: "mcp",
        }),
      );
    } catch (err) {
      self = err;
    }
    expect((self as { status?: number }).status).toBe(403);

    const qa = await addFactoryBot(getFloor(floor.id)!, "qa_tester", { name: "Floor QA" });
    registerFloorVerifier({
      floorId: floor.id,
      tokenId: "tok_qa",
      botId: qa.id,
      actor: dan,
    });
    const attested = JSON.parse(
      String(
        await mcpRequestContext.run({ actorId: "tok_qa", actorLabel: "qa" }, () =>
          tools.homebase_factory_item_attest!.execute({
            floorId: floor.id,
            itemId: "AC1",
            verifierId: "anyone-i-made-up",
            note: "QA saw the log",
          }),
        ),
      ),
    ) as { item: { status: string }; attestation: { verifier: { id: string }; producerId: string } };
    expect(attested.item.status).toBe("verified");
    expect(attested.attestation.verifier.id).toBe(qa.id);
    expect(attested.attestation.producerId).toBe("tok_admin");
    const rows = readEntries(floor.id);
    expect(rows.some((e) => e.kind === "item_verified" && e.actor.id === qa.id)).toBe(true);
    expect(verifyChain(floor.id).ok).toBe(true);
  });

  test("state reports pending gates, usage pause, override, and team includes Auditor", async () => {
    const repo = initRepo();
    registerProject(repo, "statefloor");
    const floor = createFactoryFloor({
      projectId: "statefloor",
      title: "State floor",
      brief: "see state",
      actor: MCP_ACTOR,
    });
    const tools = buildMcpTools(features);
    const state = JSON.parse(
      String(await asAdmin(() => tools.homebase_factory_floor_state!.execute({ floorId: floor.id }))),
    ) as {
      pendingApprovals: Array<{ gate: string }>;
      usageGate: { pauseLine: number | null };
      usageOverrideOpen: boolean;
      team: Array<{ role: string }>;
      executionMode: string;
    };
    expect(state.pendingApprovals.some((g) => g.gate === "brief")).toBe(true);
    expect(state.usageGate.pauseLine).toBe(40);
    expect(state.usageOverrideOpen).toBe(false);
    expect(state.team.some((b) => b.role === "auditor")).toBe(true);
    expect(state.team.some((b) => b.role === "floor_manager")).toBe(true);
    expect(getFloorAuditor(floor.id)).toBeTruthy();
    expect(listFloorBots(floor.id).some((b) => b.factoryRole === "auditor")).toBe(false);
    expect(state.executionMode).toBe("job");
  });

  test("usage pause refusal returns pause line, usage, and override; identical refusals dedupe", async () => {
    const repo = initRepo();
    registerProject(repo, "pausefloor");
    const floor = createFactoryFloor({
      projectId: "pausefloor",
      title: "Pause floor",
      brief: "pause",
      actor: MCP_ACTOR,
    });
    const spy = spyOn(usageStats, "usageOverview").mockImplementation(async () => ({
      spending: mapCursorSpending({
        period: { planUsage: { autoPercentUsed: 55, apiPercentUsed: 1 } },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));
    try {
      const first = await startFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR });
      expect(first.status).toBe("waiting_on_dan");
      if (first.status === "waiting_on_dan") {
        expect(first.gate).toBe("usage");
        expect(first.pauseLine).toBe(40);
        expect(first.usage && first.usage.status === "ok" ? first.usage.percent : 0).toBeGreaterThanOrEqual(40);
        expect(first.usageOverride).toBe(false);
      }
      const afterFirst = readEntries(floor.id).length;
      const second = await startFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR });
      expect(second.status).toBe("waiting_on_dan");
      expect(readEntries(floor.id).length).toBe(afterFirst);
      expect(verifyChain(floor.id).ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test("repeated waiting_on_dan and refused advances do not duplicate ledger rows", () => {
    const repo = initRepo();
    registerProject(repo, "dedupe");
    const floor = createFactoryFloor({
      projectId: "dedupe",
      title: "Dedupe",
      brief: "gates",
      actor: MCP_ACTOR,
    });
    const first = advanceFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR });
    expect(first.status).toBe("waiting_on_dan");
    const n = readEntries(floor.id).length;
    const second = advanceFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR });
    expect(second.status).toBe("waiting_on_dan");
    expect(readEntries(floor.id).length).toBe(n);
    const skip1 = advanceFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR, toStage: "build" });
    expect(skip1.status).toBe("refused");
    const n2 = readEntries(floor.id).length;
    const skip2 = advanceFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR, toStage: "build" });
    expect(skip2.status).toBe("refused");
    expect(readEntries(floor.id).length).toBe(n2);
    expect(verifyChain(floor.id).ok).toBe(true);
  });

  test("create warns when the brief names a missing branch and omits the spec path", () => {
    const repo = initRepo();
    mkdirSync(join(repo, "docs", "factory"), { recursive: true });
    registerProject(repo, "warnfloor");
    const floor = createFactoryFloor({
      projectId: "warnfloor",
      title: "Warn",
      brief: "Ship MonoFone on feature/monofone-mvp after the spec is approved.",
      actor: MCP_ACTOR,
    });
    const warnings = floorRefWarnings(floor);
    expect(warnings.some((w) => /feature\/monofone-mvp/.test(w))).toBe(true);
    expect(warnings.some((w) => /spec file path is missing/.test(w))).toBe(true);
  });

  test("owner can switch a Floor into external operator mode from settings", () => {
    const repo = initRepo();
    registerProject(repo, "guifloor");
    const floor = createFactoryFloor({
      projectId: "guifloor",
      title: "GUI",
      brief: "toggle",
      actor: dan,
    });
    expect(floor.settings.externalOperator).toBe(false);
    const patched = applySettingsPatch(floor.id, { externalOperator: true }, { actor: dan });
    expect(patched.settings.externalOperator).toBe(true);
  });
});
