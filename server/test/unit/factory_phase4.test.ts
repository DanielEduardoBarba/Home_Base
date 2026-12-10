/**
 * Phase 4 release plan: guards, fingerprint choice, dry-run ledger, flag off.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { HttpError } from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { _setAuditorRepoForTests, auditClaim } from "../../src/factory/auditor";
import { reviewBuildLoop } from "../../src/factory/code_quality";
import { attachFloorRepo } from "../helpers/floor_repo";
import { recordSignoff } from "../../src/factory/signoffs";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
import { _resetClaimsForTests, readClaims } from "../../src/factory/claims";
import { createFloor, getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { applySettingsPatch, defaultsFor } from "../../src/factory/settings";
import {
  PHASE4_DRY_RUN_DETAIL,
  PHASE4_TARGET_BRANCH,
  _phase4PlanPathForTests,
  _resetPhase4ForTests,
  decideReleaseKind,
  phase4GitMutationCount,
  planRelease,
  rollbackTagFor,
} from "../../src/factory/phase4";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const actor = { type: "human" as const, id: "owner" };
const COMMIT = "a".repeat(40);
const OTHER = "b".repeat(40);
const FP = "abc123def456";

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetBotsStoreForTests();
  _resetPhase4ForTests();
  _setFactoryInstanceForTests(false);
  _setAuditorRepoForTests(null, null);
});

function floor(on = true) {
  const created = createFloor({
    name: "Release floor",
    idea: "phase 4 dry run",
    createdBy: actor,
    isDevcon1: true,
  });
  if (!on) return created;
  return applySettingsPatch(created.id, { phase4Enabled: true }, { actor });
}

function body(over: Record<string, unknown> = {}) {
  return {
    floorId: "",
    actor,
    specId: "spec_1",
    integrationBranch: "integration",
    targetBranch: PHASE4_TARGET_BRANCH,
    commit: COMMIT,
    fingerprint: { previous: FP, current: FP },
    cost: { tokens: 3, turns: 1, usd: 0 },
    ...over,
  };
}

function gitQuiet(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "phase4",
      GIT_AUTHOR_EMAIL: "phase4@example.com",
      GIT_COMMITTER_NAME: "phase4",
      GIT_COMMITTER_EMAIL: "phase4@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
}

/** A real commit whose code, not a comment, contains the feature words. */
function repoWithFeature(_feature: string): { repo: string; sha: string } {
  const repo = mkdtempSync(join(tmpdir(), "hb-auditor-repo-"));
  gitQuiet(repo, ["init", "-b", "integration"]);
  writeFileSync(
    join(repo, "featureMarker.ts"),
    "export function featureMarkerLanded() {\n  return true;\n}\n",
  );
  gitQuiet(repo, ["add", "featureMarker.ts"]);
  gitQuiet(repo, ["commit", "-m", "show the feature"]);
  const sha = gitQuiet(repo, ["rev-parse", "HEAD"]).trim();
  return { repo, sha };
}

