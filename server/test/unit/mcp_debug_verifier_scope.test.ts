/** 1.29.80 — debug verifier registration is self-only; producers and evidence submitters are refused. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { addFactoryBot } from "../../src/factory/bots";
import { getFloor } from "../../src/factory/floors";
import { listMcpDebugAudit } from "../../src/mcp_debug_access";
import { clearToggle, installOwner, setToggle } from "../helpers/mcp_debug_fixture";
import {
  cleanupFloors, evidenceArgs, humanFloor, isolateFloors, mint, mcp, ok, operatorFloor,
  readStoreFile, refused, registerItem, stageArgs,
} from "../helpers/mcp_floor_fixture";

const REG = "homebase_factory_verifier_register";
const EVIDENCE = "homebase_factory_item_evidence";
const STAGE = "homebase_factory_stage_evidence";
const OFF = /MCP debug access is off/;
const SELF_ONLY = /only register the calling token/;
const WORKED = /produced items or submitted evidence/;
const OPERATOR = /operator token cannot be registered/;
const SLOW_MS = 20_000;

let restore: () => void;

beforeAll(() => {
  restore = installOwner();
});
afterAll(() => {
  restore();
});
beforeEach(() => {
  clearToggle();
  isolateFloors();
});
afterEach(() => {
  clearToggle();
  cleanupFloors();
});

async function turnOn() {
  expect((await setToggle(true)).status).toBe(200);
}

function verifierIds() {
  return readStoreFile().verifiers.map((v) => String(v.tokenId));
}

function auditError(actorId: string, reason: RegExp) {
  const rows = listMcpDebugAudit(50).filter(
    (a) => a.action === "factory.verifier.register" && a.actorId === actorId && a.result === "error",
  );
  expect(rows.length, `audit for ${actorId}`).toBeGreaterThan(0);
  expect(rows.some((row) => reason.test(String(row.error || "")))).toBe(true);
}

describe("MCP debug access on — verifier registration scope", () => {
  test("registering another token's id is refused even when that token is QA-capable", async () => {
    await turnOn();
    const { floorId } = humanFloor({ git: false, qaAttested: false });
    const who = mint("caller");
    const other = mint("qa-capable");
    const qaSeat = await addFactoryBot(getFloor(floorId)!, "qa_tester", { name: "QA" });
    expect((await ok(other, REG, { floorId, botId: qaSeat.id })).verifier).toMatchObject({ tokenId: other.id });
    const before = verifierIds();
    await refused(who, REG, { floorId, tokenId: other.id, role: "auditor" }, SELF_ONLY);
    auditError(who.id, SELF_ONLY);
    expect(verifierIds()).toEqual(before);
    expect(verifierIds()).not.toContain(who.id);
  }, SLOW_MS);

  test("self-registration with no tokenId succeeds for a clean token", async () => {
    await turnOn();
    const { floorId } = humanFloor({ git: false, qaAttested: false });
    const who = mint("clean");
    const out = await ok(who, REG, { floorId, role: "qa_tester" });
    expect(out.verifier).toMatchObject({ tokenId: who.id, role: "qa_tester" });
    expect(verifierIds()).toEqual([who.id]);
    const other = mint("clean-other");
    await refused(who, REG, { floorId, tokenId: other.id, role: "auditor" }, SELF_ONLY);
    expect(verifierIds()).toEqual([who.id]);
  }, SLOW_MS);

  test("a token that produced or evidenced items is refused on that floor and accepted on another", async () => {
    await turnOn();
    const floorA = humanFloor({ qaAttested: false });
    const floorB = humanFloor({ git: false, qaAttested: false });
    const producer = mint("producer");
    const submitter = mint("submitter");
    const stager = mint("stager");
    await registerItem(producer, floorA.floorId, "P1");
    await ok(submitter, EVIDENCE, evidenceArgs(floorA.floorId, "P1", floorA.sha));
    await ok(stager, STAGE, stageArgs(floorA.floorId, floorA.projectId, floorA.sha));

    const before = verifierIds();
    for (const who of [producer, submitter, stager]) {
      await refused(who, REG, { floorId: floorA.floorId, role: "qa_tester" }, WORKED);
      auditError(who.id, WORKED);
    }
    expect(verifierIds()).toEqual(before);

    for (const who of [producer, submitter, stager]) {
      const out = await ok(who, REG, { floorId: floorB.floorId, role: "qa_tester" });
      expect(out.verifier).toMatchObject({ tokenId: who.id, floorId: floorB.floorId });
    }
  }, SLOW_MS);

  test("the operator token is still refused", async () => {
    await turnOn();
    const operator = mint("driver");
    const { floorId } = await operatorFloor(operator, { qaAttested: false });
    const before = verifierIds();
    await refused(operator, REG, { floorId, role: "qa_tester" }, OPERATOR);
    auditError(operator.id, OPERATOR);
    const other = mint("op-other");
    await refused(operator, REG, { floorId, tokenId: other.id, role: "auditor" }, SELF_ONLY);
    auditError(operator.id, SELF_ONLY);
    expect(verifierIds()).toEqual(before);
  }, SLOW_MS);

  test("every refusal leaves an audit entry and the registry is unchanged", async () => {
    await turnOn();
    const { floorId } = humanFloor({ git: false, qaAttested: false });
    const caller = mint("scope");
    const other = mint("other-qa");
    const producer = mint("prod");
    await registerItem(producer, floorId, "R1");
    const before = JSON.stringify(readStoreFile().verifiers);

    await refused(caller, REG, { floorId, tokenId: other.id, role: "qa_tester" }, SELF_ONLY);
    auditError(caller.id, SELF_ONLY);
    await refused(producer, REG, { floorId, role: "qa_tester" }, WORKED);
    auditError(producer.id, WORKED);

    const operator = mint("op");
    const driven = await operatorFloor(operator, { qaAttested: false });
    await refused(operator, REG, { floorId: driven.floorId, role: "auditor" }, OPERATOR);
    auditError(operator.id, OPERATOR);

    expect(JSON.stringify(readStoreFile().verifiers)).toBe(before);
  }, SLOW_MS);
});

describe("MCP debug access off — verifier registration", () => {
  test("everything is refused as before", async () => {
    const { floorId } = humanFloor({ git: false, qaAttested: false });
    const who = mint("off");
    const other = mint("off-other");
    await refused(who, REG, { floorId, role: "qa_tester" }, OFF);
    await refused(who, REG, { floorId, tokenId: who.id, role: "qa_tester" }, OFF);
    await refused(who, REG, { floorId, tokenId: other.id, role: "auditor" }, OFF);
    expect(readStoreFile().verifiers).toHaveLength(0);
    const listed = await mcp(who, REG, { floorId, role: "qa_tester" });
    expect(listed.isError).toBe(true);
  }, SLOW_MS);
});
