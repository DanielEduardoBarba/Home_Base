/**
 * The running server records an Auditor claim.
 * The caller is the bot on the run credential, never a body role or id.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { HttpError } from "../../src/auth";
import { botChatSend, _resetBotsStoreForTests } from "../../src/bots";
import { _setForceProductionBuildForTests } from "../../src/bot_runtime";
import { resolveAuditorClaimScript } from "../../src/factory/auditor_claim_run";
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
    evidence: [
      { type: "commit", ref: COMMIT },
      { type: "file", ref: `${COMMIT}aa` },
      { type: "file", ref: "diff.txt" },
    ],
    dev: { diff: "feature-ok landed", buildOk: true, outOfScope: [], feature: "feature-ok" },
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
    const auditor = getFloorAuditor(created.id)!;
    const run = mintRunHookSecret({ cwd: auditor.workspacePath, botId: auditor.id });
    const res = await postClaim(created.id, run.secret, claimBody());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      recorded?: boolean;
      record?: { verdict?: string; evidenceRef?: string; commit?: string };
    };
    expect(body.recorded).toBe(true);
    expect(body.record?.verdict).toBe("match");
    expect(body.record?.commit).toBe(COMMIT);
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
    expect(stored[0]!.commit).toBe(COMMIT);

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
    const bodyCommit = "c".repeat(40);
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
    const url = `${claimUrl}/api/factory/floors/${created.id}/claims`;
    const ok = await runHelper(script!, audRun.file, url, {
      ...claimBody(),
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
    expect(recorded.record?.commit).toBe(COMMIT);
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
    const url = `${claimUrl}/api/factory/floors/${created.id}/claims`;
    process.env.HOMEBASE_AUDITOR_CLAIM_URL = url;
    try {
      const send = await botChatSend({
        botId: auditor.id,
        prompt: JSON.stringify(claimBody()),
        sourceLabel: "auditor-stub",
        factoryInternal: true,
      });
      expect(send.ok).toBe(true);
      expect(send.model).toBe("stub-deterministic");
      const stored = readClaims(created.id);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.verdict).toBe("match");
      expect(stored[0]?.commit).toBe(COMMIT);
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
