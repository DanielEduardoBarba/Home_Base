/**
 * Local stand-in for the Cursor Cloud Agents API (v1).
 * Records every /v1 request. Never calls api.cursor.com.
 * Authorization values are not stored.
 *
 * Docs: https://cursor.com/docs/cloud-agent/api/endpoints
 */
import { PLANTED, QA_KEY } from "../markers";

export type AuthClass = "absent" | "bearer" | "basic" | "other";

export type RecordedRequest = {
  at: string;
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  auth: AuthClass;
  status: number;
  /** True when the JSON body contained the qa key marker. The marker is not kept. */
  leakedKey: boolean;
};

export type MockMode = {
  /** Every /v1 call returns 401 unauthorized. */
  auth401: boolean;
  /** Stop listening so clients see a network failure. */
  networkFailure: boolean;
  /** Every /v1 call returns 429 rate_limit_exceeded. */
  rateLimit: boolean;
  retryAfterSec: number;
  /** GET .../stream returns 410 stream_expired. */
  streamExpired: boolean;
  /** New runs stay RUNNING so a follow-up is 409 agent_busy. */
  leaveRunsBusy: boolean;
  /** Cancel returns 409 run_not_cancellable. */
  runNotCancellable: boolean;
  /** Allow cancel of a finished run. Default matches the API: terminal runs are not cancellable. */
  cancelTerminal: boolean;
};

type RunStatus =
  | "CREATING"
  | "RUNNING"
  | "WAITING_FOR_BACKGROUND_WORK"
  | "FINISHED"
  | "ERROR"
  | "CANCELLED"
  | "EXPIRED";

type RunRec = {
  id: string;
  agentId: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  durationMs?: number;
  result?: string;
  cancellable: boolean;
};

type AgentRec = {
  id: string;
  name: string;
  status: "ACTIVE" | "IDLE" | "ARCHIVED";
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  latestRunId: string;
  repos: { url: string; startingRef?: string }[];
  workOnCurrentBranch: boolean;
  autoCreatePR: boolean;
  env: { type: string; name?: string };
  prompt: string;
  logText: string;
  /** True only when this process created the agent from POST /v1/agents. */
  launchedHere: boolean;
  runs: RunRec[];
};

export type MockHandle = {
  baseUrl: string;
  port: number;
  stop: () => void;
  reset: () => void;
  requests: () => RecordedRequest[];
  /** /v1 calls only (control routes are not included). */
  v1: () => RecordedRequest[];
  /** Extra foreign agents so a limit=100 list has a second page. */
  seedBulk: (count: number) => void;
  set: (patch: Partial<MockMode>) => void;
  mode: () => MockMode;
};

const DEFAULT_MODE: MockMode = {
  auth401: false,
  networkFailure: false,
  rateLimit: false,
  retryAfterSec: 3,
  streamExpired: false,
  leaveRunsBusy: false,
  runNotCancellable: false,
  cancelTerminal: false,
};

function nowIso(): string {
  return new Date().toISOString();
}

function authClass(header: string | null): AuthClass {
  if (!header || !header.trim()) return "absent";
  if (/^bearer\s+\S+/i.test(header.trim())) return "bearer";
  if (/^basic\s+\S+/i.test(header.trim())) return "basic";
  return "other";
}

function scrub(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((v) => scrub(v));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/authorization|api[_-]?key|token|secret|password/i.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = scrub(v);
      }
    }
    return out;
  }
  return value;
}

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers });
}

function error(status: number, code: string, message: string, headers?: Record<string, string>): Response {
  return json(status, { error: { code, message } }, headers);
}

