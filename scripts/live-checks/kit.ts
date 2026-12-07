/**
 * Boot a side Home Base and run three live checks.
 * The Cursor API key is inherited only from CURSOR_API_KEY and is never printed.
 * Data stays in a fresh temp directory. This process never signals homebased.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertSafeDataDir,
  boundedMs,
  hookEventPassed,
  resolveRunMode,
  scrubText,
  type RunMode,
} from "./lib.ts";

const REPO = resolve(import.meta.dir, "../..");
const FIRST_TOKEN_MS = boundedMs(process.env.HOMEBASE_BOT_FIRST_TOKEN_MS, 90_000, 600_000);
const REPLY_MS = boundedMs(process.env.HOMEBASE_BOT_REPLY_MS, 180_000, 600_000);

type Json = Record<string, unknown>;

type CheckStatus = "PASS" | "FAIL" | "STUB";

type CheckResult = {
  check: "reply" | "hook" | "factory";
  status: CheckStatus;
  harness: "PASS" | "FAIL";
  mode: RunMode;
  gitSha: string;
  startedAt: string;
  finishedAt: string;
  timingsMs: Record<string, number>;
  apiVersion: Json | null;
  sdkVersion: string | null;
  evidence: string[];
  error?: string;
};

type Bag = {
  text: string;
  streamed: boolean;
  firstTokenAt: number | null;
  tools: Array<{ name: string; status: string; at: number }>;
  done: { status: string; at: number } | null;
  errors: string[];
};

type Session = {
  base: string;
  origin: string;
  jar: Map<string, string>;
  csrf: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function nowIso(): string {
  return new Date().toISOString();
}

function stamp(): string {
  return nowIso().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

function gitSha(): string {
  const out = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" });
  const sha = (out.stdout || "").trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : "unknown";
}

function sdkPackageVersion(): string | null {
  const path = join(REPO, "server/node_modules/@cursor/sdk/package.json");
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { version?: string };
    return raw.version ? String(raw.version) : null;
  } catch {
    return null;
  }
}

function password(): string {
  return `Aa1!${randomBytes(18).toString("base64url")}`;
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function storeCookies(jar: Map<string, string>, res: Response): void {
  const lines =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const line of lines) {
    const part = (line.split(";")[0] || "").trim();
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    jar.set(part.slice(0, eq), part.slice(eq + 1));
  }
}

async function api(
  session: Session,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: Json | null; text: string }> {
  const method = init.method || "GET";
  const headers: Record<string, string> = {
    Origin: session.origin,
    Accept: "application/json",
  };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (session.jar.size) headers.Cookie = cookieHeader(session.jar);
  if (session.csrf && method !== "GET" && method !== "HEAD") {
    headers["x-csrf-token"] = session.csrf;
  }
  const res = await fetch(session.base + path, {
    method,
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  storeCookies(session.jar, res);
  const text = await res.text();
  let json: Json | null = null;
  try {
    const parsed = text ? JSON.parse(text) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Json;
  } catch {
    json = null;
  }
  const token = json && typeof json.csrfToken === "string" ? json.csrfToken : "";
  if (token) session.csrf = token;
  return { status: res.status, json, text: scrubText(text).slice(0, 1500) };
}

function assistantText(node: unknown, into: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) assistantText(item, into);
    return;
  }
  const row = node as Json;
  if (row.role === "assistant" && typeof row.text === "string" && row.text.trim()) {
    into.push(row.text);
  }
  for (const value of Object.values(row)) {
    if (value && typeof value === "object") assistantText(value, into);
  }
}

function openSocket(session: Session, projectId: string, ticket: string): {
  bag: Bag;
  ready: Promise<void>;
  send: (msg: Json) => void;
  close: () => void;
} {
  const bag: Bag = {
    text: "",
    streamed: false,
    firstTokenAt: null,
    tools: [],
    done: null,
    errors: [],
  };
  const url = session.base.replace(/^http/, "ws") +
    `/ws/cursor?project=${encodeURIComponent(projectId)}&ticket=${encodeURIComponent(ticket)}`;
  const ws = new WebSocket(url, { headers: { Origin: session.origin } });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("cursor websocket did not open")), 15_000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("cursor websocket failed"));
    });
  });
  ws.addEventListener("message", (ev) => {
    let msg: Json;
    try {
      msg = JSON.parse(String(ev.data)) as Json;
    } catch {
      return;
    }
    const type = String(msg.type || "");
    if (type === "text-delta" || type === "text") {
      const chunk = String(msg.text || "");
      if (chunk) {
        bag.streamed = true;
        if (bag.firstTokenAt == null) bag.firstTokenAt = Date.now();
        bag.text += chunk;
      }
    } else if (type === "text-snapshot") {
      const chunk = String(msg.text || "");
      if (chunk) {
        bag.streamed = true;
        if (bag.firstTokenAt == null) bag.firstTokenAt = Date.now();
        bag.text = chunk;
      }
    } else if (type === "tool-delta" || type === "task-delta") {
      bag.tools.push({
        name: String(msg.name || msg.taskName || "tool"),
        status: String(msg.status || ""),
        at: Date.now(),
      });
      const step = msg.step;
      if (step && typeof step === "object") {
        const s = step as Json;
        bag.tools.push({
          name: String(s.kind || s.label || "step"),
          status: String(s.status || ""),
          at: Date.now(),
        });
      }
    } else if (type === "done") {
      bag.done = { status: String(msg.status || ""), at: Date.now() };
    } else if (type === "error") {
      bag.errors.push(scrubText(String(msg.error || "error")).slice(0, 300));
    } else if (type === "approval" && msg.id) {
      ws.send(JSON.stringify({ type: "approve", id: msg.id, allow: true }));
    } else if (type === "history" || type === "workspace" || type === "tab") {
      const found: string[] = [];
      assistantText(msg, found);
      if (found.length) bag.text = found[found.length - 1] || bag.text;
    }
  });
  return {
    bag,
    ready,
    send: (msg) => ws.send(JSON.stringify(msg)),
    close: () => {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    },
  };
}

async function waitUntil(pred: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(200);
  }
  return pred();
}

function containsFour(text: string): boolean {
  return /(^|[^0-9])4([^0-9]|$)/.test(text);
}

function readHookRows(path: string): Json[] {
  if (!existsSync(path)) return [];
  const rows: Json[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Json;
      rows.push(row);
    } catch {
      /* skip a torn line */
    }
  }
  return rows;
}

