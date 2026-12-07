/**
 * Talks to Home Base /api/cloud-agents routes and homebase_cloud_agent_* tools.
 * Route paths are discovered from the running app, then filled from contract.ts.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  errorCode,
  qaHome,
  readRes,
  repoRoot,
  type Session,
} from "./harness";
import {
  QA_BRANCH,
  QA_REPO,
} from "./markers";

type ToolDef = {
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<string> | string;
};

type Route = { method: string; path: string };

export type CloudRoutes = {
  all: Route[];
  collection: string;
  keyCheck: string;
  settings: string;
  scene: string;
  one: (id: string) => string;
  logs: (id: string) => string;
  follow: (id: string) => string;
  cancel: (id: string) => string;
};

export type ToolResult = {
  ok: boolean;
  missing: boolean;
  status: number;
  text: string;
  json: unknown;
  code: string;
};

const ORIGIN = "http://127.0.0.1";

export function discoverRoutes(app: { routes?: Route[] }): CloudRoutes {
  const all = (app.routes || []).filter((r) => /cloud-agent/i.test(r.path));
  const of = (method: string, pred: (path: string) => boolean) =>
    all.find((r) => r.method === method && pred(r.path))?.path || "";
  const collection =
    of("GET", (p) => /\/cloud-agents\/?$/.test(p)) ||
    of("POST", (p) => /\/cloud-agents\/?$/.test(p)) ||
    "/api/cloud-agents";
  const followPath = all.find((r) => /follow/i.test(r.path))?.path || "";
  const cancelPath = all.find((r) => /cancel/i.test(r.path))?.path || "";
  const logsPath = all.find((r) => /log/i.test(r.path))?.path || "";
  const onePath =
    all.find((r) => r.method === "GET" && /:id/.test(r.path) && !/follow|cancel|log|run|stream|setting|key/i.test(r.path))
      ?.path || "";
  const fill = (pattern: string, id: string, fallback: string) =>
    (pattern || fallback)
      .replaceAll(":id", encodeURIComponent(id))
      .replaceAll(":agentId", encodeURIComponent(id))
      .replaceAll("{id}", encodeURIComponent(id));
  return {
    all,
    collection,
    keyCheck:
      all.find((r) => /key/i.test(r.path))?.path ||
      "/api/cloud-agents/key-check",
    settings:
      all.find((r) => /setting/i.test(r.path))?.path ||
      "/api/cloud-agents/settings",
    scene: all.find((r) => /scene/i.test(r.path))?.path || "",
    one: (id) => fill(onePath, id, `${collection}/${id}`),
    logs: (id) => fill(logsPath, id, `${collection}/${id}/logs`),
    follow: (id) => fill(followPath, id, `${collection}/${id}/follow-up`),
    cancel: (id) => fill(cancelPath, id, `${collection}/${id}/cancel`),
  };
}

export function routes(): CloudRoutes {
  return discoverRoutes(qaHome().app as { routes?: Route[] });
}

export async function api(
  method: string,
  path: string,
  opts?: {
    session?: Session | null;
    body?: unknown;
    headers?: Record<string, string>;
    origin?: string | null;
    csrf?: boolean;
  },
): Promise<{ status: number; text: string; json: unknown }> {
  const session = opts?.session === undefined ? qaHome().session : opts.session;
  const headers: Record<string, string> = {
    ...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(opts?.headers || {}),
  };
  if (session) {
    headers.cookie = session.cookie;
    if (opts?.csrf !== false && method !== "GET" && method !== "HEAD") {
      headers["x-csrf-token"] = session.csrf;
    }
  }
  if (opts?.origin !== null && method !== "GET" && method !== "HEAD") {
    headers.origin = opts?.origin || ORIGIN;
  }
  const res = await qaHome().app.request(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
  return readRes(res);
}

export function launchBody(input: {
  prompt?: string;
  repoUrl?: string;
  branch?: string;
  autoCreatePR?: boolean;
  workOnCurrentBranch?: boolean;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    prompt: input.prompt ?? "qa-prompt-launch",
    repoUrl: input.repoUrl ?? QA_REPO,
    branch: input.branch ?? QA_BRANCH,
    autoCreatePR: input.autoCreatePR ?? false,
    workOnCurrentBranch: input.workOnCurrentBranch ?? false,
    repos: [{ url: input.repoUrl ?? QA_REPO, startingRef: input.branch ?? QA_BRANCH }],
    ...(input.extra || {}),
  };
}

export function settingsBody(input: {
  maxConcurrent?: number;
  maxPerDay?: number;
  repoAllowlist?: string[];
  aiProvider?: string;
}): Record<string, unknown> {
  return {
    maxConcurrent: input.maxConcurrent,
    maxPerDay: input.maxPerDay,
    repoAllowlist: input.repoAllowlist,
    aiProvider: input.aiProvider,
    allowlist: input.repoAllowlist,
    provider: input.aiProvider,
  };
}

export async function getSettings(): Promise<{ status: number; text: string; json: unknown }> {
  return api("GET", routes().settings);
}

export async function putSettings(input: {
  maxConcurrent?: number;
  maxPerDay?: number;
  repoAllowlist?: string[];
  aiProvider?: string;
}): Promise<{ status: number; text: string; json: unknown }> {
  const path = routes().settings;
  const body = settingsBody(input);
  const posted = await api("POST", path, { body });
  if (posted.status === 404 || posted.status === 405) {
    return api("PUT", path, { body });
  }
  return posted;
}

export async function setAiProvider(provider: string): Promise<{ how: string; status: number; code: string }> {
  const cloud = await putSettings({ aiProvider: provider });
  if (cloud.status >= 200 && cloud.status < 300) {
    return { how: `settings ${routes().settings}`, status: cloud.status, code: errorCode(cloud.json) };
  }
  const discovered = routes().all.find((r) => /provider/i.test(r.path) && r.method === "POST");
  if (discovered) {
    const res = await api("POST", discovered.path, { body: { aiProvider: provider, provider } });
    if (res.status >= 200 && res.status < 300) {
      return { how: discovered.path, status: res.status, code: "" };
    }
  }
  const hooked = await callProviderHook(provider);
  if (hooked) return { how: hooked, status: 200, code: "" };
  process.env.HOMEBASE_AI_PROVIDER = provider;
  process.env.AI_PROVIDER = provider;
  return {
    how: `env-only after HTTP ${cloud.status} ${errorCode(cloud.json)}`,
    status: cloud.status,
    code: errorCode(cloud.json),
  };
}

async function callProviderHook(provider: string): Promise<string | null> {
  const dir = join(repoRoot, "server/src");
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => /cloud/i.test(n) && n.endsWith(".ts"));
  } catch {
    return null;
  }
  for (const name of names) {
    const mod = (await import(`../../server/src/${name}`)) as Record<string, unknown>;
    for (const key of ["setAiProviderForTests", "setAiProvider", "_setAiProviderForTests"]) {
      const fn = mod[key];
      if (typeof fn === "function") {
        await (fn as (p: string) => unknown)(provider);
        return `${name}#${key}`;
      }
    }
  }
  return null;
}

export async function keyCheck(): Promise<{ status: number; text: string; json: unknown }> {
  const path = routes().keyCheck;
  const get = await api("GET", path);
  if (get.status !== 404 && get.status !== 405) return get;
  return api("POST", path, { body: {} });
}

export async function catalogs(): Promise<{ bot: string[]; mcp: string[]; http: string[] }> {
  const { buildHomebaseTools, buildMcpTools, MCP_FEATURE_DEFAULTS } = await import(
    "../../server/src/homebase_tools"
  );
  const features = { ...MCP_FEATURE_DEFAULTS } as Record<string, boolean>;
  for (const key of Object.keys(features)) features[key] = true;
  features.cloudAgents = true;
  features.cloud_agents = true;
  const botTools = buildHomebaseTools("qa-project", false, {}, "cursor") as Record<string, ToolDef>;
  const mcpTools = buildMcpTools(features as never) as Record<string, ToolDef>;
  const http = await mcpToolNames();
  return {
    bot: Object.keys(botTools).filter((n) => n.includes("cloud_agent")).sort(),
    mcp: Object.keys(mcpTools).filter((n) => n.includes("cloud_agent")).sort(),
    http: http.filter((n) => n.includes("cloud_agent")).sort(),
  };
}

function pick(names: string[], wanted: string[]): string | undefined {
  for (const name of wanted) if (names.includes(name)) return name;
  return names.find((n) => wanted.some((w) => n.endsWith(w)));
}

export async function toolName(kind: "list" | "status" | "logs" | "launch" | "follow" | "cancel" | "settings"): Promise<string | undefined> {
  const cat = await catalogs();
  const names = [...new Set([...cat.bot, ...cat.mcp, ...cat.http])];
  const table: Record<typeof kind, string[]> = {
    list: ["list"],
    status: ["status", "get"],
    logs: ["logs", "log"],
    launch: ["launch", "create", "start"],
    follow: ["follow_up", "followup", "follow"],
    cancel: ["cancel"],
    settings: ["settings", "setting", "caps", "allowlist"],
  };
  return pick(
    names,
    table[kind].map((s) => `homebase_cloud_agent_${s}`),
  );
}

function toolArgs(def: ToolDef | undefined, input: Record<string, unknown>): Record<string, unknown> {
  const props =
    (def?.parameters as { properties?: Record<string, { type?: string }> } | undefined)?.properties || {};
  const keys = Object.keys(props);
  const args: Record<string, unknown> = {};
  const take = (aliases: string[], value: unknown) => {
    if (value === undefined) return;
    const hit = keys.find((k) => aliases.includes(k));
    if (hit) args[hit] = value;
    else if (keys.length === 0) args[aliases[0]!] = value;
  };
  take(["prompt", "text", "instruction", "message"], input.prompt);
  take(["repoUrl", "repo", "repository", "url"], input.repoUrl);
  take(["branch", "startingRef", "ref", "workBranch"], input.branch);
  take(["autoCreatePR", "createPr"], input.autoCreatePR);
  take(["workOnCurrentBranch"], input.workOnCurrentBranch);
  take(["id", "agentId", "agent_id"], input.agentId);
  if (keys.includes("repos") && input.repoUrl) {
    args.repos = [{ url: input.repoUrl, startingRef: input.branch }];
  }
  const promptProp = props.prompt;
  if (promptProp?.type === "object" && input.prompt) args.prompt = { text: input.prompt };
  if (input.extra && typeof input.extra === "object") Object.assign(args, input.extra);
  if (keys.length === 0) {
    if (input.prompt !== undefined && args.prompt === undefined) args.prompt = input.prompt;
    if (input.repoUrl !== undefined && args.repoUrl === undefined) args.repoUrl = input.repoUrl;
    if (input.branch !== undefined && args.branch === undefined) args.branch = input.branch;
  }
  return args;
}

function parseTool(text: string, status = 200): ToolResult {
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { text };
  }
  const code = errorCode(json);
  const okFlag =
    json && typeof json === "object" && "ok" in (json as Record<string, unknown>)
      ? (json as { ok?: boolean }).ok !== false
      : status < 400 && !code;
  return { ok: okFlag && !code, missing: false, status, text, json, code };
}

function parseThrown(e: unknown): ToolResult {
  const status = typeof (e as { status?: number })?.status === "number" ? (e as { status: number }).status : 500;
  const message = e instanceof Error ? e.message : String(e);
  let json: unknown = null;
  try {
    json = JSON.parse(message);
  } catch {
    json = { message };
  }
  return { ok: false, missing: false, status, text: message, json, code: errorCode(json) };
}

async function defs(surface: "bot" | "mcp"): Promise<Record<string, ToolDef>> {
  const { buildHomebaseTools, buildMcpTools, MCP_FEATURE_DEFAULTS } = await import(
    "../../server/src/homebase_tools"
  );
  if (surface === "bot") {
    return buildHomebaseTools("qa-project", false, {}, "cursor") as Record<string, ToolDef>;
  }
  const features = { ...MCP_FEATURE_DEFAULTS } as Record<string, boolean>;
  for (const key of Object.keys(features)) features[key] = true;
  features.cloudAgents = true;
  return buildMcpTools(features as never) as Record<string, ToolDef>;
}

export async function callTool(
  surface: "bot" | "mcp",
  name: string,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const table = await defs(surface);
  const def = table[name];
  if (!def) return { ok: false, missing: true, status: 404, text: "", json: null, code: "missing_tool" };
  const args = toolArgs(def, input);
  try {
    if (surface === "mcp") {
      const { mcpRequestContext } = await import("../../server/src/mcp_context");
      const text = await mcpRequestContext.run(
        { actorId: "qa-mcp", actorLabel: "qa-mcp" },
        () => def.execute(args),
      );
      return parseTool(String(text));
    }
    return parseTool(String(await def.execute(args)));
  } catch (e) {
    return parseThrown(e);
  }
}

export async function callMcpHttp(name: string, input: Record<string, unknown>): Promise<ToolResult> {
  const table = await defs("mcp");
  const args = toolArgs(table[name], input);
  const { mintMcpToken, saveMcpServer, mcpServerFeatures } = await import("../../server/src/mcp_server");
  const { MCP_FEATURE_DEFAULTS } = await import("../../server/src/homebase_tools");
  const features = { ...MCP_FEATURE_DEFAULTS, ...mcpServerFeatures() } as Record<string, boolean>;
  for (const key of Object.keys(features)) features[key] = true;
  features.cloudAgents = true;
  saveMcpServer({ enabled: true, features: features as never });
  const token = mintMcpToken("qa-cloud-agents").token;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const send = async (body: unknown) => {
    const res = await qaHome().app.request(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
    return readRes(res);
  };
  const listed = await send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  if (listed.status === 200 && !/not initialized|initialize/i.test(listed.text)) {
    return toolFromRpc(listed.text, listed.status);
  }
  await send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "qa-cloud-agents", version: "0" },
    },
  });
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const called = await send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
  return toolFromRpc(called.text, called.status);
}

function toolFromRpc(text: string, status: number): ToolResult {
  const data = parseRpc(text);
  const result = (data?.result || data) as { content?: { text?: string }[]; isError?: boolean } | undefined;
  const inner = result?.content?.map((c) => c.text || "").join("\n") || text;
  const parsed = parseTool(inner, status);
  if (result?.isError) parsed.ok = false;
  return parsed;
}

function parseRpc(text: string): { result?: { content?: { text?: string }[]; isError?: boolean; tools?: { name: string }[] } } | null {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    /* sse */
  }
  const blocks = trimmed.split("\n\n");
  for (const block of blocks) {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!data) continue;
    try {
      return JSON.parse(data);
    } catch {
      /* next */
    }
  }
  return null;
}

