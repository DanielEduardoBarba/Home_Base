/**
 * Independent Cloud Agents checks. The mock speaks the public Cursor API
 * (`items`, not a private stub). No call is made to api.cursor.com.
 */
import { afterAll, beforeAll, beforeEach, describe, test } from "bun:test";
import { FOREIGN_AGENT_ID, FOREIGN_ARCHIVED_ID, PLANTED_MARKERS, QA_BRANCH, QA_KEY, QA_OTHER_REPO, QA_REPO, SECRET_SHAPES } from "./markers";

const enabled = process.env.QA_CLOUD_AGENTS_RUN === "1";
const suite = enabled ? describe : describe.skip;

type Hns = typeof import("./harness");
let H: Hns;
let cloud: typeof import("../../server/src/cloud_agents");
let approvals: typeof import("../../server/src/approvals");
let unattended: typeof import("../../server/src/unattended_approvals");
let bots: typeof import("../../server/src/bots");
let toolsMod: typeof import("../../server/src/homebase_tools");
let secrets: typeof import("../../server/src/bot_secrets");
let activity: typeof import("../../server/src/activity_audit");

const REPO = QA_REPO;

suite("independent cloud agents QA", () => {
  beforeAll(async () => {
    H = await import("./harness");
    await H.startQa();
    cloud = await import("../../server/src/cloud_agents");
    approvals = await import("../../server/src/approvals");
    unattended = await import("../../server/src/unattended_approvals");
    bots = await import("../../server/src/bots");
    toolsMod = await import("../../server/src/homebase_tools");
    secrets = await import("../../server/src/bot_secrets");
    activity = await import("../../server/src/activity_audit");
  });

  afterAll(async () => {
    if (H) await H.stopQa();
  });

  beforeEach(() => {
    cloud._resetCloudAgentsForTests();
    unattended._resetUnattendedApprovalsForTests();
    bots._resetBotsStoreForTests();
    secrets._resetBotSecretsForTests();
    approvals.setPolicy("ask");
    H.qaHome().mock.reset();
    wire();
  });

  test("CA1 a non-cursor provider hides the route and the tools", async () => {
    await H.check("CA1", async () => {
      bots.setBotsSettings({ aiProvider: "grok" });
      const names = [
        "homebase_cloud_agent_launch",
        "homebase_cloud_agent_list",
        "homebase_cloud_agent_status",
        "homebase_cloud_agent_followup",
        "homebase_cloud_agent_cancel",
      ];
      const botTools = toolsMod.buildHomebaseTools("qa", false, {}, "cursor");
      const mcpTools = toolsMod.buildMcpTools();
      for (const name of names) {
        if (botTools[name] || mcpTools[name]) throw new Error(`${name} still registered`);
      }
      if (Object.keys(botTools).some((n) => n.includes("cloud_agent_setting"))) {
        throw new Error("a settings tool is registered");
      }
      const hidden = await api("GET", "/api/cloud-agents");
      if (hidden.status !== 404) throw new Error(`route status ${hidden.status}`);
      const settings = await api("GET", "/api/cloud-agents/settings");
      if (settings.status !== 200) throw new Error(`settings hidden too (${settings.status})`);
      bots.setBotsSettings({ aiProvider: "cursor" });
      const back = await api("GET", "/api/cloud-agents", { session: null });
      if (back.status === 404) throw new Error("cursor provider still hides the route");
      return "grok hides GET /api/cloud-agents and the five tools; settings stay up";
    });
  });

  test("CA3 launch and follow-up wait for a list-check 200", async () => {
    await H.check("CA3", async () => {
      await allowRepo();
      const mock = H.qaHome().mock;
      const skippedAt = H.markV1(mock);
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" }, "bot"),
        "key_unverified",
      );
      await expectCode(
        cloud.followUpCloudAgent("bc-qa-none", { prompt: { text: "qa follow-up" } }, "bot"),
        "key_unverified",
      );
      assertZero(skippedAt, "skipped check");

      mock.set({ auth401: true });
      const denied = await cloud.runCloudAgentKeyCheck();
      if (denied.keyCheck !== "fail" || denied.httpStatus !== 401) {
        throw new Error(`401 check recorded ${denied.keyCheck} ${denied.httpStatus}`);
      }
      const after401 = H.markV1(mock);
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" }, "human"),
        "key_unverified",
      );
      assertZero(after401, "launch after 401");

      mock.set({ auth401: false, networkFailure: true });
      const network = await cloud.runCloudAgentKeyCheck();
      if (network.keyCheck !== "fail") throw new Error("network failure did not fail the check");
      mock.set({ networkFailure: false });
      const afterNet = H.markV1(mock);
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" }, "mcp"),
        "key_unverified",
      );
      assertZero(afterNet, "launch after network failure");

      const ok = await cloud.runCloudAgentKeyCheck();
      if (!ok.ok || ok.keyCheck !== "pass") throw new Error("healthy check did not pass");
      const sawList = mock.v1().some((r) => r.path === "/v1/agents" && r.query.limit === "1" && r.status === 200);
      const sawMe = mock.v1().some((r) => r.path === "/v1/me" && r.status === 200);
      if (!sawList || !sawMe) throw new Error("pass check did not call GET /v1/agents?limit=1 and GET /v1/me");
      if (H.blockedRealCursor.length) throw new Error("a real api.cursor.com call was attempted");
      return "skipped, 401, and network failure refuse launch and follow-up with no further calls; 200 uses the list check";
    });
  });

  test("CA4 protected heads are refused and a protected base is not a head", async () => {
    await H.check("CA4", async () => {
      await ready();
      const mock = H.qaHome().mock;
      const heads = ["development", "development_grok", "main", "master"];
      for (const head of heads) {
        for (const key of ["branch", "branchName", "head", "targetBranch"] as const) {
          const at = H.markV1(mock);
          await expectCode(
            cloud.launchCloudAgent(
              { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch", [key]: head },
              "human",
            ),
            "protected_branch",
          );
          assertZero(at, key);
        }
      }
      const at = H.markV1(mock);
      await expectCode(
        cloud.launchCloudAgent(
          { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch", workOnCurrentBranch: true },
          "bot",
        ),
        "protected_branch",
      );
      assertZero(at, "workOnCurrentBranch");
      const created = await cloud.launchCloudAgent(
        { repoUrl: REPO, startingRef: "main", prompt: "qa-prompt-launch", autoCreatePR: true },
        "human",
      );
      if (!created.ok) throw new Error("protected startingRef was refused as a base");
      const body = lastCreate();
      if (body.workOnCurrentBranch !== false) throw new Error("workOnCurrentBranch was forwarded");
      if (body.autoCreatePR !== false) throw new Error("a protected base still opened a PR");
      if ("branchName" in body) throw new Error("branchName was sent");
      return "four protected heads and workOnCurrentBranch refused with zero calls; main is only a base";
    });
  });

  test("CA6 an empty allowlist and an unknown repo are refused", async () => {
    await H.check("CA6", async () => {
      await passKey();
      const mock = H.qaHome().mock;
      const at = H.markV1(mock);
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" }, "human"),
        "repo_not_allowed",
      );
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" }, "bot"),
        "repo_not_allowed",
      );
      assertZero(at, "empty allowlist");
      await allowRepo();
      const outside = H.markV1(mock);
      await expectCode(
        cloud.launchCloudAgent(
          { repoUrl: QA_OTHER_REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" },
          "mcp",
        ),
        "repo_not_allowed",
      );
      assertZero(outside, "repo outside allowlist");
      return "empty allowlist and a URL off the list refuse before Cursor";
    });
  });

  test("CA10 maxConcurrent defaults to 0 and a full cap refuses before Cursor and a card", async () => {
    await H.check("CA10", async () => {
      if (cloud.getCloudAgentSettings().maxConcurrent !== 0) throw new Error("default is not 0");
      await ready();
      const mock = H.qaHome().mock;
      const at = H.markV1(mock);
      const before = cardIds();
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" }, "bot"),
        "concurrency_cap",
      );
      assertZero(at, "default concurrent");
      if ([...cardIds()].some((id) => !before.has(id))) throw new Error("a card was parked at cap 0");
      cloud.updateCloudAgentSettings({ maxConcurrent: 1, maxPerDay: 5, repoAllowlist: [REPO] }, "human");
      cloud._seedCloudAgentForTests({
        id: "bc-qa-running",
        actor: "bot",
        status: "ACTIVE",
        runStatus: "RUNNING",
        repoUrl: REPO,
      });
      const second = H.markV1(mock);
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" }, "mcp"),
        "concurrency_cap",
      );
      assertZero(second, "second concurrent");
      const human = await api("POST", "/api/cloud-agents", {
        body: { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch", autoCreatePR: false },
      });
      if (human.status !== 201) throw new Error(`human launch counted against the cap (${human.status})`);
      return "default 0 and a busy cap refuse bot/MCP before Cursor and before a card; Dan's launch does not count";
    });
  });

  test("CA11 maxPerDay defaults to 0 and does not refund a cancel", async () => {
    await H.check("CA11", async () => {
      cloud._setCloudAgentNowForTests(Date.parse("2026-12-07T12:00:00.000Z"));
      if (cloud.getCloudAgentSettings().maxPerDay !== 0) throw new Error("default is not 0");
      await ready();
      cloud.updateCloudAgentSettings({ maxConcurrent: 5, maxPerDay: 0, repoAllowlist: [REPO] }, "human");
      const mock = H.qaHome().mock;
      const at = H.markV1(mock);
      const before = cardIds();
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" }, "bot"),
        "daily_cap",
      );
      assertZero(at, "default daily");
      if ([...cardIds()].some((id) => !before.has(id))) throw new Error("a card was parked at daily cap 0");
      cloud.updateCloudAgentSettings({ maxConcurrent: 5, maxPerDay: 1, repoAllowlist: [REPO] }, "human");
      await approvedLaunch("bot");
      const id = await newestOwnedId();
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa second" }, "mcp"),
        "daily_cap",
      );
      await expectCode(cloud.followUpCloudAgent(id, { prompt: { text: "qa follow-up" } }, "bot"), "daily_cap");
      H.qaHome().mock.set({ cancelTerminal: true });
      await cloud.cancelCloudAgent(id, "bot");
      if (cloud.getCloudAgentSettings().spentToday !== 1) throw new Error("cancel refunded the daily cap");
      await expectCode(
        cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa after cancel" }, "bot"),
        "daily_cap",
      );
      const human = await cloud.launchCloudAgent(
        { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa human" },
        "human",
      );
      if (!human.ok) throw new Error("human launch was capped");
      cloud._setCloudAgentNowForTests(Date.parse("2026-12-08T00:05:00.000Z"));
      if (cloud.getCloudAgentSettings().spentToday !== 0) throw new Error("UTC day did not reset");
      return "default 0 refuses before a card; cap 1 blocks the next bot launch and follow-up; cancel does not refund; the next UTC day resets";
    });
  });

  test("CA12 a denied approval makes no Cursor call and auto still parks a card", async () => {
    await H.check("CA12", async () => {
      await ready();
      cloud.updateCloudAgentSettings({ maxConcurrent: 4, maxPerDay: 4, repoAllowlist: [REPO] }, "human");
      approvals.setPolicy("auto");
      const mock = H.qaHome().mock;
      const at = H.markV1(mock);
      const parked = await cloud.launchCloudAgent(
        { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" },
        "mcp",
      );
      if (!parked.pending) throw new Error("auto policy did not park a card");
      const card = [...cardIds()][0];
      if (!card) throw new Error("no approval card");
      approvals.resolveApproval(card, false);
      await unattended._awaitLastUnattendedRunForTests();
      assertZero(at, "denied auto card");
      approvals.setPolicy("ask");
      const created = await approvedLaunch("bot");
      if (createsSince(at) !== 1) throw new Error(`allowed card called Cursor ${createsSince(at)} times`);
      const human = await cloud.launchCloudAgent(
        { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa human", autoCreatePR: true },
        "human",
      );
      if (!human.ok) throw new Error("human launch failed");
      if (approvals.listPending().some((p) => p.kind === "cloud_agent")) {
        throw new Error("human launch parked a card");
      }
      return `auto parked then deny made 0 calls; allowed bot launch ${created} called POST /v1/agents once`;
    });
  });

  test("CA5 bots and MCP send autoCreatePR false and workOnCurrentBranch false", async () => {
    await H.check("CA5", async () => {
      await ready();
      cloud.updateCloudAgentSettings({ maxConcurrent: 4, maxPerDay: 4, repoAllowlist: [REPO] }, "human");
      const mock = H.qaHome().mock;
      const at = H.markV1(mock);
      await approvedLaunch("bot", { autoCreatePR: true });
      await approvedLaunch("mcp", { autoCreatePR: true });
      const posts = mock.v1().slice(at).filter((r) => r.method === "POST" && r.path === "/v1/agents");
      if (posts.length !== 2) throw new Error(`expected 2 creates, saw ${posts.length}`);
      for (const row of posts) {
        const body = row.body as { autoCreatePR?: boolean; workOnCurrentBranch?: boolean; branchName?: string };
        if (body.autoCreatePR !== false || body.workOnCurrentBranch !== false) {
          throw new Error("bot or MCP forwarded a true flag");
        }
        if (body.branchName !== undefined) throw new Error("branchName was sent");
      }
      if (mock.v1().some((r) => /merge/i.test(r.path) || /merge/i.test(JSON.stringify(r.body || {})))) {
        throw new Error("a merge call was recorded");
      }
      return "both creates are autoCreatePR false and workOnCurrentBranch false, with no merge";
    });
  });

  test("CA-A Dan's launch skips caps and approval, still checks the key and allowlist, and can choose a PR", async () => {
    await H.check("CA-A", async () => {
      await passKey();
      const blocked = await api("POST", "/api/cloud-agents", {
        body: { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch", autoCreatePR: true },
      });
      if (blocked.status < 400) throw new Error("empty allowlist did not stop Dan");
      await allowRepo();
      cloud.updateCloudAgentSettings({ maxConcurrent: 0, maxPerDay: 0, repoAllowlist: [REPO] }, "human");
      const before = cardIds();
      const res = await api("POST", "/api/cloud-agents", {
        body: { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch", autoCreatePR: true },
      });
      if (res.status !== 201) throw new Error(`Dan launch status ${res.status} ${H.errorCode(res.json)}`);
      if ([...cardIds()].some((id) => !before.has(id))) throw new Error("Dan launch parked a card");
      const body = lastCreate();
      if (body.autoCreatePR !== true) throw new Error("Dan could not choose a PR");
      if (body.workOnCurrentBranch !== false) throw new Error("Dan launch worked on the current branch");
      if (cloud.getCloudAgentSettings().spentToday !== 0) throw new Error("Dan's launch spent the daily cap");
      return "caps 0, no card, autoCreatePR true, allowlist still enforced";
    });
  });

  test("CA7 follow-up scope changes are scope_pinned", async () => {
    await H.check("CA7", async () => {
      await ready();
      const id = await ownedId();
      const fields: Record<string, unknown>[] = [
        { mcpServers: [{ name: "qa", url: "https://qa.example.test/mcp" }] },
        { mode: "plan" },
        { delivery: "steer" },
        { env: { type: "pool", name: "qa" } },
        { repoUrl: QA_OTHER_REPO },
        { startingRef: "other" },
        { autoCreatePR: true },
      ];
      for (const extra of fields) {
        const at = H.markV1(H.qaHome().mock);
        const http = await api("POST", `/api/cloud-agents/${id}/followup`, {
          body: { prompt: { text: "qa follow-up" }, ...extra },
        });
        if (http.status !== 400 || H.errorCode(http.json) !== "scope_pinned") {
          throw new Error(`${Object.keys(extra)[0]} was ${http.status} ${H.errorCode(http.json)}`);
        }
        assertZero(at, Object.keys(extra)[0] || "scope");
        const tool = toolsMod.buildHomebaseTools("", false, {}, "cursor").homebase_cloud_agent_followup;
        const text = String(await tool!.execute({ id, prompt: "qa follow-up", ...extra }));
        if (!text.includes("scope_pinned")) throw new Error(`tool accepted ${Object.keys(extra)[0]}`);
      }
      const at = H.markV1(H.qaHome().mock);
      const ok = await cloud.followUpCloudAgent(id, { prompt: { text: "qa follow-up only" } }, "human");
      if (!ok.ok) throw new Error("prompt-only follow-up was refused");
      const sent = H.qaHome().mock.v1().slice(at).find((r) => r.method === "POST" && r.path.endsWith("/runs"));
      const body = sent?.body as { prompt?: { text?: string } };
      if (JSON.stringify(body) !== JSON.stringify({ prompt: { text: "qa follow-up only" } })) {
        throw new Error("follow-up forwarded more than the prompt");
      }
      return "mcpServers, mode, delivery, env, repo, branch, and PR are scope_pinned with zero calls";
    });
  });

  test("CA8 writes need a cookie, CSRF, and the same origin", async () => {
    await H.check("CA8", async () => {
      await ready();
      const body = { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" };
      const at = H.markV1(H.qaHome().mock);
      const anon = await api("POST", "/api/cloud-agents", { session: null, body });
      const noCsrf = await api("POST", "/api/cloud-agents", { body, csrf: false });
      const badOrigin = await api("POST", "/api/cloud-agents", { body, origin: "https://evil.example" });
      const bearer = await api("POST", "/api/cloud-agents", {
        body,
        headers: { authorization: `Bearer ${H.qaHome().session.token}` },
      });
      assertZero(at, "CA8");
      if (anon.status !== 401) throw new Error(`missing cookie was ${anon.status}`);
      if (noCsrf.status !== 403) throw new Error(`missing CSRF was ${noCsrf.status}`);
      if (badOrigin.status !== 403) throw new Error(`bad origin was ${badOrigin.status}`);
      if (bearer.status !== 403) throw new Error(`Authorization was ${bearer.status}`);
      return `anon ${anon.status}; csrf ${noCsrf.status}; origin ${badOrigin.status}; auth ${bearer.status}`;
    });
  });

  test("CA9 only the human cookie raises caps and bots have no settings tool", async () => {
    await H.check("CA9", async () => {
      const names = Object.keys(toolsMod.buildHomebaseTools("", false, {}, "cursor")).concat(
        Object.keys(toolsMod.buildMcpTools()),
      );
      if (names.some((n) => /cloud_agent_(setting|cap|allowlist)/.test(n))) {
        throw new Error("a settings tool is advertised");
      }
      const raised = await api("PUT", "/api/cloud-agents/settings", {
        body: { maxConcurrent: 2, maxPerDay: 3, repoAllowlist: [REPO] },
      });
      if (raised.status !== 200) throw new Error(`Dan could not raise caps (${raised.status})`);
      const fileBefore = cloud.getCloudAgentSettings().maxConcurrent;
      const mcp = await import("../../server/src/mcp_server");
      const token = mcp.mintMcpToken("qa-cloud-agents").token;
      const mcpRes = await H.qaHome().app.request(
        new Request("http://127.0.0.1/api/cloud-agents/settings", {
          method: "PUT",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ maxConcurrent: 9, maxPerDay: 9 }),
        }),
      );
      if (mcpRes.status !== 403) throw new Error(`MCP settings status ${mcpRes.status}`);
      let botThrew = false;
      try {
        cloud.updateCloudAgentSettings({ maxConcurrent: 8 }, "bot");
      } catch {
        botThrew = true;
      }
      if (!botThrew) throw new Error("bot settings write was accepted");
      if (cloud.getCloudAgentSettings().maxConcurrent !== fileBefore) throw new Error("caps changed");
      return "Dan raised caps; MCP and bot writes are 403 and the stored cap is unchanged; no settings tool";
    });
  });

  test("CA2 the key is absent from health, activity, logs, and Cursor bodies", async () => {
    await H.check("CA2", async () => {
      await ready();
      await cloud.launchCloudAgent(
        { repoUrl: REPO, startingRef: QA_BRANCH, prompt: `qa-prompt-launch ${QA_KEY}` },
        "human",
      );
      const health = await H.qaHome().app.request(new Request("http://127.0.0.1/api/health"));
      const healthText = await health.text();
      const blob = [healthText, H.runtimeText(), JSON.stringify(activity.listActivity({ limit: 400 })), JSON.stringify(H.qaHome().mock.v1())].join("\n");
      if (H.containsKey(blob) || H.qaHome().mock.v1().some((r) => r.leakedKey)) {
        throw new Error("the qa key marker appeared in health, activity, a log, or a Cursor body");
      }
      return "key marker absent from health, activity, runtime logs, and mock records";
    });
  });

  test("CA13 scene fields are scrubbed and archived agents are labeled", async () => {
    await H.check("CA13", async () => {
      secrets.setBotSecret("qa-bot", "QA_TOKEN", "qa-bot-secret-marker", { inject: true });
      await ready();
      cloud._seedCloudAgentForTests({
        id: "bc-qa-secret",
        actor: "human",
        repoUrl: REPO,
        startingRef: QA_BRANCH,
        prompt: `prompt qa-bot-secret-marker`,
        result: "result qa-bot-secret-marker",
        status: "IDLE",
        runStatus: "FINISHED",
        runId: "run-secret",
      });
      const local = await api("GET", "/api/cloud-agents/bc-qa-secret");
      if (local.text.includes("qa-bot-secret-marker")) throw new Error("planted bot secret was not scrubbed");
      if (!local.text.includes("[bot secret QA_TOKEN]")) throw new Error("bot secret was not labeled");
      const foreign = await api("GET", `/api/cloud-agents/${FOREIGN_AGENT_ID}`);
      const archived = await api("GET", `/api/cloud-agents/${FOREIGN_ARCHIVED_ID}`);
      const log = await api("GET", `/api/cloud-agents/${FOREIGN_AGENT_ID}/log`);
      const archivedJson = archived.json as { statusLabel?: string; archived?: boolean; status?: string };
      if (archivedJson.status !== "ARCHIVED" || archivedJson.statusLabel !== "Archived" || archivedJson.archived !== true) {
        throw new Error(`archived agent labeled ${archivedJson.statusLabel || "missing"}`);
      }
      const scene = [foreign.text, archived.text, log.text, local.text].join("\n");
      if (SECRET_SHAPES.some((m) => scene.includes(m)) || H.containsKey(scene)) {
        throw new Error("detail, log, or status still contained a planted secret shape");
      }
      const tab = await Bun.file(new URL("../../web/src/components/CloudAgentsTab.tsx", import.meta.url)).text();
      if (!tab.includes(">Archived<") || !tab.includes("CLOUD_AGENTS_CSS")) {
        throw new Error("the scene component does not label Archived");
      }
      return "bot secret redacted; planted markers absent; ARCHIVED is labeled Archived";
    });
  });

  test("CA14 activity rows are logged and the key-check row has no secret", async () => {
    await H.check("CA14", async () => {
      const start = Date.now();
      await ready();
      cloud.updateCloudAgentSettings({ maxConcurrent: 2, maxPerDay: 2, repoAllowlist: [REPO] }, "human");
      await cloud.launchCloudAgent({ repoUrl: QA_OTHER_REPO, startingRef: QA_BRANCH, prompt: "no" }, "bot").catch(() => undefined);
      const id = String((await cloud.launchCloudAgent({ repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" }, "human")).id || "");
      await cloud.followUpCloudAgent(id, { prompt: { text: "qa follow-up" } }, "human");
      H.qaHome().mock.set({ cancelTerminal: true });
      await cloud.cancelCloudAgent(id, "human");
      const events = activity.listActivity({ limit: 400 }).events.filter((e) => e.at >= start - 1000 && String(e.kind).startsWith("cloud_agent"));
      const kinds = events.map((e) => e.kind);
      for (const kind of ["cloud_agent_key_check", "cloud_agent_settings", "cloud_agent_denied", "cloud_agent_launch", "cloud_agent_followup", "cloud_agent_cancel"]) {
        if (!kinds.includes(kind)) throw new Error(`missing ${kind}`);
      }
      const keyRow = events.find((e) => e.kind === "cloud_agent_key_check");
      const keys = Object.keys(keyRow?.detail || {}).sort();
      if (keys.join(",") !== "httpStatus,ok") {
        throw new Error(`key-check detail keys ${keys.join(",") || "empty"}`);
      }
      if (H.containsKey(JSON.stringify(keyRow?.detail || {}))) {
        throw new Error("key-check row stored the key");
      }
      const mcp = await import("../../server/src/mcp_server");
      const blocked = await H.qaHome().app.request(
        new Request("http://127.0.0.1/api/activity", {
          headers: { authorization: `Bearer ${mcp.mintMcpToken("qa-activity").token}` },
        }),
      );
      if (blocked.status !== 403) throw new Error("MCP read activity");
      return `kinds ${[...new Set(kinds)].join(", ")}; key-check detail ${Object.keys(keyRow?.detail || {}).join(",")}`;
    });
  });

  test("CA16 bots and MCP see only Home Base agents; Dan sees the account list read-only", async () => {
    await H.check("CA16", async () => {
      await ready();
      const mock = H.qaHome().mock;
      mock.seedBulk(150);
      const firstPage = await fetch(`${mock.baseUrl}/v1/agents?limit=100`, {
        headers: { authorization: "Bearer qa-page" },
      });
      const firstBody = (await firstPage.json()) as { items?: { id: string }[]; nextCursor?: string };
      if (!Array.isArray(firstBody.items) || firstBody.items.length !== 100 || !firstBody.nextCursor) {
        throw new Error("mock list did not return a full items page plus nextCursor");
      }
      const secondPage = await fetch(
        `${mock.baseUrl}/v1/agents?limit=100&cursor=${encodeURIComponent(firstBody.nextCursor)}`,
        { headers: { authorization: "Bearer qa-page" } },
      );
      const secondBody = (await secondPage.json()) as { items?: { id: string }[]; nextCursor?: string };
      if (!Array.isArray(secondBody.items) || secondBody.items.length < 1) {
        throw new Error("mock did not return a second items page");
      }
      const tail = "bc-page-qa-0000";
      const listedAt = H.markV1(mock);
      const owned = await ownedId();
      const botList = String(await toolsMod.buildHomebaseTools("", false, {}, "cursor").homebase_cloud_agent_list!.execute({}));
      const mcpList = String(await toolsMod.buildMcpTools().homebase_cloud_agent_list!.execute({}));
      if (botList.includes(FOREIGN_AGENT_ID) || mcpList.includes(FOREIGN_AGENT_ID)) {
        throw new Error("bot or MCP list included a foreign agent");
      }
      if (!botList.includes(owned) || !mcpList.includes(owned)) throw new Error("owned agent missing from bot or MCP list");
      for (const surface of ["cursor", "mcp"] as const) {
        const table = surface === "mcp" ? toolsMod.buildMcpTools() : toolsMod.buildHomebaseTools("", false, {}, "cursor");
        const status = String(await table.homebase_cloud_agent_status!.execute({ id: FOREIGN_AGENT_ID }));
        const follow = String(await table.homebase_cloud_agent_followup!.execute({ id: FOREIGN_AGENT_ID, prompt: "qa" }));
        const cancel = String(await table.homebase_cloud_agent_cancel!.execute({ id: FOREIGN_AGENT_ID }));
        const blob = status + follow + cancel;
        if (!status.includes("not_found") || !follow.includes("not_found") || !cancel.includes("not_found")) {
          throw new Error(`${surface} did not return not_found for a foreign id`);
        }
        if (PLANTED_MARKERS.some((m) => blob.includes(m))) throw new Error(`${surface} leaked a planted marker`);
      }
      const dan = await api("GET", "/api/cloud-agents");
      const followed = mock.v1().slice(listedAt).filter((r) => r.path === "/v1/agents" && r.query.cursor);
      if (followed.length < 1) throw new Error("Home Base did not follow nextCursor");
      if (!dan.text.includes(FOREIGN_AGENT_ID) || !dan.text.includes(FOREIGN_ARCHIVED_ID) || !dan.text.includes(tail)) {
        throw new Error("Dan's list missed a foreign agent or an agent that was only on a later page");
      }
      if (PLANTED_MARKERS.some((m) => dan.text.includes(m))) throw new Error("Dan's list leaked a planted marker");
      if (!dan.text.includes("Archived")) throw new Error("Dan's list did not label Archived");
      const at = H.markV1(H.qaHome().mock);
      const follow = await api("POST", `/api/cloud-agents/${FOREIGN_AGENT_ID}/followup`, {
        body: { prompt: { text: "qa follow-up" } },
      });
      const cancel = await api("POST", `/api/cloud-agents/${FOREIGN_AGENT_ID}/cancel`, { body: {} });
      assertZero(at, "foreign write");
      if (follow.status !== 403 || !follow.text.includes("not_homebase_agent")) {
        throw new Error(`foreign follow-up was ${follow.status}`);
      }
      if (cancel.status !== 403) throw new Error(`foreign cancel was ${cancel.status}`);
      return `Dan sees ${FOREIGN_AGENT_ID} read-only; bots and MCP do not`;
    });
  });
});

function wire(): void {
  cloud._setCloudAgentKeyForTests(QA_KEY);
  const base = H.qaHome().mock.baseUrl;
  cloud._setCloudAgentFetchForTests(async (url, init) => {
    const u = new URL(String(url));
    if (u.host !== "api.cursor.com") throw new Error(`refused host ${u.host}`);
    return fetch(`${base}${u.pathname}${u.search}`, {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      signal: init?.signal,
    });
  });
}

async function api(
  method: string,
  path: string,
  opts?: { body?: unknown; session?: { cookie: string; csrf: string } | null; csrf?: boolean; origin?: string; headers?: Record<string, string> },
): Promise<{ status: number; text: string; json: unknown }> {
  const session = opts?.session === undefined ? H.qaHome().session : opts.session;
  const headers: Record<string, string> = { ...(opts?.headers || {}) };
  if (opts?.body !== undefined) headers["content-type"] = "application/json";
  if (session) headers.cookie = session.cookie;
  if (session && opts?.csrf !== false && method !== "GET" && method !== "HEAD") headers["x-csrf-token"] = session.csrf;
  if (method !== "GET" && method !== "HEAD") headers.origin = opts?.origin || "http://127.0.0.1";
  const res = await H.qaHome().app.request(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
  return H.readRes(res);
}

async function passKey(): Promise<void> {
  const result = await cloud.runCloudAgentKeyCheck();
  if (!result.ok) throw new Error(`key check ${result.keyCheck} ${result.httpStatus}`);
}

async function allowRepo(): Promise<void> {
  cloud.updateCloudAgentSettings({ repoAllowlist: [REPO] }, "human");
}

async function ready(): Promise<void> {
  bots.setBotsSettings({ aiProvider: "cursor" });
  await passKey();
  await allowRepo();
}

function assertZero(at: number, label: string): void {
  const extra = H.qaHome().mock.v1().slice(at);
  if (!extra.length) return;
  throw new Error(`${label} recorded ${extra.map((r) => `${r.method} ${r.path} ${r.status}`).join(", ")}`);
}

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    const got = (e as { code?: string }).code || "";
    if (got !== code) throw new Error(`expected ${code}, got ${got || "none"}`);
    return;
  }
  throw new Error(`expected ${code}, call succeeded`);
}

function cardIds(): Set<string> {
  return new Set(approvals.listPending().map((c) => c.id));
}

function lastCreate(): Record<string, unknown> {
  const rows = H.qaHome().mock.v1().filter((r) => r.method === "POST" && r.path === "/v1/agents");
  return (rows[rows.length - 1]?.body || {}) as Record<string, unknown>;
}

function createsSince(at: number): number {
  return H.qaHome().mock.v1().slice(at).filter((r) => r.method === "POST" && r.path === "/v1/agents").length;
}

async function newestOwnedId(): Promise<string> {
  const listed = await cloud.listCloudAgents("bot");
  const ids = listed.agents.map((a) => a.id).filter((id) => id.startsWith("bc-qa-"));
  if (!ids.length) throw new Error("no owned agent");
  return ids[ids.length - 1]!;
}

async function ownedId(): Promise<string> {
  const created = await cloud.launchCloudAgent(
    { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch" },
    "human",
  );
  const id = String(created.id || "");
  if (!id.startsWith("bc-qa-")) throw new Error("no owned id");
  return id;
}

async function approvedLaunch(actor: "bot" | "mcp", extra: Record<string, unknown> = {}): Promise<string> {
  const before = cardIds();
  const parked = await cloud.launchCloudAgent(
    { repoUrl: REPO, startingRef: QA_BRANCH, prompt: "qa-prompt-launch", ...extra },
    actor,
  );
  if (!parked.pending) throw new Error(`${actor} launch did not park (${JSON.stringify(parked).slice(0, 120)})`);
  const id = [...cardIds()].find((c) => !before.has(c));
  if (!id) throw new Error("missing card");
  approvals.resolveApproval(id, true);
  await unattended._awaitLastUnattendedRunForTests();
  return actor;
}