function logTail(path: string): string {
  if (!existsSync(path)) return "";
  const lines = readFileSync(path, "utf8").split("\n").slice(-40);
  return scrubText(lines.join("\n")).slice(-2000);
}

async function writeCheck(outDir: string, runStamp: string, result: CheckResult): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const base = join(outDir, `${runStamp}-${result.check}`);
  const body = {
    ...result,
    evidence: result.evidence.map((line) => scrubText(line)),
    error: result.error ? scrubText(result.error) : undefined,
  };
  writeFileSync(`${base}.json`, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
  const lines = [
    `# live-check: ${result.check}`,
    "",
    `- status: ${result.status}`,
    `- harness: ${result.harness}`,
    `- mode: ${result.mode}`,
    `- git: ${result.gitSha}`,
    `- started: ${result.startedAt}`,
    `- finished: ${result.finishedAt}`,
    `- sdk package: ${result.sdkVersion || "unknown"}`,
    `- sdk from /api/version: ${
      result.apiVersion && typeof result.apiVersion.cursorSdk === "string"
        ? result.apiVersion.cursorSdk
        : "not reported"
    }`,
    `- /api/version: ${result.apiVersion ? scrubText(JSON.stringify(result.apiVersion)) : "unavailable"}`,
    "",
    "## timings",
    "",
    ...Object.entries(result.timingsMs).map(([k, v]) => `- ${k}: ${v} ms`),
    "",
    "## evidence",
    "",
    ...(body.evidence.length ? body.evidence.map((line) => `- ${line}`) : ["- none"]),
    "",
  ];
  if (body.error) lines.push("## error", "", body.error, "");
  writeFileSync(`${base}.md`, lines.join("\n"), { mode: 0o600 });
}

