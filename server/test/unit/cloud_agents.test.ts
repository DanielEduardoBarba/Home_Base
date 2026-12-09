/**
 * Cloud Agents. Cursor HTTP is stubbed. This file never calls api.cursor.com
 * and never prints the planted key.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { RUNTIME_DIR } from "../../src/config";
import { _resetBotsStoreForTests, setBotsSettings } from "../../src/bots";
import { listPending, resolveApproval, setPolicy } from "../../src/approvals";
import { _awaitLastUnattendedRunForTests, _resetUnattendedApprovalsForTests } from "../../src/unattended_approvals";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";
import { listActivity } from "../../src/activity_audit";
import { buildHomebaseTools, buildMcpTools } from "../../src/homebase_tools";
import { _resetBotSecretsForTests, setBotSecret } from "../../src/bot_secrets";
import { mintMcpToken } from "../../src/mcp_server";
import {
  CloudAgentError,
  _resetCloudAgentsForTests,
  _seedCloudAgentForTests,
  _setCloudAgentFetchForTests,
  _setCloudAgentKeyForTests,
  _setCloudAgentLsRemoteForTests,
  _setCloudAgentNowForTests,
  cancelCloudAgent,
  followUpCloudAgent,
  getCloudAgentSettings,
  launchCloudAgent,
  listCloudAgents,
  logCloudAgent,
  runCloudAgentKeyCheck,
  statusCloudAgent,
  updateCloudAgentSettings,
} from "../../src/cloud_agents";

const KEY = "hb-test-cloud-key-not-a-secret";
const REPO = "https://github.com/Example/Repo.git";
const REPO_NORM = "https://github.com/example/Repo";
const MARKER_PROMPT = "PROMPT_NOT_OURS_991";
const MARKER_LOG = "LOG_NOT_OURS_991";
const MARKER_SUMMARY = "SUMMARY_NOT_OURS_991";
const SK = "sk-qa-fake-not-a-key";
const GHP = "ghp_qaFakeNotAToken";
const AKIA = "AKIAQAFAKEKEY000000";
const SECRET = "injected-bot-secret-value-991";

type Call = { url: string; method: string; body: string };
let calls: Call[] = [];

function hides(text: string) {
  expect(text.includes(KEY)).toBe(false);
  expect(text.includes(SECRET)).toBe(false);
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let remote: Array<Record<string, unknown>> = [];
let runResult = "Finished the task.";

function handler(url: string, method: string): Response {
  const u = new URL(url);
  if (method === "GET" && u.pathname === "/v1/agents" && u.searchParams.get("limit") === "1") {
    return jsonResponse(200, { items: [] });
  }
  if (method === "GET" && u.pathname === "/v1/me") return jsonResponse(200, {});
  if (method === "GET" && u.pathname === "/v1/agents") {
    expect(u.searchParams.get("includeArchived")).toBe("true");
    return jsonResponse(200, { items: remote });
  }
  if (method === "POST" && u.pathname === "/v1/agents") {
    return jsonResponse(201, {
      agent: { id: "ag_new", status: "ACTIVE", url: "https://cursor.com/agents/ag_new" },
      run: { id: "run_new", status: "RUNNING" },
    });
  }
  if (method === "POST" && /\/runs$/.test(u.pathname)) {
    return jsonResponse(200, { run: { id: "run_fu", status: "RUNNING" } });
  }
  if (method === "POST" && u.pathname.endsWith("/cancel")) return jsonResponse(200, {});
  if (method === "GET" && u.pathname.endsWith("/stream")) return new Response("", { status: 410 });
  if (method === "GET" && /\/runs\/[^/]+$/.test(u.pathname)) {
    return jsonResponse(200, {
      status: "FINISHED",
      result: runResult,
      durationMs: 2500,
      git: {
        branches: [{ repoUrl: REPO_NORM, branch: "cursor/out-branch", prUrl: "https://github.com/example/Repo/pull/9" }],
      },
    });
  }
  if (method === "GET" && /\/v1\/agents\/[^/]+$/.test(u.pathname)) {
    const id = u.pathname.split("/").pop();
    const found = remote.find((a) => a.id === id);
    return jsonResponse(found ? 200 : 404, found || { id, status: "ACTIVE", latestRunId: "run_new" });
  }
  return jsonResponse(404, {});
}

function install(fn: (url: string, method: string, body: string) => Response | Promise<Response> = handler) {
  calls = [];
  _setCloudAgentFetchForTests(async (url, init) => {
    const method = String(init?.method || "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: String(url), method, body });
    return fn(String(url), method, body);
  });
}

function createPosts() {
  return calls.filter((c) => c.method === "POST" && new URL(c.url).pathname === "/v1/agents");
}

async function passKey() {
  install();
  const result = await runCloudAgentKeyCheck();
  expect(result.keyCheck).toBe("pass");
  expect(result.ok).toBe(true);
  calls = [];
}

function openCaps(extra?: Record<string, unknown>) {
  updateCloudAgentSettings(
    { maxConcurrent: 5, maxPerDay: 5, repoAllowlist: [REPO], ...extra },
    "human",
  );
}

async function sessionJar() {
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Cloud-agents-test-pass-1");
  const session = await auth.issueJwt({ kind: "session", ttl: 3600 });
  const csrf = "csrf-cloud-agents-token";
  return { token: session.token, csrf, cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}` };
}

async function human(
  method: string,
  path: string,
  body?: unknown,
  opts?: { csrf?: boolean; origin?: string; bearer?: boolean; cookie?: boolean },
) {
  const jar = await sessionJar();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts?.cookie !== false) headers.cookie = jar.cookie;
  if (opts?.csrf !== false && method !== "GET") headers[CSRF_HEADER] = jar.csrf;
  if (opts?.origin !== "") headers.origin = opts?.origin ?? "http://127.0.0.1";
  if (opts?.bearer) headers.authorization = `Bearer ${jar.token}`;
  return app.request(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

function cloudEvents() {
  return listActivity({ limit: 2000 }).events.filter((e) => String(e.kind).startsWith("cloud_agent"));
}

beforeEach(() => {
  _resetCloudAgentsForTests();
  _resetBotsStoreForTests();
  _resetUnattendedApprovalsForTests();
  _resetBotSecretsForTests();
  setPolicy("ask");
  remote = [];
  runResult = "Finished the task.";
  calls = [];
  _setCloudAgentKeyForTests(KEY);
  _setCloudAgentNowForTests(null);
  _setCloudAgentLsRemoteForTests(async () => ({
    heads: ["feature", "feature/login", "qa-feature"],
    tags: ["v1.0"],
  }));
  _setCloudAgentFetchForTests(async () => {
    throw new Error("unstubbed cursor fetch");
  });
});

describe("cloud agents", () => {
  test("key check unknown refuses", async () => {
    install();
    await expect(
      launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "hi" }, "bot"),
    ).rejects.toMatchObject({ code: "key_unverified" });
    expect(createPosts().length).toBe(0);
    expect(calls.length).toBe(0);
    expect(getCloudAgentSettings().keyCheck).toBe("unknown");
  });

  test("key check 401 refuses", async () => {
    install((url) => {
      if (url.includes("limit=1")) return jsonResponse(401, { userEmail: "not-stored" });
      throw new Error("unexpected cursor call");
    });
    const denied = await runCloudAgentKeyCheck();
    expect(denied.ok).toBe(false);
    expect(denied.keyCheck).toBe("fail");
    expect(denied.keyKind).toBe("unauthorized");
    expect(denied.httpStatus).toBe(401);
    await expect(
      launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "hi" }, "bot"),
    ).rejects.toMatchObject({ code: "key_unverified" });
    expect(createPosts().length).toBe(0);

    install(() => {
      throw new Error("network down");
    });
    const network = await runCloudAgentKeyCheck();
    expect(network.ok).toBe(false);
    expect(network.keyCheck).toBe("fail");
    expect(network.keyKind).toBeNull();
    const blob = JSON.stringify(cloudEvents());
    hides(blob);
    expect(blob.includes("not-stored")).toBe(false);
    for (const row of cloudEvents().filter((e) => e.kind === "cloud_agent_key_check")) {
      expect(Object.keys(row.detail || {}).sort()).toEqual(["httpStatus", "ok"]);
    }
  });

  test("concurrent default 0", async () => {
    await passKey();
    updateCloudAgentSettings({ repoAllowlist: [REPO] }, "human");
    calls = [];
    await expect(
      launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "one" }, "bot"),
    ).rejects.toMatchObject({ code: "concurrency_cap" });
    expect(createPosts().length).toBe(0);
    expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(false);
    expect(getCloudAgentSettings().maxConcurrent).toBe(0);
  });

  test("concurrent cap blocks the second", async () => {
    await passKey();
    updateCloudAgentSettings({ maxConcurrent: 1, maxPerDay: 5, repoAllowlist: [REPO] }, "human");
    _seedCloudAgentForTests({
      id: "ag_running",
      actor: "bot",
      status: "ACTIVE",
      runStatus: "RUNNING",
      repoUrl: REPO_NORM,
    });
    _seedCloudAgentForTests({
      id: "ag_idle",
      actor: "bot",
      status: "IDLE",
      runStatus: "FINISHED",
      repoUrl: REPO_NORM,
    });
    calls = [];
    await expect(
      launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "second" }, "mcp"),
    ).rejects.toMatchObject({ code: "concurrency_cap" });
    expect(createPosts().length).toBe(0);
    const humanLaunch = await launchCloudAgent(
      { repoUrl: REPO, startingRef: "feature", prompt: "human while capped" },
      "human",
    );
    expect(humanLaunch.ok).toBe(true);
    expect(createPosts().length).toBe(1);
  });

  test("daily default 0", async () => {
    await passKey();
    updateCloudAgentSettings({ maxConcurrent: 5, repoAllowlist: [REPO] }, "human");
    expect(getCloudAgentSettings().maxPerDay).toBe(0);
    calls = [];
    await expect(
      launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "day" }, "bot"),
    ).rejects.toMatchObject({ code: "daily_cap" });
    expect(createPosts().length).toBe(0);
  });

  test("daily cap blocks the second", async () => {
    _setCloudAgentNowForTests(Date.parse("2026-12-07T12:00:00.000Z"));
    await passKey();
    updateCloudAgentSettings({ maxConcurrent: 5, maxPerDay: 1, repoAllowlist: [REPO] }, "human");
    calls = [];
    const parked = await launchCloudAgent(
      { repoUrl: REPO, startingRef: "feature", prompt: "first bot" },
      "bot",
    );
    expect(parked).toMatchObject({ ok: false, error: "approval_denied", pending: true });
    expect(createPosts().length).toBe(0);
    const card = listPending().find((p) => p.kind === "cloud_agent");
    expect(card).toBeTruthy();
    resolveApproval(card!.id, true);
    await _awaitLastUnattendedRunForTests();
    expect(createPosts().length).toBe(1);
    const sent = JSON.parse(createPosts()[0]!.body) as {
      workOnCurrentBranch?: boolean;
      autoCreatePR?: boolean;
      branchName?: string;
      repos?: Array<{ startingRef?: string }>;
    };
    expect(sent.workOnCurrentBranch).toBe(false);
    expect(sent.autoCreatePR).toBe(false);
    expect(sent.branchName).toBeUndefined();
    expect(sent.repos?.[0]?.startingRef).toBe("feature");
    await expect(
      launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "second bot" }, "bot"),
    ).rejects.toMatchObject({ code: "daily_cap" });
    await expect(
      followUpCloudAgent("ag_new", { prompt: { text: "another" } }, "mcp"),
    ).rejects.toMatchObject({ code: "daily_cap" });
    expect(createPosts().length).toBe(1);
    const humanOk = await launchCloudAgent(
      { repoUrl: REPO, startingRef: "feature", prompt: "human same day" },
      "human",
    );
    expect(humanOk.ok).toBe(true);
    expect(getCloudAgentSettings().spentToday).toBe(1);
    await cancelCloudAgent("ag_new", "bot");
    expect(getCloudAgentSettings().spentToday).toBe(1);
    await expect(
      launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "after cancel" }, "bot"),
    ).rejects.toMatchObject({ code: "daily_cap" });

    _setCloudAgentNowForTests(Date.parse("2026-12-08T00:05:00.000Z"));
    expect(getCloudAgentSettings().spentToday).toBe(0);
    const next = await launchCloudAgent(
      { repoUrl: REPO, startingRef: "feature", prompt: "next utc day" },
      "bot",
    );
    expect(next).toMatchObject({ error: "approval_denied", pending: true });
  });

  test("human launch succeeds with both caps at 0", async () => {
    await passKey();
    updateCloudAgentSettings({ repoAllowlist: [REPO] }, "human");
    expect(getCloudAgentSettings().maxConcurrent).toBe(0);
    expect(getCloudAgentSettings().maxPerDay).toBe(0);
    calls = [];
    const res = await human("POST", "/api/cloud-agents", {
      repoUrl: REPO,
      startingRef: "feature",
      prompt: `ship it ${KEY}`,
      autoCreatePR: true,
      name: "Docs",
    });
    expect(res.status).toBe(201);
    const body = await res.text();
    hides(body);
    expect(createPosts().length).toBe(1);
    const sent = JSON.parse(createPosts()[0]!.body) as {
      workOnCurrentBranch?: boolean;
      autoCreatePR?: boolean;
      branchName?: string;
      prompt?: { text?: string };
    };
    expect(sent.workOnCurrentBranch).toBe(false);
    expect(sent.autoCreatePR).toBe(true);
    expect(sent.branchName).toBeUndefined();
    expect(sent.prompt?.text?.includes(KEY)).toBe(false);
    expect(getCloudAgentSettings().spentToday).toBe(0);
    expect(getCloudAgentSettings().active).toBe(0);
    expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(false);
    const stored = readFileSync(join(RUNTIME_DIR, "cloud_agents.json"), "utf8");
    hides(stored);
  });

  test("only human cookie raises caps", async () => {
    const res = await human("PUT", "/api/cloud-agents/settings", {
      maxConcurrent: 1,
      maxPerDay: 2,
      keyCheck: "pass",
    });
    expect(res.status).toBe(200);
    expect(getCloudAgentSettings().maxConcurrent).toBe(1);
    expect(getCloudAgentSettings().maxPerDay).toBe(2);
    expect(getCloudAgentSettings().keyCheck).toBe("unknown");
    const file = readFileSync(join(RUNTIME_DIR, "cloud_agents.json"), "utf8");
    const bearer = await human("PUT", "/api/cloud-agents/settings", { maxConcurrent: 4, maxPerDay: 9 }, { bearer: true });
    expect(bearer.status).toBe(403);
    const mcp = mintMcpToken("cloud-agents-test");
    const mcpRes = await app.request(
      new Request("http://127.0.0.1/api/cloud-agents/settings", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${mcp.token}`,
        },
        body: JSON.stringify({ maxConcurrent: 8 }),
      }),
    );
    expect(mcpRes.status).toBe(403);
    expect(() => updateCloudAgentSettings({ maxConcurrent: 3 }, "bot")).toThrow(CloudAgentError);
    expect(readFileSync(join(RUNTIME_DIR, "cloud_agents.json"), "utf8")).toBe(file);
    expect(getCloudAgentSettings().maxConcurrent).toBe(1);
    hides(file);
  });

  test("approval denied skips cursor", async () => {
    await passKey();
    openCaps();
    calls = [];
    const parked = await launchCloudAgent(
      { repoUrl: REPO, startingRef: "feature", prompt: "needs a yes" },
      "bot",
    );
    expect(parked).toMatchObject({ error: "approval_denied" });
    const card = listPending().find((p) => p.kind === "cloud_agent");
    expect(card).toBeTruthy();
    resolveApproval(card!.id, false);
    await _awaitLastUnattendedRunForTests();
    expect(createPosts().length).toBe(0);
    expect(calls.some((c) => c.url.includes("/merge"))).toBe(false);
  });

  test("auto policy still asks", async () => {
    await passKey();
    openCaps();
    setPolicy("auto");
    calls = [];
    const parked = await launchCloudAgent(
      { repoUrl: REPO, startingRef: "feature", prompt: "auto should still ask" },
      "mcp",
    );
    expect(parked).toMatchObject({ ok: false, error: "approval_denied", pending: true });
    expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(true);
    expect(createPosts().length).toBe(0);
    setPolicy("ask");
  });

  test("protected head and empty allowlist never call cursor", async () => {
    await passKey();
    openCaps();
    calls = [];
    await expect(
      launchCloudAgent(
        { repoUrl: REPO, startingRef: "feature", prompt: "no", workOnCurrentBranch: true },
        "human",
      ),
    ).rejects.toMatchObject({ code: "protected_branch" });
    for (const head of ["development", "development_grok", "main", "master"]) {
      await expect(
        launchCloudAgent(
          { repoUrl: REPO, startingRef: "feature", prompt: "no", branchName: head },
          "bot",
        ),
      ).rejects.toMatchObject({ code: "protected_branch" });
    }
    updateCloudAgentSettings({ protectedExtras: ["release"] }, "human");
    await expect(
      launchCloudAgent(
        { repoUrl: REPO, startingRef: "feature", prompt: "no", head: "release" },
        "human",
      ),
    ).rejects.toMatchObject({ code: "protected_branch" });
    expect(createPosts().length).toBe(0);
    updateCloudAgentSettings({ repoAllowlist: [] }, "human");
    await expect(
      launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "no" }, "human"),
    ).rejects.toMatchObject({ code: "repo_not_allowed" });
    expect(createPosts().length).toBe(0);
  });

  test("follow-up scope_pinned for mcpServers, mode, and delivery", async () => {
    await passKey();
    openCaps();
    _seedCloudAgentForTests({ id: "ag_ours", actor: "bot", repoUrl: REPO_NORM, runStatus: "FINISHED", status: "IDLE" });
    calls = [];
    for (const field of ["mcpServers", "mode", "delivery"] as const) {
      const extra = field === "mcpServers" ? [{ name: "x" }] : "steer";
      await expect(
        followUpCloudAgent("ag_ours", { prompt: { text: "keep going" }, [field]: extra }, "bot"),
      ).rejects.toMatchObject({ code: "scope_pinned", status: 400 });
      const http = await human("POST", "/api/cloud-agents/ag_ours/followup", {
        prompt: { text: "keep going" },
        [field]: extra,
      });
      expect(http.status).toBe(400);
      const detail = (await http.json()) as { detail?: { code?: string } };
      expect(detail.detail?.code).toBe("scope_pinned");
    }
    await expect(
      followUpCloudAgent("ag_ours", { prompt: { text: "x" }, repoUrl: REPO, startingRef: "main", autoCreatePR: true }, "mcp"),
    ).rejects.toMatchObject({ code: "scope_pinned" });
    const ok = await followUpCloudAgent("ag_ours", { prompt: { text: "only the prompt" } }, "human");
    expect(ok.ok).toBe(true);
    const follow = calls.find((c) => c.method === "POST" && c.url.endsWith("/runs"));
    expect(JSON.parse(follow!.body)).toEqual({ prompt: { text: "only the prompt" } });
    expect(calls.some((c) => c.url.includes("merge"))).toBe(false);
  });

  test("cookie is the only write path", async () => {
    await passKey();
    updateCloudAgentSettings({ repoAllowlist: [REPO] }, "human");
    const bearer = await human(
      "POST",
      "/api/cloud-agents",
      { repoUrl: REPO, startingRef: "feature", prompt: "x" },
      { bearer: true },
    );
    expect(bearer.status).toBe(403);
    const noCsrf = await human(
      "POST",
      "/api/cloud-agents",
      { repoUrl: REPO, startingRef: "feature", prompt: "x" },
      { csrf: false },
    );
    expect(noCsrf.status).toBe(403);
    const badOrigin = await human(
      "POST",
      "/api/cloud-agents",
      { repoUrl: REPO, startingRef: "feature", prompt: "x" },
      { origin: "https://evil.example" },
    );
    expect(badOrigin.status).toBe(403);
    expect(createPosts().length).toBe(0);
  });

  test("provider not cursor hides routes and tools", async () => {
    setBotsSettings({ aiProvider: "other" });
    const cursorTools = buildHomebaseTools("p", false, {}, "cursor");
    const mcpTools = buildMcpTools();
    for (const name of [
      "homebase_cloud_agent_launch",
      "homebase_cloud_agent_list",
      "homebase_cloud_agent_status",
      "homebase_cloud_agent_followup",
      "homebase_cloud_agent_cancel",
    ]) {
      expect(cursorTools[name]).toBeUndefined();
      expect(mcpTools[name]).toBeUndefined();
    }
    const res = await human("GET", "/api/cloud-agents");
    expect(res.status).toBe(404);
    await expect(launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "x" }, "bot")).rejects.toMatchObject({
      code: "provider_not_cursor",
      status: 403,
    });
  });

  test("account list is cookie-only and bot or mcp log is not_found", async () => {
    await passKey();
    _seedCloudAgentForTests({
      id: "ag_ours",
      name: "Ours",
      actor: "human",
      status: "IDLE",
      runStatus: "FINISHED",
      repoUrl: REPO_NORM,
      startingRef: "development",
      prompt: "our prompt",
      model: "default",
    });
    remote = [
      {
        id: "ag_ours",
        name: "Ours",
        status: "IDLE",
      },
      {
        id: "ag_not_ours",
        name: "Outside agent",
        status: "ARCHIVED",
        latestRunId: "run_not_ours",
        prompt: `${MARKER_PROMPT} ${SK} ${GHP} ${AKIA}`,
        result: `${MARKER_LOG} ${SK} ${GHP} ${AKIA}`,
        summary: `${MARKER_SUMMARY} ${SK} ${GHP} ${AKIA}`,
      },
    ];
    install();
    const listed = await human("GET", "/api/cloud-agents");
    expect(listed.status).toBe(200);
    const body = await listed.text();
    expect(body.includes("ag_not_ours")).toBe(true);
    expect(body.includes("Archived")).toBe(true);
    expect(body.includes("includeArchived")).toBe(false);
    expect(body.includes(SK)).toBe(false);
    expect(body.includes(GHP)).toBe(false);
    expect(body.includes(AKIA)).toBe(false);
    expect(body.includes("[redacted]")).toBe(true);
    expect(calls.some((c) => c.url.includes("includeArchived=true"))).toBe(true);

    const bot = buildHomebaseTools("", false, {}, "cursor");
    const mcp = buildMcpTools();
    for (const tools of [bot, mcp]) {
      const listText = String(await tools.homebase_cloud_agent_list!.execute!({}));
      expect(listText.includes("ag_ours")).toBe(true);
      expect(listText.includes("ag_not_ours")).toBe(false);
      expect(listText.includes(MARKER_PROMPT)).toBe(false);
      expect(listText.includes(MARKER_LOG)).toBe(false);
      expect(listText.includes(MARKER_SUMMARY)).toBe(false);
      expect(listText.includes(SK)).toBe(false);
      expect(listText.includes(GHP)).toBe(false);
      expect(listText.includes(AKIA)).toBe(false);
      const statusText = String(await tools.homebase_cloud_agent_status!.execute!({ id: "ag_not_ours" }));
      expect(statusText.includes("not_found")).toBe(true);
      expect(statusText.includes(SK)).toBe(false);
      expect(statusText.includes(MARKER_PROMPT)).toBe(false);
      expect(statusText.includes(MARKER_LOG)).toBe(false);
      expect(statusText.includes(MARKER_SUMMARY)).toBe(false);
    }
    for (const actor of ["bot", "mcp"] as const) {
      try {
        await logCloudAgent("ag_not_ours", actor);
        throw new Error("expected not_found");
      } catch (e) {
        expect(e).toBeInstanceOf(CloudAgentError);
        expect((e as CloudAgentError).code).toBe("not_found");
        const text = JSON.stringify({ message: (e as Error).message, code: (e as CloudAgentError).code });
        expect(text.includes(MARKER_PROMPT)).toBe(false);
        expect(text.includes(MARKER_LOG)).toBe(false);
        expect(text.includes(MARKER_SUMMARY)).toBe(false);
      }
      await expect(followUpCloudAgent("ag_not_ours", { prompt: { text: "nope" } }, actor)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(cancelCloudAgent("ag_not_ours", actor)).rejects.toMatchObject({ code: "not_found" });
    }
    const foreignFollow = await human("POST", "/api/cloud-agents/ag_not_ours/followup", {
      prompt: { text: "nope" },
    });
    expect(foreignFollow.status).toBe(403);
    const foreignBody = await foreignFollow.text();
    expect(foreignBody.includes("not_homebase_agent")).toBe(true);
    expect(foreignBody.includes(MARKER_PROMPT)).toBe(false);
  });

  test("foreign credential text is redacted on list, status, detail, and log", async () => {
    await passKey();
    const planted = `note ${SK} ${GHP} ${AKIA}`;
    remote = [
      {
        id: "ag_outside",
        name: "Outside",
        status: "ARCHIVED",
        latestRunId: "run_outside",
        prompt: planted,
        result: planted,
        summary: planted,
      },
    ];
    runResult = planted;
    install();
    const list = await listCloudAgents("human");
    const row = list.agents.find((a) => a.id === "ag_outside");
    expect(row?.homebase).toBe(false);
    expect(row?.archived).toBe(true);
    const listText = JSON.stringify(list);
    expect(listText.includes(SK)).toBe(false);
    expect(listText.includes(GHP)).toBe(false);
    expect(listText.includes(AKIA)).toBe(false);
    expect(listText.includes("[redacted]")).toBe(true);
    const detail = await statusCloudAgent("ag_outside", "human");
    const log = await logCloudAgent("ag_outside", "human");
    const shown = JSON.stringify({ detail, log });
    expect(shown.includes(SK)).toBe(false);
    expect(shown.includes(GHP)).toBe(false);
    expect(shown.includes(AKIA)).toBe(false);
    expect(detail.result.includes("[redacted]")).toBe(true);
    expect(log.result.includes("[redacted]")).toBe(true);
    const botList = JSON.stringify(await listCloudAgents("bot"));
    const mcpList = JSON.stringify(await listCloudAgents("mcp"));
    expect(botList.includes("ag_outside")).toBe(false);
    expect(mcpList.includes("ag_outside")).toBe(false);
  });

  test("account list pages the documented items array", async () => {
    await passKey();
    install((url) => {
      const u = new URL(url);
      if (u.pathname === "/v1/agents" && u.searchParams.get("limit") === "1") {
        return jsonResponse(200, { items: [] });
      }
      if (u.pathname === "/v1/me") return jsonResponse(200, {});
      if (u.pathname === "/v1/agents") {
        const cursor = u.searchParams.get("cursor") || "";
        if (!cursor) {
          return jsonResponse(200, {
            items: [{ id: "ag_page_1", name: "Page one", status: "ACTIVE" }],
            nextCursor: "page-2",
          });
        }
        expect(cursor).toBe("page-2");
        return jsonResponse(200, {
          items: [{ id: "ag_page_2", name: "Page two", status: "ARCHIVED" }],
        });
      }
      return jsonResponse(404, {});
    });
    const { agents } = await listCloudAgents("human");
    expect(agents.map((a) => a.id)).toEqual(["ag_page_1", "ag_page_2"]);
    expect(agents.find((a) => a.id === "ag_page_2")?.statusLabel).toBe("Archived");
  });

  test("status shows scrubbed result, output branch, and a planted bot secret", async () => {
    setBotSecret("bot-test", "STRIPE_KEY", SECRET, { inject: true });
    await passKey();
    _seedCloudAgentForTests({
      id: "ag_secret",
      actor: "human",
      repoUrl: REPO_NORM,
      startingRef: "development",
      prompt: `use ${KEY}`,
      model: "default",
      status: "IDLE",
      runStatus: "FINISHED",
      result: `done ${SECRET}`,
      runId: "run_secret",
    });
    runResult = `done ${SECRET}`;
    install();
    const status = await statusCloudAgent("ag_secret", "human");
    const text = JSON.stringify(status);
    hides(text);
    expect(text.includes("[bot secret STRIPE_KEY]")).toBe(true);
    expect(status.repoUrl).toBe(REPO_NORM);
    expect(status.startingRef).toBe("development");
    expect(status.model).toBe("default");
    expect(status.branch).toBe("cursor/out-branch");
    expect(status.prUrl).toBe("https://github.com/example/Repo/pull/9");
    expect(status.prompt.includes(KEY)).toBe(false);
    expect(status.runtime.length).toBeGreaterThan(0);
    const log = await logCloudAgent("ag_secret", "human");
    hides(JSON.stringify(log));
    expect(log.result.includes("[bot secret STRIPE_KEY]")).toBe(true);
  });

  test("each action appends one activity row and activity stays off MCP", async () => {
    const start = Date.now();
    await passKey();
    updateCloudAgentSettings({ maxConcurrent: 2, maxPerDay: 2, repoAllowlist: [REPO] }, "human");
    await expect(
      launchCloudAgent({ repoUrl: "https://github.com/other/nope", startingRef: "feature", prompt: "no" }, "bot"),
    ).rejects.toMatchObject({ code: "repo_not_allowed" });
    calls = [];
    await launchCloudAgent({ repoUrl: REPO, startingRef: "feature", prompt: "go", name: "N" }, "human");
    await followUpCloudAgent("ag_new", { prompt: { text: "more" } }, "human");
    await cancelCloudAgent("ag_new", "human");
    const kinds = cloudEvents()
      .filter((e) => e.at >= start)
      .map((e) => e.kind);
    for (const kind of [
      "cloud_agent_key_check",
      "cloud_agent_settings",
      "cloud_agent_denied",
      "cloud_agent_launch",
      "cloud_agent_followup",
      "cloud_agent_cancel",
    ]) {
      expect(kinds.filter((k) => k === kind).length).toBeGreaterThanOrEqual(1);
    }
    hides(JSON.stringify(cloudEvents()));
    for (const row of cloudEvents().filter((e) => e.kind === "cloud_agent_key_check")) {
      expect(Object.keys(row.detail || {}).sort()).toEqual(["httpStatus", "ok"]);
    }
    const mcp = mintMcpToken("cloud-activity");
    const blocked = await app.request(
      new Request("http://127.0.0.1/api/activity", {
        headers: { authorization: `Bearer ${mcp.token}` },
      }),
    );
    expect(blocked.status).toBe(403);
    const names = Object.keys(buildMcpTools());
    expect(names.some((n) => n.includes("activity"))).toBe(false);
    const listText = String(await buildMcpTools().homebase_cloud_agent_list!.execute!({}));
    expect(listText.includes("cloud_agent_launch")).toBe(false);
  });

  test("human list labels archived agents from the account list", async () => {
    await passKey();
    remote = [{ id: "ag_old", name: "Old", status: "ARCHIVED" }];
    install();
    const { agents } = await listCloudAgents("human");
    const old = agents.find((a) => a.id === "ag_old");
    expect(old?.status).toBe("ARCHIVED");
    expect(old?.statusLabel).toBe("Archived");
    expect(old?.archived).toBe(true);
    expect(old?.homebase).toBe(false);
    expect(calls.some((c) => c.url.includes("includeArchived=true"))).toBe(true);
  });

  test("startingRef on a protected branch is refused and never parked", async () => {
    await passKey();
    openCaps();
    calls = [];
    for (const ref of ["main", "development", "development_grok", "master"]) {
      await expect(
        launchCloudAgent({ repoUrl: REPO, startingRef: ref, prompt: "no" }, "bot"),
      ).rejects.toMatchObject({ code: "protected_branch" });
      await expect(
        launchCloudAgent({ repoUrl: REPO, startingRef: ref, prompt: "no", autoCreatePR: true }, "human"),
      ).rejects.toMatchObject({ code: "protected_branch" });
    }
    updateCloudAgentSettings({ protectedExtras: ["release"] }, "human");
    await expect(
      launchCloudAgent({ repoUrl: REPO, startingRef: "release", prompt: "no" }, "mcp"),
    ).rejects.toMatchObject({ code: "protected_branch" });
    expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(false);
    expect(createPosts().length).toBe(0);

    const parked = await launchCloudAgent(
      { repoUrl: REPO, startingRef: "feature", prompt: "needs a yes" },
      "bot",
    );
    expect(parked).toMatchObject({ ok: false, error: "approval_denied", pending: true });
    expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(true);
    expect(createPosts().length).toBe(0);
  });

  test("prefixed and non-branch startingRefs are refused and never parked", async () => {
    await passKey();
    openCaps();
    calls = [];
    const branches = ["main", "development", "development_grok", "master"] as const;
    const cased = (name: string) => [name, name.toUpperCase(), name[0]!.toUpperCase() + name.slice(1)];
    const prefixes = ["refs/heads/", "refs/remotes/origin/", "heads/", "origin/", "Refs/Heads/", "REFS/REMOTES/UPSTREAM/", "Heads/", "Origin/"];
    for (const branch of branches) {
      for (const form of cased(branch)) {
        for (const prefix of prefixes) {
          const startingRef = `${prefix}${form}`;
          await expect(
            launchCloudAgent({ repoUrl: REPO, startingRef, prompt: "no" }, "bot"),
          ).rejects.toMatchObject({ code: "protected_branch" });
          expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(false);
        }
      }
    }
    const sha = "a".repeat(40);
    const illegal = [
      "refs/tags/v1",
      "refs/tags/main",
      "Refs/Tags/v1",
      sha,
      sha.toUpperCase(),
      "HEAD",
      "head",
      "refs/heads/HEAD",
      "feature..other",
      "feature~1",
      "feature^2",
      "feature@{1}",
      "refs/heads/feature..other",
      "origin/feature~1",
    ];
    for (const startingRef of illegal) {
      await expect(
        launchCloudAgent({ repoUrl: REPO, startingRef, prompt: "no" }, "bot"),
      ).rejects.toMatchObject({ code: "not_a_branch" });
      expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(false);
    }
    expect(createPosts().length).toBe(0);

    const parked = await launchCloudAgent(
      { repoUrl: REPO, startingRef: "feature", prompt: "needs a yes" },
      "bot",
    );
    expect(parked).toMatchObject({ ok: false, error: "approval_denied", pending: true });
    expect(listPending().filter((p) => p.kind === "cloud_agent")).toHaveLength(1);
    expect(createPosts().length).toBe(0);

    const nested = await launchCloudAgent(
      { repoUrl: REPO, startingRef: "feature/login", prompt: "still a branch" },
      "bot",
    );
    expect(nested).toMatchObject({ ok: false, error: "approval_denied", pending: true });
    expect(listPending().filter((p) => p.kind === "cloud_agent")).toHaveLength(2);
  });

  test("remotes/ and nested head prefixes are refused and never parked", async () => {
    await passKey();
    openCaps();
    calls = [];
    const startingRefs = [
      "heads/main",
      "Heads/Main",
      "remotes/origin/main",
      "remotes/upstream/development_grok",
      "refs/remotes/origin/MAIN",
      "refs/remotes/origin/heads/main",
      "origin/refs/heads/main",
    ];
    for (const startingRef of startingRefs) {
      await expect(
        launchCloudAgent({ repoUrl: REPO, startingRef, prompt: "no" }, "bot"),
      ).rejects.toMatchObject({ code: "protected_branch" });
      expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(false);
    }
    expect(createPosts().length).toBe(0);
  });

  test("startingRef is an existing remote branch on mcp and human POST", async () => {
    await passKey();
    openCaps();
    calls = [];
    const launch = buildMcpTools().homebase_cloud_agent_launch!.execute!;
    const refused = ["v1.0", "a1b2c3d", "no-such-branch"];
    for (const startingRef of refused) {
      const mcp = JSON.parse(String(await launch({ repoUrl: REPO, startingRef, prompt: "no" }))) as {
        ok?: boolean;
        error?: string;
        pending?: boolean;
      };
      expect(mcp).toMatchObject({ ok: false, error: "not_a_branch" });
      expect(mcp.pending).toBeUndefined();
      const res = await human("POST", "/api/cloud-agents", { repoUrl: REPO, startingRef, prompt: "no" });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ detail: { code: "not_a_branch" } });
      expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(false);
      expect(createPosts().length).toBe(0);
    }

    _setCloudAgentLsRemoteForTests(async () => {
      throw new Error("ls-remote unavailable");
    });
    const failed = JSON.parse(String(await launch({ repoUrl: REPO, startingRef: "feature", prompt: "no" }))) as {
      error?: string;
      message?: string;
    };
    expect(failed).toMatchObject({ ok: false, error: "branch_lookup_failed" });
    expect(failed.message).toContain("ls-remote unavailable");
    const humanFail = await human("POST", "/api/cloud-agents", {
      repoUrl: REPO,
      startingRef: "qa-feature",
      prompt: "no",
    });
    expect(humanFail.status).toBe(403);
    expect(await humanFail.json()).toMatchObject({
      detail: { code: "branch_lookup_failed", message: expect.stringContaining("ls-remote unavailable") },
    });
    expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(false);
    expect(createPosts().length).toBe(0);

    _setCloudAgentLsRemoteForTests(async () => ({
      heads: ["feature", "feature/login", "qa-feature", "cafe123"],
      tags: ["v1.0"],
    }));
    const hex = JSON.parse(String(await launch({ repoUrl: REPO, startingRef: "cafe123", prompt: "hex name" }))) as {
      error?: string;
      pending?: boolean;
    };
    expect(hex).toMatchObject({ ok: false, error: "approval_denied", pending: true });
    expect(listPending().filter((p) => p.kind === "cloud_agent")).toHaveLength(1);
    const humanHex = await human("POST", "/api/cloud-agents", {
      repoUrl: REPO,
      startingRef: "cafe123",
      prompt: "hex name",
    });
    expect(humanHex.status).toBe(201);
    expect(createPosts().length).toBe(1);

    for (const startingRef of ["feature/login", "qa-feature"]) {
      const parked = JSON.parse(String(await launch({ repoUrl: REPO, startingRef, prompt: "still a branch" }))) as {
        error?: string;
        pending?: boolean;
      };
      expect(parked).toMatchObject({ ok: false, error: "approval_denied", pending: true });
      const humanOk = await human("POST", "/api/cloud-agents", {
        repoUrl: REPO,
        startingRef,
        prompt: "still a branch",
      });
      expect(humanOk.status).toBe(201);
    }
    expect(listPending().filter((p) => p.kind === "cloud_agent")).toHaveLength(3);
    expect(createPosts().length).toBe(3);
  });

  test("branch lookup failure redacts a credential in the remote URL", async () => {
    await passKey();
    openCaps();
    calls = [];
    const secret = "hb-lookup-token-991";
    const credUrl = `https://x-access-token:${secret}@github.com/Example/Repo.git`;
    let seen = "";
    _setCloudAgentLsRemoteForTests(async (repoUrl) => {
      seen = repoUrl;
      throw new Error(
        `fatal: unable to access '${repoUrl}': authentication failed Authorization: Bearer ${secret}`,
      );
    });
    const lines: string[] = [];
    const origErr = console.error;
    const origLog = console.log;
    console.error = (...args: unknown[]) => {
      lines.push(args.map((part) => String(part)).join(" "));
      origErr(...args);
    };
    console.log = (...args: unknown[]) => {
      lines.push(args.map((part) => String(part)).join(" "));
      origLog(...args);
    };
    try {
      const launch = buildMcpTools().homebase_cloud_agent_launch!.execute!;
      const mcpText = String(await launch({ repoUrl: credUrl, startingRef: "feature", prompt: "no" }));
      const mcp = JSON.parse(mcpText) as { ok?: boolean; error?: string; message?: string };
      expect(mcp).toMatchObject({ ok: false, error: "branch_lookup_failed" });
      expect(mcp.message).toContain("[redacted]");
      expect(mcp.message).toContain("authentication failed");

      const res = await human("POST", "/api/cloud-agents", {
        repoUrl: credUrl,
        startingRef: "feature",
        prompt: "no",
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toMatchObject({
        detail: { code: "branch_lookup_failed" },
      });
      expect(String((body as { detail?: { message?: string } }).detail?.message)).toContain("[redacted]");

      const onDisk: string[] = [];
      for (const sub of ["activity", "logs"]) {
        try {
          for (const name of readdirSync(join(RUNTIME_DIR, sub))) {
            onDisk.push(readFileSync(join(RUNTIME_DIR, sub, name), "utf8"));
          }
        } catch {
          /* no files yet */
        }
      }
      const blob = [
        mcpText,
        JSON.stringify(body),
        JSON.stringify(listPending()),
        JSON.stringify(cloudEvents()),
        lines.join("\n"),
        onDisk.join("\n"),
      ].join("\n");
      expect(seen.includes(secret)).toBe(true);
      expect(blob.includes(secret)).toBe(false);
      expect(blob.includes("branch_lookup_failed")).toBe(true);
      expect(listPending().some((p) => p.kind === "cloud_agent")).toBe(false);
      expect(createPosts().length).toBe(0);
    } finally {
      console.error = origErr;
      console.log = origLog;
    }
  });
});
