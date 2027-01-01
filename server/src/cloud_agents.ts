/**
 * Cursor Cloud Agents (public beta, https://api.cursor.com).
 * Not part of cursor jobs. No Factory module.
 *
 * The server key is loadCursorApiKey() — the same key @cursor/sdk uses.
 * Whether that key can list agents is unknown until runCloudAgentKeyCheck
 * records a real HTTP 200. This module never prints the key.
 *
 * Whether agents started outside this API appear in GET /v1/agents is
 * unverified. The scene pages that list and shows whatever it returns.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { HttpError } from "./auth";
import { loadCursorApiKey } from "./secrets_vault";
import { scrubAllInjectedSecretValues } from "./bot_secrets";
import { redactSecrets } from "./redact";
import { recordActivity, type ActivitySource } from "./activity_audit";
import { requestApproval } from "./approvals";
import { getBotsSettings, setBotsSettings } from "./bots";
import type { Hono } from "hono";
import type { Context } from "hono";
import { assertSameOrigin, readJson, requireAuth } from "./http";
import { assertCsrf } from "./session_cookie";
import { gitSpawnEnv } from "./git_env";

const API = "https://api.cursor.com";
const STORE_PATH = () => join(RUNTIME_DIR, "cloud_agents.json");
const BASE_PROTECTED = ["development", "development_grok", "main", "master"] as const;
const MAX_CONCURRENT_LIMIT = 10;
const MAX_PER_DAY_LIMIT = 50;

const FOLLOWUP_SCOPE_KEYS = [
  "repoUrl",
  "repo",
  "repos",
  "startingRef",
  "autoCreatePR",
  "workOnCurrentBranch",
  "env",
  "envVars",
  "mcpServers",
  "mode",
  "delivery",
  "branch",
  "branchName",
  "head",
  "targetBranch",
] as const;

const HEAD_KEYS = ["branch", "branchName", "head", "targetBranch", "startingRef"] as const;

export type Actor = "human" | "bot" | "mcp";
export type KeyCheck = "unknown" | "pass" | "fail";
export type KeyKind = "user" | "service" | "unauthorized" | null;

export class CloudAgentError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message?: string) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

type Spend = { at: number; kind: "launch" | "followup"; actor: "bot" | "mcp" };

type BranchRef = { repoUrl: string; branch: string; prUrl?: string };

type LocalAgent = {
  id: string;
  runId: string;
  name: string;
  repoUrl: string;
  startingRef: string;
  prompt: string;
  model: string;
  status: string;
  runStatus: string;
  url: string;
  createdAt: number;
  actor: Actor;
  result: string;
  durationMs?: number;
  branches: BranchRef[];
};

type Settings = {
  maxConcurrent: number;
  maxPerDay: number;
  repoAllowlist: string[];
  protectedExtras: string[];
  keyCheck: KeyCheck;
  keyKind: KeyKind;
};

type Store = {
  version: 1;
  settings: Settings;
  agents: LocalAgent[];
  spend: Spend[];
};

type FetchInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};

type CursorFetch = (url: string, init?: FetchInit) => Promise<Response>;

type RemoteRefs = { heads: string[]; tags: string[] };
type LsRemoteFn = (repoUrl: string) => Promise<RemoteRefs> | RemoteRefs;

let fetchImpl: CursorFetch = (url, init) => globalThis.fetch(url, init);
let keyOverride: string | null | undefined;
let nowOverride: number | null = null;
let lsRemoteOverride: LsRemoteFn | null = null;

const LS_REMOTE_TIMEOUT_MS = 8000;

export function _setCloudAgentFetchForTests(fn: CursorFetch | null): void {
  fetchImpl = fn || ((url, init) => globalThis.fetch(url, init));
}

/** Test seam. Does not read or write CURSOR_API_KEY. undefined = real loader. */
export function _setCloudAgentKeyForTests(key: string | null | undefined): void {
  keyOverride = key;
}

export function _setCloudAgentNowForTests(ms: number | null): void {
  nowOverride = ms;
}

/** Test seam for `git ls-remote`. null uses the real git lookup. */
export function _setCloudAgentLsRemoteForTests(fn: LsRemoteFn | null): void {
  lsRemoteOverride = fn;
}

export function _resetCloudAgentsForTests(): void {
  keyOverride = undefined;
  nowOverride = null;
  lsRemoteOverride = null;
  fetchImpl = (url, init) => globalThis.fetch(url, init);
  const path = STORE_PATH();
  if (existsSync(path)) {
    try {
      unlinkSync(path);
    } catch {
      /* ignore */
    }
  }
}

function now(): number {
  return nowOverride ?? Date.now();
}

function cursorKey(): string {
  if (keyOverride !== undefined) return (keyOverride || "").trim();
  try {
    return (loadCursorApiKey() || "").trim();
  } catch {
    return "";
  }
}

/** scrubAllInjectedSecretValues, then redactSecrets. Never call scrubText. */
export function scrubCloudText(text: string): string {
  let s = String(text ?? "");
  const key = cursorKey();
  if (key && key.length >= 4 && s.includes(key)) s = s.split(key).join("[redacted]");
  s = scrubAllInjectedSecretValues(s);
  s = redactSecrets(s);
  return s;
}

function scrubDeep(value: unknown): unknown {
  if (typeof value === "string") return scrubCloudText(value);
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/key|authorization|token|secret|password/i.test(k)) {
        out[k] = "[redacted]";
        continue;
      }
      out[k] = scrubDeep(v);
    }
    return out;
  }
  return value;
}

function defaultSettings(): Settings {
  return {
    maxConcurrent: 0,
    maxPerDay: 0,
    repoAllowlist: [],
    protectedExtras: [],
    keyCheck: "unknown",
    keyKind: null,
  };
}

function emptyStore(): Store {
  return { version: 1, settings: defaultSettings(), agents: [], spend: [] };
}

function readStore(): Store {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  if (!existsSync(path)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    const settings = { ...defaultSettings(), ...(raw.settings || {}) };
    settings.maxConcurrent = clampCap(settings.maxConcurrent, MAX_CONCURRENT_LIMIT, 0);
    settings.maxPerDay = clampCap(settings.maxPerDay, MAX_PER_DAY_LIMIT, 0);
    settings.repoAllowlist = Array.isArray(settings.repoAllowlist)
      ? settings.repoAllowlist.map((u) => normalizeRepoUrl(String(u))).filter((u): u is string => Boolean(u))
      : [];
    settings.protectedExtras = Array.isArray(raw.settings?.protectedExtras)
      ? raw.settings!.protectedExtras.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 20)
      : [];
    if (settings.keyCheck !== "pass" && settings.keyCheck !== "fail") settings.keyCheck = "unknown";
    if (settings.keyKind !== "user" && settings.keyKind !== "service" && settings.keyKind !== "unauthorized") {
      settings.keyKind = null;
    }
    return {
      version: 1,
      settings,
      agents: Array.isArray(raw.agents) ? raw.agents : [],
      spend: Array.isArray(raw.spend) ? raw.spend : [],
    };
  } catch {
    return emptyStore();
  }
}