function childEnv(opts: {
  mode: RunMode;
  home: string;
  port: number;
  sha: string;
  hookCommand: string;
}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      key === "HOMEBASE_HOME" ||
      key === "HOMEBASE_RUNTIME" ||
      key === "HOMEBASE_PROJECTS" ||
      key === "HOMEBASE_BOT_WORKSPACES_ROOT" ||
      key === "HOMEBASE_MCP_WORKSPACES_ROOT" ||
      key === "HOMEBASE_PORT" ||
      key === "HOMEBASE_HOST" ||
      key === "HOMEBASE_HOOK_COMMAND" ||
      key === "HB_BOT_RUNTIME" ||
      key === "HB_ALLOW_STUB_RUNTIME" ||
      key === "HB_FORCE_PRODUCTION_BUILD" ||
      key === "HOMEBASE_RUNNING_BACKUP" ||
      key === "HOMEBASE_LIVE_HOOK_SYNTHETIC"
    ) {
      continue;
    }
    env[key] = value;
  }
  if (opts.mode !== "live") delete env.CURSOR_API_KEY;
  env.HOMEBASE_HOME = opts.home;
  env.HOMEBASE_RUNTIME = join(opts.home, ".runtime");
  env.HOMEBASE_PROJECTS = join(opts.home, "config", "projects.json");
  env.HOMEBASE_BOT_WORKSPACES_ROOT = join(opts.home, "bots");
  env.HOMEBASE_MCP_WORKSPACES_ROOT = join(opts.home, "mcp");
  env.HOMEBASE_HOST = "127.0.0.1";
  env.HOMEBASE_PORT = String(opts.port);
  env.HOMEBASE_COMMIT = opts.sha;
  env.HOMEBASE_HOOK_COMMAND = opts.hookCommand;
  env.HOMEBASE_BUNDLE_ROOT = REPO;
  if (opts.mode === "stub") {
    env.HB_BOT_RUNTIME = "stub";
    env.HB_ALLOW_STUB_RUNTIME = "1";
  }
  const bunBin = join(process.env.HOME || "", ".bun", "bin");
  if (existsSync(bunBin) && !(env.PATH || "").split(":").includes(bunBin)) {
    env.PATH = `${bunBin}:${env.PATH || ""}`;
  }
  return env;
}

function pickPort(): number {
  const banned = new Set([8080, 8081, 3081, 443, 80]);
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = probe.port || 0;
  probe.stop(true);
  if (!port || banned.has(port)) {
    throw new Error("could not reserve a spare loopback port");
  }
  return port;
}

async function bootSide(opts: {
  mode: RunMode;
  home: string;
  port: number;
  sha: string;
  hookCommand: string;
  logPath: string;
}): Promise<{ pid: number; stop: () => Promise<void> }> {
  const log = Bun.file(opts.logPath);
  const writer = log.writer();
  const proc = Bun.spawn({
    cmd: ["setsid", process.execPath, "src/entry.ts"],
    cwd: join(REPO, "server"),
    env: childEnv(opts),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const pump = async (stream: ReadableStream<Uint8Array> | undefined) => {
    if (!stream) return;
    const reader = stream.getReader();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        writer.write(next.value);
      }
    } catch {
      /* log pump ends with the process */
    }
  };
  void pump(proc.stdout);
  void pump(proc.stderr);
  const pid = proc.pid;
  return {
    pid,
    stop: async () => {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        proc.kill("SIGTERM");
      }
      const exited = await Promise.race([
        proc.exited.then(() => true),
        sleep(5_000).then(() => false),
      ]);
      if (!exited) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          proc.kill("SIGKILL");
        }
        await Promise.race([proc.exited, sleep(2_000)]);
      }
      try {
        writer.end();
      } catch {
        /* ignore */
      }
      cleanupScratch(pid);
    },
  };
}

function cleanupScratch(pid: number): void {
  let names: string[] = [];
  try {
    names = readdirSync("/tmp");
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith("homebase-sdk-") && name.endsWith(`-${pid}`)) {
      rmSync(join("/tmp", name), { recursive: true, force: true });
    }
  }
}

