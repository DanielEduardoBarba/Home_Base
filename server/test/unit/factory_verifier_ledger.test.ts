/** 1.29.82 — verifier registration writes a Floor ledger entry. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests } from "../../src/bots";
import { ROOT, upsertProjectFromInput } from "../../src/config";
import { addFactoryBot } from "../../src/factory/bots";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { createFactoryFloor } from "../../src/factory/lifecycle";
import { registerFloorVerifier, _resetOperatorForTests } from "../../src/factory/operator";
import { _resetProgressForTests } from "../../src/factory/progress";

const dan = { type: "human" as const, id: "homebase" };
const dirs: string[] = [];

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetOperatorForTests();
  _resetBotsStoreForTests();
  _setFactoryInstanceForTests(false);
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("verifier registration ledger", () => {
  test("registering a verifier writes who, verifier id and name, project, and time", async () => {
    const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
    const dir = mkdtempSync(join(parent, "hb-vr-"));
    dirs.push(dir);
    const projectId = `vr${Date.now().toString(36)}`;
    upsertProjectFromInput({ path: dir, id: projectId, name: "Verifier ledger" });
    const floor = createFactoryFloor({
      projectId,
      title: "Verifier floor",
      brief: "Register QA",
      actor: dan,
    });
    const qa = await addFactoryBot(getFloor(floor.id)!, "qa_tester", { name: "Floor QA" });
    const before = Date.now();
    const row = registerFloorVerifier({
      floorId: floor.id,
      tokenId: "tok_qa_ledger",
      botId: qa.id,
      actor: dan,
    });
    const entry = readEntries(floor.id).filter((e) => e.kind === "verifier_registered").at(-1);
    expect(entry).toBeDefined();
    expect(entry!.actor).toMatchObject({ type: "human", id: "homebase" });
    expect(entry!.data).toMatchObject({
      who: "homebase",
      verifierId: "tok_qa_ledger",
      verifierName: "Floor QA",
      botId: qa.id,
      project: projectId,
    });
    expect(Number((entry!.data as { when?: number }).when)).toBeGreaterThanOrEqual(before);
    expect(row.tokenId).toBe("tok_qa_ledger");
    expect(entry!.evidenceNote).toContain("Floor QA");
    expect(entry!.evidenceNote).toContain("tok_qa_ledger");
  });
});
