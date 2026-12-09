/**
 * Factory Auditor: claims ledger, gap retries, hidden bot, item registration gate.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { app } from "../../src/app";
import { HttpError } from "../../src/auth";
import * as auth from "../../src/auth";
import {
  botChatSend,
  deleteBot,
  getBot,
  listBotRoster,
  updateBot,
  _resetBotsStoreForTests,
} from "../../src/bots";
import { setEmailDeliverOverrideForTests } from "../../src/email_alerts";
import {
  _setGapSenderForTests,
  auditClaim,
  registerItemsFromAuditor,
} from "../../src/factory/auditor";
import { addFactoryBot, getFloorAuditor, listFloorBots } from "../../src/factory/bots";
import {
  appendClaim,
  readClaims,
  verifyClaimsChain,
  _claimsPathForTests,
  _resetClaimsForTests,
} from "../../src/factory/claims";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { getProgress, registerItems, _resetProgressForTests } from "../../src/factory/progress";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
import { applySettingsPatch, defaultsFor } from "../../src/factory/settings";
import { factoryClaimsReadPayload } from "../../src/factory/tools";
import { buildMcpTools, MCP_FEATURE_DEFAULTS } from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";
import * as claimsMod from "../../src/factory/claims";

const PASSWORD = "Factory-auditor-ok-1!";
const actor = { type: "human" as const, id: "dan" };
const human = verifiedHumanFromSession({ sub: "dan" });

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  _setGapSenderForTests(null);
  setEmailDeliverOverrideForTests(undefined);
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

function enableAuditor(floorId: string) {
  return applySettingsPatch(floorId, { auditorEnabled: true }, { actor });
}

describe("claims ledger", () => {
  test("a claim with no raw evidence is unverified, never a match", () => {
    const floor = createFloor({
      name: "ClaimsFloor",
      idea: "ledger",
      createdBy: actor,
      isDevcon1: false,
    });
    const names = Object.keys(claimsMod);
    expect(names).toContain("appendClaim");
    expect(names).toContain("readClaims");
    expect(names.some((n) => /update|delete|remove/i.test(n))).toBe(false);

    const row = appendClaim({
      floorId: floor.id,
      step: "dev",
      ask: "add a ping route",
      claim: "done",
      verdict: "match",
    });
    expect(row.verdict).toBe("unverified");
    expect(row.evidenceRef).toBe("");
    expect(row.evidenceShows).toBe("");
    expect(row.step).toBe("dev");
    expect(row.ts).toBeNumber();
    expect(_claimsPathForTests(floor.id)).toContain(join("factory", "claims"));
    expect(verifyClaimsChain(floor.id).ok).toBe(true);

    const gap = appendClaim({
      floorId: floor.id,
      step: "qa",
      ask: "ping returns ok",
      claim: "tested",
      verdict: "gap",
    });
    expect(gap.verdict).toBe("unverified");
    expect(readClaims(floor.id)).toHaveLength(2);
    expect(readClaims(floor.id)[1]!.prevHash).toBe(row.hash);
  });
});

describe("auditor checks", () => {
  test("auditor defaults off and does not record", async () => {
    expect(defaultsFor(true).auditorEnabled).toBe(false);
    expect(defaultsFor(false).auditorEnabled).toBe(false);
    expect(defaultsFor(true).auditorRetries).toBe(2);
    expect(defaultsFor(false).auditorRetries).toBe(2);
    const floor = createFloor({
      name: "OwnFloor",
      idea: "flag on",
      createdBy: actor,
    });
    expect(floor.isDevcon1).toBe(true);
    expect(floor.settings.auditorEnabled).toBe(false);
    expect(floor.spendCap).toBeUndefined();
    const skipped = await auditClaim({
      floorId: floor.id,
      step: "dev",
      ask: "add a ping route",
      claim: "ping route",
      summary: "feature is in the diff; build succeeded; no out-of-scope changes",
      evidence: [{ type: "file", ref: "diff.txt" }],
      dev: { diff: "ping route", buildOk: true, outOfScope: [], feature: "ping route" },
    });
    expect(skipped.skipped).toBe(true);
    expect(readClaims(floor.id)).toHaveLength(0);
  });

  test("dev and qa use raw evidence; a summary is not a match", async () => {
    const floor = createFloor({
      name: "CheckFloor",
      idea: "checks",
      createdBy: actor,
      isDevcon1: false,
    });
    enableAuditor(floor.id);
    const summary = await auditClaim({
      floorId: floor.id,
      step: "dev",
      ask: "add a ping route",
      claim: "ping route added",
      summary: "feature is in the diff; build succeeded; no out-of-scope changes",
      producerSummary: "match",
    });
    expect(summary.record?.verdict).toBe("unverified");
    expect(summary.record?.evidenceShows).toBe("");

    const matched = await auditClaim({
      floorId: floor.id,
      step: "dev",
      ask: "add a ping route",
      claim: "ping route added",
      evidence: [{ type: "file", ref: "diff.txt" }],
      dev: {
        diff: "export function ping route() { return 200 }",
        buildOk: true,
        outOfScope: [],
        feature: "ping route",
      },
    });
    expect(matched.record?.verdict).toBe("unverified");
    expect(matched.record?.evidenceShows).toBe("no commit to read");
    expect(matched.record?.evidenceRef).toContain("diff.txt");
    expect(matched.escalated).toBe(false);

    const outside = await auditClaim({
      floorId: floor.id,
      step: "build",
      ask: "add a health route",
      claim: "health route added",
      evidence: [{ type: "file", ref: "build.log" }],
      dev: {
        diff: "health route",
        buildOk: true,
        outOfScope: ["unasked.ts"],
        feature: "health route",
      },
    });
    expect(outside.record?.verdict).toBe("unverified");
    expect(outside.record?.evidenceShows).toBe("no commit to read");

    const qa = await auditClaim({
      floorId: floor.id,
      step: "qa",
      ask: "ping returns ok",
      claim: "covered",
      evidence: [{ type: "log", ref: "qa.log" }],
      qa: {
        criteria: [
          {
            criterion: "ping returns ok",
            test: "ping.test.ts",
            ran: true,
            reported: "pass",
            raw: "pass",
          },
        ],
      },
    });
    expect(qa.record?.verdict).toBe("unverified");
    expect(qa.record?.evidenceShows).toBe("no commit to read");

    const mismatch = await auditClaim({
      floorId: floor.id,
      step: "qa",
      ask: "health returns ok",
      claim: "covered",
      evidence: [{ type: "log", ref: "qa.log" }],
      qa: {
        criteria: [
          {
            criterion: "health returns ok",
            test: "health.test.ts",
            ran: true,
            reported: "pass",
            raw: "fail",
          },
        ],
      },
    });
    expect(mismatch.record?.verdict).toBe("gap");
    expect(mismatch.record?.evidenceShows).toContain("does not match raw output");

    const spec = await auditClaim({
      floorId: floor.id,
      step: "spec",
      ask: "write the spec",
      claim: "wrote it",
      evidence: [{ type: "file", ref: "spec.md" }],
    });
    expect(spec.record?.verdict).toBe("unverified");

    const missingTest = await auditClaim({
      floorId: floor.id,
      step: "qa",
      ask: "a criterion without a test",
      claim: "all good",
      evidence: [{ type: "log", ref: "qa.log" }],
      qa: { criteria: [{ criterion: "needs a test", ran: true, reported: "pass", raw: "pass" }] },
    });
    expect(missingTest.record?.verdict).toBe("gap");
    expect(missingTest.record?.evidenceShows).toContain("no test");
  });

  test("a gap allows two retries, then escalates without sending mail itself", async () => {
    const floor = createFloor({
      name: "RetryFloor",
      idea: "retries",
      createdBy: actor,
      isDevcon1: false,
    });
    enableAuditor(floor.id);
    const dev = await addFactoryBot(floor, "developer", { name: "Producer" });
    const [item] = registerItems({
      floorId: floor.id,
      stage: "build",
      actor,
      items: [{ label: "ping", weight: 1, producerBotId: dev.id }],
    });
    const notices: string[] = [];
    const mails: string[] = [];
    _setGapSenderForTests(async ({ botId, prompt }) => {
      expect(botId).toBe(dev.id);
      notices.push(prompt);
    });
    setEmailDeliverOverrideForTests(async (payload) => {
      mails.push(payload.title);
      expect(payload.fields?.some((field) => field.label === "Asked")).toBe(true);
      expect(payload.fields?.some((field) => field.label === "Claimed")).toBe(true);
      expect(payload.fields?.some((field) => field.label === "Evidence")).toBe(true);
      return { ok: true };
    });

    const input = {
      floorId: floor.id,
      step: "dev",
      ask: "add a ping route",
      claim: "ping route added",
      evidence: [{ type: "file" as const, ref: "diff.txt" }],
      producerBotId: dev.id,
      itemId: item!.id,
      summary: "I finished it",
      dev: {
        diff: "something else",
        buildOk: false,
        outOfScope: [] as string[],
        feature: "ping route",
      },
    };
    try {
      const first = await auditClaim(input);
      const second = await auditClaim(input);
      expect(first.escalated).toBe(false);
      expect(second.escalated).toBe(false);
      expect(first.record?.retryNo).toBe(1);
      expect(second.record?.retryNo).toBe(2);
      expect(notices).toHaveLength(2);
      expect(notices[0]).toContain("Asked: add a ping route");
      expect(notices[0]).toContain("Claimed: ping route added");
      expect(notices[0]).toContain("Evidence shows:");
      expect(notices[0]).not.toContain("I finished it");
      expect(mails).toHaveLength(0);

      const third = await auditClaim(input);
      expect(third.escalated).toBe(true);
      expect(third.record?.verdict).toBe("gap");
      expect(third.record?.escalated).toBe(true);
      expect(notices).toHaveLength(2);
      expect(mails).toHaveLength(1);
      expect(readEntries(floor.id).some((entry) => entry.kind === "escalation")).toBe(true);
      const stored = getProgress(floor.id).items.find((row) => row.id === item!.id);
      expect(stored?.escalated).toBe(true);
      expect(stored?.status).toBe("open");
      expect(getProgress(floor.id).percentVerified).toBe(0);
    } finally {
      _setGapSenderForTests(null);
      setEmailDeliverOverrideForTests(undefined);
    }
  });
});

describe("hidden auditor", () => {
  test("the auditor stays off getBot, lists, unhide, and delete", async () => {
    const floor = createFloor({
      name: "HideAuditor",
      idea: "sealed",
      createdBy: actor,
      isDevcon1: false,
    });
    const aud = getFloorAuditor(floor.id);
    expect(aud).not.toBeNull();
    expect(aud!.factoryRole).toBe("auditor");
    expect(aud!.hidden).toBe(true);
    expect(aud!.chatMode).toBe("ask");
    expect(listFloorBots(floor.id).some((bot) => bot.id === aud!.id)).toBe(false);
    expect(listFloorBots(floor.id).some((bot) => bot.factoryRole === "floor_manager")).toBe(true);

    expect(listBotRoster({ includeHidden: true }).bots.some((bot) => bot.id === aud!.id)).toBe(false);
    expect(listBotRoster().hiddenCount).toBe(0);
    expect(getBot(aud!.id)).toBeNull();
    expect(getBot(aud!.slug)).toBeNull();
    const forged = { type: "human" as const, id: "dan" };
    expect(getBot(aud!.id, { actor: forged })).toBeNull();
    expect(getBot(aud!.id, { actor: human })?.id).toBe(aud!.id);
    expect(
      listBotRoster({ includeHidden: true, actor: human }).bots.some((bot) => bot.id === aud!.id),
    ).toBe(true);
    expect(
      listBotRoster({ includeHidden: false, actor: human }).bots.some((bot) => bot.id === aud!.id),
    ).toBe(false);

    expect(() => updateBot(aud!.id, { hidden: false })).toThrow(HttpError);
    expect(getBot(aud!.id, { actor: human })!.hidden).toBe(true);
    expect(() => deleteBot(aud!.id)).toThrow(HttpError);
    expect(getFloorAuditor(floor.id)?.id).toBe(aud!.id);
    await expect(botChatSend({ botId: aud!.id, prompt: "edit the files" })).rejects.toThrow(/Floor/);

    for (let i = 0; i < 11; i++) {
      await addFactoryBot(floor, "developer", { name: `Dev ${i}` });
    }
    expect(listFloorBots(floor.id)).toHaveLength(12);
    expect(getFloorAuditor(floor.id)?.id).toBe(aud!.id);
    let refused = false;
    try {
      await addFactoryBot(floor, "auditor", { name: "Second" });
    } catch (err) {
      refused = true;
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(409);
    }
    expect(refused).toBe(true);
  });
});

describe("registerItems bot gate", () => {
  test("only a human or the auditor path can register", async () => {
    const floor = createFloor({
      name: "GateFloor",
      idea: "items",
      createdBy: actor,
      isDevcon1: false,
    });
    const dev = await addFactoryBot(floor, "developer", { name: "NotAuditor" });
    expect(() =>
      registerItems({
        floorId: floor.id,
        stage: "build",
        actor: { type: "bot", id: dev.id, role: "developer" },
        items: [{ label: "API", weight: 1 }],
      }),
    ).toThrow(/human-only/);
    expect(getProgress(floor.id).items).toHaveLength(0);

    expect(() =>
      registerItemsFromAuditor({
        floorId: floor.id,
        stage: "build",
        auditorId: dev.id,
        items: [{ label: "API", weight: 1 }],
      }),
    ).toThrow(/Auditor/);

    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const csrf = "csrf-auditor-gate";
    const post = (body: unknown) =>
      app.request(
        new Request(`http://127.0.0.1/api/factory/floors/${floor.id}/items`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
            origin: "http://127.0.0.1",
            [CSRF_HEADER]: csrf,
          },
          body: JSON.stringify(body),
        }),
      );

    const humanRes = await post({ stage: "build", items: [{ label: "API", weight: 1 }] });
    expect(humanRes.status).toBe(200);
    expect(getProgress(floor.id).items).toHaveLength(1);

    const botRes = await post({
      stage: "build",
      actor: { type: "bot", id: dev.id, role: "developer" },
      items: [{ label: "Sneak", weight: 1 }],
    });
    expect(botRes.status).toBe(403);
    expect(getProgress(floor.id).items).toHaveLength(1);

    const auditor = getFloorAuditor(floor.id)!;
    const audRes = await post({
      stage: "qa",
      actor: { type: "bot", id: auditor.id, role: "auditor" },
      items: [{ label: "Checked", weight: 2 }],
    });
    expect(audRes.status).toBe(200);
    const body = (await audRes.json()) as { registrar?: string; items: Array<{ label: string }> };
    expect(body.registrar).toBe("auditor");
    expect(body.items[0]?.label).toBe("Checked");
    expect(getProgress(floor.id).items).toHaveLength(2);

    const listed = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${floor.id}/claims`, {
        headers: { authorization: `Bearer ${session.token}` },
      }),
    );
    expect(listed.status).toBe(200);

    enableAuditor(floor.id);
    await auditClaim({
      floorId: floor.id,
      step: "note",
      ask: "record this",
      claim: "recorded",
      evidence: [{ type: "file", ref: "note.txt" }],
    });
    const claims = JSON.parse(
      String(
        await mcpRequestContext.run({ actorId: "tok_admin", actorLabel: "test-admin" }, () =>
          buildMcpTools({ ...MCP_FEATURE_DEFAULTS, factory: true }).homebase_factory_claims_read!.execute({
            floorId: floor.id,
          }),
        ),
      ),
    ) as { claims: Array<{ verdict: string; step: string }> };
    expect(claims.claims.some((row) => row.step === "note" && row.verdict === "unverified")).toBe(true);
    expect(factoryClaimsReadPayload(floor.id).claims.length).toBeGreaterThan(0);
  });
});
