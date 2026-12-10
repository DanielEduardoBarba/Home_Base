/**
 * Factory HTTP API (J5). Auth, CSRF, origin, and the J4 leak retries.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { getBot, listBotRoster, _resetBotsStoreForTests } from "../../src/bots";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
import { listFloorBots } from "../../src/factory/bots";
import { createFloor, getFloor, listFloors, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewBuildLoop } from "../../src/factory/code_quality";
import { attachFloorRepo } from "../helpers/floor_repo";
import { getProgress, _resetProgressForTests } from "../../src/factory/progress";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const PASSWORD = "Factory-routes-auth-ok-1!";
const SECRET = "sk-abcdefghijklmnopqrstuvwx";
const report = [{ type: "report", kind: "qa_report", ref: "reports/qa.txt" }];

function seedCleanReview(floorId: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-cq-seed-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "ready.ts"), "export const ready = 1;\n");
  const git = (args: string[]) => {
    const ran = spawnSync(
      "git",
      ["-C", dir, "-c", "commit.gpgsign=false", "-c", "user.email=t@example.com", "-c", "user.name=Test", ...args],
      { encoding: "utf8" },
    );
    if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout);
  };
  git(["init", "-q"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "clean"]);
  const sha = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  attachFloorRepo(floorId, dir);
  const floor = getFloor(floorId);
  if (!floor) throw new Error("missing floor");
  reviewBuildLoop(floor, {
    head: sha,
    text: JSON.stringify({ verdict: "CLEAN", findings: [] }),
    diff: "",
  });
  return sha;
}

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  _setFactoryInstanceForTests(false);
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

function req(
  method: string,
  path: string,
  token: string | undefined,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const write = method.toUpperCase() !== "GET" && method.toUpperCase() !== "HEAD";
  const factoryWrite = write && path.startsWith("/api/factory");
  const sessionJwt = Boolean(token && token.split(".").length >= 3);
  const csrf = "csrf-factory-routes-ok";
  const base: Record<string, string> = {
    "content-type": "application/json",
    ...(headers || {}),
  };
  if (factoryWrite && sessionJwt && token) {
    base.cookie = `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`;
    base.origin = base.origin || "http://127.0.0.1";
    base[CSRF_HEADER] = base[CSRF_HEADER] || csrf;
  } else if (token) {
    base.authorization = `Bearer ${token}`;
  }
  return app.request(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: base,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

const reads = [
  "GET /api/factory/instance",
  "GET /api/factory/floors",
  "GET /api/factory/floors/missing",
  "GET /api/factory/floors/missing/settings",
  "GET /api/factory/floors/missing/policy?action=spend",
  "GET /api/factory/floors/missing/bots",
  "GET /api/factory/floors/missing/ledger",
  "GET /api/factory/floors/missing/claims",
  "GET /api/factory/floors/missing/progress",
];

const writes = [
  "POST /api/factory/floors",
  "POST /api/factory/floors/missing/archive",
  "POST /api/factory/floors/missing/restore",
  "PATCH /api/factory/floors/missing/settings",
  "POST /api/factory/floors/missing/bots",
  "POST /api/factory/floors/missing/ledger/notes",
  "POST /api/factory/floors/missing/items",
  "POST /api/factory/floors/missing/signoffs",
];

describe("factory routes auth", () => {
  test("401 without a session on reads and writes", async () => {
    for (const line of [...reads, ...writes]) {
      const [method, path] = line.split(" ");
      const res = await req(method!, path!, undefined, method === "GET" ? undefined : {});
      expect(res.status).toBe(401);
    }
    expect(listFloors({ includeArchived: true })).toHaveLength(0);
  });

  test("run hook, admin secret, gate token, and MCP token are 403 and change nothing", async () => {
    const { createBot } = await import("../../src/bots");
    const { mintRunHookSecret, ensureAdminSecret } = await import("../../src/internal_secrets");
    const { createBotConnector } = await import("../../src/bot_connectors");
    const { gateToken } = await import("../../src/connector_gate");
    const { mintMcpToken } = await import("../../src/mcp_server");
    const bot = await createBot({ name: "factory-route-cred", isTest: true });
    const run = mintRunHookSecret({ cwd: bot.workspacePath, botId: bot.id });
    createBotConnector(
      bot.id,
      { name: "mail", transport: "http", url: "https://mail.example/mcp" } as never,
      "human",
    );
    const creds = [
      run.secret,
      ensureAdminSecret(),
      gateToken(bot.id, "mail"),
      mintMcpToken("factory-web-mcp").token,
    ];
    for (const cred of creds) {
      for (const line of [...reads, ...writes]) {
        const [method, path] = line.split(" ");
        const res = await req(method!, path!, cred, method === "GET" ? undefined : { name: "X", idea: "Y" });
        expect([401, 403]).toContain(res.status);
        expect(res.status).not.toBe(200);
      }
    }
    expect(listFloors({ includeArchived: true })).toHaveLength(0);
  });

  test("a session JWT, a job env token, and a callback bearer are refused on writes", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const jobEnv = "cursor-job-env-token-not-a-session";
    const callback = "callback-bearer-token-not-a-session";
    const prevKey = process.env.CURSOR_API_KEY;
    const prevCb = process.env.HOMEBASE_CALLBACK_AUTH;
    process.env.CURSOR_API_KEY = jobEnv;
    process.env.HOMEBASE_CALLBACK_AUTH = `Bearer ${callback}`;
    try {
      const bearers = [
        `Bearer ${session.token}`,
        `Bearer ${jobEnv}`,
        `Bearer ${callback}`,
        process.env.HOMEBASE_CALLBACK_AUTH,
      ];
      for (const authorization of bearers) {
        const res = await app.request(
          new Request("http://127.0.0.1/api/factory/floors", {
            method: "POST",
            headers: {
              authorization: authorization || "",
              "content-type": "application/json",
              origin: "http://127.0.0.1",
            },
            body: JSON.stringify({ name: "NoBearer", idea: "refused", actor: { type: "human", id: "bot" } }),
          }),
        );
        expect(res.status).toBe(403);
        expect(((await res.json()) as { detail?: { code?: string } }).detail?.code).toBe(
          "bearer_not_for_factory_write",
        );
      }
      expect(listFloors({ includeArchived: true })).toHaveLength(0);
    } finally {
      if (prevKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prevKey;
      if (prevCb === undefined) delete process.env.HOMEBASE_CALLBACK_AUTH;
      else process.env.HOMEBASE_CALLBACK_AUTH = prevCb;
    }
  });
});

describe("factory routes mutations", () => {
  test("CSRF and Origin are enforced on writes; a matching origin succeeds", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const csrf = "csrf-factory-token-ok1";
    const jar = `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`;
    const bearer = await app.request(
      new Request("http://127.0.0.1/api/factory/floors", {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
          origin: "http://127.0.0.1",
        },
        body: JSON.stringify({ name: "Bearer", idea: "nope" }),
      }),
    );
    expect(bearer.status).toBe(403);
    expect(((await bearer.json()) as { detail?: { code?: string } }).detail?.code).toBe(
      "bearer_not_for_factory_write",
    );

    const evil = await app.request(
      new Request("http://127.0.0.1/api/factory/floors", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=csrf-factory-token-ok1`,
          origin: "https://evil.example",
          [CSRF_HEADER]: "csrf-factory-token-ok1",
        },
        body: JSON.stringify({ name: "Evil", idea: "nope" }),
      }),
    );
    expect(evil.status).toBe(403);
    expect(((await evil.json()) as { detail?: { code?: string } }).detail?.code).toBe("csrf_origin");
    expect(listFloors()).toHaveLength(0);

    const noCsrf = await app.request(
      new Request("http://127.0.0.1/api/factory/floors", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: jar, origin: "http://127.0.0.1" },
        body: JSON.stringify({ name: "Cookie", idea: "missing csrf" }),
      }),
    );
    expect(noCsrf.status).toBe(403);
    expect(((await noCsrf.json()) as { detail?: { code?: string } }).detail?.code).toBe("csrf");

    const badCsrf = await app.request(
      new Request("http://127.0.0.1/api/factory/floors", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: jar,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: "not-the-cookie",
        },
        body: JSON.stringify({ name: "Cookie", idea: "bad csrf" }),
      }),
    );
    expect(badCsrf.status).toBe(403);

    const ok = await app.request(
      new Request("http://127.0.0.1/api/factory/floors", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: jar,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify({ name: "CookieFloor", idea: "csrf ok", isDevcon1: false }),
      }),
    );
    expect(ok.status).toBe(200);
    expect(listFloors()).toHaveLength(1);
  });

  test("create requires name and idea; omit isDevcon1 stores on; Home Base target is refused", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const missing = await req("POST", "/api/factory/floors", session.token, { name: "Only" });
    expect(missing.status).toBe(400);

    const created = await req("POST", "/api/factory/floors", session.token, {
      name: "Defaults",
      idea: "flag omitted",
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { floor: { isDevcon1: boolean; id: string } };
    expect(body.floor.isDevcon1).toBe(true);
    expect(listFloorBots(body.floor.id)).toHaveLength(1);

    const home = await req("POST", "/api/factory/floors", session.token, {
      name: "Self",
      idea: "targets home base",
      isDevcon1: false,
      workspaceName: "Home_Base",
    });
    expect(home.status).toBe(400);
    expect(listFloors().some((f) => f.name === "Self")).toBe(false);
  });

  test("DevCon1 instance refuses create and PATCH with the flag off", async () => {
    _setFactoryInstanceForTests(true);
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const refused = await req("POST", "/api/factory/floors", session.token, {
      name: "Locked",
      idea: "off",
      isDevcon1: false,
    });
    expect([400, 403]).toContain(refused.status);
    expect(listFloors()).toHaveLength(0);

    const created = await req("POST", "/api/factory/floors", session.token, {
      name: "LockedOn",
      idea: "stays on",
    });
    expect(created.status).toBe(200);
    const floor = ((await created.json()) as { floor: { id: string; isDevcon1: boolean } }).floor;
    expect(floor.isDevcon1).toBe(true);
    const patch = await req("PATCH", `/api/factory/floors/${floor.id}/settings`, session.token, {
      isDevcon1: false,
    });
    expect([400, 403]).toContain(patch.status);
    expect(getFloor(floor.id)!.isDevcon1).toBe(true);
  });

  test("13th Factory bot is 400 over HTTP and the Floor Manager stays hidden from the bots API", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const created = await req("POST", "/api/factory/floors", session.token, {
      name: "CapHttp",
      idea: "twelve",
      isDevcon1: false,
    });
    const floor = ((await created.json()) as { floor: { id: string }; manager: { id: string } });
    for (let i = 0; i < 11; i++) {
      const add = await req("POST", `/api/factory/floors/${floor.floor.id}/bots`, session.token, {
        role: "developer",
        name: `Http Dev ${i}`,
      });
      expect(add.status).toBe(200);
    }
    const overflow = await req("POST", `/api/factory/floors/${floor.floor.id}/bots`, session.token, {
      role: "developer",
      name: "Http overflow",
    });
    expect(overflow.status).toBe(400);
    expect(listFloorBots(floor.floor.id)).toHaveLength(12);

    const roster = await req("GET", "/api/bots?includeHidden=true", session.token);
    expect(roster.status).toBe(200);
    const listed = (await roster.json()) as { bots: Array<{ id: string }> };
    expect(listed.bots.some((b) => b.id === floor.manager.id)).toBe(false);
    expect(listBotRoster({ includeHidden: true }).bots.some((b) => b.id === floor.manager.id)).toBe(false);

    const byId = await req("GET", `/api/bots/${floor.manager.id}`, session.token);
    expect(byId.status).toBe(404);
    expect(getBot(floor.manager.id)).toBeNull();
    expect(getBot(floor.manager.id, { actor: verifiedHumanFromSession({ sub: "dan" }) })?.id).toBe(
      floor.manager.id,
    );

    const unhide = await req("PATCH", `/api/bots/${floor.manager.id}`, session.token, { hidden: false });
    expect(unhide.status).toBe(404);
    const del = await req("DELETE", `/api/bots/${floor.manager.id}`, session.token);
    expect(del.status).toBe(404);
    expect(listFloorBots(floor.floor.id).some((b) => b.id === floor.manager.id)).toBe(true);
  });

  test("sign-off without a report is 400; a forged actor is ignored or refused", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const created = await req("POST", "/api/factory/floors", session.token, {
      name: "SignHttp",
      idea: "report",
      isDevcon1: false,
    });
    const floorId = ((await created.json()) as { floor: { id: string } }).floor.id;
    const bare = await req("POST", `/api/factory/floors/${floorId}/signoffs`, session.token, {
      role: "stage",
      stage: "feasibility",
      actor: { type: "human", id: "bot-dev" },
    });
    expect(bare.status).toBe(400);
    expect(readEntries(floorId).some((e) => e.kind === "signoff")).toBe(false);

    const { createBot } = await import("../../src/bots");
    const { mintRunHookSecret } = await import("../../src/internal_secrets");
    const bot = await createBot({ name: "sign-forger", isTest: true });
    const run = mintRunHookSecret({ cwd: bot.workspacePath, botId: bot.id });
    const forged = await req("POST", `/api/factory/floors/${floorId}/signoffs`, run.secret, {
      role: "stage",
      stage: "feasibility",
      actor: "human",
      evidence: report,
    });
    expect(forged.status).toBe(403);
    expect(readEntries(floorId).some((e) => e.kind === "signoff")).toBe(false);
    expect(getProgress(floorId).percentVerified).toBe(0);

    const ok = await req("POST", `/api/factory/floors/${floorId}/signoffs`, session.token, {
      role: "stage",
      stage: "feasibility",
      actor: { type: "human", id: "bot-dev" },
      evidence: report,
    });
    expect(ok.status).toBe(200);
    const sign = readEntries(floorId).find((e) => e.kind === "signoff");
    expect(sign?.actor.type).toBe("human");
    expect(sign?.actor.id).toBe("dan");
    expect(sign?.actor.id).not.toBe("bot-dev");
  });

  test("an item fail without a report does not drop; a report and reason does", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const created = await req("POST", "/api/factory/floors", session.token, {
      name: "DropHttp",
      idea: "visible drop",
      isDevcon1: false,
    });
    const floorId = ((await created.json()) as { floor: { id: string } }).floor.id;
    const sha = seedCleanReview(floorId);
    const registered = await req("POST", `/api/factory/floors/${floorId}/items`, session.token, {
      stage: "build",
      items: [{ label: "API", weight: 40 }],
    });
    expect(registered.status).toBe(200);
    const itemId = ((await registered.json()) as { items: Array<{ id: string }> }).items[0]!.id;
    const verified = await req("POST", `/api/factory/floors/${floorId}/signoffs`, session.token, {
      stage: "build",
      itemId,
      role: "qa",
      verdict: "pass",
      commit: sha,
      evidence: report,
    });
    expect(verified.status).toBe(200);
    expect(getProgress(floorId).percentVerified).toBe(35);

    const bare = await req("POST", `/api/factory/floors/${floorId}/signoffs`, session.token, {
      stage: "build",
      itemId,
      role: "qa",
      verdict: "fail",
      commit: sha,
      reason: "regressed",
    });
    expect(bare.status).toBe(400);
    expect(getProgress(floorId).percentVerified).toBe(35);
    expect(getProgress(floorId).drops).toHaveLength(0);

    const dropped = await req("POST", `/api/factory/floors/${floorId}/signoffs`, session.token, {
      stage: "build",
      itemId,
      role: "qa",
      verdict: "fail",
      commit: sha,
      reason: "API regression",
      evidence: report,
    });
    expect(dropped.status).toBe(200);
    const prog = getProgress(floorId);
    expect(prog.percentVerified).toBe(0);
    expect(prog.drops[0]?.reason).toBe("API regression");
    const view = await req("GET", `/api/factory/floors/${floorId}/progress`, session.token);
    const body = (await view.json()) as { percentVerified: number; drops: Array<{ reason: string }> };
    expect(body.percentVerified).toBe(0);
    expect(body.drops[0]?.reason).toBe("API regression");
  });

  test("no PUT or DELETE, archive/restore keeps the manager, spend cap does not block a write", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const created = await req("POST", "/api/factory/floors", session.token, {
      name: "Round",
      idea: "archive",
      isDevcon1: false,
      spendCap: { value: 1, unit: "usd" },
    });
    const floorId = ((await created.json()) as { floor: { id: string } }).floor.id;
    const mgr = listFloorBots(floorId)[0]!.id;
    const beforeLedger = readEntries(floorId).length;

    for (const method of ["PUT", "DELETE"] as const) {
      const res = await req(method, `/api/factory/floors/${floorId}`, session.token, {});
      expect([404, 405]).toContain(res.status);
    }
    expect(getFloor(floorId)?.status).toBe("active");

    const view = await req("GET", `/api/factory/floors/${floorId}`, session.token);
    const detail = (await view.json()) as { blocked: boolean; spendCap: { value: number } | null; team: Array<{ id: string }> };
    expect(detail.blocked).toBe(false);
    expect(detail.spendCap?.value).toBe(1);
    expect(detail.team.some((b) => b.id === mgr)).toBe(true);

    const patch = await req("PATCH", `/api/factory/floors/${floorId}/settings`, session.token, {
      settings: { defaultModel: "composer" },
      spend: 999,
    });
    expect(patch.status).toBe(200);
    expect(getFloor(floorId)?.status).toBe("active");
    expect(getFloor(floorId)?.settings.defaultModel).toBe("composer");

    const archived = await req("POST", `/api/factory/floors/${floorId}/archive`, session.token, {});
    expect(archived.status).toBe(200);
    expect(getFloor(floorId)?.status).toBe("archived");
    expect(listFloorBots(floorId).some((b) => b.id === mgr)).toBe(true);
    const restored = await req("POST", `/api/factory/floors/${floorId}/restore`, session.token, {});
    expect(restored.status).toBe(200);
    expect(getFloor(floorId)?.status).toBe("active");
    expect(readEntries(floorId).length).toBeGreaterThan(beforeLedger);
  });

  test("secret-shaped text is scrubbed out of the response", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const logs: string[] = [];
    const orig = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      const res = await req("POST", "/api/factory/floors", session.token, {
        name: "ScrubFloor",
        idea: `notes ${SECRET} end`,
        isDevcon1: false,
      });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).not.toContain(SECRET);
      expect(text).toContain("[redacted]");
      expect(logs.join("\n")).not.toContain(SECRET);
    } finally {
      console.log = orig;
      console.error = origErr;
    }
  });
});
