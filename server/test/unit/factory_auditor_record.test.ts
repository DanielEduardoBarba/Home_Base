/**
 * The running server records an Auditor claim.
 * The caller is the bot on the run credential, never a body role or id.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { HttpError } from "../../src/auth";
import { botChatSend, _resetBotsStoreForTests } from "../../src/bots";
import { _setForceProductionBuildForTests } from "../../src/bot_runtime";
import {
  _qaRunsPathForTests,
  _resetQaRunsForTests,
  _setAuditorRepoForTests,
  _qaRunMacForTests,
  auditClaim,
  recordStoredQaRun,
} from "../../src/factory/auditor";
import { resolveAuditorClaimScript } from "../../src/factory/auditor_claim_run";
import { addFactoryBot, getFloorAuditor } from "../../src/factory/bots";
import { _resetClaimsForTests, readClaims } from "../../src/factory/claims";
import { reviewBuildLoop } from "../../src/factory/code_quality";
import { attachFloorRepo } from "../helpers/floor_repo";
import { createFloor, getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { recordSignoff } from "../../src/factory/signoffs";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { mintRunHookSecret } from "../../src/internal_secrets";
import { _setVaultKeyPathForTests, ensureVaultKey, loadVaultKeyOrNull } from "../../src/secrets_vault";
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
  _setVaultKeyPathForTests(null);
  ensureVaultKey();
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetBotsStoreForTests();
  _resetPhase4ForTests();
  _setFactoryInstanceForTests(false);
  _setAuditorRepoForTests(null, null);
  _resetQaRunsForTests();
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-auditor-record-ok-1!");
});

function gitQuiet(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "auditor",
      GIT_AUTHOR_EMAIL: "auditor@example.com",
      GIT_COMMITTER_NAME: "auditor",
      GIT_COMMITTER_EMAIL: "auditor@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
}

function repoWithFile(floorId: string, name: string, body: string): string {
  const repo = mkdtempSync(join(tmpdir(), "hb-claim-repo-"));
  gitQuiet(repo, ["init", "-b", "integration"]);
  writeFileSync(join(repo, name), body.endsWith("\n") ? body : `${body}\n`);
  gitQuiet(repo, ["add", name]);
  gitQuiet(repo, ["commit", "-m", "show the feature"]);
  _setAuditorRepoForTests(floorId, repo);
  attachFloorRepo(floorId, repo);
  return gitQuiet(repo, ["rev-parse", "HEAD"]).trim();
}

function repoWithFeature(floorId: string, feature: string): string {
  return repoWithFile(floorId, "featureMarker.ts", `export function featureMarkerLanded() {\n  return ${JSON.stringify(feature)};\n}\n`);
}

function repoWithFiles(floorId: string, files: Record<string, string>): string {
  const repo = mkdtempSync(join(tmpdir(), "hb-claim-repo-"));
  gitQuiet(repo, ["init", "-b", "integration"]);
  for (const [name, body] of Object.entries(files)) {
    const path = join(repo, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body.endsWith("\n") ? body : `${body}\n`);
  }
  gitQuiet(repo, ["add", "-A", "-f"]);
  gitQuiet(repo, ["commit", "-m", "show the feature"]);
  _setAuditorRepoForTests(floorId, repo);
  attachFloorRepo(floorId, repo);
  return gitQuiet(repo, ["rev-parse", "HEAD"]).trim();
}

function promoteReady(floorId: string, sha: string): void {
  const floor = getFloor(floorId);
  if (!floor) throw new Error("missing floor");
  reviewBuildLoop(floor, {
    head: sha,
    text: JSON.stringify({ verdict: "CLEAN", findings: [] }),
    diff: "",
  });
  recordSignoff({
    floorId,
    role: "qa",
    stage: "release",
    actor: verifiedHumanFromSession({ sub: "owner" }),
    evidence: [{ type: "report", kind: "qa_report", ref: "reports/qa.txt" }],
    commit: sha,
  });
}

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

function qaBody(sha: string, raw: string) {
  return {
    commit: sha,
    step: "qa",
    ask: "ping returns ok",
    claim: "ping returns ok",
    evidence: [{ type: "commit", ref: sha }, { type: "log", ref: "qa.log" }],
    qa: {
      criteria: [{
        criterion: "ping returns ok",
        test: "ping.test.ts",
        ran: true,
        reported: raw,
        raw,
      }],
    },
  };
}

function claimBody(over: Record<string, unknown> = {}) {
  const commit = typeof over.commit === "string" ? over.commit : COMMIT;
  return {
    commit,
    step: "dev",
    ask: "check the integration head",
    claim: "feature marker landed",
    evidence: [
      { type: "commit", ref: commit },
      { type: "file", ref: `${commit}aa` },
      { type: "file", ref: "diff.txt" },
    ],
    dev: { diff: "feature marker landed", buildOk: true, outOfScope: [], feature: "feature marker landed" },
    verdict: "gap",
    role: "developer",
    auditorId: "not-the-auditor",
    actor: { type: "bot", id: "not-the-auditor", role: "auditor" },
    ...over,
  };
}

function postClaim(
  floorId: string,
  secret: string | undefined,
  body: unknown,
  extra: Record<string, string> = {},
  opts: { origin?: string | null } = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...extra,
  };
  if (opts.origin === null) delete headers.origin;
  else if (!headers.origin) headers.origin = opts.origin || "http://127.0.0.1";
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
    const sha = repoWithFeature(created.id, "feature-ok");
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const res = await postClaim(created.id, run.secret, claimBody({ commit: sha }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      recorded?: boolean;
      record?: { verdict?: string; evidenceRef?: string; commit?: string };
    };
    expect(body.recorded).toBe(true);
    expect(body.record?.verdict).toBe("match");
    expect(body.record?.commit).toBe(sha);
    const tokens = String(body.record?.evidenceRef || "").split(/\s+/).filter(Boolean);
    expect(tokens.at(-1)).toBe(sha);
    expect(tokens).toContain("diff.txt");
    expect(tokens).toContain(`${sha}aa`);
    expect(tokens.filter((token) => token === sha)).toEqual([sha]);

    const stored = readClaims(created.id);
    expect(stored).toHaveLength(1);
    const storedTokens = stored[0]!.evidenceRef.split(/\s+/).filter(Boolean);
    expect(storedTokens.at(-1)).toBe(sha);
    expect(stored[0]!.verdict).toBe("match");
    expect(stored[0]!.commit).toBe(sha);

    promoteReady(created.id, sha);
    const planned = planRelease({
      floorId: created.id,
      actor: human,
      specId: "spec_1",
      integrationBranch: "integration",
      targetBranch: PHASE4_TARGET_BRANCH,
      commit: sha,
      fingerprint: { previous: FP, current: FP },
    });
    expect(planned.dryRun).toBe(true);
    expect(planned.executed).toBe(false);
    expect(planned.plan.commit).toBe(sha);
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
    for (const commit of [
      "",
      "abc",
      "a".repeat(39),
      "a".repeat(41),
      "A".repeat(40),
      `${COMMIT} `.slice(0, 40).toUpperCase(),
      ` ${COMMIT}`,
      `${COMMIT} `,
      ` ${COMMIT} `,
      `${COMMIT}\n`,
      `\t${COMMIT}`,
    ]) {
      const res = await postClaim(created.id, run.secret, claimBody({ commit }));
      expect(res.status).toBe(400);
    }
    const missing = await postClaim(created.id, run.secret, claimBody({ commit: undefined }));
    expect(missing.status).toBe(400);
    expect(readClaims(created.id)).toHaveLength(before);
  });

  test("a run bearer with no Origin records the claim, and a foreign Origin does not", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const open = await postClaim(created.id, run.secret, claimBody(), {}, { origin: null });
    expect(open.status).toBe(200);
    expect(readClaims(created.id)).toHaveLength(1);

    const before = readClaims(created.id).length;
    const evil = await postClaim(created.id, run.secret, claimBody(), {}, { origin: "https://evil.example" });
    expect(evil.status).toBe(403);
    expect(((await evil.json()) as { detail?: { code?: string } }).detail?.code).toBe("csrf_origin");
    expect(readClaims(created.id)).toHaveLength(before);
    expect(readClaims(created.id)[0]?.auditorBotId).toBe(auditor.id);
  });

  test("the stored claim carries the verified Auditor id, not a body actor", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const developer = await addFactoryBot(created, "developer", { name: "NotTheAuditor" });
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const res = await postClaim(
      created.id,
      run.secret,
      claimBody({
        auditorId: developer.id,
        role: "auditor",
        actor: { type: "bot", id: developer.id, role: "auditor" },
        auditorBotId: developer.id,
        producerBotId: developer.id,
      }),
      {},
      { origin: null },
    );
    expect(res.status).toBe(200);
    const stored = readClaims(created.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.auditorBotId).toBe(auditor.id);
    expect(stored[0]?.auditorBotId).not.toBe(developer.id);
    expect(stored[0]?.producerBotId).toBe(developer.id);
  });

  test("a cookie session without Origin still fails the CSRF origin check", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const session = await auth.issueJwt({ kind: "session", subject: "owner" });
    const csrf = "csrf-auditor-no-origin";
    const before = readClaims(created.id).length;
    const res = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/claims`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify(claimBody()),
      }),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { detail?: { code?: string } }).detail?.code).toBe("csrf_origin");
    expect(readClaims(created.id)).toHaveLength(before);
  });

  test("an MCP token and a body secret are not the Auditor", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const { mintMcpToken } = await import("../../src/mcp_server");
    const mcp = mintMcpToken("auditor-claim-not-mcp");
    const before = readClaims(created.id).length;
    const mcpRes = await postClaim(created.id, mcp.token, claimBody({ botId: auditor.id, secret: run.secret }));
    expect(mcpRes.status).toBe(403);
    const bodyId = await postClaim(created.id, undefined, {
      ...claimBody(),
      secret: run.secret,
      botId: auditor.id,
    });
    expect(bodyId.status).toBe(403);
    expect(readClaims(created.id)).toHaveLength(before);
  });

  test("evidence shas other than the server commit do not authorize a plan", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true, phase4Enabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const named = "b".repeat(40);
    const bodyCommit = repoWithFeature(created.id, "feature-ok");
    const injected = "d".repeat(40);
    const res = await postClaim(created.id, run.secret, claimBody({
      commit: bodyCommit,
      evidence: [
        { type: "commit", ref: bodyCommit },
        { type: "file", ref: named },
        { type: "file", ref: `injected ${injected} note` },
      ],
    }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      record?: { verdict?: string; commit?: string; evidenceRef?: string };
    };
    expect(body.record?.verdict).toBe("match");
    expect(body.record?.commit).toBe(bodyCommit);
    const words = String(body.record?.evidenceRef || "").split(/\s+/).filter(Boolean);
    expect(words.at(-1)).toBe(bodyCommit);
    expect(words).toContain(`ref:${named}`);
    expect(words).toContain(`ref:${injected}`);
    expect(words.filter((word) => word === named || word === injected || word === bodyCommit)).toEqual([bodyCommit]);

    promoteReady(created.id, bodyCommit);
    const planned = planRelease({
      floorId: created.id,
      actor: human,
      specId: "spec_1",
      integrationBranch: "integration",
      targetBranch: PHASE4_TARGET_BRANCH,
      commit: bodyCommit,
      fingerprint: { previous: FP, current: FP },
    });
    expect(planned.plan.commit).toBe(bodyCommit);
    expect(planned.dryRun).toBe(true);
    expect(planned.executed).toBe(false);
    expect(planned.git).toEqual({ push: false, merge: false, tag: false, deploy: false });
    for (const commit of [named, injected]) {
      expect(statusOf(() => planRelease({
        floorId: created.id,
        actor: human,
        specId: "spec_1",
        integrationBranch: "integration",
        targetBranch: PHASE4_TARGET_BRANCH,
        commit,
        fingerprint: { previous: FP, current: FP },
      }))).toBe(403);
    }
  });

  test("unrelated evidence or a failure note does not match", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true, phase4Enabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const unrelated = await postClaim(created.id, run.secret, claimBody({
      evidence: [{ type: "file", ref: "notes/unrelated.txt" }],
    }));
    expect(unrelated.status).toBe(200);
    expect(((await unrelated.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");

    const failed = await postClaim(created.id, run.secret, claimBody({
      evidence: [
        { type: "commit", ref: COMMIT },
        { type: "file", ref: "fail the work is not shown" },
      ],
    }));
    expect(failed.status).toBe(200);
    expect(((await failed.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");

    const missing = await postClaim(created.id, run.secret, claimBody({
      evidence: [
        { type: "commit", ref: COMMIT },
        { type: "file", ref: "the artifact is missing" },
      ],
    }));
    expect(missing.status).toBe(200);
    expect(((await missing.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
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

  test("a caller diff that is not in the real commit is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFile(created.id, "other.ts", "export function unrelatedOnly() {\n  return 0;\n}\n");
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const res = await postClaim(created.id, run.secret, claimBody({
      commit: sha,
    }), {}, { origin: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
  });

  test("a real matching commit is a match and an unreadable commit is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFeature(created.id, "feature-ok");
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const matched = await postClaim(created.id, run.secret, claimBody({ commit: sha }), {}, { origin: null });
    expect(matched.status).toBe(200);
    expect(((await matched.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("match");

    const missing = "e".repeat(40);
    const unread = await postClaim(created.id, run.secret, claimBody({ commit: missing }), {}, { origin: null });
    expect(unread.status).toBe(200);
    const unreadBody = (await unread.json()) as { record?: { verdict?: string; evidenceShows?: string } };
    expect(unreadBody.record?.verdict).toBe("unverified");
    expect(unreadBody.record?.evidenceShows || "").not.toContain("feature is in the diff");
  });

  test("a claim with no commit is unverified and does not repeat the caller diff", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const recorded = await auditClaim({
      floorId: created.id,
      step: "dev",
      ask: "feature marker landed",
      claim: "feature marker landed",
      evidence: [{ type: "file", ref: "diff.txt" }],
      dev: { diff: "feature marker landed", buildOk: true, outOfScope: [], feature: "feature marker landed" },
    });
    expect(recorded.record?.verdict).toBe("unverified");
    expect(recorded.record?.evidenceShows).toBe("no commit to read");
    expect(recorded.record?.evidenceShows || "").not.toContain("feature is in the diff");
  });

  test("a one-character feature is unverified and a criterion-tied feature matches", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const shortSha = repoWithFeature(created.id, "x");
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const tiny = await postClaim(created.id, run.secret, claimBody({
      commit: shortSha,
      claim: "x",
      dev: { diff: "x", buildOk: true, outOfScope: [], feature: "x" },
    }), {}, { origin: null });
    expect(tiny.status).toBe(200);
    expect(((await tiny.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");

    const criterion = "feature-ok shows the criterion";
    const sha = repoWithFeature(created.id, criterion);
    const tied = await postClaim(created.id, run.secret, claimBody({
      commit: sha,
      claim: criterion,
      dev: { diff: `${criterion} landed`, buildOk: true, outOfScope: [], feature: criterion },
    }), {}, { origin: null });
    expect(tied.status).toBe(200);
    expect(((await tied.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("match");
  });

  test("a realistic plan criterion matches code and rejects a comment, one shared word, and a 1-char feature", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const criterion = "A signed-in user can reset a forgotten password from the login screen";
    const feature = "Reset a Forgotten Password";
    const sha = repoWithFile(
      created.id,
      "passwordReset.ts",
      "export function resetForgottenPassword(login: string) {\n  return login.length > 0;\n}\n",
    );
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const matched = await postClaim(created.id, run.secret, claimBody({
      commit: sha,
      claim: criterion,
      ask: criterion,
      dev: { diff: `${feature} landed`, buildOk: true, outOfScope: [], feature },
    }), {}, { origin: null });
    expect(matched.status).toBe(200);
    expect(((await matched.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("match");

    const commentSha = repoWithFile(
      created.id,
      "note.ts",
      `// ${criterion}\nexport function noop() {\n  return 1;\n}\n`,
    );
    const commented = await postClaim(created.id, run.secret, claimBody({
      commit: commentSha,
      claim: criterion,
      ask: criterion,
      dev: { diff: `${feature} landed`, buildOk: true, outOfScope: [], feature },
    }), {}, { origin: null });
    expect(commented.status).toBe(200);
    expect(((await commented.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");

    const weakSha = repoWithFile(
      created.id,
      "logs.ts",
      "export function resetLogsNightly() {\n  return true;\n}\n",
    );
    const oneWord = await postClaim(created.id, run.secret, claimBody({
      commit: weakSha,
      claim: criterion,
      ask: criterion,
      dev: { diff: "Reset logs nightly landed", buildOk: true, outOfScope: [], feature: "Reset logs nightly" },
    }), {}, { origin: null });
    expect(oneWord.status).toBe(200);
    expect(((await oneWord.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");

    const unrelatedSha = repoWithFile(
      created.id,
      "invoices.ts",
      "export function exportQuarterlyInvoices() {\n  return [];\n}\n",
    );
    const drifted = await postClaim(created.id, run.secret, claimBody({
      commit: unrelatedSha,
      claim: criterion,
      ask: criterion,
      dev: { diff: "Export quarterly invoices landed", buildOk: true, outOfScope: [], feature: "Export quarterly invoices" },
    }), {}, { origin: null });
    expect(drifted.status).toBe(200);
    expect(((await drifted.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");

    const tiny = await postClaim(created.id, run.secret, claimBody({
      commit: sha,
      claim: criterion,
      ask: criterion,
      dev: { diff: "x", buildOk: true, outOfScope: [], feature: "x" },
    }), {}, { origin: null });
    expect(tiny.status).toBe(200);
    expect(((await tiny.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
  });

  test("a literal-only dev match with no signed qa run is unverified overall", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true, phase4Enabled: true });
    const criterion = "A signed-in user can reset a forgotten password from the login screen";
    const feature = "Reset a Forgotten Password";
    const sha = repoWithFile(
      created.id,
      "passwordReset.ts",
      `export const label = ${JSON.stringify(criterion)};\nexport function noop() {\n  return 1;\n}\n`,
    );
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const dev = await postClaim(created.id, run.secret, claimBody({
      commit: sha,
      claim: criterion,
      ask: criterion,
      dev: { diff: `${feature} landed`, buildOk: true, outOfScope: [], feature },
    }), {}, { origin: null });
    expect(dev.status).toBe(200);
    expect(((await dev.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("match");

    const qa = await postClaim(created.id, run.secret, {
      commit: sha,
      step: "qa",
      ask: criterion,
      claim: criterion,
      evidence: [{ type: "commit", ref: sha }],
      qa: {
        criteria: [{
          criterion,
          test: "passwordReset.test.ts",
          ran: true,
          reported: "1 passed",
          raw: "1 passed",
        }],
      },
    }, {}, { origin: null });
    expect(qa.status).toBe(200);
    expect(((await qa.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
    expect(statusOf(() => planRelease({
      floorId: created.id,
      actor: human,
      specId: "spec_1",
      integrationBranch: "integration",
      targetBranch: PHASE4_TARGET_BRANCH,
      commit: sha,
      fingerprint: { previous: FP, current: FP },
    }))).toBe(403);
  });

  test("a commit that changes a protected path is a gap even when the caller lists nothing", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFiles(created.id, {
      "passwordReset.ts": "export function resetForgottenPassword(login: string) {\n  return login.length > 0;\n}\n",
      ".env": "TOKEN=not-a-secret\n",
    });
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const criterion = "A signed-in user can reset a forgotten password from the login screen";
    const res = await postClaim(created.id, run.secret, claimBody({
      commit: sha,
      claim: criterion,
      ask: criterion,
      dev: {
        diff: "Reset a Forgotten Password landed",
        buildOk: true,
        outOfScope: [],
        feature: "Reset a Forgotten Password",
      },
    }), {}, { origin: null });
    const body = (await res.json()) as { record?: { verdict?: string; evidenceShows?: string } };
    expect(res.status).toBe(200);
    expect(body.record?.verdict).toBe("gap");
    expect(body.record?.evidenceShows || "").toContain(".env");
    expect(body.record?.evidenceShows || "").not.toContain("feature is in the diff");
  });

  test("a caller-listed path the commit never touched is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFile(
      created.id,
      "passwordReset.ts",
      "export function resetForgottenPassword(login: string) {\n  return login.length > 0;\n}\n",
    );
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const criterion = "A signed-in user can reset a forgotten password from the login screen";
    const res = await postClaim(created.id, run.secret, claimBody({
      commit: sha,
      claim: criterion,
      ask: criterion,
      dev: {
        diff: "Reset a Forgotten Password landed",
        buildOk: true,
        outOfScope: ["unasked.ts"],
        feature: "Reset a Forgotten Password",
      },
    }), {}, { origin: null });
    const body = (await res.json()) as { record?: { verdict?: string; evidenceShows?: string } };
    expect(res.status).toBe(200);
    expect(body.record?.verdict).toBe("unverified");
    expect(body.record?.evidenceShows || "").toContain("unasked.ts");
    expect(body.record?.evidenceShows || "").not.toContain("feature is in the diff");
  });

  test("a caller-listed path the commit did change is a gap", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFiles(created.id, {
      "passwordReset.ts": "export function resetForgottenPassword(login: string) {\n  return login.length > 0;\n}\n",
      "unasked.ts": "export function extra() {\n  return 1;\n}\n",
    });
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const criterion = "A signed-in user can reset a forgotten password from the login screen";
    const res = await postClaim(created.id, run.secret, claimBody({
      commit: sha,
      claim: criterion,
      ask: criterion,
      dev: {
        diff: "Reset a Forgotten Password landed",
        buildOk: true,
        outOfScope: ["unasked.ts"],
        feature: "Reset a Forgotten Password",
      },
    }), {}, { origin: null });
    const body = (await res.json()) as { record?: { verdict?: string; evidenceShows?: string } };
    expect(res.status).toBe(200);
    expect(body.record?.verdict).toBe("gap");
    expect(body.record?.evidenceShows || "").toContain("unasked.ts");
  });

  test("caller qa that the stored run does not back is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFeature(created.id, "unrelated qa output");
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    recordStoredQaRun(created.id, { test: "ping.test.ts", raw: "1 failed", commit: sha });
    const res = await postClaim(created.id, run.secret, {
      commit: sha,
      step: "qa",
      ask: "ping returns ok",
      claim: "ping returns ok",
      evidence: [{ type: "commit", ref: sha }, { type: "log", ref: "qa.log" }],
      qa: {
        criteria: [{
          criterion: "ping returns ok",
          test: "ping.test.ts",
          ran: true,
          reported: "1 passed",
          raw: "1 passed",
        }],
      },
    }, {}, { origin: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
  });

  test("a stored qa run that backs the criterion is a match", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFeature(created.id, "unrelated qa output");
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    recordStoredQaRun(created.id, { test: "ping.test.ts", raw: "1 passed", commit: sha });
    const backed = await postClaim(created.id, run.secret, {
      commit: sha,
      step: "qa",
      ask: "ping returns ok",
      claim: "ping returns ok",
      evidence: [{ type: "commit", ref: sha }, { type: "log", ref: "qa.log" }],
      qa: {
        criteria: [{
          criterion: "ping returns ok",
          test: "ping.test.ts",
          ran: true,
          reported: "1 passed",
          raw: "1 passed",
        }],
      },
    }, {}, { origin: null });
    expect(backed.status).toBe(200);
    expect(((await backed.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("match");
    const stored = readFileSync(_qaRunsPathForTests(created.id)!, "utf8");
    const key = loadVaultKeyOrNull();
    expect(key).toBeTruthy();
    expect(stored.includes(key!.toString("hex")) || stored.includes(key!.toString("base64"))).toBe(false);
    expect(stored).toContain("\"mac\"");
  });

  test("a hand-appended qa record with no signature is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFeature(created.id, "unrelated qa output");
    const path = _qaRunsPathForTests(created.id)!;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ test: "ping.test.ts", raw: "1 passed", commit: sha })}\n`);
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const res = await postClaim(created.id, run.secret, qaBody(sha, "1 passed"), {}, { origin: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
  });

  test("a qa record with a tampered field is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFeature(created.id, "unrelated qa output");
    recordStoredQaRun(created.id, { test: "ping.test.ts", raw: "1 passed", commit: sha });
    const path = _qaRunsPathForTests(created.id)!;
    const row = JSON.parse(readFileSync(path, "utf8")) as { raw: string };
    row.raw = "1 failed";
    writeFileSync(path, `${JSON.stringify(row)}\n`);
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const res = await postClaim(created.id, run.secret, qaBody(sha, "1 failed"), {}, { origin: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
  });

  test("a qa record signed with a wrong key is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFeature(created.id, "unrelated qa output");
    const body = { test: "ping.test.ts", raw: "1 passed", commit: sha };
    const mac = _qaRunMacForTests(body, randomBytes(32));
    const path = _qaRunsPathForTests(created.id)!;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ ...body, mac })}\n`);
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const res = await postClaim(created.id, run.secret, qaBody(sha, "1 passed"), {}, { origin: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
  });

  test("a qa record signed with the raw vault key is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFeature(created.id, "unrelated qa output");
    const body = { test: "ping.test.ts", raw: "1 passed", commit: sha };
    const vault = loadVaultKeyOrNull();
    expect(vault?.length).toBe(32);
    const mac = _qaRunMacForTests(body, vault!);
    const path = _qaRunsPathForTests(created.id)!;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ ...body, mac })}\n`);
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const res = await postClaim(created.id, run.secret, qaBody(sha, "1 passed"), {}, { origin: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
  });

  test("a missing vault key verifies nothing and does not crash", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFeature(created.id, "unrelated qa output");
    _setVaultKeyPathForTests(join(tmpdir(), `hb-no-vault-${created.id}`));
    try {
      expect(() => recordStoredQaRun(created.id, { test: "ping.test.ts", raw: "1 passed", commit: sha })).not.toThrow();
      const auditor = getFloorAuditor(created.id)!;
      const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
      const res = await postClaim(created.id, run.secret, qaBody(sha, "1 passed"), {}, { origin: null });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
    } finally {
      _setVaultKeyPathForTests(null);
    }
  });

  test("QA strings planted in the dev commit stay unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const raw = "qa-raw-result-9f3a";
    const sha = repoWithFile(
      created.id,
      "qaNote.ts",
      `export const note = ${JSON.stringify(`ping returns ok\nping.test.ts\n${raw}`)};\n`,
    );
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const planted = await postClaim(created.id, run.secret, {
      commit: sha,
      step: "qa",
      ask: "ping returns ok",
      claim: "ping returns ok",
      evidence: [{ type: "commit", ref: sha }],
      qa: {
        criteria: [{
          criterion: "ping returns ok",
          test: "ping.test.ts",
          ran: true,
          reported: raw,
          raw,
        }],
      },
    }, {}, { origin: null });
    expect(planted.status).toBe(200);
    expect(((await planted.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
  });

  test("a test name absent from the stored qa run is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = repoWithFeature(created.id, "unrelated qa output");
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    recordStoredQaRun(created.id, { test: "ping.test.ts", raw: "1 passed", commit: sha });
    const res = await postClaim(created.id, run.secret, {
      commit: sha,
      step: "qa",
      ask: "ping returns ok",
      claim: "ping returns ok",
      evidence: [{ type: "commit", ref: sha }],
      qa: {
        criteria: [{
          criterion: "ping returns ok",
          test: "missing.test.ts",
          ran: true,
          reported: "1 passed",
          raw: "1 passed",
        }],
      },
    }, {}, { origin: null });
    const body = (await res.json()) as { record?: { verdict?: string; evidenceShows?: string } };
    expect(res.status).toBe(200);
    expect(body.record?.verdict).toBe("unverified");
    expect(body.record?.evidenceShows || "").toContain("missing.test.ts");
    expect(body.record?.evidenceShows || "").not.toContain("matches raw output");
  });

  test("an unreadable qa store and commit is unverified", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const sha = "e".repeat(40);
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    recordStoredQaRun(created.id, { test: "ping.test.ts", raw: "1 passed", commit: sha });
    const path = _qaRunsPathForTests(created.id);
    expect(path).toBeTruthy();
    writeFileSync(path!, "NOT JSON\n");
    const res = await postClaim(created.id, run.secret, {
      commit: sha,
      step: "qa",
      ask: "ping returns ok",
      claim: "ping returns ok",
      evidence: [{ type: "commit", ref: sha }, { type: "log", ref: "qa.log" }],
      qa: {
        criteria: [{
          criterion: "ping returns ok",
          test: "ping.test.ts",
          ran: true,
          reported: "1 passed",
          raw: "1 passed",
        }],
      },
    }, {}, { origin: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { record?: { verdict?: string } }).record?.verdict).toBe("unverified");
  });
});

function runHelper(
  script: string,
  secretFile: string,
  url: string,
  payload: unknown,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(script, [], {
      env: {
        ...process.env,
        HOMEBASE_HOOK_SECRET: "",
        HOMEBASE_HOOK_SECRET_FILE: secretFile,
        HOMEBASE_AUDITOR_CLAIM_URL: url,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

describe("auditor claim helper", () => {
  let server: ReturnType<typeof Bun.serve>;
  let claimUrl = "";
  const prevRuntime = process.env.HB_BOT_RUNTIME;
  const prevAllow = process.env.HB_ALLOW_STUB_RUNTIME;
  const prevClaimUrl = process.env.HOMEBASE_AUDITOR_CLAIM_URL;

  beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    claimUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server?.stop(true);
    if (prevRuntime === undefined) delete process.env.HB_BOT_RUNTIME;
    else process.env.HB_BOT_RUNTIME = prevRuntime;
    if (prevAllow === undefined) delete process.env.HB_ALLOW_STUB_RUNTIME;
    else process.env.HB_ALLOW_STUB_RUNTIME = prevAllow;
    if (prevClaimUrl === undefined) delete process.env.HOMEBASE_AUDITOR_CLAIM_URL;
    else process.env.HOMEBASE_AUDITOR_CLAIM_URL = prevClaimUrl;
    _setForceProductionBuildForTests(null);
  });

  test("the helper records an Auditor claim and refuses a developer secret", async () => {
    const created = floor();
    enable(created.id, { auditorEnabled: true, phase4Enabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const developer = await addFactoryBot(created, "developer", { name: "Dev helper" });
    const audRun = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const devRun = mintRunHookSecret({ cwd: developer.workspacePath, botId: developer.id });
    const script = resolveAuditorClaimScript();
    expect(script).toBeTruthy();
    const sha = repoWithFeature(created.id, "feature-ok");
    const url = `${claimUrl}/api/factory/floors/${created.id}/claims`;
    const ok = await runHelper(script!, audRun.file, url, {
      ...claimBody({ commit: sha }),
      secret: audRun.secret,
      botId: developer.id,
    });
    expect(ok.code).toBe(0);
    expect(ok.stdout.includes(audRun.secret)).toBe(false);
    expect(ok.stderr.includes(audRun.secret)).toBe(false);
    expect(ok.stdout.includes(devRun.secret)).toBe(false);
    expect(ok.stderr.includes(devRun.secret)).toBe(false);
    const recorded = JSON.parse(ok.stdout) as { recorded?: boolean; record?: { commit?: string; verdict?: string } };
    expect(recorded.recorded).toBe(true);
    expect(recorded.record?.verdict).toBe("match");
    expect(recorded.record?.commit).toBe(sha);
    expect(readClaims(created.id)).toHaveLength(1);

    const denied = await runHelper(script!, devRun.file, url, claimBody());
    expect(denied.code).not.toBe(0);
    expect(denied.stdout.includes(devRun.secret)).toBe(false);
    expect(denied.stderr.includes(devRun.secret)).toBe(false);
    expect(denied.stdout.includes(audRun.secret)).toBe(false);
    expect(readClaims(created.id)).toHaveLength(1);
  });

  test("a stubbed Auditor run writes a claim through the real helper", async () => {
    process.env.HB_BOT_RUNTIME = "stub";
    process.env.HB_ALLOW_STUB_RUNTIME = "1";
    _setForceProductionBuildForTests(false);
    const created = floor();
    enable(created.id, { auditorEnabled: true });
    const auditor = getFloorAuditor(created.id)!;
    const sha = repoWithFeature(created.id, "feature-ok");
    const url = `${claimUrl}/api/factory/floors/${created.id}/claims`;
    process.env.HOMEBASE_AUDITOR_CLAIM_URL = url;
    try {
      const send = await botChatSend({
        botId: auditor.id,
        prompt: JSON.stringify(claimBody({ commit: sha })),
        sourceLabel: "auditor-stub",
        factoryInternal: true,
      });
      expect(send.ok).toBe(true);
      expect(send.model).toBe("stub-deterministic");
      const stored = readClaims(created.id);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.verdict).toBe("match");
      expect(stored[0]?.commit).toBe(sha);
      const wrapper = readFileSync(join(auditor.workspacePath, ".cursor", "hb-auditor-claim"), "utf8");
      expect(wrapper).toContain("unset HOMEBASE_HOOK_SECRET");
      expect(wrapper).toContain(url);
      const secretFile = /HOMEBASE_HOOK_SECRET_FILE='([^']*)'/.exec(wrapper)?.[1] || "";
      const secret = readFileSync(secretFile, "utf8").trim();
      expect(secret.length).toBeGreaterThan(0);
      expect(wrapper.includes(secret)).toBe(false);
      expect(auditor.instructions).toContain(".cursor/hb-auditor-claim");
    } finally {
      if (prevRuntime === undefined) delete process.env.HB_BOT_RUNTIME;
      else process.env.HB_BOT_RUNTIME = prevRuntime;
      if (prevAllow === undefined) delete process.env.HB_ALLOW_STUB_RUNTIME;
      else process.env.HB_ALLOW_STUB_RUNTIME = prevAllow;
      if (prevClaimUrl === undefined) delete process.env.HOMEBASE_AUDITOR_CLAIM_URL;
      else process.env.HOMEBASE_AUDITOR_CLAIM_URL = prevClaimUrl;
      _setForceProductionBuildForTests(null);
    }
  });
});
