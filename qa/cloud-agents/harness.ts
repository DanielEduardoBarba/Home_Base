/**
 * Boots an isolated Home Base (temp HOMEBASE_HOME) and the local Cursor mock.
 * Import this before any server module. Never calls api.cursor.com.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BASE_URL_ENV_NAMES, PLANTED_MARKERS, QA_KEY, QA_PASSWORD } from "./markers";
import { startMock, type MockHandle, type RecordedRequest } from "./mock/cursor-api";

export const repoRoot = resolve(import.meta.dir, "../..");
export const qaRoot = mkdtempSync(join(tmpdir(), "hb-qa-cloud-agents-"));
export const qaRuntime = join(qaRoot, ".runtime");
mkdirSync(qaRuntime, { recursive: true });

process.env.HOMEBASE_HOME = qaRoot;
process.env.HOMEBASE_RUNTIME = qaRuntime;
process.env.HOMEBASE_BIND = "127.0.0.1";
delete process.env.HOMEBASE_TRUSTED_PROXIES;
process.env.CURSOR_API_KEY = QA_KEY;
process.env.CURSOR_MODEL = "composer-2";

const realFetch = globalThis.fetch.bind(globalThis);
export const blockedRealCursor: string[] = [];

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const href = requestUrl(input);
  let host = "";
  try {
    host = new URL(href).host;
  } catch {
    host = "";
  }
  if (host === "api.cursor.com") {
    blockedRealCursor.push(href.split("?")[0] || href);
    throw new Error("qa harness blocked a call to api.cursor.com");
  }
  return realFetch(input, init);
};

export type Session = { cookie: string; csrf: string; token: string };

export type Started = {
  app: {
    request: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>;
  };
  mock: MockHandle;
  session: Session;
  captured: string[];
};

let started: Started | null = null;

export function qaHome(): Started {
  if (!started) throw new Error("call startQa() first");
  return started;
}

export function discoverBaseEnvNames(): string[] {
  const names = new Set<string>(BASE_URL_ENV_NAMES);
  const extra = (process.env.QA_EXTRA_BASE_ENV || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const name of extra) names.add(name);
  const dir = join(repoRoot, "server/src");
  const files = walkTs(dir);
  const text = files.map((f) => readFileSync(f, "utf8")).join("\n");
  for (const match of text.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
    const name = match[1] || "";
    if (/CURSOR|CLOUD_AGENT|AGENTS_API|API_BASE|AGENT_API/.test(name)) names.add(name);
  }
  return [...names];
}

export function hardcodedCursorApiFiles(): string[] {
  const hits: string[] = [];
  for (const file of walkTs(join(repoRoot, "server/src"))) {
    const text = readFileSync(file, "utf8");
    if (text.includes("api.cursor.com")) hits.push(file.slice(repoRoot.length + 1));
  }
  return hits;
}

function walkTs(dir: string): string[] {
  const out: string[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const path = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.isDirectory()) out.push(...walkTs(path));
    else if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

export function pointBaseUrl(baseUrl: string): string[] {
  const names = discoverBaseEnvNames();
  for (const name of names) process.env[name] = baseUrl;
  return names;
}

export async function startQa(): Promise<Started> {
  if (started) return started;
  const mock = startMock();
  const names = pointBaseUrl(mock.baseUrl);
  process.env.QA_MOCK_BASE_URL = mock.baseUrl;
  process.env.QA_BASE_ENV_NAMES = names.join(",");
  const { app } = await import("../../server/src/app");
  const auth = await import("../../server/src/auth");
  const legal = await import("../../server/src/legal_state");
  const identity = await import("../../server/src/server_identity");
  if (!legal.isLegalAccepted()) legal.acceptLegal(legal.LEGAL_DOC_VERSION);
  if (!auth.passwordIsSet()) auth.bootstrapPassword(QA_PASSWORD);
  identity.saveIdentity("Dan");
  const session = await login(app);
  started = { app, mock, session, captured: [] };
  return started;
}

export async function stopQa(): Promise<void> {
  started?.mock.stop();
  started = null;
}

function setCookieLines(res: Response): string[] {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

async function login(app: Started["app"]): Promise<Session> {
  const res = await app.request(
    new Request("http://127.0.0.1/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1" },
      body: JSON.stringify({ password: QA_PASSWORD }),
    }),
  );
  const text = await res.text();
  if (res.status !== 200) throw new Error(`login failed status ${res.status}`);
  const body = JSON.parse(text) as { csrfToken?: string; token?: string };
  const cookie = setCookieLines(res)
    .map((line) => line.split(";")[0])
    .filter(Boolean)
    .join("; ");
  if (!cookie || !body.csrfToken || !body.token) throw new Error("login did not return a session");
  return { cookie, csrf: body.csrfToken, token: body.token };
}

export async function readRes(res: Response): Promise<{ status: number; text: string; json: unknown }> {
  const text = await res.text();
  qaHome().captured.push(text);
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

export function errorCode(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const o = body as Record<string, unknown>;
  const detail = o.detail;
  if (detail && typeof detail === "object") {
    const code = (detail as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  const err = o.error;
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  if (typeof o.code === "string") return o.code;
  return "";
}

export function containsMarker(text: string): boolean {
  if (text.includes(QA_KEY)) return true;
  return PLANTED_MARKERS.some((m) => text.includes(m));
}

export function containsKey(text: string): boolean {
  return text.includes(QA_KEY);
}

export function runtimeText(): string {
  const chunks: string[] = [];
  const walk = (dir: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(path);
        continue;
      }
      if (st.size > 2_000_000) continue;
      if (!/\.(log|json|jsonl|txt)$/.test(name) && name !== "trace") continue;
      try {
        chunks.push(readFileSync(path, "utf8"));
      } catch {
        /* unreadable */
      }
    }
  };
  walk(qaRuntime);
  return chunks.join("\n");
}

export function v1Since(mock: MockHandle, n: number): RecordedRequest[] {
  return mock.v1().slice(n);
}

export function markV1(mock: MockHandle): number {
  return mock.v1().length;
}

const evidencePath = process.env.QA_EVIDENCE_PATH || "/tmp/qa-cloud-agents-evidence.jsonl";

export function record(id: string, pass: boolean, evidence: string): void {
  const line = JSON.stringify({
    id,
    pass,
    evidence: evidence.slice(0, 800),
    at: new Date().toISOString(),
  });
  appendFileSync(evidencePath, line + "\n");
}

export async function check(id: string, fn: () => Promise<string>): Promise<void> {
  try {
    const evidence = await fn();
    record(id, true, evidence);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    record(id, false, message.slice(0, 800));
    throw e;
  }
}
