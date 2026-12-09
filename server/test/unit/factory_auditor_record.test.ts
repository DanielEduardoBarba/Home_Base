/**
 * The running server records an Auditor claim.
 * The caller is the bot on the run credential, never a body role or id.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { HttpError } from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { addFactoryBot, getFloorAuditor } from "../../src/factory/bots";
import { _resetClaimsForTests, readClaims } from "../../src/factory/claims";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { mintRunHookSecret } from "../../src/internal_secrets";
import {
  PHASE4_TARGET_BRANCH,
  planRelease,
} from "../../src/factory/phase4";
import { _resetPhase4ForTests } from "../../src/factory/phase4";
import { applySettingsPatch } from "../../src/factory/settings";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const human = { type: "human" as const, id: "owner" };
const COMMIT = "a".repeat(40);
const FP = "abc123def456";

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetBotsStoreForTests();
  _resetPhase4ForTests();
  _setFactoryInstanceForTests(false);
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-auditor-record-ok-1!");
});

function floor() {
  return createFloor({
    name: "Auditor record",
    idea: "claims path",
    createdBy: human,
    isDevcon1: false,
  });
}

function enable(floorId: string, patch: { auditorEnabled?: boolean; phase4Enabled?: boolean }) {
  return applySettingsPatch(floorId, patch, { actor: human });
}

function claimBody(over: Record<string, unknown> = {}) {
  return {
    commit: COMMIT,
    step: "dev",
    ask: "check the integration head",
    claim: "feature-ok",
    evidence: [{ type: "file", ref: `${COMMIT}aa` }, { type: "file", ref: "diff.txt" }],
    dev: { diff: "feature-ok landed", buildOk: true, outOfScope: [], feature: "feature-ok" },
    verdict: "gap",
    role: "developer",
    auditorId: "not-the-auditor",
    actor: { type: "bot", id: "not-the-auditor", role: "auditor" },
    ...over,
  };
}

function postClaim(floorId: string, secret: string | undefined, body: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin: "http://127.0.0.1",
    ...extra,
  };
  if (secret) headers.authorization = `Bearer ${secret}`;
  return app.request(
    new Request(`http://127.0.0.1/api/factory/floors/${floorId}/claims`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
}

function statusOf(fn: () => void): number {
  try {
    fn();
  } catch (err) {
    return err instanceof HttpError ? err.status : 0;
  }
  return 0;
}

describe("auditor claim route", () => {
  test("the auditor records a match and that commit can be planned", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true, phase4Enabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const res = await postClaim(created.id, run.secret, claimBody());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      recorded?: boolean;
      record?: { verdict?: string; evidenceRef?: string };
    };
    expect(body.recorded).toBe(true);
    expect(body.record?.verdict).toBe("match");
    const tokens = String(body.record?.evidenceRef || "").split(/\s+/).filter(Boolean);
    expect(tokens.at(-1)).toBe(COMMIT);
    expect(tokens).toContain("diff.txt");
    expect(tokens).toContain(`${COMMIT}aa`);
    expect(tokens.filter((token) => token === COMMIT)).toEqual([COMMIT]);

    const stored = readClaims(created.id);
    expect(stored).toHaveLength(1);
    const storedTokens = stored[0]!.evidenceRef.split(/\s+/).filter(Boolean);
    expect(storedTokens.at(-1)).toBe(COMMIT);
    expect(stored[0]!.verdict).toBe("match");

    const planned = planRelease({
      floorId: created.id,
      actor: human,
      specId: "spec_1",
      integrationBranch: "integration",
      targetBranch: PHASE4_TARGET_BRANCH,
      commit: COMMIT,
      fingerprint: { previous: FP, current: FP },
    });
    expect(planned.dryRun).toBe(true);
    expect(planned.executed).toBe(false);
    expect(planned.plan.commit).toBe(COMMIT);
    expect(planned.plan.auditorVerdict).toBe("pass");
    expect(planned.git).toEqual({ push: false, merge: false, tag: false, deploy: false });
  });

  test("the auditor records nothing when the setting is off", async () => {
    const created = floor();
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const before = readClaims(created.id).length;
    const res = await postClaim(created.id, run.secret, claimBody());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { recorded?: boolean; skipped?: boolean; reason?: string };
    expect(body.recorded).toBe(false);
    expect(body.skipped).toBe(true);
    expect(body.reason).toMatch(/auditor is off/);
    expect(readClaims(created.id)).toHaveLength(before);
  });

  test("other bots, humans, and unauthenticated callers get 403 and write nothing", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true, phase4Enabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const developer = await addFactoryBot(created, "developer", { name: "Dev" });
    const otherFloor = floor();
    const otherAuditor = getFloorAuditor(otherFloor.id)!;
    const devRun = mintRunHookSecret({ cwd: developer.workspacePath, botId: developer.id });
    const otherRun = mintRunHookSecret({ cwd: otherAuditor.workspacePath, botId: otherAuditor.id });
    const session = await auth.issueJwt({ kind: "session", subject: "owner" });
    const csrf = "csrf-auditor-record";
    const before = readClaims(created.id).length;
    const ledgerBefore = readEntries(created.id).length;

    const dev = await postClaim(created.id, devRun.secret, claimBody({
      auditorId: auditor.id,
      role: "auditor",
      actor: { type: "bot", id: auditor.id, role: "auditor" },
      verdict: "match",
    }));
    expect(dev.status).toBe(403);

    const other = await postClaim(created.id, otherRun.secret, claimBody());
    expect(other.status).toBe(403);

    const humanRes = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/claims`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify(claimBody({
          auditorId: auditor.id,
          role: "auditor",
          actor: { type: "bot", id: auditor.id, role: "auditor" },
          verdict: "match",
        })),
      }),
    );
    expect(humanRes.status).toBe(403);

    const open = await postClaim(created.id, undefined, claimBody());
    expect(open.status).toBe(403);

    expect(readClaims(created.id)).toHaveLength(before);
    expect(readEntries(created.id)).toHaveLength(ledgerBefore);
    expect(statusOf(() => planRelease({
      floorId: created.id,
      actor: human,
      specId: "spec_1",
      integrationBranch: "integration",
      targetBranch: PHASE4_TARGET_BRANCH,
      commit: COMMIT,
      fingerprint: { previous: FP, current: FP },
    }))).toBe(403);
  });

  test("a bad or short commit is 400 and writes nothing", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const before = readClaims(created.id).length;
    for (const commit of ["", "abc", "a".repeat(39), "a".repeat(41), "A".repeat(40), `${COMMIT} `.slice(0, 40).toUpperCase()]) {
      const res = await postClaim(created.id, run.secret, claimBody({ commit }));
      expect(res.status).toBe(400);
    }
    const missing = await postClaim(created.id, run.secret, claimBody({ commit: undefined }));
    expect(missing.status).toBe(400);
    expect(readClaims(created.id)).toHaveLength(before);
  });
});
