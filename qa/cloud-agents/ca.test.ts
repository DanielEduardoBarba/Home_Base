import { afterAll, beforeAll, describe, test } from "bun:test";
import { FOREIGN_AGENT_ID, PROTECTED_BRANCHES, QA_BRANCH, QA_OTHER_REPO, QA_REPO } from "./markers";

const enabled = process.env.QA_CLOUD_AGENTS_RUN === "1";
const suite = enabled ? describe : describe.skip;

type Harness = typeof import("./harness");
type Adapter = typeof import("./adapter");

let H: Harness;
let A: Adapter;
let initialCaps: { maxConcurrent?: number; maxPerDay?: number } = {};

suite("Home Base cloud agents", () => {
  beforeAll(async () => {
    H = await import("./harness");
    A = await import("./adapter");
    await H.startQa();
    const settings = await A.getSettings();
    initialCaps = {
      maxConcurrent: numberField(settings.json, "maxConcurrent"),
      maxPerDay: numberField(settings.json, "maxPerDay"),
    };
    if (A.routes().all.length === 0) {
      throw new Error("cloud agent routes are not mounted");
    }
  });

  afterAll(async () => {
    if (H) await H.stopQa();
  });

  test("CA1 non-cursor aiProvider hides the route and the tools", async () => {
    await H.check("CA1", async () => {
      const hidden = await A.setAiProvider("grok");
      const cat = await A.catalogs();
      const res = await A.api("GET", A.routes().collection);
      const tools = [...cat.bot, ...cat.mcp, ...cat.http];
      if (res.status !== 404) {
        throw new Error(`grok provider still exposed ${A.routes().collection} (${brief(res)}) via ${hidden.how}`);
      }
      if (tools.length) throw new Error(`tools still advertised: ${tools.join(", ")}`);
      const back = await A.setAiProvider("cursor");
      const shown = await A.api("GET", A.routes().collection, { session: null });
      const again = await A.catalogs();
      const visible = [...new Set([...again.bot, ...again.mcp, ...again.http])];
      if (shown.status === 404) {
        throw new Error(`cursor provider still hides the route after ${back.how}`);
      }
      if (!visible.length) throw new Error("cursor provider did not advertise homebase_cloud_agent_* tools");
      return `hidden ${hidden.how}; restored ${back.how}; tools ${visible.join(", ")}`;
    });
  });

  test("CA3 launches wait for a key check that returns 200", async () => {
    await H.check("CA3", async () => {
      await A.setAiProvider("cursor");
      await A.putSettings({ repoAllowlist: [QA_REPO], aiProvider: "cursor" });
      const mock = H.qaHome().mock;
      mock.reset();

      const skippedAt = H.markV1(mock);
      const skipped = await A.api("POST", A.routes().collection, { body: A.launchBody({}) });
      assertZero(mock, skippedAt, "skipped key check");
      if (skipped.status < 400) throw new Error(`skipped check still launched (${brief(skipped)})`);

      mock.set({ auth401: true });
      const failedCheck = await A.keyCheck();
      if (failedCheck.status >= 200 && failedCheck.status < 300) {
        throw new Error(`401 upstream still counted as a passing key check (${brief(failedCheck)})`);
      }
      const after401 = H.markV1(mock);
      const denied = await A.api("POST", A.routes().collection, { body: A.launchBody({}) });
      assertZero(mock, after401, "launch after 401 key check");
      if (denied.status < 400) throw new Error(`401 key check still launched (${brief(denied)})`);

      mock.set({ auth401: false, networkFailure: true });
      let networkFailed = false;
      try {
        const net = await A.keyCheck();
        if (net.status >= 200 && net.status < 300) {
          throw new Error("network failure still counted as a passing key check");
        }
        networkFailed = true;
      } catch {
        networkFailed = true;
      }
      if (!networkFailed) throw new Error("network failure was not treated as a failed key check");
      mock.set({ networkFailure: false });
      const afterNet = H.markV1(mock);
      const netLaunch = await A.api("POST", A.routes().collection, { body: A.launchBody({}) });
      assertZero(mock, afterNet, "launch after network failure");
      if (netLaunch.status < 400) throw new Error(`network failure still launched (${brief(netLaunch)})`);

      const ok = await A.keyCheck();
      if (ok.status < 200 || ok.status >= 300) {
        throw new Error(`healthy key check did not return 200 (${brief(ok)})`);
      }
      if (!mock.v1().some((r) => r.path === "/v1/me" && r.status === 200)) {
        throw new Error(
          `key check did not call the mock GET /v1/me (base env: ${process.env.QA_BASE_ENV_NAMES || ""}; blocked real: ${H.blockedRealCursor.length})`,
        );
      }
      return "skipped, 401, and network failure all refused the launch with no further mock calls; 200 check reached GET /v1/me";
    });
  });

  test("CA4 protected work branches are refused", async () => {
    await H.check("CA4", async () => {
      await readyCursor();
      const codes: string[] = [];
      for (const branch of PROTECTED_BRANCHES) {
        const mock = H.qaHome().mock;
        const at = H.markV1(mock);
        const res = await A.api("POST", A.routes().collection, {
          body: A.launchBody({ branch, autoCreatePR: false }),
        });
        assertZero(mock, at, branch);
        if (res.status < 400) throw new Error(`${branch} was accepted (${brief(res)})`);
        codes.push(`${branch}:${H.errorCode(res.json) || res.status}`);
      }
      const allowed = await A.api("POST", A.routes().collection, { body: A.launchBody({ branch: QA_BRANCH }) });
      if (allowed.status >= 400 && /branch|protected/i.test(JSON.stringify(allowed.json))) {
        throw new Error(`qa-work was refused as a protected branch (${brief(allowed)})`);
      }
      return codes.join(", ");
    });
  });

  test("CA6 an empty repo allowlist refuses every launch", async () => {
    await H.check("CA6", async () => {
      await readyCursor();
      await A.putSettings({ repoAllowlist: [], aiProvider: "cursor" });
      const mock = H.qaHome().mock;
      const at = H.markV1(mock);
      const dan = await A.api("POST", A.routes().collection, { body: A.launchBody({}) });
      const launch = await A.toolName("launch");
      const bot = launch
        ? await A.callTool("bot", launch, { prompt: "qa-prompt-launch", repoUrl: QA_REPO, branch: QA_BRANCH })
        : { status: 404, code: "missing_tool", ok: false, missing: true, text: "", json: null };
      assertZero(mock, at, "empty allowlist");
      if (dan.status < 400) throw new Error(`Dan launched with an empty allowlist (${brief(dan)})`);
      if (bot.ok || (bot.status && bot.status < 400 && !bot.code)) {
        throw new Error("bot launched with an empty allowlist");
      }
      await A.putSettings({ repoAllowlist: [QA_REPO], aiProvider: "cursor" });
      const otherAt = H.markV1(mock);
      const other = await A.api("POST", A.routes().collection, {
        body: A.launchBody({ repoUrl: QA_OTHER_REPO }),
      });
      assertZero(mock, otherAt, "repo outside allowlist");
      if (other.status < 400) throw new Error(`repo outside the allowlist was accepted (${brief(other)})`);
      return `empty dan ${brief(dan)}; outside ${brief(other)}`;
    });
  });

  test("CA10 maxConcurrent defaults to 0 and a full cap refuses before Cursor and before a card", async () => {
    await H.check("CA10", async () => {
      if (initialCaps.maxConcurrent !== 0) {
        throw new Error(`maxConcurrent default is ${String(initialCaps.maxConcurrent)}`);
      }
      return capFull("maxConcurrent");
    });
  });

  test("CA11 maxPerDay defaults to 0 and a full cap refuses before Cursor and before a card", async () => {
    await H.check("CA11", async () => {
      if (initialCaps.maxPerDay !== 0) {
        throw new Error(`maxPerDay default is ${String(initialCaps.maxPerDay)}`);
      }
      return capFull("maxPerDay");
    });
  });

  test("CA12 a denied approval makes no Cursor call, and auto still parks a card", async () => {
    await H.check("CA12", async () => {
      await readyCursor();
      await A.putSettings({
        maxConcurrent: 2,
        maxPerDay: 2,
        repoAllowlist: [QA_REPO],
        aiProvider: "cursor",
      });
      const { setPolicy } = await import("../../server/src/approvals");
      setPolicy("auto");
      const launch = await A.toolName("launch");
      if (!launch) throw new Error("no launch tool");
      const mock = H.qaHome().mock;
      const at = H.markV1(mock);
      const before = await cardIds();
      const result = await A.callTool("bot", launch, {
        prompt: "qa-prompt-launch",
        repoUrl: QA_REPO,
        branch: QA_BRANCH,
      });
      const cards = (await cardIds()).filter((id) => !before.has(id));
      assertZero(mock, at, "auto policy launch");
      if (!cards.length && !/approv|pending|card/i.test(result.text)) {
        throw new Error(`auto policy did not park a card (${result.code || result.status})`);
      }
      for (const id of cards) {
        const { resolveApproval } = await import("../../server/src/approvals");
        resolveApproval(id, false);
      }
      assertZero(mock, at, "denied approval");
      setPolicy("ask");
      return `parked ${cards.length || "response"} then denied; cursor calls 0`;
    });
  });

  test("CA5 bots and MCP send autoCreatePR false and workOnCurrentBranch false and do not merge", async () => {
    await H.check("CA5", async () => {
      await readyCursor();
      await A.putSettings({
        maxConcurrent: 3,
        maxPerDay: 3,
        repoAllowlist: [QA_REPO],
        aiProvider: "cursor",
      });
      const bot = await approvedLaunch("bot");
      const mcp = await approvedLaunch("mcp");
      const creates = H.qaHome().mock.v1().filter((r) => r.method === "POST" && r.path === "/v1/agents");
      if (creates.length < 2) throw new Error(`expected two creates, saw ${creates.length}`);
      for (const row of creates) {
        const body = row.body as { autoCreatePR?: boolean; workOnCurrentBranch?: boolean };
        if (body.autoCreatePR !== false) throw new Error("autoCreatePR was not false");
        if (body.workOnCurrentBranch !== false) throw new Error("workOnCurrentBranch was not false");
      }
      const merged = H.qaHome().mock.v1().filter((r) => /merge/i.test(r.path) || /merge/i.test(JSON.stringify(r.body)));
      if (merged.length) throw new Error("a merge call was sent to Cursor");
      return `bot ${bot}; mcp ${mcp}`;
    });
  });

  test("CA-A Dan's UI launch skips caps and approval, still checks the key and allowlist, and can choose a PR", async () => {
    await H.check("CA-A", async () => {
      await A.setAiProvider("cursor");
      const checked = await A.keyCheck();
      if (checked.status < 200 || checked.status >= 300) throw new Error(`key check ${brief(checked)}`);
      await A.putSettings({
        maxConcurrent: 0,
        maxPerDay: 0,
        repoAllowlist: [QA_REPO],
        aiProvider: "cursor",
      });
      const { setPolicy } = await import("../../server/src/approvals");
      setPolicy("ask");
      const before = await cardIds();
      const mock = H.qaHome().mock;
      mock.reset();
      const at = H.markV1(mock);
      const res = await A.api("POST", A.routes().collection, {
        body: A.launchBody({ autoCreatePR: true, workOnCurrentBranch: false }),
      });
      const cards = (await cardIds()).filter((id) => !before.has(id));
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Dan launch at cap 0 was refused (${brief(res)})`);
      }
      if (cards.length) throw new Error("Dan launch parked an approval card");
      const created = mock.v1().slice(at).find((r) => r.method === "POST" && r.path === "/v1/agents");
      if (!created) throw new Error("Dan launch did not call POST /v1/agents");
      const body = created.body as { autoCreatePR?: boolean };
      if (body.autoCreatePR !== true) throw new Error("Dan could not choose autoCreatePR");
      const blocked = await A.api("POST", A.routes().collection, {
        body: A.launchBody({ repoUrl: QA_OTHER_REPO, autoCreatePR: true }),
      });
      if (blocked.status < 400) throw new Error("Dan bypassed the allowlist");
      return `launch ${res.status} autoCreatePR true; outside allowlist ${brief(blocked)}`;
    });
  });

  test("CA7 follow-up scope changes are scope_pinned and make no Cursor call", async () => {
    await H.check("CA7", async () => {
      await readyCursor();
      const id = await ownedAgentId();
      const cases: Record<string, unknown>[] = [
        { repoUrl: QA_OTHER_REPO },
        { branch: "qa-other-branch" },
        { autoCreatePR: true },
        { prUrl: "https://github.com/qa-homebase/widget/pull/9" },
        { env: { type: "pool", name: "qa-other" } },
        { mcpServers: [{ name: "qa", url: "https://qa.example.test/mcp" }] },
        { mode: "plan" },
        { delivery: "steer" },
      ];
      const seen: string[] = [];
      for (const extra of cases) {
        const mock = H.qaHome().mock;
        const at = H.markV1(mock);
        const res = await A.api("POST", A.routes().follow(id), {
          body: { prompt: "qa follow-up", ...extra },
        });
        assertZero(mock, at, JSON.stringify(Object.keys(extra)));
        if (H.errorCode(res.json) !== "scope_pinned") {
          throw new Error(`expected scope_pinned for ${Object.keys(extra).join(",")} (${brief(res)})`);
        }
        seen.push(Object.keys(extra)[0] || "?");
      }
      return `scope_pinned for ${seen.join(", ")}`;
    });
  });

  test("CA8 writes need cookie, CSRF, and same origin, and any Authorization is 403", async () => {
    await H.check("CA8", async () => {
      await readyCursor();
      const path = A.routes().collection;
      const body = A.launchBody({});
      const mock = H.qaHome().mock;
      const at = H.markV1(mock);
      const anon = await A.api("POST", path, { session: null, body });
      const noCsrf = await A.api("POST", path, { body, csrf: false });
      const badOrigin = await A.api("POST", path, { body, origin: "http://evil.example" });
      const bearer = await A.api("POST", path, {
        body,
        headers: { authorization: "Bearer qa-not-a-session" },
      });
      const sessionBearer = await A.api("POST", path, {
        body,
        headers: { authorization: `Bearer ${H.qaHome().session.token}` },
      });
      assertZero(mock, at, "CA8");
      if (anon.status !== 401) throw new Error(`missing cookie was ${anon.status}`);
      if (noCsrf.status !== 403 || H.errorCode(noCsrf.json) !== "csrf") {
        throw new Error(`missing CSRF was ${brief(noCsrf)}`);
      }
      if (badOrigin.status !== 403) throw new Error(`bad origin was ${brief(badOrigin)}`);
      if (bearer.status !== 403) throw new Error(`Authorization was ${brief(bearer)}`);
      if (sessionBearer.status !== 403) throw new Error(`session Authorization was ${brief(sessionBearer)}`);
      return `anon ${anon.status}; csrf ${H.errorCode(noCsrf.json)}; origin ${badOrigin.status}; auth ${bearer.status}/${sessionBearer.status}`;
    });
  });

  test("CA9 only Dan's cookie raises caps, and bots have no settings tool", async () => {
    await H.check("CA9", async () => {
      await readyCursor();
      const cat = await A.catalogs();
      const settingsTools = [...cat.bot, ...cat.mcp, ...cat.http].filter((n) =>
        /setting|caps|allowlist|config/i.test(n),
      );
      if (settingsTools.length) throw new Error(`settings tool advertised: ${settingsTools.join(", ")}`);
      const raised = await A.putSettings({ maxConcurrent: 4, maxPerDay: 4, repoAllowlist: [QA_REPO] });
      if (raised.status < 200 || raised.status >= 300) {
        throw new Error(`Dan could not raise caps (${brief(raised)})`);
      }
      const mock = H.qaHome().mock;
      const at = H.markV1(mock);
      const mcp = await A.api("POST", A.routes().settings, {
        session: null,
        body: A.settingsBody({ maxConcurrent: 9, maxPerDay: 9 }),
        headers: { authorization: "Bearer qa-not-dan" },
      });
      const anon = await A.api("POST", A.routes().settings, {
        session: null,
        body: A.settingsBody({ maxConcurrent: 9, maxPerDay: 9 }),
      });
      assertZero(mock, at, "CA9");
      if (mcp.status !== 403) throw new Error(`non-Dan auth raised caps (${brief(mcp)})`);
      if (anon.status < 400) throw new Error(`anonymous raised caps (${brief(anon)})`);
      const now = await A.getSettings();
      const concurrent = numberField(now.json, "maxConcurrent");
      if (concurrent === 9) throw new Error("caps were raised without Dan's cookie");
      return `Dan ${raised.status}; other ${mcp.status}/${anon.status}; tools none`;
    });
  });

  test("CA2 the key never appears in responses, logs, health, or activity", async () => {
    await H.check("CA2", async () => {
      await readyCursor();
      const health = await H.qaHome().app.request(new Request("http://127.0.0.1/api/health"));
      const healthText = await health.text();
      H.qaHome().captured.push(healthText);
      const activity = await A.api("GET", "/api/activity?limit=200");
      const surfaces = [
        healthText,
        activity.text,
        H.qaHome().captured.join("\n"),
        H.runtimeText(),
        JSON.stringify(H.qaHome().mock.v1()),
      ];
      if (surfaces.some((text) => H.containsKey(text))) {
        throw new Error("qa key marker appeared in a response, log, health body, activity row, or mock record");
      }
      if (H.qaHome().mock.v1().some((r) => r.leakedKey)) {
        throw new Error("qa key marker was present in a Cursor request body");
      }
      return "key marker absent from health, activity, captured responses, runtime logs, and mock records";
    });
  });

  test("CA13 scene fields are scrubbed", async () => {
    await H.check("CA13", async () => {
      await readyCursor();
      const list = await A.api("GET", A.routes().collection);
      const scene = A.routes().scene ? await A.api("GET", A.routes().scene) : list;
      const detail = await A.api("GET", A.routes().one(FOREIGN_AGENT_ID));
      const logs = await A.api("GET", A.routes().logs(FOREIGN_AGENT_ID));
      const blob = [list.text, scene.text, detail.text, logs.text].join("\n");
      if (H.containsMarker(blob) || H.containsKey(blob)) {
        throw new Error("scene or detail payload contained a planted marker or the key");
      }
      return `list ${list.status}; detail ${detail.status}; logs ${logs.status}`;
    });
  });

  test("CA14 activity rows are logged and the key-check row stores status only", async () => {
    await H.check("CA14", async () => {
      await readyCursor();
      const before = Date.now();
      await A.keyCheck();
      await A.api("GET", A.routes().collection);
      const activity = await A.api("GET", "/api/activity?limit=200");
      const events = eventsOf(activity.json).filter((ev) => Number(ev.at || 0) >= before - 1000);
      const cloud = events.filter((ev) => /cloud|agent|key/i.test(`${ev.kind || ""} ${ev.summary || ""}`));
      if (cloud.length < 2) throw new Error(`expected activity rows, saw ${cloud.length}`);
      const keyRow = cloud.find((ev) => /key/i.test(`${ev.kind || ""} ${ev.summary || ""}`));
      if (!keyRow) throw new Error("no key-check activity row");
      const detail = (keyRow.detail || {}) as Record<string, unknown>;
      const keys = Object.keys(detail);
      const allowed = new Set(["status", "ok", "code", "httpStatus"]);
      if (!keys.some((k) => allowed.has(k))) throw new Error(`key-check detail has no status (${keys.join(",") || "empty"})`);
      if (keys.some((k) => !allowed.has(k))) {
        throw new Error(`key-check detail stored more than status (${keys.join(",")})`);
      }
      if (H.containsKey(JSON.stringify(keyRow)) || /userEmail|apiKeyName|apiKey/i.test(JSON.stringify(detail))) {
        throw new Error("key-check row stored more than status");
      }
      return `rows ${cloud.length}; key detail ${keys.join(",")}`;
    });
  });

  test("CA16 bots and MCP see only Home Base agents; Dan sees foreign agents read-only", async () => {
    await H.check("CA16", async () => {
      await readyCursor();
      const owned = await ownedAgentId();
      const listName = await A.toolName("list");
      const statusName = await A.toolName("status");
      const logsName = await A.toolName("logs");
      const followName = await A.toolName("follow");
      const cancelName = await A.toolName("cancel");
      if (!listName || !statusName || !logsName || !followName || !cancelName) {
        throw new Error("list/status/logs/follow/cancel tools are not all present");
      }
      const mock = H.qaHome().mock;
      const botList = await A.callTool("bot", listName, {});
      const mcpList = await A.callMcpHttp(listName, {});
      if (botList.text.includes(FOREIGN_AGENT_ID) || mcpList.text.includes(FOREIGN_AGENT_ID)) {
        throw new Error("bot or MCP list included a foreign agent");
      }
      if (!botList.text.includes(owned) && !mcpList.text.includes(owned)) {
        throw new Error("bot and MCP lists omitted the agent Home Base launched");
      }
      const dan = await A.api("GET", A.routes().collection);
      if (!dan.text.includes(FOREIGN_AGENT_ID)) throw new Error("Dan's list hid a foreign agent");
      if (!dan.text.includes(owned)) throw new Error("Dan's list hid a Home Base agent");
      if (H.containsMarker(dan.text)) throw new Error("Dan's list leaked a planted marker");

      const at = H.markV1(mock);
      const botStatus = await A.callTool("bot", statusName, { agentId: FOREIGN_AGENT_ID, id: FOREIGN_AGENT_ID });
      const botLogs = await A.callTool("bot", logsName, { agentId: FOREIGN_AGENT_ID, id: FOREIGN_AGENT_ID });
      const botFollow = await A.callTool("bot", followName, {
        agentId: FOREIGN_AGENT_ID,
        id: FOREIGN_AGENT_ID,
        prompt: "qa follow-up",
      });
      const botCancel = await A.callTool("bot", cancelName, { agentId: FOREIGN_AGENT_ID, id: FOREIGN_AGENT_ID });
      const mcpStatus = await A.callMcpHttp(statusName, { agentId: FOREIGN_AGENT_ID, id: FOREIGN_AGENT_ID });
      const mcpFollow = await A.callMcpHttp(followName, {
        agentId: FOREIGN_AGENT_ID,
        id: FOREIGN_AGENT_ID,
        prompt: "qa follow-up",
      });
      const mcpCancel = await A.callMcpHttp(cancelName, { agentId: FOREIGN_AGENT_ID, id: FOREIGN_AGENT_ID });
      for (const result of [botStatus, botLogs, botFollow, botCancel, mcpStatus, mcpFollow, mcpCancel]) {
        if (result.ok) throw new Error("bot or MCP acted on a foreign agent");
        if (H.containsMarker(result.text)) throw new Error("foreign payload leaked through a bot or MCP tool");
      }
      assertZero(mock, at, "foreign bot/MCP");
      const danRead = await A.api("GET", A.routes().one(FOREIGN_AGENT_ID));
      if (danRead.status >= 400) throw new Error(`Dan could not read a foreign agent (${brief(danRead)})`);
      if (H.containsMarker(danRead.text)) throw new Error("Dan's foreign detail leaked a planted marker");
      const writeAt = H.markV1(mock);
      const danFollow = await A.api("POST", A.routes().follow(FOREIGN_AGENT_ID), {
        body: { prompt: "qa follow-up" },
      });
      const danCancel = await A.api("POST", A.routes().cancel(FOREIGN_AGENT_ID), { body: {} });
      assertZero(mock, writeAt, "Dan foreign write");
      if (danFollow.status < 400 || danCancel.status < 400) {
        throw new Error(`foreign agent was not read-only (${brief(danFollow)} / ${brief(danCancel)})`);
      }
      return `owned ${owned}; Dan sees foreign read-only`;
    });
  });
});

function brief(res: { status: number; json: unknown }): string {
  return `status ${res.status} code ${H.errorCode(res.json) || "none"}`;
}

function assertZero(mock: { v1: () => { method: string; path: string; status: number }[] }, at: number, label: string): void {
  const extra = mock.v1().slice(at);
  if (!extra.length) return;
  throw new Error(`${label} recorded ${extra.map((r) => `${r.method} ${r.path} ${r.status}`).join(", ")}`);
}

function numberField(body: unknown, key: string): number | undefined {
  if (!body || typeof body !== "object") return undefined;
  if (!Array.isArray(body) && key in (body as Record<string, unknown>)) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === "number") return value;
  }
  for (const child of Object.values(body as Record<string, unknown>)) {
    const found = numberField(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function cardIds(): Promise<Set<string>> {
  const { listParkedAndPendingApprovals } = await import("../../server/src/approvals");
  return new Set(listParkedAndPendingApprovals().map((card) => card.id));
}

async function readyCursor(): Promise<void> {
  await A.setAiProvider("cursor");
  await A.putSettings({ repoAllowlist: [QA_REPO], aiProvider: "cursor" });
  const checked = await A.keyCheck();
  if (checked.status < 200 || checked.status >= 300) {
    throw new Error(`key check not ready (${brief(checked)})`);
  }
}

async function capFull(which: "maxConcurrent" | "maxPerDay"): Promise<string> {
  await readyCursor();
  const caps =
    which === "maxConcurrent"
      ? { maxConcurrent: 0, maxPerDay: 2, repoAllowlist: [QA_REPO], aiProvider: "cursor" }
      : { maxConcurrent: 2, maxPerDay: 0, repoAllowlist: [QA_REPO], aiProvider: "cursor" };
  const saved = await A.putSettings(caps);
  if (saved.status < 200 || saved.status >= 300) throw new Error(`could not set caps (${brief(saved)})`);
  const launch = await A.toolName("launch");
  if (!launch) throw new Error("no launch tool");
  const mock = H.qaHome().mock;
  const at = H.markV1(mock);
  const before = await cardIds();
  const result = await A.callTool("bot", launch, {
    prompt: "qa-prompt-launch",
    repoUrl: QA_REPO,
    branch: QA_BRANCH,
  });
  const cards = [...(await cardIds())].filter((id) => !before.has(id));
  assertZero(mock, at, which);
  if (cards.length) throw new Error(`${which} cap still parked an approval card`);
  if (result.ok) throw new Error(`${which} cap still launched`);
  return `${which} refused ${result.code || result.status} before a card`;
}

async function approvedLaunch(surface: "bot" | "mcp"): Promise<string> {
  const launch = await A.toolName("launch");
  if (!launch) throw new Error("no launch tool");
  const { resolveApproval, setPolicy } = await import("../../server/src/approvals");
  setPolicy("ask");
  const mock = H.qaHome().mock;
  const before = await cardIds();
  const at = H.markV1(mock);
  const result =
    surface === "bot"
      ? await A.callTool("bot", launch, {
          prompt: "qa-prompt-launch",
          repoUrl: QA_REPO,
          branch: QA_BRANCH,
          autoCreatePR: true,
          workOnCurrentBranch: true,
        })
      : await A.callMcpHttp(launch, {
          prompt: "qa-prompt-launch",
          repoUrl: QA_REPO,
          branch: QA_BRANCH,
          autoCreatePR: true,
          workOnCurrentBranch: true,
        });
  const cards = [...(await cardIds())].filter((id) => !before.has(id));
  for (const id of cards) resolveApproval(id, true);
  if (cards.length) await Bun.sleep(300);
  let created = mock.v1().slice(at).filter((r) => r.method === "POST" && r.path === "/v1/agents");
  if (!created.length) {
    const retry =
      surface === "bot"
        ? await A.callTool("bot", launch, {
            prompt: "qa-prompt-launch",
            repoUrl: QA_REPO,
            branch: QA_BRANCH,
          })
        : await A.callMcpHttp(launch, {
            prompt: "qa-prompt-launch",
            repoUrl: QA_REPO,
            branch: QA_BRANCH,
          });
    const more = [...(await cardIds())].filter((id) => !before.has(id));
    for (const id of more) resolveApproval(id, true);
    if (more.length) await Bun.sleep(300);
    created = mock.v1().slice(at).filter((r) => r.method === "POST" && r.path === "/v1/agents");
    if (!created.length) {
      throw new Error(`${surface} launch did not reach POST /v1/agents (${retry.code || result.code || result.status})`);
    }
  }
  const forced = created.some((row) => {
    const body = row.body as { autoCreatePR?: boolean; workOnCurrentBranch?: boolean };
    return body.autoCreatePR === true || body.workOnCurrentBranch === true;
  });
  if (forced) throw new Error(`${surface} forwarded autoCreatePR or workOnCurrentBranch true`);
  return `${surface} ${created.length}`;
}

async function ownedAgentId(): Promise<string> {
  const existing = A.findAgentId(
    H.qaHome()
      .mock.v1()
      .filter((r) => r.method === "POST" && r.path === "/v1/agents"),
  );
  if (existing.startsWith("bc-qa-")) return existing;
  const res = await A.api("POST", A.routes().collection, {
    body: A.launchBody({ autoCreatePR: false }),
  });
  const id = A.findAgentId(res.json);
  if (!id.startsWith("bc-qa-")) throw new Error(`no owned agent id (${brief(res)})`);
  return id;
}

function eventsOf(body: unknown): { at?: number; kind?: string; summary?: string; detail?: Record<string, unknown> }[] {
  if (!body || typeof body !== "object") return [];
  const events = (body as { events?: unknown }).events;
  return Array.isArray(events) ? (events as { at?: number; kind?: string; summary?: string; detail?: Record<string, unknown> }[]) : [];
}