/** Record an Auditor claim the way auditClaim stores it: joined evidence refs, verdict on the claim. */
async function seedAuditor(
  floorId: string,
  commit: string,
  verdict: "match" | "gap" | "unverified",
): Promise<string> {
  applySettingsPatch(floorId, { auditorEnabled: true }, { actor });
  const requested = String(commit || "").trim().toLowerCase();
  const real = verdict === "match" ? repoWithFeature("feature-ok") : null;
  if (real) {
    _setAuditorRepoForTests(floorId, real.repo);
    attachFloorRepo(floorId, real.repo);
  }
  const sha = real?.sha || requested;
  const evidence = [
    { type: "commit" as const, ref: sha },
    { type: "file" as const, ref: "diff.txt" },
  ];
  const recorded =
    verdict === "match"
      ? await auditClaim({
          floorId,
          step: "dev",
          ask: "check the integration head",
          claim: "feature marker landed",
          evidence,
          dev: { diff: "feature marker landed", buildOk: true, outOfScope: [], feature: "feature marker landed" },
          commitSha: sha,
        })
      : verdict === "gap"
        ? await auditClaim({
            floorId,
            step: "dev",
            ask: "check the integration head",
            claim: "feature marker landed",
            evidence,
            dev: { diff: "unrelated", buildOk: false, outOfScope: ["other.ts"], feature: "feature marker landed" },
            commitSha: sha,
          })
        : await auditClaim({
            floorId,
            step: "release",
            ask: "check the integration head",
            claim: "feature marker landed",
            evidence,
            commitSha: sha,
          });
  expect(recorded.record?.verdict).toBe(verdict);
  const stored = readClaims(floorId).at(-1);
  expect(stored?.commit).toBe(sha);
  expect(stored?.evidenceRef.toLowerCase().split(/\s+/)).toContain(sha);
  return sha;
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

function statusOf(fn: () => void): number {
  try {
    fn();
  } catch (err) {
    return err instanceof HttpError ? err.status : 0;
  }
  return 0;
}

describe("phase 4 defaults", () => {
  test("the flag and DevCon1 money toggles stay off", () => {
    for (const devcon of [true, false]) {
      const settings = defaultsFor(devcon);
      expect(settings.phase4Enabled).toBe(false);
      expect(settings.spendWithoutAsking).toBe(false);
      expect(settings.newPaidAccounts).toBe(false);
      expect(settings.autoMergeDevelopmentMain).toBe(false);
      expect(settings.autoStoreSubmit).toBe(false);
      expect(settings.autoMergeDevelopmentGrok).toBe(false);
    }
    const created = createFloor({
      name: "Defaults",
      idea: "stay off",
      createdBy: actor,
      isDevcon1: true,
      settings: { phase4Enabled: true },
    });
    expect(created.settings.phase4Enabled).toBe(false);
    expect(created.settings.spendWithoutAsking).toBe(false);
    expect(created.settings.newPaidAccounts).toBe(false);
    expect(created.settings.autoMergeDevelopmentMain).toBe(false);
    expect(created.settings.autoStoreSubmit).toBe(false);
    expect(created.settings.autoMergeDevelopmentGrok).toBe(false);
  });
});

describe("fingerprint decision", () => {
  test("an unchanged native fingerprint is an EAS Update", () => {
    expect(decideReleaseKind(FP, FP)).toBe("EAS Update");
  });

  test("a changed native fingerprint is one EAS build", () => {
    expect(decideReleaseKind(FP, "fff123def456")).toBe("one EAS build");
  });

  test("a missing fingerprint is refused", () => {
    expect(statusOf(() => decideReleaseKind("", FP))).toBe(400);
  });
});

describe("release guards", () => {
  test("a caller pass is refused when the stored verdict for the commit is a gap", async () => {
    const created = floor();
    await seedAuditor(created.id, COMMIT, "match");
    await seedAuditor(created.id, COMMIT, "gap");
    const before = readEntries(created.id).length;
    expect(
      statusOf(() =>
        planRelease(body({ floorId: created.id, auditor: { commit: COMMIT, verdict: "pass" } })),
      ),
    ).toBe(403);
    expect(readEntries(created.id)).toHaveLength(before);
    expect(readEntries(created.id).some((entry) => entry.kind === "merge" || entry.kind === "deploy")).toBe(
      false,
    );
  });

  test("a caller pass is refused when nothing is stored for that commit", async () => {
    const created = floor();
    const elsewhere = floor();
    await seedAuditor(elsewhere.id, COMMIT, "match");
    applySettingsPatch(created.id, { auditorEnabled: true }, { actor });
    const recorded = await auditClaim({
      floorId: created.id,
      step: "dev",
      ask: "check the integration head",
      claim: "feature-ok",
      evidence: [{ type: "commit", ref: `${COMMIT}aa` }],
      dev: { diff: "feature-ok landed", buildOk: true, outOfScope: [], feature: "feature-ok" },
    });
    expect(recorded.record?.verdict).toBe("unverified");
    expect(recorded.record?.evidenceRef).toBe(`${COMMIT}aa`);
    expect(
      statusOf(() =>
        planRelease(
          body({
            floorId: created.id,
            auditor: { commit: COMMIT, verdict: "pass" },
            verdicts: { auditor: "pass" },
          }),
        ),
      ),
    ).toBe(403);
  });

  test("a stored pass for a different commit is refused", async () => {
    const created = floor();
    await seedAuditor(created.id, OTHER, "match");
    expect(
      statusOf(() =>
        planRelease(body({ floorId: created.id, auditor: { commit: COMMIT, verdict: "pass" } })),
      ),
    ).toBe(403);
    expect(readEntries(created.id).some((entry) => entry.kind === "merge")).toBe(false);
  });

  test("a stored unverified verdict is refused", async () => {
    const created = floor();
    await seedAuditor(created.id, COMMIT.toUpperCase(), "unverified");
    expect(
      statusOf(() =>
        planRelease(body({ floorId: created.id, auditor: { verdict: "pass" } })),
      ),
    ).toBe(403);
  });

  test("a stored pass for that commit allows the plan when the caller sends a gap or omits the verdict", async () => {
    const created = floor();
    const sha = await seedAuditor(created.id, COMMIT.toUpperCase(), "match");
    promoteReady(created.id, sha);
    await seedAuditor(created.id, OTHER, "gap");
    const sentGap = planRelease(
      body({
        floorId: created.id,
        commit: sha,
        auditor: { commit: sha, verdict: "gap" },
        verdicts: { auditor: "gap" },
      }),
    );
    expect(sentGap.plan.commit).toBe(sha);
    expect(sentGap.plan.auditorVerdict).toBe("pass");
    expect(sentGap.plan.verdicts.auditor).toBe("pass");
    expect(sentGap.executed).toBe(false);
    const omitted = planRelease(body({ floorId: created.id, commit: sha }));
    expect(omitted.plan.auditorVerdict).toBe("pass");
    expect(omitted.plan.commit).toBe(sha);
  });

  test("force-push, deletes, and history rewrites are refused", () => {
    const created = floor();
    for (const extra of [
      { force: true },
      { delete: true },
      { rewrite: true },
      { historyRewrite: true },
      { git: { force: true } },
    ]) {
      expect(statusOf(() => planRelease(body({ floorId: created.id, ...extra })))).toBe(403);
    }
    expect(readEntries(created.id).some((entry) => entry.kind === "merge")).toBe(false);
  });

  test("development, main, and store submit stay blocked", () => {
    const created = floor();
    expect(statusOf(() => planRelease(body({ floorId: created.id, targetBranch: "development" })))).toBe(
      403,
    );
    expect(statusOf(() => planRelease(body({ floorId: created.id, targetBranch: "main" })))).toBe(403);
    expect(statusOf(() => planRelease(body({ floorId: created.id, targetBranch: "release" })))).toBe(403);
    expect(statusOf(() => planRelease(body({ floorId: created.id, storeSubmit: true })))).toBe(403);
    expect(statusOf(() => planRelease(body({ floorId: created.id, env: "production" })))).toBe(403);
    expect(statusOf(() => planRelease(body({ floorId: created.id, spend: true })))).toBe(403);
    expect(statusOf(() => planRelease(body({ floorId: created.id, execute: true })))).toBe(403);
    expect(readEntries(created.id).some((entry) => entry.kind === "deploy")).toBe(false);
  });

  test("a bot cannot create a plan", () => {
    const created = floor();
    expect(
      statusOf(() =>
        planRelease(body({ floorId: created.id, actor: { type: "bot", id: "bot_1" } })),
      ),
    ).toBe(403);
  });
});

describe("dry-run plan", () => {
  test("records merge and deploy rows and does not mutate git", async () => {
    const gitHome = mkdtempSync(join(tmpdir(), "hb-phase4-git-"));
    const gitConfig = join(gitHome, "gitconfig");
    writeFileSync(gitConfig, "[commit]\n\tgpgsign = false\n[core]\n\tfsmonitor = false\n");
    const repo = mkdtempSync(join(tmpdir(), "hb-phase4-repo-"));
    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: gitConfig,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "phase4",
          GIT_AUTHOR_EMAIL: "phase4@example.com",
          GIT_COMMITTER_NAME: "phase4",
          GIT_COMMITTER_EMAIL: "phase4@example.com",
        },
      }).toString();
    git(["init", "-b", "integration"]);
    writeFileSync(join(repo, "keep.txt"), "unchanged\n");
    git(["add", "keep.txt"]);
    git(["commit", "-m", "base"]);
    const beforeRef = git(["show-ref"]);
    const beforeHead = git(["rev-parse", "HEAD"]);

    const created = floor();
    const sha = await seedAuditor(created.id, COMMIT, "match");
    promoteReady(created.id, sha);
    const settingsBefore = { ...getFloor(created.id)!.settings };
    const changed = planRelease(
      body({
        floorId: created.id,
        commit: sha,
        fingerprint: { previous: FP, current: "fff123def456" },
      }),
    );
    expect(changed.plan.releaseKind).toBe("one EAS build");
    expect(changed.plan.fingerprint.changed).toBe(true);
    expect(changed.dryRun).toBe(true);
    expect(changed.executed).toBe(false);
    expect(changed.git).toEqual({ push: false, merge: false, tag: false, deploy: false });
    expect(changed.detail).toBe(PHASE4_DRY_RUN_DETAIL);
    expect(changed.plan.targetBranch).toBe("development_grok");
    expect(changed.plan.rollbackTag).toBe(rollbackTagFor(sha));
    expect(phase4GitMutationCount()).toBe(0);

    const same = planRelease(body({ floorId: created.id, commit: sha }));
    expect(same.plan.releaseKind).toBe("EAS Update");

    const rows = readEntries(created.id).filter((entry) => entry.kind === "merge" || entry.kind === "deploy");
    expect(rows.map((entry) => entry.kind)).toEqual(["merge", "deploy", "merge", "deploy"]);
    for (const entry of rows) {
      expect(entry.data?.specId).toBe("spec_1");
      expect(entry.data?.branch).toBe("integration");
      expect(entry.data?.commit).toBe(sha);
      expect(entry.data?.rollbackTag).toBe(rollbackTagFor(sha));
      expect(entry.data?.verdicts).toMatchObject({
        auditor: "pass",
        development: "blocked",
        main: "blocked",
        storeSubmit: "blocked",
        autoMergeDevelopmentGrok: "off",
      });
      expect(entry.cost).toEqual({ tokens: 3, turns: 1, usd: 0 });
      expect(entry.data?.executed).toBe(false);
    }
    const log = readFileSync(_phase4PlanPathForTests(created.id), "utf8");
    const lines = log.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(log.startsWith(lines[0]!)).toBe(true);

    expect(getFloor(created.id)?.settings.phase4Enabled).toBe(true);
    expect(getFloor(created.id)?.settings.spendWithoutAsking).toBe(settingsBefore.spendWithoutAsking);
    expect(getFloor(created.id)?.settings.autoMergeDevelopmentGrok).toBe(false);
    expect(getFloor(created.id)?.settings.autoMergeDevelopmentMain).toBe(false);
    expect(getFloor(created.id)?.settings.autoStoreSubmit).toBe(false);
    expect(getFloor(created.id)?.settings.newPaidAccounts).toBe(false);

    expect(git(["show-ref"])).toBe(beforeRef);
    expect(git(["rev-parse", "HEAD"])).toBe(beforeHead);
    expect(git(["tag", "--list"]).trim()).toBe("");
    expect(git(["status", "--porcelain"])).toBe("");

    const src = readFileSync(new URL("../../src/factory/phase4.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/child_process|Bun\.spawn|execFileSync|execSync|spawnSync/);
  });
});