async function mcpToolNames(): Promise<string[]> {
  try {
    const { mintMcpToken, saveMcpServer } = await import("../../server/src/mcp_server");
    const { MCP_FEATURE_DEFAULTS } = await import("../../server/src/homebase_tools");
    const features = { ...MCP_FEATURE_DEFAULTS } as Record<string, boolean>;
    for (const key of Object.keys(features)) features[key] = true;
    features.cloudAgents = true;
    saveMcpServer({ enabled: true, features: features as never });
    const token = mintMcpToken("qa-cloud-agents-list").token;
    const res = await qaHome().app.request(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    const read = await readRes(res);
    const rpc = parseRpc(read.text);
    return (rpc?.result?.tools || []).map((t) => t.name);
  } catch {
    return [];
  }
}

export function findAgentId(body: unknown): string {
  const text = JSON.stringify(body ?? "");
  const owned = text.match(/bc-qa-[A-Za-z0-9-]+/);
  if (owned) return owned[0];
  const any = text.match(/bc-[A-Za-z0-9-]+/);
  return any?.[0] || "";
}

export function mockCreates(): { body: Record<string, unknown>; path: string }[] {
  return qaHome()
    .mock.v1()
    .filter((r) => r.method === "POST" && r.path === "/v1/agents")
    .map((r) => ({ body: (r.body || {}) as Record<string, unknown>, path: r.path }));
}