function writeStore(store: Store): void {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const path = STORE_PATH();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

function clampCap(n: unknown, max: number, fallback: number): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(v)));
}

export function normalizeRepoUrl(raw: string): string | null {
  const s = String(raw || "").trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    let path = u.pathname.replace(/\/+$/, "");
    if (path.toLowerCase().endsWith(".git")) path = path.slice(0, -4);
    return `${u.protocol}//${u.host.toLowerCase()}${path}`;
  } catch {
    return null;
  }
}

export function normalizeAiProvider(raw: unknown): string {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "cursor";
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(s)) return "cursor";
  return s;
}

export function getAiProvider(): string {
  try {
    return normalizeAiProvider(getBotsSettings().aiProvider);
  } catch {
    return "cursor";
  }
}

export function cloudAgentsEnabled(): boolean {
  return getAiProvider() === "cursor";
}

function protectedSet(extras: string[]): Set<string> {
  const out = new Set<string>();
  for (const name of [...BASE_PROTECTED, ...extras]) {
    const s = String(name || "").trim().toLowerCase();
    if (s) out.add(s);
  }
  return out;
}

function authHeaders(): Record<string, string> {
  const key = cursorKey();
  const token = Buffer.from(`${key}:`).toString("base64");
  return { authorization: `Basic ${token}`, accept: "application/json" };
}

function sourceFor(actor: Actor): ActivitySource {
  if (actor === "mcp") return "mcp";
  if (actor === "human") return "web";
  return "system";
}

function audit(
  kind: string,
  summary: string,
  detail: Record<string, unknown> | undefined,
  actor: Actor,
): void {
  recordActivity({
    source: sourceFor(actor),
    kind,
    summary: scrubCloudText(summary).slice(0, 400),
    detail: detail ? (scrubDeep(detail) as Record<string, unknown>) : undefined,
    actor,
  });
}

function deny(code: string, status: number, actor: Actor, summary?: string): never {
  const safe = scrubCloudText(summary || `Cloud agent refused (${code})`).replace(/\s+/g, " ").trim().slice(0, 400);
  audit("cloud_agent_denied", safe || `Cloud agent refused (${code})`, { code }, actor);
  throw new CloudAgentError(status, code, code === "branch_lookup_failed" ? safe || "git ls-remote failed" : undefined);
}

function requireProvider(actor: Actor): void {
  if (!cloudAgentsEnabled()) deny("provider_not_cursor", 403, actor, "Cloud Agents provider is not cursor");
}