describe("phase 4 routes", () => {
  test("flag off is 403 and a missing floor is 404", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-phase4-route-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "owner" });
    const csrf = "csrf-phase4-ok";
    const headers = {
      "content-type": "application/json",
      cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
      origin: "http://127.0.0.1",
      [CSRF_HEADER]: csrf,
    };
    const created = floor(false);

    const readOff = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/release-plan`, { headers }),
    );
    expect(readOff.status).toBe(403);
    expect(((await readOff.json()) as { detail?: string }).detail).toMatch(/phase 4 is off/);

    const writeOff = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/release-plan`, {
        method: "POST",
        headers,
        body: JSON.stringify(body()),
      }),
    );
    expect(writeOff.status).toBe(403);
    expect(((await writeOff.json()) as { detail?: string }).detail).toMatch(/phase 4 is off/);

    const missing = await app.request(
      new Request("http://127.0.0.1/api/factory/floors/fl_missing/release-plan", {
        method: "POST",
        headers,
        body: JSON.stringify(body()),
      }),
    );
    expect(missing.status).toBe(404);

    const missingRead = await app.request(
      new Request("http://127.0.0.1/api/factory/floors/fl_missing/release-plan", { headers }),
    );
    expect(missingRead.status).toBe(404);

    const open = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/release-plan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body()),
      }),
    );
    expect(open.status).toBe(401);
  });

  test("a human read returns the dry-run plan", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-phase4-route-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "owner" });
    const csrf = "csrf-phase4-read";
    const headers = {
      "content-type": "application/json",
      cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
      origin: "http://127.0.0.1",
      [CSRF_HEADER]: csrf,
    };
    const created = floor();
    const sha = await seedAuditor(created.id, COMMIT, "match");
    promoteReady(created.id, sha);
    const posted = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/release-plan`, {
        method: "POST",
        headers,
        body: JSON.stringify(body({ commit: sha })),
      }),
    );
    expect(posted.status).toBe(200);
    const createdBody = (await posted.json()) as { executed?: boolean; detail?: string; plan?: { releaseKind?: string } };
    expect(createdBody.executed).toBe(false);
    expect(createdBody.detail).toBe(PHASE4_DRY_RUN_DETAIL);
    expect(createdBody.plan?.releaseKind).toBe("EAS Update");

    const read = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/release-plan`, { headers }),
    );
    expect(read.status).toBe(200);
    const listed = (await read.json()) as { executed?: boolean; plan?: { commit?: string } };
    expect(listed.executed).toBe(false);
    expect(listed.plan?.commit).toBe(sha);
  });
});
