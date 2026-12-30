/** 1.29.79 — zero-count failure forms and verify failures after the attestation write. */
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { RUNTIME_DIR } from "../../src/config";
import * as consoleLog from "../../src/console_log";
import { addFactoryBot } from "../../src/factory/bots";
import { getFloor } from "../../src/factory/floors";
import { readEntries, _ledgerPathForTests } from "../../src/factory/ledger";
import { operatorSnapshot, registerFloorVerifier } from "../../src/factory/operator";
import * as progress from "../../src/factory/progress";
import { listTrace } from "../../src/trace";
import { installOwner } from "../helpers/mcp_debug_fixture";
import {
  STORE, cleanupFloors, dan, evidenceArgs, humanFloor, itemStatus, mint, ok, refused,
  registerItem, resetFloors, stageArgs,
} from "../helpers/mcp_floor_fixture";

const EVIDENCE = "homebase_factory_item_evidence";
const STAGE = "homebase_factory_stage_evidence";
const ATTEST = "homebase_factory_item_attest";
const PROGRESS = join(RUNTIME_DIR, "factory_progress.json");
const PROGRESS_TMP = `${PROGRESS}.${process.pid}.tmp`;

let restore: () => void;
beforeAll(() => { restore = installOwner(); });
afterAll(() => restore());
beforeEach(() => resetFloors());
afterEach(() => {
  rmSync(PROGRESS_TMP, { recursive: true, force: true });
  cleanupFloors();
});

async function setup() {
  const f = humanFloor();
  const operator = mint("driver");
  await registerItem(operator, f.floorId, "Z1");
  return { ...f, operator };
}

async function attestable() {
  const f = await setup();
  await ok(f.operator, EVIDENCE, evidenceArgs(f.floorId, "Z1", f.sha));
  const bot = await addFactoryBot(getFloor(f.floorId)!, "qa_tester", { name: "QA" });
  const qa = mint("qa");
  registerFloorVerifier({ floorId: f.floorId, tokenId: qa.id, botId: bot.id, actor: dan });
  return { ...f, qa };
}

const verifiedRows = (floorId: string) => readEntries(floorId).filter((e) => e.kind === "item_verified");

describe("zero-count failure forms", () => {
  test("zero counts are accepted as evidence", async () => {
    const { floorId, projectId, sha, operator } = await setup();
    for (const text of [
      "0 failed", "failed: 0", "# fail 0", "0 failures", "12 pass\n 0 fail", "passed: 12, failed: 0",
      "12 passed, 0 failed", "12 passed 0 failed", '{"failed": 0}', "fail=0", "Tests: 0 failed, 9 passed",
      "# tests 3\n# pass 3\n# fail 0\n# skipped 0", "0 failing",
    ]) {
      await ok(operator, EVIDENCE, evidenceArgs(floorId, "Z1", sha, text));
      await ok(operator, STAGE, stageArgs(floorId, projectId, sha, text));
    }
  });

  test("zero counts pass while real failures beside them are still refused", async () => {
    const { floorId, sha, operator } = await setup();
    await ok(operator, EVIDENCE, evidenceArgs(floorId, "Z1", sha, "0 failed"));
    for (const text of [
      "failures: 2", "exit code 1", "not ok 1 - boots", "unsuccessful", "10 failed", "failed: 3", "# fail 1",
      "0 failed, failures: 2", "failed: 0\nexit code 1", "# fail 0\nnot ok 2", "0 failed but unsuccessful",
      "build failed", "FAIL boots.test.ts", "0 failed: 2", "failed: 0.5", "pass 0 fail 2", "pass 0 failed 2",
      "failed 0 passed", "1/0 failed", "0 failed\nlogin failed",
    ]) {
      await refused(operator, EVIDENCE, evidenceArgs(floorId, "Z1", sha, text), /marked failed/);
    }
  });
});

describe("verify failure after the attestation write", () => {
  test("a rollback error is logged and surfaced", async () => {
    const { floorId, qa } = await attestable();
    const storeTmp = `${STORE}.${process.pid}.tmp`;
    let storeWritten = false;
    // Runs between the attestation write and the rollback.
    const verify = spyOn(progress, "verifyItemFromAttestation").mockImplementation(() => {
      storeWritten = operatorSnapshot(floorId).attestations.length === 1;
      mkdirSync(storeTmp);
      throw new Error("progress disk full");
    });
    const logged: string[] = [];
    const log = spyOn(consoleLog, "logError").mockImplementation((msg: string) => { logged.push(msg); });
    let text: string;
    try {
      text = await refused(qa, ATTEST, { floorId, itemId: "Z1" }, /progress disk full/);
    } finally {
      verify.mockRestore();
      rmSync(storeTmp, { recursive: true, force: true });
      log.mockRestore();
    }
    expect(storeWritten).toBe(true);
    expect(text).toMatch(/rollback also failed: .*EISDIR/);
    expect(logged.join("\n")).toMatch(/rollback also failed: .*EISDIR/);
    expect(listTrace(50).items.some((l) => l.message.includes("rollback also failed"))).toBe(true);
    expect(itemStatus(floorId, "Z1")).toBe("open");
  });

  test("a failed verify leaves nothing half-verified and shows the error", async () => {
    const { floorId, qa } = await attestable();
    mkdirSync(PROGRESS_TMP);
    await refused(qa, ATTEST, { floorId, itemId: "Z1" }, /EISDIR|factory_progress/);
    rmSync(PROGRESS_TMP, { recursive: true, force: true });
    expect(itemStatus(floorId, "Z1")).toBe("open");
    expect(operatorSnapshot(floorId).attestations).toHaveLength(0);
    expect(verifiedRows(floorId)).toHaveLength(0);

    const ledger = _ledgerPathForTests(floorId);
    if (process.getuid?.() !== 0) {
      chmodSync(ledger, 0o400);
      try {
        await refused(qa, ATTEST, { floorId, itemId: "Z1" }, /EACCES|permission denied/i);
      } finally {
        chmodSync(ledger, 0o600);
      }
      expect(itemStatus(floorId, "Z1")).toBe("open");
      expect(operatorSnapshot(floorId).attestations).toHaveLength(0);
    }

    expect((await ok(qa, ATTEST, { floorId, itemId: "Z1" })).item.status).toBe("verified");
    expect(verifiedRows(floorId)).toHaveLength(1);
    expect(operatorSnapshot(floorId).attestations).toHaveLength(1);
  });
});