async function waitForHealth(base: string, pid: number, logPath: string): Promise<void> {
  const deadline = Date.now() + 180_000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
      last = `health ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    try {
      process.kill(pid, 0);
    } catch {
      throw new Error(`side instance exited before health. ${scrubText(last)}\n${logTail(logPath)}`);
    }
    await sleep(400);
  }
  throw new Error(`side instance did not answer /api/health. ${scrubText(last)}\n${logTail(logPath)}`);
}

async function login(session: Session): Promise<void> {
  const legal = await api(session, "/api/legal");
  if (legal.status !== 200 || !legal.json) {
    throw new Error(`legal status ${legal.status}: ${legal.text}`);
  }
  const version = String(legal.json.version || "");
  if (!version) throw new Error("legal payload had no version");
  const accepted = await api(session, "/api/legal/accept", {
    method: "POST",
    body: { version },
  });
  if (accepted.status !== 200) throw new Error(`legal accept ${accepted.status}: ${accepted.text}`);
  const boot = await api(session, "/api/auth/bootstrap", {
    method: "POST",
    body: { password: password() },
  });
  if (boot.status !== 200 || !session.csrf) {
    throw new Error(`bootstrap ${boot.status}: ${boot.text}`);
  }
}

async function ticket(session: Session): Promise<string> {
  const res = await api(session, "/api/ws-ticket", { method: "POST", body: {} });
  const value = res.json && typeof res.json.ticket === "string" ? res.json.ticket : "";
  if (res.status !== 200 || !value) throw new Error(`ws ticket ${res.status}: ${res.text}`);
  return value;
}

async function pullHistory(sock: ReturnType<typeof openSocket>, chatId: string): Promise<void> {
  sock.send({ type: "history", chatId, limit: 40 });
  await sleep(400);
}

async function transcriptFallback(session: Session, projectId: string, bag: Bag): Promise<void> {
  const res = await api(session, `/api/cursor/${encodeURIComponent(projectId)}`);
  const found: string[] = [];
  assistantText(res.json, found);
  if (found.length) bag.text = found[found.length - 1] || bag.text;
}

async function checkReply(ctx: Ctx): Promise<CheckResult> {
  const started = Date.now();
  const startedAt = nowIso();
  const evidence: string[] = [];
  const timings: Record<string, number> = {};
  try {
    const created = await api(ctx.session, "/api/bots", {
      method: "POST",
      body: {
        name: "live-reply",
        slug: "live-reply",
        chatMode: "ask",
        instructions: "Answer with a digit only. Do not use tools, the browser, or the shell.",
      },
    });
    timings.createBot = Date.now() - started;
    const bot = (created.json?.bot || null) as Json | null;
    const projectId = String(bot?.projectId || "");
    const chatId = String(bot?.primaryChatId || "");
    const botId = String(bot?.id || "");
    if (created.status !== 200 || !projectId || !botId) {
      throw new Error(`create bot ${created.status}: ${created.text}`);
    }
    evidence.push(`created bot ${botId} project ${projectId}`);
    const sock = openSocket(ctx.session, projectId, await ticket(ctx.session));
    await sock.ready;
    const sentAt = Date.now();
    const sent = await api(ctx.session, `/api/bots/${encodeURIComponent(botId)}/chat`, {
      method: "POST",
      body: { prompt: "what is 2+2", mode: "ask", sourceLabel: "live-check" },
    });
    timings.send = Date.now() - sentAt;
    if (sent.status !== 200 || sent.json?.ok !== true) {
      sock.close();
      throw new Error(`chat ${sent.status}: ${sent.text}`);
    }
    if (ctx.mode === "stub") {
      await pullHistory(sock, chatId || String(sent.json.chatId || ""));
      if (!sock.bag.text) await transcriptFallback(ctx.session, projectId, sock.bag);
      sock.close();
      const reply = scrubText(sock.bag.text).slice(0, 400);
      timings.total = Date.now() - started;
      const harness = reply.length > 0 ? "PASS" : "FAIL";
      evidence.push(reply ? `stub reply stored: ${reply}` : "stub reply missing from history");
      evidence.push("streamed-token and contains-4 assertions were not applied (no live model)");
      return finish("reply", ctx, harness === "PASS" ? "STUB" : "FAIL", harness, startedAt, timings, evidence);
    }
    const tokenOk = await waitUntil(
      () => sock.bag.streamed && sock.bag.firstTokenAt != null,
      FIRST_TOKEN_MS,
    );
    const firstDelay =
      sock.bag.firstTokenAt != null ? sock.bag.firstTokenAt - sentAt : null;
    timings.firstToken = firstDelay ?? Date.now() - sentAt;
    const answered = await waitUntil(
      () => containsFour(sock.bag.text) && (sock.bag.done != null || sock.bag.text.length > 0),
      REPLY_MS,
    );
    timings.total = Date.now() - started;
    const reply = scrubText(sock.bag.text).slice(0, 400);
    sock.close();
    evidence.push(`first token ${tokenOk ? "arrived" : "missing"} in ${timings.firstToken} ms (limit ${FIRST_TOKEN_MS})`);
    evidence.push(`reply excerpt: ${reply || "(empty)"}`);
    if (sock.bag.errors.length) evidence.push(`run error: ${sock.bag.errors[0]}`);
    const pass = tokenOk && answered && containsFour(sock.bag.text);
    if (!pass) {
      return finish("reply", ctx, "FAIL", "FAIL", startedAt, timings, evidence, "reply did not stream a 4 in time");
    }
    return finish("reply", ctx, "PASS", "PASS", startedAt, timings, evidence);
  } catch (err) {
    timings.total = Date.now() - started;
    const message = err instanceof Error ? err.message : String(err);
    evidence.push(logTail(ctx.logPath));
    return finish("reply", ctx, "FAIL", "FAIL", startedAt, timings, evidence, message);
  }
}

async function checkHook(ctx: Ctx): Promise<CheckResult> {
  const started = Date.now();
  const startedAt = nowIso();
  const evidence: string[] = [];
  const timings: Record<string, number> = {};
  const before = readHookRows(ctx.hookLog).length;
  try {
    if (ctx.mode === "stub") {
      const denied = await api(ctx.session, "/api/internal/hook-approve", {
        method: "POST",
        body: {},
      });
      timings.unauthorizedHook = Date.now() - started;
      evidence.push(`hook-approve without a secret returned ${denied.status}`);
      const synthetic = spawnSync(
        "python3",
        [join(REPO, "scripts/live-checks/hook-wrap.py"), "--log", ctx.hookLog, "--real", ctx.fakeAllow],
        {
          input: JSON.stringify({ hook_event_name: "beforeShellExecution", tool_name: "Shell" }),
          encoding: "utf8",
          env: { ...process.env, HOMEBASE_LIVE_HOOK_SYNTHETIC: "1" },
        },
      );
      const rows = readHookRows(ctx.hookLog).slice(before);
      const syntheticOk = rows.some((row) => row.synthetic === true && row.ok === true);
      evidence.push(
        synthetic.status === 0 && syntheticOk
          ? "hook wrapper recorded a synthetic allow (not a model tool call)"
          : `hook wrapper self-test failed (${synthetic.status})`,
      );
      timings.total = Date.now() - started;
      const routeUp = denied.status === 403;
      const harness = routeUp && synthetic.status === 0 && syntheticOk ? "PASS" : "FAIL";
      evidence.push("live tool-call assertion was not applied (stub runtime does not start the SDK)");
      return finish("hook", ctx, harness === "PASS" ? "STUB" : "FAIL", harness, startedAt, timings, evidence);
    }
    const policy = await api(ctx.session, "/api/cursor/approvals/policy", {
      method: "POST",
      body: { policy: "auto" },
    });
    if (policy.status !== 200) throw new Error(`policy ${policy.status}: ${policy.text}`);
    evidence.push("approval policy set to auto on this side instance only");
    const created = await api(ctx.session, "/api/bots", {
      method: "POST",
      body: {
        name: "live-hook",
        slug: "live-hook",
        chatMode: "agent",
        instructions: "When asked to run a command, use the Shell tool once and then stop.",
      },
    });
    const bot = (created.json?.bot || null) as Json | null;
    const projectId = String(bot?.projectId || "");
    const botId = String(bot?.id || "");
    if (created.status !== 200 || !projectId || !botId) {
      throw new Error(`create bot ${created.status}: ${created.text}`);
    }
    const sock = openSocket(ctx.session, projectId, await ticket(ctx.session));
    await sock.ready;
    const sentAt = Date.now();
    const sent = await api(ctx.session, `/api/bots/${encodeURIComponent(botId)}/chat`, {
      method: "POST",
      body: {
        prompt: "Use the Shell tool once to run exactly: printf hb-live-ok\\n Then stop.",
        mode: "agent",
        sourceLabel: "live-check",
      },
    });
    if (sent.status !== 200 || sent.json?.ok !== true) {
      sock.close();
      throw new Error(`chat ${sent.status}: ${sent.text}`);
    }
    const ok = await waitUntil(() => {
      const rows = readHookRows(ctx.hookLog).slice(before);
      const allowed = rows.some((row) => hookEventPassed(row));
      return allowed && sock.bag.tools.length > 0;
    }, REPLY_MS);
    timings.total = Date.now() - started;
    timings.sinceSend = Date.now() - sentAt;
    const rows = readHookRows(ctx.hookLog).slice(before).map((row) => scrubText(JSON.stringify(row)));
    sock.close();
    evidence.push(`hook records: ${rows.join(" | ") || "(none)"}`);
    evidence.push(`tool events: ${sock.bag.tools.length}`);
    if (sock.bag.errors.length) evidence.push(`run error: ${sock.bag.errors[0]}`);
    if (!ok) {
      return finish("hook", ctx, "FAIL", "FAIL", startedAt, timings, evidence, "no allowed hook event from a tool call");
    }
    return finish("hook", ctx, "PASS", "PASS", startedAt, timings, evidence);
  } catch (err) {
    timings.total = Date.now() - started;
    evidence.push(logTail(ctx.logPath));
    return finish(
      "hook",
      ctx,
      "FAIL",
      "FAIL",
      startedAt,
      timings,
      evidence,
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function checkFactory(ctx: Ctx): Promise<CheckResult> {
  const started = Date.now();
  const startedAt = nowIso();
  const evidence: string[] = [];
  const timings: Record<string, number> = {};
  try {
    const created = await api(ctx.session, "/api/factory/floors", {
      method: "POST",
      body: {
        name: "Live Check",
        idea: "Side-instance check that a hidden Factory bot can finish one run.",
      },
    });
    timings.createFloor = Date.now() - started;
    const floor = (created.json?.floor || null) as Json | null;
    const manager = (created.json?.manager || null) as Json | null;
    const floorId = String(floor?.id || "");
    const botId = String(manager?.id || "");
    const projectId = String(manager?.projectId || "");
    const chatId = String(manager?.primaryChatId || "");
    if (created.status !== 200 || !floorId || !botId || !projectId) {
      throw new Error(`create floor ${created.status}: ${created.text}`);
    }
    evidence.push(`floor ${floorId} manager ${botId} role ${String(manager?.factoryRole || "")}`);
    const roster = await api(ctx.session, "/api/bots?includeHidden=1");
    const bots = Array.isArray(roster.json?.bots) ? (roster.json?.bots as Json[]) : [];
    const leaked = bots.some((bot) => String(bot.id || "") === botId);
    evidence.push(leaked ? "manager appeared on the Bots roster" : "manager hidden from the Bots roster");
    if (leaked) {
      return finish("factory", ctx, "FAIL", "FAIL", startedAt, timings, evidence, "factory bot was visible in the Bots list");
    }
    const sock = openSocket(ctx.session, projectId, await ticket(ctx.session));
    await sock.ready;
    const sent = await api(
      ctx.session,
      `/api/factory/floors/${encodeURIComponent(floorId)}/bots/${encodeURIComponent(botId)}/chat`,
      {
        method: "POST",
        body: {
          prompt: "what is 2+2? Reply with the single digit 4. Do not use tools.",
        },
      },
    );
    if (sent.status !== 200 || sent.json?.ok !== true) {
      sock.close();
      throw new Error(`factory chat ${sent.status}: ${sent.text}`);
    }
    evidence.push(`chat status ${String(sent.json.status || "")}`);
    if (ctx.mode === "stub") {
      await pullHistory(sock, chatId || String(sent.json.chatId || ""));
      if (!sock.bag.text) await transcriptFallback(ctx.session, projectId, sock.bag);
      sock.close();
      const reply = scrubText(sock.bag.text).slice(0, 400);
      timings.total = Date.now() - started;
      const harness = reply.includes("stub") || reply.length > 0 ? "PASS" : "FAIL";
      evidence.push(reply ? `manager reply stored: ${reply}` : "manager reply missing");
      evidence.push("a real SDK run was not started (stub runtime)");
      return finish("factory", ctx, harness === "PASS" ? "STUB" : "FAIL", harness, startedAt, timings, evidence);
    }
    const finished = await waitUntil(
      () => sock.bag.done != null && sock.bag.text.trim().length > 0,
      REPLY_MS,
    );
    timings.total = Date.now() - started;
    const reply = scrubText(sock.bag.text).slice(0, 400);
    const doneStatus = sock.bag.done?.status || "";
    sock.close();
    evidence.push(`done status ${doneStatus || "(none)"}`);
    evidence.push(`reply excerpt: ${reply || "(empty)"}`);
    if (sock.bag.errors.length) evidence.push(`run error: ${sock.bag.errors[0]}`);
    if (!finished || doneStatus === "error" || doneStatus === "failed") {
      return finish("factory", ctx, "FAIL", "FAIL", startedAt, timings, evidence, "factory bot run did not finish");
    }
    return finish("factory", ctx, "PASS", "PASS", startedAt, timings, evidence);
  } catch (err) {
    timings.total = Date.now() - started;
    evidence.push(logTail(ctx.logPath));
    return finish(
      "factory",
      ctx,
      "FAIL",
      "FAIL",
      startedAt,
      timings,
      evidence,
      err instanceof Error ? err.message : String(err),
    );
  }
}

type Ctx = {
  mode: RunMode;
  session: Session;
  sha: string;
  sdkVersion: string | null;
  apiVersion: Json | null;
  hookLog: string;
  logPath: string;
  fakeAllow: string;
};

function finish(
  check: CheckResult["check"],
  ctx: Ctx,
  status: CheckStatus,
  harness: "PASS" | "FAIL",
  startedAt: string,
  timingsMs: Record<string, number>,
  evidence: string[],
  error?: string,
): CheckResult {
  return {
    check,
    status,
    harness,
    mode: ctx.mode,
    gitSha: ctx.sha,
    startedAt,
    finishedAt: nowIso(),
    timingsMs,
    apiVersion: ctx.apiVersion,
    sdkVersion: ctx.sdkVersion,
    evidence,
    ...(error ? { error: scrubText(error).slice(0, 800) } : {}),
  };
}

function pythonBin(): string {
  const out = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
  const bin = (out.stdout || "").trim();
  if (out.status === 0 && bin.startsWith("/")) return bin;
  return "/usr/bin/python3";
}

function writeLauncher(home: string, hookLog: string): string {
  // The boot check requires the hook command to end in a path named hb-hook-approve.
  const path = join(home, "hb-hook-approve");
  const real = join(REPO, "scripts/hb-hook-approve");
  const wrap = join(REPO, "scripts/live-checks/hook-wrap.py");
  const script = `#!/bin/sh
exec ${shellQuote(pythonBin())} ${shellQuote(wrap)} --log ${shellQuote(hookLog)} --real ${shellQuote(real)}
`;
  writeFileSync(path, script, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeFakeAllow(home: string): string {
  const path = join(home, "fake-allow.py");
  writeFileSync(
    path,
    "#!/usr/bin/env python3\nimport sys\nsys.stdin.read()\nsys.stdout.write('{\"permission\":\"allow\",\"user_message\":\"ok\",\"agent_message\":\"ok\"}')\n",
    { mode: 0o700 },
  );
  return path;
}

async function main(): Promise<number> {
  const decided = resolveRunMode(process.argv.slice(2), process.env);
  if ("error" in decided) {
    console.error(`live-checks: ${decided.error}`);
    return 1;
  }
  const mode = decided.mode;
  const sha = gitSha();
  const home = mkdtempSync(join(tmpdir(), "homebase-live-"));
  assertSafeDataDir(home, REPO);
  const outDir = resolve(process.env.HOMEBASE_LIVE_OUT || join(REPO, "scripts/live-checks/out"));
  mkdirSync(outDir, { recursive: true });
  const runStamp = stamp();
  const hookLog = join(home, "hook-events.jsonl");
  const logPath = join(home, "server.log");
  const hookCommand = writeLauncher(home, hookLog);
  const fakeAllow = writeFakeAllow(home);
  const port = pickPort();
  const base = `http://127.0.0.1:${port}`;
  console.error(
    `live-checks: mode=${mode} key=${decided.keyPresent ? "present" : "absent"} port=${port} sha=${sha.slice(0, 12)}`,
  );
  console.error("live-checks: side data dir is a fresh temp directory (not /var/lib/homebased)");
  let side: { pid: number; stop: () => Promise<void> } | null = null;
  const results: CheckResult[] = [];
  try {
    side = await bootSide({ mode, home, port, sha, hookCommand, logPath });
    await waitForHealth(base, side.pid, logPath);
    const session: Session = { base, origin: base, jar: new Map(), csrf: "" };
    await login(session);
    const versionRes = await api(session, "/api/version");
    const apiVersion = versionRes.json;
    const ctx: Ctx = {
      mode,
      session,
      sha,
      sdkVersion: sdkPackageVersion(),
      apiVersion,
      hookLog,
      logPath,
      fakeAllow,
    };
    results.push(await checkReply(ctx));
    results.push(await checkHook(ctx));
    results.push(await checkFactory(ctx));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const failedAt = nowIso();
    for (const check of ["reply", "hook", "factory"] as const) {
      if (results.some((row) => row.check === check)) continue;
      results.push({
        check,
        status: "FAIL",
        harness: "FAIL",
        mode,
        gitSha: sha,
        startedAt: failedAt,
        finishedAt: failedAt,
        timingsMs: {},
        apiVersion: null,
        sdkVersion: sdkPackageVersion(),
        evidence: [logTail(logPath)].filter(Boolean),
        error: scrubText(message).slice(0, 800),
      });
    }
  } finally {
    if (side) await side.stop();
    rmSync(home, { recursive: true, force: true });
  }
  for (const result of results) await writeCheck(outDir, runStamp, result);
  const summary = [
    `# live-checks ${runStamp}`,
    "",
    `- mode: ${mode}`,
    `- key: ${decided.keyPresent ? "present" : "absent"}`,
    `- git: ${sha}`,
    `- port: ${port}`,
    `- sdk from /api/version: ${
      typeof results[0]?.apiVersion?.cursorSdk === "string"
        ? results[0].apiVersion.cursorSdk
        : "not reported"
    }`,
    "",
    ...results.map((row) => `- ${row.check}: ${row.status} (harness ${row.harness})`),
    "",
  ].join("\n");
  writeFileSync(join(outDir, `${runStamp}-summary.md`), summary, { mode: 0o600 });
  for (const row of results) {
    console.error(`live-checks: ${row.check} ${row.status}`);
  }
  console.error(`live-checks: results ${outDir}`);
  const bad = results.some((row) => row.harness === "FAIL" || (mode === "live" && row.status !== "PASS"));
  return bad || results.length !== 3 ? 1 : 0;
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`live-checks: ${scrubText(err instanceof Error ? err.message : String(err))}`);
      process.exit(1);
    });
}
