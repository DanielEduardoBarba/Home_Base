/**
 * QA regressions for external-operator evidence and attestation.
 * On the pre-fix head these assertions fail: caller-supplied verifier ids are
 * accepted, made-up SHAs and failing logs count as evidence, a corrupt store
 * reads as empty, and refusal dedupe only looks at the last ledger row.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { ROOT, RUNTIME_DIR, upsertProjectFromInput } from "../../src/config";
import { _resetBotsStoreForTests } from "../../src/bots";
import { _resetCursorJobsForTests } from "../../src/cursor_jobs";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { _resetFloorsForTests } from "../../src/factory/floors";
import { readEntries, verifyChain, _resetLedgerForTests } from "../../src/factory/ledger";
import {
  advanceFactoryFloor,
  approveDanGate,
  createFactoryFloor,
  MCP_ACTOR,
} from "../../src/factory/lifecycle";
import {
  operatorSnapshot,
  registerFloorVerifier,
  submitStageEvidence,
  _resetOperatorForTests,
} from "../../src/factory/operator";
import { addFactoryBot } from "../../src/factory/bots";
import { getProgress, _resetProgressForTests } from "../../src/factory/progress";
import { applySettingsPatch } from "../../src/factory/settings";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { MCP_FEATURE_DEFAULTS, buildMcpTools } from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";

const features = { ...MCP_FEATURE_DEFAULTS, factory: true as const };
const dan = { type: "human" as const, id: "dan" };
const OPERATOR_TOKEN = "tok_operator";

function asPrincipal<T>(actorId: string, fn: () => T | Promise<T>): Promise<T> {
  return mcpRequestContext.run({ actorId, actorLabel: actorId }, fn) as Promise<T>;
}

function initRepo(): { dir: string; sha: string } {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-opq-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: dir });
  execFileSync("git", ["branch", "feature/monofone"], { cwd: dir });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  return { dir, sha };
}

async function floorWithItem(sha: string, repo: string, projectId: string) {
  upsertProjectFromInput({ path: repo, id: projectId, name: "QA Floor" });
  const floor = createFactoryFloor({
    projectId,
    title: "QA attest",
    brief: "attest",
    actor: MCP_ACTOR,
    executionMode: "external",
  });
  applySettingsPatch(floor.id, { qaAttestedVerify: true }, { actor: dan });
  const tools = buildMcpTools(features);
  await asPrincipal(OPERATOR_TOKEN, () =>
    tools.homebase_factory_items_register!.execute({
      floorId: floor.id,
      items: [{ id: "AC1", label: "Boots", weight: 1 }],
    }),
  );
  await asPrincipal(OPERATOR_TOKEN, () =>
    tools.homebase_factory_item_evidence!.execute({
      floorId: floor.id,
      itemId: "AC1",
      commitSha: sha,
      testName: "boots.test.ts",
      logExcerpt: "pass 1",
      artifactLink: "https://example.test/ac1.log",
    }),
  );
  return { floor, tools };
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
});

describe("QA attest identity", () => {
  test("operator cannot verify its own item with case, unicode, unknown, or self ids", async () => {
    const { dir, sha } = initRepo();
    const { floor, tools } = await floorWithItem(sha, dir, "qafloor");
    const forged = ["Mcp", "mcp\u200b", "dan", "anyone-i-made-up", "mcp", OPERATOR_TOKEN];
    for (const verifierId of forged) {
      let err: unknown;
      try {
        await asPrincipal(OPERATOR_TOKEN, () =>
          tools.homebase_factory_item_attest!.execute({
            floorId: floor.id,
            itemId: "AC1",
            verifierId,
          }),
        );
      } catch (e) {
        err = e;
      }
      expect((err as { status?: number } | undefined)?.status, verifierId).toBe(403);
    }
    expect(getProgress(floor.id).items.find((i) => i.id === "AC1")?.status).toBe("open");
  }, 20_000);

  test("failing evidence cannot be attested to verified", async () => {
    const { dir, sha } = initRepo();
    upsertProjectFromInput({ path: dir, id: "failfloor", name: "Fail Floor" });
    const floor = createFactoryFloor({
      projectId: "failfloor",
      title: "Fail evidence",
      brief: "fail",
      actor: MCP_ACTOR,
      executionMode: "external",
    });
    applySettingsPatch(floor.id, { qaAttestedVerify: true }, { actor: dan });
    const tools = buildMcpTools(features);
    await asPrincipal(OPERATOR_TOKEN, () =>
      tools.homebase_factory_items_register!.execute({
        floorId: floor.id,
        items: [{ id: "AC1", label: "Boots", weight: 1 }],
      }),
    );
    let submitErr: unknown;
    try {
      await asPrincipal(OPERATOR_TOKEN, () =>
        tools.homebase_factory_item_evidence!.execute({
          floorId: floor.id,
          itemId: "AC1",
          commitSha: sha,
          testName: "boots.test.ts",
          logExcerpt: "FAIL boots.test.ts expected 1 received 0",
          artifactLink: "https://example.test/ac1.log",
        }),
      );
    } catch (e) {
      submitErr = e;
    }
    if (!submitErr) {
      let attestErr: unknown;
      try {
        await asPrincipal(OPERATOR_TOKEN, () =>
          tools.homebase_factory_item_attest!.execute({
            floorId: floor.id,
            itemId: "AC1",
            verifierId: "qa-1",
          }),
        );
      } catch (e) {
        attestErr = e;
      }
      expect(attestErr).toBeTruthy();
    }
    expect(getProgress(floor.id).items.find((i) => i.id === "AC1")?.status).not.toBe("verified");
  }, 20_000);

  test("a registered QA token can attest; a caller-supplied verifierId is ignored", async () => {
    const { dir, sha } = initRepo();
    const { floor, tools } = await floorWithItem(sha, dir, "qatok");
    const qa = await addFactoryBot(floor, "qa_tester", { name: "Floor QA" });
    registerFloorVerifier({ floorId: floor.id, tokenId: "tok_qa_verifier", botId: qa.id, actor: dan });
    let operatorErr: unknown;
    try {
      await asPrincipal(OPERATOR_TOKEN, () =>
        tools.homebase_factory_item_attest!.execute({
          floorId: floor.id,
          itemId: "AC1",
          verifierId: qa.id,
        }),
      );
    } catch (e) {
      operatorErr = e;
    }
    expect((operatorErr as { status?: number }).status).toBe(403);
    const attested = JSON.parse(
      String(
        await asPrincipal("tok_qa_verifier", () =>
          tools.homebase_factory_item_attest!.execute({
            floorId: floor.id,
            itemId: "AC1",
            verifierId: "anyone-i-made-up",
          }),
        ),
      ),
    ) as { item: { status: string }; attestation: { verifier: { id: string } } };
    expect(attested.item.status).toBe("verified");
    expect(attested.attestation.verifier.id).toBe(qa.id);
  }, 20_000);

  test("repeat attestation does not append another row", async () => {
    const { dir, sha } = initRepo();
    const { floor, tools } = await floorWithItem(sha, dir, "repeatfloor");
    const qa = await addFactoryBot(floor, "qa_tester", { name: "QA" });
    registerFloorVerifier({ floorId: floor.id, tokenId: "tok_qa_verifier", botId: qa.id, actor: dan });
    const first = JSON.parse(
      String(
        await asPrincipal("tok_qa_verifier", () =>
          tools.homebase_factory_item_attest!.execute({ floorId: floor.id, itemId: "AC1" }),
        ),
      ),
    ) as { item: { status: string } };
    expect(first.item.status).toBe("verified");
    const before = operatorSnapshot(floor.id).attestations.length;
    const second = JSON.parse(
      String(
        await asPrincipal("tok_qa_verifier", () =>
          tools.homebase_factory_item_attest!.execute({ floorId: floor.id, itemId: "AC1" }),
        ),
      ),
    ) as { item: { status: string } };
    expect(second.item.status).toBe("verified");
    expect(operatorSnapshot(floor.id).attestations.length).toBe(before);
  }, 20_000);
});

describe("QA evidence and store", () => {
  test("made-up SHA is rejected; a real repo SHA is accepted", () => {
    const { dir, sha } = initRepo();
    upsertProjectFromInput({ path: dir, id: "shafloor", name: "SHA Floor" });
    const floor = createFactoryFloor({
      projectId: "shafloor",
      title: "SHA",
      brief: "sha",
      actor: MCP_ACTOR,
      executionMode: "external",
    });
    expect(() =>
      submitStageEvidence({
        floorId: floor.id,
        actor: MCP_ACTOR,
        repo: "shafloor",
        branch: "feature/monofone",
        commitSha: "abcdef1",
        testResults: "passed",
      }),
    ).toThrow(/sha|commit|not found/i);
    const ok = submitStageEvidence({
      floorId: floor.id,
      actor: MCP_ACTOR,
      repo: "shafloor",
      branch: "feature/monofone",
      commitSha: sha,
      testResults: "passed",
    });
    expect(ok.evidence.commitSha.toLowerCase()).toBe(sha.toLowerCase());
  }, 20_000);

  test("corrupt evidence store fails closed", () => {
    const { dir } = initRepo();
    upsertProjectFromInput({ path: dir, id: "corruptfloor", name: "Corrupt" });
    const floor = createFactoryFloor({
      projectId: "corruptfloor",
      title: "Corrupt",
      brief: "store",
      actor: MCP_ACTOR,
      executionMode: "external",
    });
    writeFileSync(join(RUNTIME_DIR, "factory_operator.json"), "{not-json", { mode: 0o600 });
    expect(() => operatorSnapshot(floor.id)).toThrow(/corrupt|unreadable|evidence store/i);
  });

  test("identical refusals dedupe even when another ledger row sits between them", () => {
    const { dir } = initRepo();
    upsertProjectFromInput({ path: dir, id: "dedupe2", name: "Dedupe" });
    const floor = createFactoryFloor({
      projectId: "dedupe2",
      title: "Dedupe",
      brief: "gates",
      actor: MCP_ACTOR,
    });
    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    const refused = advanceFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR });
    expect(refused.status).toBe("refused");
    const skip = advanceFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR, toStage: "build" });
    expect(skip.status).toBe("refused");
    const afterSkip = readEntries(floor.id).length;
    const unfinishedAgain = advanceFactoryFloor({ floorId: floor.id, actor: MCP_ACTOR });
    expect(unfinishedAgain.status).toBe("refused");
    expect(readEntries(floor.id).length).toBe(afterSkip);
    expect(verifyChain(floor.id).ok).toBe(true);
  });
});