function repoHostPath(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

function includeArchived(query: URLSearchParams): boolean {
  if (!query.has("includeArchived")) return true;
  const v = (query.get("includeArchived") || "").trim().toLowerCase();
  return v !== "false" && v !== "0" && v !== "no";
}

function limitOf(query: URLSearchParams): number {
  const raw = Number(query.get("limit"));
  if (!Number.isFinite(raw) || raw <= 0) return 20;
  return Math.min(100, Math.floor(raw));
}

function listItem(agent: AgentRec) {
  return {
    id: agent.id,
    name: agent.name,
    status: agent.status,
    env: agent.env,
    url: `https://cursor.com/agents/${agent.id}`,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    latestRunId: agent.latestRunId,
  };
}

function fullAgent(agent: AgentRec) {
  return {
    ...listItem(agent),
    repos: agent.repos,
    workOnCurrentBranch: agent.workOnCurrentBranch,
    autoCreatePR: agent.autoCreatePR,
    prompt: agent.prompt,
    result: agent.runs[0]?.result || "",
    summary: agent.prompt,
  };
}

function gitFor(agent: AgentRec) {
  const repo = agent.repos[0]?.url || "https://github.com/qa-homebase/widget";
  const branch = agent.workOnCurrentBranch
    ? agent.repos[0]?.startingRef || "qa-work"
    : `cursor/qa-${agent.id.replace(/[^a-z0-9]+/gi, "").slice(-6).toLowerCase()}`;
  return {
    branches: [
      {
        repoUrl: repoHostPath(repo),
        branch,
      },
    ],
  };
}

function runBody(agent: AgentRec, run: RunRec) {
  const terminal = ["FINISHED", "ERROR", "CANCELLED", "EXPIRED"].includes(run.status);
  return {
    id: run.id,
    agentId: run.agentId,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(terminal
      ? {
          durationMs: run.durationMs ?? 1200,
          result: run.result ?? "",
          git: gitFor(agent),
        }
      : {}),
  };
}

function activeRun(agent: AgentRec): RunRec | undefined {
  return agent.runs.find((r) =>
    r.status === "CREATING" || r.status === "RUNNING" || r.status === "WAITING_FOR_BACKGROUND_WORK",
  );
}

export function startMock(opts?: { port?: number }): MockHandle {
  let mode: MockMode = { ...DEFAULT_MODE };
  let seq = 0;
  let agents: AgentRec[] = [];
  const log: RecordedRequest[] = [];
  let server: ReturnType<typeof Bun.serve> | null = null;
  const port = opts?.port ?? 0;

  function seed(): void {
    seq = 0;
    const t = "2026-04-13T18:30:00.000Z";
    const planted = [PLANTED.promptLead, PLANTED.sk, PLANTED.ghp, PLANTED.akia, PLANTED.pem, PLANTED.jwt].join(" ");
    const foreign = (
      id: string,
      archived: boolean,
    ): AgentRec => {
      const run: RunRec = {
        id: `run-${id}`,
        agentId: id,
        status: "FINISHED",
        createdAt: t,
        updatedAt: t,
        durationMs: 2222,
        result: planted,
        cancellable: false,
      };
      return {
        id,
        name: archived ? "Foreign archived QA agent" : "Foreign QA agent",
        status: archived ? "ARCHIVED" : "IDLE",
        archived,
        createdAt: t,
        updatedAt: t,
        latestRunId: run.id,
        repos: [{ url: "https://github.com/qa-foreign/not-home-base", startingRef: "main" }],
        workOnCurrentBranch: false,
        autoCreatePR: false,
        env: { type: "cloud" },
        prompt: planted,
        logText: `foreign log ${planted}`,
        launchedHere: false,
        runs: [run],
      };
    };
    agents = [foreign("bc-foreign-qa-1", false), foreign("bc-foreign-qa-archived", true)];
  }

  function listen(): void {
    if (server) return;
    server = Bun.serve({
      port: serverPort,
      hostname: "127.0.0.1",
      fetch: (req) => onRequest(req),
    });
    serverPort = server.port;
  }

  function silence(): void {
    if (!server) return;
    server.stop(true);
    server = null;
  }

  let serverPort = port;

  async function onRequest(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method.toUpperCase();

    if (path.startsWith("/__qa/")) {
      return control(method, path);
    }

    let body: unknown = null;
    if (method !== "GET" && method !== "HEAD") {
      const text = await req.text();
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = { _unparsed: true };
        }
      }
    }
    const rawText = body == null ? "" : JSON.stringify(body);
    const storedBody =
      body == null ? null : scrub(JSON.parse(rawText.replaceAll(QA_KEY, "[redacted]")));
    const rec: RecordedRequest = {
      at: nowIso(),
      method,
      path,
      query: Object.fromEntries(url.searchParams.entries()),
      body: storedBody,
      auth: authClass(req.headers.get("authorization")),
      status: 0,
      leakedKey: rawText.includes(QA_KEY),
    };

    let res: Response;
    try {
      if (mode.rateLimit) {
        res = error(429, "rate_limit_exceeded", "Too many requests", {
          "Retry-After": String(mode.retryAfterSec),
        });
      } else if (mode.auth401 || rec.auth === "absent") {
        res = error(401, "unauthorized", "Invalid API key", {
          "WWW-Authenticate": "Basic realm=\"cursor\"",
        });
      } else {
        res = handle(method, path, url.searchParams, body);
      }
    } catch {
      res = error(500, "internal_error", "mock failed");
    }
    rec.status = res.status;
    log.push(rec);
    return res;
  }

  function control(method: string, path: string): Response {
    if (method === "POST" && path === "/__qa/reset") {
      reset();
      return json(200, { ok: true });
    }
    if (method === "GET" && path === "/__qa/requests") {
      return json(200, { requests: log });
    }
    if (method === "POST" && path === "/__qa/mode") {
      return json(200, { ok: true, mode });
    }
    return error(404, "not_found", "unknown control route");
  }

  function handle(method: string, path: string, query: URLSearchParams, body: unknown): Response {
    if (method === "GET" && path === "/v1/me") {
      return json(200, {
        apiKeyName: "qa-cloud-agents",
        createdAt: "2026-04-13T18:30:00.000Z",
        userId: 9001,
        userEmail: "qa-user@example.test",
        userFirstName: "Qa",
        userLastName: "Harness",
      });
    }
    if (method === "GET" && path === "/v1/models") {
      return json(200, {
        items: [
          {
            id: "composer-2",
            displayName: "Composer 2",
            aliases: ["composer-latest"],
            parameters: [],
            variants: [{ params: [], displayName: "Composer 2", isDefault: true }],
          },
        ],
      });
    }
    if (method === "GET" && path === "/v1/agents") {
      const newest = [...agents].sort((a, b) => {
        if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
        return a.id < b.id ? 1 : -1;
      });
      const visible = includeArchived(query) ? newest : newest.filter((a) => !a.archived);
      const limit = limitOf(query);
      const cursor = query.get("cursor") || "";
      let start = 0;
      if (cursor) {
        const idx = visible.findIndex((a) => a.id === cursor);
        start = idx >= 0 ? idx + 1 : visible.length;
      }
      const page = visible.slice(start, start + limit);
      const more = start + limit < visible.length;
      const payload: { items: ReturnType<typeof listItem>[]; nextCursor?: string } = {
        items: page.map(listItem),
      };
      if (more && page.length) payload.nextCursor = page[page.length - 1]!.id;
      return json(200, payload);
    }

    const agentPath = path.match(/^\/v1\/agents\/([^/]+)$/);
    if (agentPath && method === "GET") {
      const agent = agents.find((a) => a.id === decodeURIComponent(agentPath[1]!));
      if (!agent) return error(404, "agent_not_found", "Agent not found");
      return json(200, fullAgent(agent));
    }

    if (method === "POST" && path === "/v1/agents") {
      const raw = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const prompt = (raw.prompt && typeof raw.prompt === "object" ? raw.prompt : {}) as Record<string, unknown>;
      const text = String(prompt.text || "").trim();
      if (!text) return error(400, "validation_error", "prompt.text is required");
      const reposRaw = Array.isArray(raw.repos) ? raw.repos : [];
      const repos = reposRaw.map((r) => {
        const row = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
        return {
          url: String(row.url || ""),
          ...(row.startingRef ? { startingRef: String(row.startingRef) } : {}),
        };
      });
      if (repos.length && !repos[0]!.url) {
        return error(400, "validation_error", "repos[0].url is required");
      }
      seq += 1;
      const id = `bc-qa-${String(seq).padStart(4, "0")}`;
      const runId = `run-qa-${String(seq).padStart(4, "0")}`;
      const ts = nowIso();
      const busy = mode.leaveRunsBusy;
      const run: RunRec = {
        id: runId,
        agentId: id,
        status: busy ? "RUNNING" : "FINISHED",
        createdAt: ts,
        updatedAt: ts,
        durationMs: busy ? undefined : 1500,
        result: busy ? undefined : `qa finished ${text}`,
        cancellable: busy,
      };
      const workOnCurrentBranch = raw.workOnCurrentBranch === true;
      const autoCreatePR = raw.autoCreatePR === true;
      const agent: AgentRec = {
        id,
        name: String(raw.name || text).slice(0, 100),
        status: busy ? "ACTIVE" : "IDLE",
        archived: false,
        createdAt: ts,
        updatedAt: ts,
        latestRunId: runId,
        repos,
        workOnCurrentBranch,
        autoCreatePR,
        env:
          raw.env && typeof raw.env === "object"
            ? {
                type: String((raw.env as { type?: string }).type || "cloud"),
                ...((raw.env as { name?: string }).name
                  ? { name: String((raw.env as { name?: string }).name) }
                  : {}),
              }
            : { type: "cloud" },
        prompt: text,
        logText: `qa log for ${id}`,
        launchedHere: true,
        runs: [run],
      };
      agents.unshift(agent);
      return json(201, { agent: fullAgent(agent), run: runBody(agent, run) });
    }

    const runs = path.match(/^\/v1\/agents\/([^/]+)\/runs$/);
    if (runs && method === "POST") {
      const agent = agents.find((a) => a.id === decodeURIComponent(runs[1]!));
      if (!agent) return error(404, "agent_not_found", "Agent not found");
      if (activeRun(agent) || mode.leaveRunsBusy && agent.status === "ACTIVE") {
        return error(409, "agent_busy", "Agent already has an active run");
      }
      if (mode.leaveRunsBusy) {
        return error(409, "agent_busy", "Agent already has an active run");
      }
      const raw = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      if (raw.delivery === "steer") {
        return json(202, { delivery: "steered", runId: agent.latestRunId });
      }
      seq += 1;
      const ts = nowIso();
      const run: RunRec = {
        id: `run-qa-${String(seq).padStart(4, "0")}`,
        agentId: agent.id,
        status: "FINISHED",
        createdAt: ts,
        updatedAt: ts,
        durationMs: 900,
        result: "qa follow-up finished",
        cancellable: false,
      };
      agent.runs.unshift(run);
      agent.latestRunId = run.id;
      agent.updatedAt = ts;
      agent.status = "IDLE";
      return json(200, { run: runBody(agent, run) });
    }

    const oneRun = path.match(/^\/v1\/agents\/([^/]+)\/runs\/([^/]+)$/);
    if (oneRun && method === "GET") {
      const agent = agents.find((a) => a.id === decodeURIComponent(oneRun[1]!));
      if (!agent) return error(404, "agent_not_found", "Agent not found");
      const run = agent.runs.find((r) => r.id === decodeURIComponent(oneRun[2]!));
      if (!run) return error(404, "run_not_found", "Run not found");
      return json(200, runBody(agent, run));
    }

    const cancel = path.match(/^\/v1\/agents\/([^/]+)\/runs\/([^/]+)\/cancel$/);
    if (cancel && method === "POST") {
      const agent = agents.find((a) => a.id === decodeURIComponent(cancel[1]!));
      if (!agent) return error(404, "agent_not_found", "Agent not found");
      const run = agent.runs.find((r) => r.id === decodeURIComponent(cancel[2]!));
      if (!run) return error(404, "run_not_found", "Run not found");
      if (mode.runNotCancellable || (!run.cancellable && !mode.cancelTerminal)) {
        return error(409, "run_not_cancellable", "Run cannot be cancelled");
      }
      const ts = nowIso();
      run.status = "CANCELLED";
      run.updatedAt = ts;
      run.cancellable = false;
      run.durationMs = run.durationMs ?? 400;
      run.result = run.result ?? "cancelled";
      agent.status = "IDLE";
      agent.updatedAt = ts;
      return json(200, { id: run.id });
    }

    const stream = path.match(/^\/v1\/agents\/([^/]+)\/runs\/([^/]+)\/stream$/);
    if (stream && method === "GET") {
      const agent = agents.find((a) => a.id === decodeURIComponent(stream[1]!));
      if (!agent) return error(404, "agent_not_found", "Agent not found");
      const run = agent.runs.find((r) => r.id === decodeURIComponent(stream[2]!));
      if (!run) return error(404, "run_not_found", "Run not found");
      if (mode.streamExpired) {
        return error(410, "stream_expired", "Stream expired");
      }
      const git = gitFor(agent);
      const text = agent.logText || run.result || "";
      const sse = [
        `event: status`,
        `data: ${JSON.stringify({ runId: run.id, status: run.status })}`,
        ``,
        `id: 1713033000000-0`,
        `event: assistant`,
        `data: ${JSON.stringify({ text })}`,
        ``,
        `id: 1713033010000-0`,
        `event: result`,
        `data: ${JSON.stringify({
          runId: run.id,
          status: run.status,
          text: run.result ?? text,
          durationMs: run.durationMs ?? 1200,
          git,
        })}`,
        ``,
        `id: 1713033010000-1`,
        `event: done`,
        `data: {}`,
        ``,
      ].join("\n");
      return new Response(sse, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "X-Cursor-Stream-Retention-Seconds": "600",
          "cache-control": "no-cache",
        },
      });
    }

    return error(404, "not_found", `No mock route ${method} ${path}`);
  }

  function reset(): void {
    log.splice(0, log.length);
    mode = { ...DEFAULT_MODE, networkFailure: mode.networkFailure };
    seed();
    if (!mode.networkFailure) listen();
  }

  seed();
  listen();
  serverPort = server?.port ?? serverPort;

  return {
    get baseUrl() {
      return `http://127.0.0.1:${serverPort}`;
    },
    get port() {
      return serverPort;
    },
    stop() {
      silence();
    },
    reset,
    requests: () => log.slice(),
    v1: () => log.filter((r) => r.path.startsWith("/v1/")),
    seedBulk(count: number) {
      const t = "2026-04-12T18:00:00.000Z";
      for (let i = 0; i < count; i++) {
        const id = `bc-page-qa-${String(i).padStart(4, "0")}`;
        const run: RunRec = {
          id: `run-${id}`,
          agentId: id,
          status: "FINISHED",
          createdAt: t,
          updatedAt: t,
          durationMs: 10,
          result: "page",
          cancellable: false,
        };
        agents.push({
          id,
          name: id,
          status: "IDLE",
          archived: false,
          createdAt: t,
          updatedAt: t,
          latestRunId: run.id,
          repos: [{ url: "https://github.com/qa-page/widget", startingRef: "qa-work" }],
          workOnCurrentBranch: false,
          autoCreatePR: false,
          env: { type: "cloud" },
          prompt: "",
          logText: "",
          launchedHere: false,
          runs: [run],
        });
      }
    },
    mode: () => ({ ...mode }),
    set(patch) {
      mode = { ...mode, ...patch };
      if (patch.networkFailure === true) silence();
      if (patch.networkFailure === false) listen();
    },
  };
}