function requireKeyPass(actor: Actor): void {
  const { keyCheck } = readStore().settings;
  if (keyCheck !== "pass") {
    deny("key_unverified", 403, actor, "Cloud Agents key check is not pass");
  }
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function spentOn(store: Store, ms: number): number {
  const day = utcDay(ms);
  return store.spend.filter((s) => utcDay(s.at) === day).length;
}

const TERMINAL_RUN = new Set([
  "FINISHED",
  "COMPLETED",
  "CANCELLED",
  "CANCELED",
  "FAILED",
  "ERROR",
  "EXPIRED",
  "IDLE",
  "ARCHIVED",
]);

function isNonTerminal(agent: LocalAgent): boolean {
  const run = String(agent.runStatus || "").toUpperCase();
  const status = String(agent.status || "").toUpperCase();
  if (status === "ARCHIVED" || status === "IDLE") return false;
  if (run && TERMINAL_RUN.has(run)) return false;
  return status === "ACTIVE" || run === "RUNNING" || run === "CREATING" || run === "PENDING";
}

/** Bot and MCP launches only. Human UI launches do not count. */
function activeBotCount(store: Store): number {
  return store.agents.filter((a) => a.actor !== "human" && isNonTerminal(a)).length;
}

function statusLabel(status: string): string {
  const s = String(status || "").toUpperCase();
  if (s === "ARCHIVED") return "Archived";
  if (s === "ACTIVE") return "Active";
  if (s === "IDLE") return "Idle";
  return status || "Unknown";
}

function runtimeLabel(agent: { createdAt?: number; durationMs?: number }, at = now()): string {
  if (typeof agent.durationMs === "number" && agent.durationMs >= 0) {
    return `${Math.round(agent.durationMs / 1000)}s`;
  }
  if (!agent.createdAt) return "";
  const sec = Math.max(0, Math.floor((at - agent.createdAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h`;
}

export type PublicAgent = {
  id: string;
  name: string;
  status: string;
  statusLabel: string;
  archived: boolean;
  repoUrl: string;
  startingRef: string;
  branch: string;
  branches: BranchRef[];
  model: string;
  prompt: string;
  result: string;
  summary: string;
  /** Latest run id when the account payload included one. */
  runId?: string;
  runtime: string;
  prUrl: string;
  url: string;
  createdAt: number;
  homebase: boolean;
  actor?: Actor;
};

function branchOf(branches: BranchRef[] | undefined): string {
  const hit = (branches || []).find((b) => String(b.branch || "").trim());
  return hit ? hit.branch : "";
}

function prOf(branches: BranchRef[] | undefined): string {
  const hit = (branches || []).find((b) => String(b.prUrl || "").trim());
  return hit?.prUrl || "";
}

function toPublic(agent: LocalAgent, live?: Partial<LocalAgent> & { summary?: string }): PublicAgent {
  const status = String(live?.status || agent.status || "");
  const branches = live?.branches?.length ? live.branches : agent.branches || [];
  const createdAt = agent.createdAt || live?.createdAt || 0;
  return {
    id: agent.id,
    name: scrubCloudText(agent.name || live?.name || agent.id),
    status,
    statusLabel: statusLabel(status),
    archived: status.toUpperCase() === "ARCHIVED",
    repoUrl: agent.repoUrl || live?.repoUrl || "",
    startingRef: agent.startingRef || "",
    branch: branchOf(branches),
    branches: branches.map((b) => ({
      repoUrl: b.repoUrl,
      branch: b.branch,
      ...(b.prUrl ? { prUrl: scrubCloudText(b.prUrl) } : {}),
    })),
    model: agent.model || "default",
    prompt: scrubCloudText(agent.prompt || ""),
    result: scrubCloudText(live?.result || agent.result || ""),
    summary: scrubCloudText(live?.summary || ""),
    runtime: runtimeLabel({
      createdAt,
      durationMs: live?.durationMs ?? agent.durationMs,
    }),
    prUrl: scrubCloudText(prOf(branches)),
    url: scrubCloudText(agent.url || live?.url || ""),
    createdAt,
    homebase: true,
    actor: agent.actor,
  };
}

type RemotePick = {
  id: string;
  name: string;
  status: string;
  url: string;
  createdAt: number;
  latestRunId: string;
  repoUrl: string;
  startingRef: string;
  prompt: string;
  result: string;
  summary: string;
};

function wireText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { text?: unknown }).text === "string") {
    return String((value as { text: string }).text);
  }
  return "";
}

/** Documented list/status fields, plus prompt, result, and summary when the payload has them. */
function pickRemote(raw: unknown): RemotePick | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = String(o.id || "").trim();
  if (!id) return null;
  let repoUrl = "";
  let startingRef = "";
  const repos = Array.isArray(o.repos) ? o.repos : [];
  const first = repos[0];
  if (first && typeof first === "object") {
    const r = first as Record<string, unknown>;
    repoUrl = normalizeRepoUrl(String(r.url || "")) || String(r.url || "");
    startingRef = String(r.startingRef || "");
  }
  const created = Date.parse(String(o.createdAt || ""));
  return {
    id,
    name: String(o.name || id),
    status: String(o.status || ""),
    url: String(o.url || ""),
    createdAt: Number.isFinite(created) ? created : 0,
    latestRunId: String(o.latestRunId || ""),
    repoUrl,
    startingRef,
    prompt: wireText(o.prompt),
    result: wireText(o.result),
    summary: wireText(o.summary),
  };
}

function remotePublic(remote: RemotePick, local?: LocalAgent): PublicAgent {
  if (local) {
    return toPublic(local, {
      status: remote.status || local.status,
      url: remote.url || local.url,
      name: local.name || remote.name,
      repoUrl: local.repoUrl || remote.repoUrl,
    });
  }
  return {
    id: remote.id,
    name: scrubCloudText(remote.name || remote.id),
    status: remote.status,
    statusLabel: statusLabel(remote.status),
    archived: remote.status.toUpperCase() === "ARCHIVED",
    repoUrl: remote.repoUrl,
    startingRef: remote.startingRef,
    branch: "",
    branches: [],
    model: "",
    prompt: scrubCloudText(remote.prompt),
    result: scrubCloudText(remote.result),
    summary: scrubCloudText(remote.summary),
    runId: remote.latestRunId || undefined,
    runtime: runtimeLabel({ createdAt: remote.createdAt }),
    prUrl: "",
    url: scrubCloudText(remote.url),
    createdAt: remote.createdAt,
    homebase: false,
  };
}

async function mapCursorError(res: Response): Promise<{ status: number; code: string }> {
  let code = "";
  try {
    const body = (await res.json()) as { error?: { code?: string }; code?: string };
    code = String(body?.error?.code || body?.code || "");
  } catch {
    code = "";
  }
  if (res.status === 401 || code === "unauthorized") return { status: 401, code: "cursor_unauthorized" };
  if (res.status === 429 || code === "rate_limit_exceeded") return { status: 429, code: "rate_limited" };
  if (res.status === 409 && code === "agent_busy") return { status: 409, code: "agent_busy" };
  if (res.status === 409 && (code === "run_not_cancellable" || code === "run_not_cancellable")) {
    return { status: 409, code: "run_not_cancellable" };
  }
  if (res.status === 409) return { status: 409, code: code || "conflict" };
  return { status: res.status >= 400 ? res.status : 502, code: "cursor_error" };
}

export function cloudAgentsHealth(): { ok: boolean; keyCheck: KeyCheck; keyKind: KeyKind } {
  const { keyCheck, keyKind } = readStore().settings;
  return { ok: keyCheck === "pass", keyCheck, keyKind };
}

export type SettingsPublic = {
  maxConcurrent: number;
  maxPerDay: number;
  repoAllowlist: string[];
  protectedBranches: string[];
  protectedExtras: string[];
  aiProvider: string;
  keyCheck: KeyCheck;
  keyKind: KeyKind;
  active: number;
  spentToday: number;
};

export function getCloudAgentSettings(): SettingsPublic {
  const store = readStore();
  const protectedBranches = [...protectedSet(store.settings.protectedExtras)];
  return {
    maxConcurrent: store.settings.maxConcurrent,
    maxPerDay: store.settings.maxPerDay,
    repoAllowlist: [...store.settings.repoAllowlist],
    protectedBranches,
    protectedExtras: [...store.settings.protectedExtras],
    aiProvider: getAiProvider(),
    keyCheck: store.settings.keyCheck,
    keyKind: store.settings.keyKind,
    active: activeBotCount(store),
    spentToday: spentOn(store, now()),
  };
}

export function updateCloudAgentSettings(patch: Record<string, unknown>, actor: Actor): SettingsPublic {
  if (actor !== "human") throw new CloudAgentError(403, "human_only");
  const store = readStore();
  const prev = store.settings;
  let maxConcurrent = prev.maxConcurrent;
  let maxPerDay = prev.maxPerDay;
  if (patch.maxConcurrent !== undefined) {
    const n = Number(patch.maxConcurrent);
    if (!Number.isInteger(n) || n < 0 || n > MAX_CONCURRENT_LIMIT) {
      throw new CloudAgentError(400, "invalid_cap");
    }
    maxConcurrent = n;
  }
  if (patch.maxPerDay !== undefined) {
    const n = Number(patch.maxPerDay);
    if (!Number.isInteger(n) || n < 0 || n > MAX_PER_DAY_LIMIT) {
      throw new CloudAgentError(400, "invalid_cap");
    }
    maxPerDay = n;
  }
  const raises = maxConcurrent > prev.maxConcurrent || maxPerDay > prev.maxPerDay;
  if (raises && actor !== "human") throw new CloudAgentError(403, "human_only");
  if (patch.repoAllowlist !== undefined) {
    if (!Array.isArray(patch.repoAllowlist)) throw new CloudAgentError(400, "invalid_allowlist");
    const next: string[] = [];
    for (const item of patch.repoAllowlist) {
      const n = normalizeRepoUrl(String(item || ""));
      if (!n) throw new CloudAgentError(400, "invalid_allowlist");
      if (!next.includes(n)) next.push(n);
    }
    store.settings.repoAllowlist = next;
  }
  if (patch.protectedExtras !== undefined || patch.protectedBranches !== undefined) {
    const raw = patch.protectedExtras !== undefined ? patch.protectedExtras : patch.protectedBranches;
    if (!Array.isArray(raw)) throw new CloudAgentError(400, "invalid_branches");
    const base = new Set(BASE_PROTECTED.map((b) => b.toLowerCase()));
    const extras: string[] = [];
    for (const item of raw) {
      const name = String(item || "").trim();
      if (!name || name.length > 80) continue;
      if (base.has(name.toLowerCase())) continue;
      if (!extras.some((e) => e.toLowerCase() === name.toLowerCase())) extras.push(name);
    }
    store.settings.protectedExtras = extras.slice(0, 20);
  }
  if (patch.aiProvider !== undefined) {
    setBotsSettings({ aiProvider: normalizeAiProvider(patch.aiProvider) });
  }
  store.settings.maxConcurrent = maxConcurrent;
  store.settings.maxPerDay = maxPerDay;
  // keyCheck and keyKind are never taken from the client.
  writeStore(store);
  audit("cloud_agent_settings", "Cloud Agents settings updated", {
    maxConcurrent,
    maxPerDay,
    allowlist: store.settings.repoAllowlist.length,
    aiProvider: getAiProvider(),
  }, actor);
  return getCloudAgentSettings();
}

export async function runCloudAgentKeyCheck(): Promise<{
  ok: boolean;
  keyCheck: KeyCheck;
  keyKind: KeyKind;
  httpStatus: number;
}> {
  const store = readStore();
  const key = cursorKey();
  if (!key) {
    store.settings.keyCheck = "fail";
    store.settings.keyKind = null;
    writeStore(store);
    audit("cloud_agent_key_check", "Cloud Agents key check skipped", {
      httpStatus: 0,
      ok: false,
    }, "human");
    return { ok: false, keyCheck: "fail", keyKind: null, httpStatus: 0 };
  }
  let httpStatus = 0;
  try {
    const url = `${API}/v1/agents?limit=1`;
    const res = await fetchImpl(url, { method: "GET", headers: authHeaders() });
    httpStatus = res.status;
    if (res.status === 401) {
      store.settings.keyCheck = "fail";
      store.settings.keyKind = "unauthorized";
      writeStore(store);
      audit("cloud_agent_key_check", "Cloud Agents key check failed", {
        httpStatus: 401,
        ok: false,
      }, "human");
      return { ok: false, keyCheck: "fail", keyKind: "unauthorized", httpStatus: 401 };
    }
    if (res.status !== 200) {
      store.settings.keyCheck = "fail";
      store.settings.keyKind = null;
      writeStore(store);
      audit("cloud_agent_key_check", "Cloud Agents key check failed", {
        httpStatus: res.status,
        ok: false,
      }, "human");
      return { ok: false, keyCheck: "fail", keyKind: null, httpStatus: res.status };
    }
    let keyKind: KeyKind = "service";
    try {
      const me = await fetchImpl(`${API}/v1/me`, { method: "GET", headers: authHeaders() });
      if (me.status === 200) {
        const body = (await me.json().catch(() => null)) as { userEmail?: unknown } | null;
        const email = body && typeof body.userEmail === "string" ? body.userEmail.trim() : "";
        keyKind = email ? "user" : "service";
      }
    } catch {
      keyKind = "service";
    }
    store.settings.keyCheck = "pass";
    store.settings.keyKind = keyKind;
    writeStore(store);
    audit("cloud_agent_key_check", "Cloud Agents key check passed", {
      httpStatus: 200,
      ok: true,
    }, "human");
    return { ok: true, keyCheck: "pass", keyKind, httpStatus: 200 };
  } catch {
    store.settings.keyCheck = "fail";
    store.settings.keyKind = null;
    writeStore(store);
    audit("cloud_agent_key_check", "Cloud Agents key check failed", {
      httpStatus,
      ok: false,
    }, "human");
    return { ok: false, keyCheck: "fail", keyKind: null, httpStatus };
  }
}

function assertAllowedRepo(repoUrl: string, actor: Actor): string {
  const normalized = normalizeRepoUrl(repoUrl);
  const store = readStore();
  if (!normalized || store.settings.repoAllowlist.length === 0 || !store.settings.repoAllowlist.includes(normalized)) {
    deny("repo_not_allowed", 403, actor, "Repository is not on the Cloud Agents allowlist");
  }
  return normalized!;
}

function hasRevisionSyntax(text: string): boolean {
  return text.includes("..") || text.includes("~") || text.includes("^") || text.includes("@{");
}

function looksLikeRemote(token: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(token);
}

/**
 * One prefix layer. Tags stay put so the caller can refuse them.
 * A bare `<remote>/<branch>` peels only when `peelRemoteSegment` is set, so
 * `origin/main` becomes `main` while `feature/login` can still be looked up
 * as itself.
 */
function peelOneHeadPrefix(text: string, peelRemoteSegment: boolean): string {
  const lower = text.toLowerCase();
  if (lower.startsWith("refs/tags/")) return text;
  if (lower.startsWith("refs/heads/")) return text.slice("refs/heads/".length).trim();
  if (lower.startsWith("refs/remotes/") || lower.startsWith("remotes/")) {
    const marker = lower.startsWith("refs/remotes/") ? "refs/remotes/" : "remotes/";
    const rest = text.slice(marker.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) return text;
    return rest.slice(slash + 1).trim();
  }
  if (lower.startsWith("heads/")) return text.slice("heads/".length).trim();
  const slash = text.indexOf("/");
  if (slash > 0) {
    const remote = text.slice(0, slash);
    const rest = text.slice(slash + 1).trim();
    if (rest && looksLikeRemote(remote)) {
      const restLower = rest.toLowerCase();
      const nested =
        restLower.startsWith("refs/") || restLower.startsWith("heads/") || restLower.startsWith("remotes/");
      if (nested || (peelRemoteSegment && !rest.includes("/"))) return rest;
    }
  }
  return text;
}

function peelUntilStable(raw: string, peelRemoteSegment: boolean): string {
  let text = raw.trim();
  for (let i = 0; i < 8; i++) {
    const next = peelOneHeadPrefix(text, peelRemoteSegment);
    if (next === text) break;
    text = next;
  }
  return text.trim();
}

/**
 * Peel refs/heads/, refs/remotes/<remote>/, remotes/<remote>/, heads/, and
 * <remote>/ until the string stops changing. Nested forms such as
 * refs/remotes/origin/heads/main and origin/refs/heads/main collapse to the branch.
 */
function peelHeadPrefixes(raw: string): string {
  return peelUntilStable(raw, true);
}

function branchNameOk(name: string): boolean {
  if (!name || name === "head") return false;
  if (name.startsWith("refs/") || name.startsWith("-") || name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock")) {
    return false;
  }
  if (name.includes("//") || !/^[a-z0-9][a-z0-9._/-]*$/.test(name)) return false;
  return true;
}

/**
 * Prefixes are stripped, then the name is trimmed and lowercased.
 * `name` is what the protected-branch check sees (`origin/main` → `main`).
 * `lookups` are the remote branch names that may satisfy `refs/heads/<name>`,
 * including a real nested branch such as `feature/login`.
 * Hex is not special: a branch may be named `cafe123`.
 * Tags, HEAD, and revision syntax are not branch names.
 */
function normalizeHeadRef(raw: string): { ok: true; name: string; lookups: string[] } | { ok: false } {
  const trimmed = String(raw).trim();
  if (!trimmed || hasRevisionSyntax(trimmed)) return { ok: false };
  if (trimmed.toLowerCase().startsWith("refs/tags/")) return { ok: false };
  const peeled = peelHeadPrefixes(trimmed);
  const explicit = peelUntilStable(trimmed, false);
  if (!peeled || hasRevisionSyntax(peeled) || peeled.toLowerCase().startsWith("refs/tags/")) return { ok: false };
  if (!explicit || hasRevisionSyntax(explicit) || explicit.toLowerCase().startsWith("refs/tags/")) return { ok: false };
  const name = peeled.trim().toLowerCase();
  const also = explicit.trim().toLowerCase();
  if (!branchNameOk(name) || !branchNameOk(also)) return { ok: false };
  const lookups = name === also ? [name] : [name, also];
  return { ok: true, name, lookups };
}

function parseLsRemote(text: string): RemoteRefs {
  const heads: string[] = [];
  const tags: string[] = [];
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const ref = line.slice(tab + 1).trim();
    if (ref.startsWith("refs/heads/")) heads.push(ref.slice("refs/heads/".length));
    else if (ref.startsWith("refs/tags/")) {
      let tag = ref.slice("refs/tags/".length);
      if (tag.endsWith("^{}")) tag = tag.slice(0, -3);
      if (tag) tags.push(tag);
    }
  }
  return { heads, tags };
}

function lsRemoteEnv(): NodeJS.ProcessEnv {
  const env = gitSpawnEnv();
  env.GCM_INTERACTIVE = "Never";
  return env;
}

/** Test seam: the real `git ls-remote` lookup, including a local file remote. */
export function _cloudAgentGitLsRemoteForTests(repoUrl: string): RemoteRefs & { sha: string } {
  const text = runGitLsRemote(repoUrl);
  const sha = (text.trim().split(/\s+/)[0] || "").toLowerCase();
  return { ...parseLsRemote(text), sha };
}

function gitLsRemoteFailureText(result: {
  error?: Error | null;
  stderr?: string | null;
  status?: number | null;
}): string {
  const parts: string[] = [];
  const err = result.error as NodeJS.ErrnoException | null | undefined;
  if (err?.code === "ETIMEDOUT" || (err?.message && /timed out/i.test(err.message))) {
    parts.push("git ls-remote timed out");
  } else if (err?.message) {
    parts.push(err.message);
  }
  const stderr = String(result.stderr || "").trim();
  if (stderr) parts.push(stderr);
  if (result.status != null && result.status !== 0) parts.push(`git ls-remote exited ${result.status}`);
  return parts.join(" ").replace(/\s+/g, " ").trim() || "git ls-remote failed";
}

function runGitLsRemote(repoUrl: string): string {
  const result = spawnSync("git", ["ls-remote", "--heads", "--tags", "--", repoUrl], {
    encoding: "utf8",
    timeout: LS_REMOTE_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: lsRemoteEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error(gitLsRemoteFailureText(result));
  return result.stdout || "";
}

/** Real `git ls-remote --heads --tags`. Throws with git's text when it cannot answer. */
function gitLsRemote(repoUrl: string): RemoteRefs {
  return parseLsRemote(runGitLsRemote(repoUrl));
}

async function listRemoteRefs(repoUrl: string): Promise<RemoteRefs> {
  if (lsRemoteOverride) return await lsRemoteOverride(repoUrl);
  return gitLsRemote(repoUrl);
}

function refIsRemoteBranch(norm: { lookups: string[] }, listing: RemoteRefs): boolean {
  const heads = new Set(listing.heads.map((h) => h.trim().toLowerCase()).filter(Boolean));
  const tags = new Set(listing.tags.map((t) => t.trim().toLowerCase()).filter(Boolean));
  return norm.lookups.some((name) => heads.has(name) && !tags.has(name));
}

function requestedHeadRefs(input: Record<string, unknown>): string[] {
  const heads: string[] = [];
  for (const key of HEAD_KEYS) {
    const raw = input[key];
    if (raw === undefined || raw === null) continue;
    const text = String(raw).trim();
    if (text) heads.push(text);
  }
  return heads;
}

/**
 * Protected names refuse as protected_branch before any lookup.
 * A bad shape, a missing branch, or a name that is also a tag is not_a_branch.
 * When ls-remote throws, times out, or git exits non-zero, the refusal is
 * branch_lookup_failed and carries git's text with credentials removed.
 * No approval card and no Cursor call on either refusal.
 */
async function assertBranchAllowed(input: Record<string, unknown>, actor: Actor, repoUrl: string): Promise<void> {
  const store = readStore();
  const blocked = protectedSet(store.settings.protectedExtras);
  const workOn = input.workOnCurrentBranch === true || String(input.workOnCurrentBranch || "").toLowerCase() === "true";
  if (workOn) deny("protected_branch", 403, actor, "Refused to use a protected branch as the head");
  const accepted: Array<{ lookups: string[] }> = [];
  for (const raw of requestedHeadRefs(input)) {
    const norm = normalizeHeadRef(raw);
    if (!norm.ok) deny("not_a_branch", 403, actor, "Refused a starting ref that is not a branch");
    if (blocked.has(norm.name)) deny("protected_branch", 403, actor, "Refused to use a protected branch as the head");
    accepted.push(norm);
  }
  let listing: RemoteRefs;
  try {
    listing = await listRemoteRefs(repoUrl);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err || "");
    deny("branch_lookup_failed", 403, actor, raw.replace(/\s+/g, " ").trim() || "git ls-remote failed");
  }
  for (const norm of accepted) {
    if (!refIsRemoteBranch(norm, listing)) {
      deny("not_a_branch", 403, actor, "Refused a starting ref that is not a branch");
    }
  }
}

function humanAutoCreatePR(input: Record<string, unknown>, startingRef: string): boolean {
  if (input.autoCreatePR !== true && String(input.autoCreatePR) !== "true") return false;
  const blocked = protectedSet(readStore().settings.protectedExtras);
  const norm = normalizeHeadRef(startingRef);
  if (!norm.ok || blocked.has(norm.name)) return false;
  return true;
}

type LaunchPayload = {
  op: "launch";
  actor: "bot" | "mcp";
  repoUrl: string;
  startingRef: string;
  prompt: string;
  model: string;
  name: string;
  autoCreatePR: false;
};

type FollowPayload = {
  op: "followup";
  actor: "bot" | "mcp";
  id: string;
  prompt: string;
};

function scopePinnedKey(body: Record<string, unknown>): string | null {
  const keys = new Set<string>(FOLLOWUP_SCOPE_KEYS);
  for (const key of Object.keys(body)) {
    if (keys.has(key)) return key;
  }
  const prompt = body.prompt;
  if (prompt && typeof prompt === "object" && !Array.isArray(prompt)) {
    for (const key of Object.keys(prompt as Record<string, unknown>)) {
      if (key !== "text" && keys.has(key)) return key;
    }
  }
  return null;
}

async function pageRemoteAgents(): Promise<RemotePick[]> {
  const out: RemotePick[] = [];
  let cursor = "";
  for (let i = 0; i < 50; i++) {
    const url = new URL(`${API}/v1/agents`);
    url.searchParams.set("limit", "100");
    url.searchParams.set("includeArchived", "true");
    if (cursor) url.searchParams.set("cursor", cursor);
    const res = await fetchImpl(url.toString(), { method: "GET", headers: authHeaders() });
    if (!res.ok) {
      const mapped = await mapCursorError(res);
      throw new CloudAgentError(mapped.status, mapped.code);
    }
    const data = (await res.json()) as { items?: unknown[]; nextCursor?: unknown };
    const items = Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      const picked = pickRemote(item);
      if (picked) out.push(picked);
    }
    const next = typeof data.nextCursor === "string" ? data.nextCursor.trim() : "";
    if (!next) break;
    cursor = next;
  }
  return out;
}

export async function listCloudAgents(actor: Actor): Promise<{ agents: PublicAgent[]; live: boolean }> {
  requireProvider(actor);
  const store = readStore();
  const local = store.agents;
  if (store.settings.keyCheck !== "pass") {
    if (actor !== "human") {
      return { agents: local.map((a) => toPublic(a)), live: false };
    }
    return { agents: local.map((a) => toPublic(a)), live: false };
  }
  let remote: RemotePick[] = [];
  try {
    remote = await pageRemoteAgents();
  } catch (e) {
    if (e instanceof CloudAgentError && (e.code === "cursor_unauthorized" || e.code === "rate_limited")) {
      throw e;
    }
    remote = [];
  }
  const byId = new Map(local.map((a) => [a.id, a]));
  if (actor !== "human") {
    const agents = local.map((row) => {
      const live = remote.find((r) => r.id === row.id);
      return live ? remotePublic(live, row) : toPublic(row);
    });
    return { agents, live: remote.length > 0 || local.length === 0 };
  }
  const seen = new Set<string>();
  const agents: PublicAgent[] = [];
  for (const item of remote) {
    seen.add(item.id);
    agents.push(remotePublic(item, byId.get(item.id)));
  }
  for (const row of local) {
    if (seen.has(row.id)) continue;
    agents.push(toPublic(row));
  }
  return { agents, live: true };
}

async function readRunAt(agentId: string, runId: string): Promise<{
  result: string;
  durationMs?: number;
  branches: BranchRef[];
  status: string;
}> {
  if (!agentId || !runId) return { result: "", branches: [], status: "" };
  const res = await fetchImpl(`${API}/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}`, {
    method: "GET",
    headers: authHeaders(),
  });
  if (!res.ok) return { result: "", branches: [], status: "" };
  const data = (await res.json()) as {
    status?: string;
    result?: unknown;
    durationMs?: number;
    git?: { branches?: Array<{ repoUrl?: string; branch?: string; prUrl?: string }> };
  };
  const branches: BranchRef[] = [];
  for (const b of data.git?.branches || []) {
    const branch = String(b?.branch || "").trim();
    if (!branch) continue;
    branches.push({
      repoUrl: String(b?.repoUrl || ""),
      branch,
      ...(b?.prUrl ? { prUrl: String(b.prUrl) } : {}),
    });
  }
  return {
    result: scrubCloudText(typeof data.result === "string" ? data.result : ""),
    durationMs: typeof data.durationMs === "number" ? data.durationMs : undefined,
    branches,
    status: String(data.status || ""),
  };
}

async function readStreamSnapshot(agentId: string, runId: string): Promise<string> {
  if (!agentId || !runId) return "";
  try {
    const res = await fetchImpl(
      `${API}/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/stream`,
      { method: "GET", headers: { ...authHeaders(), accept: "text/event-stream" }, signal: AbortSignal.timeout(1500) },
    );
    if (res.status === 410 || !res.ok) return "";
    const text = await res.text();
    return scrubCloudText(text.slice(0, 2000));
  } catch {
    return "";
  }
}

export async function statusCloudAgent(id: string, actor: Actor): Promise<PublicAgent> {
  requireProvider(actor);
  const agentId = String(id || "").trim();
  const local = readStore().agents.find((a) => a.id === agentId);
  if (!local) {
    if (actor !== "human") throw new CloudAgentError(404, "not_found");
    if (readStore().settings.keyCheck !== "pass") throw new CloudAgentError(404, "not_found");
    const res = await fetchImpl(`${API}/v1/agents/${encodeURIComponent(agentId)}`, {
      method: "GET",
      headers: authHeaders(),
    });
    if (res.status === 404) throw new CloudAgentError(404, "not_found");
    if (!res.ok) {
      const mapped = await mapCursorError(res);
      throw new CloudAgentError(mapped.status, mapped.code);
    }
    const picked = pickRemote(await res.json());
    if (!picked) throw new CloudAgentError(404, "not_found");
    let pub = remotePublic(picked);
    if (picked.latestRunId) {
      const run = await readRunAt(picked.id, picked.latestRunId);
      pub = {
        ...pub,
        result: run.result || pub.result,
        branch: branchOf(run.branches),
        runId: picked.latestRunId,
        branches: run.branches,
        prUrl: prOf(run.branches),
        runtime: runtimeLabel({ createdAt: pub.createdAt, durationMs: run.durationMs }),
        status: run.status && pub.status.toUpperCase() !== "ARCHIVED" ? pub.status : pub.status,
      };
    }
    return pub;
  }
  let liveStatus = local.status;
  let result = local.result;
  let branches = local.branches || [];
  let durationMs = local.durationMs;
  if (readStore().settings.keyCheck === "pass" && local.runId) {
    try {
      const agentRes = await fetchImpl(`${API}/v1/agents/${encodeURIComponent(local.id)}`, {
        method: "GET",
        headers: authHeaders(),
      });
      if (agentRes.ok) {
        const picked = pickRemote(await agentRes.json());
        if (picked?.status) liveStatus = picked.status;
      }
      const run = await readRunAt(local.id, local.runId);
      if (run.result) result = run.result;
      if (run.branches.length) branches = run.branches;
      if (run.durationMs != null) durationMs = run.durationMs;
      if (run.status) {
        const store = readStore();
        const row = store.agents.find((a) => a.id === local.id);
        if (row) {
          row.status = liveStatus || row.status;
          row.runStatus = run.status || row.runStatus;
          row.result = result;
          row.branches = branches;
          row.durationMs = durationMs;
          writeStore(store);
        }
      }
    } catch {
      /* keep the stored row */
    }
  }
  return toPublic(
    { ...local, status: liveStatus, result, branches, durationMs },
  );
}

export async function logCloudAgent(
  id: string,
  actor: Actor,
): Promise<{ ok: true; id: string; result: string; snapshot: string; homebase: boolean }> {
  requireProvider(actor);
  const agentId = String(id || "").trim();
  const local = readStore().agents.find((a) => a.id === agentId);
  if (!local) {
    if (actor !== "human") throw new CloudAgentError(404, "not_found");
    const status = await statusCloudAgent(agentId, "human");
    const snapshot = await readStreamSnapshot(agentId, status.runId || "");
    return {
      ok: true,
      id: status.id,
      result: scrubCloudText(status.result || ""),
      snapshot: scrubCloudText(snapshot),
      homebase: false,
    };
  }
  const status = await statusCloudAgent(agentId, actor);
  const snapshot = await readStreamSnapshot(local.id, local.runId);
  return {
    ok: true,
    id: local.id,
    result: scrubCloudText(status.result || local.result || ""),
    snapshot,
    homebase: true,
  };
}

function localOrThrow(id: string, actor: Actor): LocalAgent {
  const row = readStore().agents.find((a) => a.id === id);
  if (row) return row;
  if (actor === "human") throw new CloudAgentError(403, "not_homebase_agent");
  throw new CloudAgentError(404, "not_found");
}

async function enforceBotCaps(actor: Actor, kind: "launch" | "followup"): Promise<void> {
  if (actor === "human") return;
  const store = readStore();
  if (kind === "launch" && activeBotCount(store) >= store.settings.maxConcurrent) {
    deny("concurrency_cap", 403, actor, "Cloud Agents concurrency cap is full");
  }
  if (spentOn(store, now()) >= store.settings.maxPerDay) {
    deny("daily_cap", 403, actor, "Cloud Agents daily cap is full");
  }
}

function rememberSpend(actor: Actor, kind: "launch" | "followup"): void {
  if (actor === "human") return;
  const store = readStore();
  store.spend.push({ at: now(), kind, actor });
  writeStore(store);
}

async function cursorCreate(input: {
  repoUrl: string;
  startingRef: string;
  prompt: string;
  model: string;
  name: string;
  autoCreatePR: boolean;
  actor: Actor;
}): Promise<PublicAgent> {
  const body: Record<string, unknown> = {
    prompt: { text: input.prompt },
    repos: [{ url: input.repoUrl, startingRef: input.startingRef }],
    workOnCurrentBranch: false,
    autoCreatePR: input.autoCreatePR === true,
  };
  if (input.model && input.model !== "default") body.model = { id: input.model };
  const res = await fetchImpl(`${API}/v1/agents`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const mapped = await mapCursorError(res);
    deny(mapped.code, mapped.status, input.actor, `Cursor refused the launch (${mapped.code})`);
  }
  const data = (await res.json()) as {
    agent?: { id?: string; url?: string; status?: string; name?: string };
    run?: { id?: string; status?: string };
  };
  const id = String(data.agent?.id || "").trim();
  const runId = String(data.run?.id || "").trim();
  if (!id) deny("cursor_error", 502, input.actor, "Cursor launch returned no agent id");
  const row: LocalAgent = {
    id,
    runId,
    name: scrubCloudText(input.name || data.agent?.name || id),
    repoUrl: input.repoUrl,
    startingRef: input.startingRef,
    prompt: input.prompt,
    model: input.model || "default",
    status: String(data.agent?.status || "ACTIVE"),
    runStatus: String(data.run?.status || "RUNNING"),
    url: scrubCloudText(String(data.agent?.url || "")),
    createdAt: now(),
    actor: input.actor,
    result: "",
    branches: [],
  };
  const store = readStore();
  store.agents.push(row);
  writeStore(store);
  rememberSpend(input.actor, "launch");
  audit("cloud_agent_launch", "Cloud agent launched", {
    id,
    runId,
    repoUrl: input.repoUrl,
    startingRef: input.startingRef,
    actor: input.actor,
  }, input.actor);
  return toPublic(row);
}

async function cursorFollowup(id: string, prompt: string, actor: Actor): Promise<{ ok: true; runId: string; status: string }> {
  const row = localOrThrow(id, actor);
  const res = await fetchImpl(`${API}/v1/agents/${encodeURIComponent(row.id)}/runs`, {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ prompt: { text: prompt } }),
  });
  if (!res.ok) {
    const mapped = await mapCursorError(res);
    deny(mapped.code, mapped.status, actor, `Cursor refused the follow-up (${mapped.code})`);
  }
  const data = (await res.json()) as { run?: { id?: string; status?: string }; id?: string; status?: string };
  const runId = String(data.run?.id || data.id || "").trim();
  const status = String(data.run?.status || data.status || "RUNNING");
  const store = readStore();
  const saved = store.agents.find((a) => a.id === row.id);
  if (saved && runId) {
    saved.runId = runId;
    saved.runStatus = status;
    saved.status = "ACTIVE";
    writeStore(store);
  }
  rememberSpend(actor, "followup");
  audit("cloud_agent_followup", "Cloud agent follow-up", { id: row.id, runId, actor }, actor);
  return { ok: true, runId, status };
}

export async function fulfillApprovedCloudAgent(commandJson: string): Promise<void> {
  let payload: LaunchPayload | FollowPayload;
  try {
    payload = JSON.parse(commandJson) as LaunchPayload | FollowPayload;
  } catch {
    return;
  }
  if (!payload || (payload.op !== "launch" && payload.op !== "followup")) return;
  const actor = payload.actor === "mcp" ? "mcp" : "bot";
  try {
    await enforceBotCaps(actor, payload.op === "launch" ? "launch" : "followup");
  } catch (e) {
    if (e instanceof CloudAgentError) return;
    throw e;
  }
  if (payload.op === "launch") {
    await cursorCreate({ ...payload, autoCreatePR: false });
    return;
  }
  await cursorFollowup(payload.id, payload.prompt, actor);
}

/** Called when a parked cloud-agent card is declined. */
export function noteCloudAgentDeclined(): void {
  audit("cloud_agent_denied", "Cloud agent approval declined", { code: "approval_denied" }, "bot");
}

async function park(actor: "bot" | "mcp", tool: string, detail: string, command: string): Promise<boolean> {
  const decision = await requestApproval({
    kind: "cloud_agent",
    tool,
    detail: scrubCloudText(detail).slice(0, 240),
    command,
    unattended: true,
    sourceLabel: actor,
  });
  return decision.permission === "allow";
}

function promptFrom(input: Record<string, unknown>): string {
  const p = input.prompt;
  if (typeof p === "string") return scrubCloudText(p).trim();
  if (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string") {
    return scrubCloudText(String((p as { text: string }).text)).trim();
  }
  if (typeof input.text === "string") return scrubCloudText(input.text).trim();
  return "";
}

export async function launchCloudAgent(input: Record<string, unknown>, actor: Actor): Promise<Record<string, unknown>> {
  requireProvider(actor);
  requireKeyPass(actor);
  const suppliedRepo = String(input.repoUrl || input.repo || "");
  const repoUrl = assertAllowedRepo(suppliedRepo, actor);
  const startingRef = String(input.startingRef || "").trim();
  if (!startingRef) deny("starting_ref_required", 400, actor, "startingRef is required");
  await assertBranchAllowed(input, actor, suppliedRepo.trim());
  const promptText = promptFrom(input);
  if (!promptText) deny("prompt_required", 400, actor, "prompt is required");
  const model = String(input.model || "").trim();
  const name = scrubCloudText(String(input.name || "")).slice(0, 80);
  if (actor !== "human") {
    await enforceBotCaps(actor, "launch");
    const payload: LaunchPayload = {
      op: "launch",
      actor,
      repoUrl,
      startingRef,
      prompt: promptText,
      model: model || "default",
      name,
      autoCreatePR: false,
    };
    const allowed = await park(actor, "homebase_cloud_agent_launch", promptText, JSON.stringify(payload));
    if (!allowed) return { ok: false, error: "approval_denied", pending: true };
    await enforceBotCaps(actor, "launch");
    const created = await cursorCreate({ ...payload, autoCreatePR: false });
    return { ok: true, id: created.id, runId: readStore().agents.find((a) => a.id === created.id)?.runId || "", url: created.url, status: created.status };
  }
  const created = await cursorCreate({
    repoUrl,
    startingRef,
    prompt: promptText,
    model: model || "default",
    name,
    autoCreatePR: humanAutoCreatePR(input, startingRef),
    actor,
  });
  const row = readStore().agents.find((a) => a.id === created.id);
  return { ok: true, id: created.id, runId: row?.runId || "", url: created.url, status: created.status };
}

export async function followUpCloudAgent(id: string, input: Record<string, unknown>, actor: Actor): Promise<Record<string, unknown>> {
  const pinned = scopePinnedKey(input);
  if (pinned) {
    deny("scope_pinned", 400, actor, "Follow-up only accepts a prompt");
  }
  requireProvider(actor);
  requireKeyPass(actor);
  const agentId = String(id || input.id || "").trim();
  localOrThrow(agentId, actor);
  const nested = input.prompt;
  const promptText = scrubCloudText(
    typeof nested === "string"
      ? nested
      : String((nested as { text?: string } | undefined)?.text || input.text || ""),
  ).trim();
  if (!promptText) deny("prompt_required", 400, actor, "prompt is required");
  if (actor !== "human") {
    await enforceBotCaps(actor, "followup");
    const payload: FollowPayload = { op: "followup", actor, id: agentId, prompt: promptText };
    const allowed = await park(actor, "homebase_cloud_agent_followup", promptText, JSON.stringify(payload));
    if (!allowed) return { ok: false, error: "approval_denied", pending: true };
    await enforceBotCaps(actor, "followup");
  }
  return cursorFollowup(agentId, promptText, actor);
}

export async function cancelCloudAgent(id: string, actor: Actor): Promise<{ ok: true; runId: string }> {
  requireProvider(actor);
  const agentId = String(id || "").trim();
  const row = localOrThrow(agentId, actor);
  if (!row.runId) deny("run_not_cancellable", 409, actor, "No run to cancel");
  if (readStore().settings.keyCheck !== "pass") deny("key_unverified", 403, actor, "Cloud Agents key check is not pass");
  const res = await fetchImpl(
    `${API}/v1/agents/${encodeURIComponent(row.id)}/runs/${encodeURIComponent(row.runId)}/cancel`,
    { method: "POST", headers: authHeaders() },
  );
  if (!res.ok) {
    const mapped = await mapCursorError(res);
    deny(mapped.code, mapped.status, actor, `Cursor refused cancel (${mapped.code})`);
  }
  const store = readStore();
  const saved = store.agents.find((a) => a.id === row.id);
  if (saved) {
    saved.runStatus = "CANCELLED";
    if (saved.status.toUpperCase() === "ACTIVE") saved.status = "IDLE";
    writeStore(store);
  }
  audit("cloud_agent_cancel", "Cloud agent run cancelled", { id: row.id, runId: row.runId }, actor);
  return { ok: true, runId: row.runId };
}

export function _seedCloudAgentForTests(row: Partial<LocalAgent> & { id: string }): void {
  const store = readStore();
  const agent: LocalAgent = {
    id: row.id,
    runId: row.runId || `run_${row.id}`,
    name: row.name || row.id,
    repoUrl: row.repoUrl || "",
    startingRef: row.startingRef || "development",
    prompt: scrubCloudText(row.prompt || ""),
    model: row.model || "default",
    status: row.status || "ACTIVE",
    runStatus: row.runStatus || "RUNNING",
    url: row.url || "",
    createdAt: row.createdAt || now(),
    actor: row.actor || "bot",
    result: scrubCloudText(row.result || ""),
    durationMs: row.durationMs,
    branches: row.branches || [],
  };
  store.agents = store.agents.filter((a) => a.id !== agent.id);
  store.agents.push(agent);
  writeStore(store);
}

export function _seedSpendForTests(at: number, actor: "bot" | "mcp" = "bot", kind: "launch" | "followup" = "launch"): void {
  const store = readStore();
  store.spend.push({ at, kind, actor });
  writeStore(store);
}

/** Routes translate CloudAgentError into the HTTP error shape. */
export function cloudAgentHttpError(e: unknown): never {
  if (e instanceof CloudAgentError) {
    throw new HttpError(e.status, { code: e.code, message: scrubCloudText(e.message) });
  }
  throw e;
}

async function requireCloudCookie(c: Context, write: boolean): Promise<void> {
  if ((c.req.header("authorization") || "").trim()) {
    throw new HttpError(403, {
      code: "bearer_forbidden",
      message: "Cloud Agents use the session cookie",
    });
  }
  await requireAuth(c);
  if (write) {
    assertSameOrigin(c);
    assertCsrf(c);
  }
}

function providerOr404(): void {
  if (!cloudAgentsEnabled()) {
    throw new HttpError(404, { code: "provider_not_cursor", message: "Cloud Agents are off" });
  }
}

/** Human cookie routes. Settings stay up so the provider can be switched back. */
export function registerCloudAgentRoutes(app: Hono): void {
  app.get("/api/cloud-agents/settings", async (c) => {
    await requireCloudCookie(c, false);
    return c.json(getCloudAgentSettings());
  });

  app.put("/api/cloud-agents/settings", async (c) => {
    await requireCloudCookie(c, true);
    try {
      const body = (await readJson<Record<string, unknown>>(c)) || {};
      return c.json(updateCloudAgentSettings(body, "human"));
    } catch (e) {
      cloudAgentHttpError(e);
    }
  });

  app.get("/api/cloud-agents", async (c) => {
    await requireCloudCookie(c, false);
    providerOr404();
    try {
      return c.json(await listCloudAgents("human"));
    } catch (e) {
      cloudAgentHttpError(e);
    }
  });

  app.post("/api/cloud-agents", async (c) => {
    await requireCloudCookie(c, true);
    providerOr404();
    try {
      const body = (await readJson<Record<string, unknown>>(c)) || {};
      const created = await launchCloudAgent(body, "human");
      return c.json(created, 201);
    } catch (e) {
      cloudAgentHttpError(e);
    }
  });

  app.get("/api/cloud-agents/:id/log", async (c) => {
    await requireCloudCookie(c, false);
    providerOr404();
    try {
      return c.json(await logCloudAgent(c.req.param("id"), "human"));
    } catch (e) {
      cloudAgentHttpError(e);
    }
  });

  app.post("/api/cloud-agents/:id/followup", async (c) => {
    await requireCloudCookie(c, true);
    providerOr404();
    try {
      const body = (await readJson<Record<string, unknown>>(c)) || {};
      return c.json(await followUpCloudAgent(c.req.param("id"), body, "human"));
    } catch (e) {
      cloudAgentHttpError(e);
    }
  });

  app.post("/api/cloud-agents/:id/cancel", async (c) => {
    await requireCloudCookie(c, true);
    providerOr404();
    try {
      return c.json(await cancelCloudAgent(c.req.param("id"), "human"));
    } catch (e) {
      cloudAgentHttpError(e);
    }
  });

  app.get("/api/cloud-agents/:id", async (c) => {
    await requireCloudCookie(c, false);
    providerOr404();
    try {
      return c.json(await statusCloudAgent(c.req.param("id"), "human"));
    } catch (e) {
      cloudAgentHttpError(e);
    }
  });
}
