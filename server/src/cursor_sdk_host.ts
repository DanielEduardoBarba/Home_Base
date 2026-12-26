/**
 * HB-OWN-02: Spawn Cursor SDK jobs as a setpriv/runuser child of the checkout
 * owner (real uid/gid/groups), not just HOME/USER env on a root process.
 */
import type { InlineMcpServer } from "./bot_connectors";
import type { BotHookConfig } from "./bot_hooks";
import type { McpAuthDecisionLike, McpAuthRequestLike } from "./bot_connector_auth";
import { spawn, type Subprocess } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { argvWithVaultHide, vaultHidingArgv } from "./vault_hide";

export { argvWithVaultHide, vaultHidingArgv } from "./vault_hide";
import {
  loginEnvForUser,
  setprivPrefix,
  type SeatUser,
} from "./shell_env";
import { resolveProjectOwner } from "./project_owner";
import { sdkExactMergeEnv, sdkRootDriftProblems, stripGitDiscoveryVars } from "./bot_hook_gitroot";
import { BotHookError } from "./bot_hooks";
import { ensureTrustedGit, gitResolutionProblems, withTrustedFirst } from "./trusted_git";
import { appendTrace } from "./trace";
import { registerSdkWorker, unregisterSdkWorker } from "./sdk_worker_cap";
import {
  FramedWriter,
  IpcFrameError,
  readFrame,
  type ByteReader,
  type Json,
} from "./ipc_framing";

export type SdkWorkerReady = {
  uid: number;
  gid: number;
  pid: number;
  /** Bun version inside the worker (empty for workers older than 1.29.27). */
  bun?: string;
};

export type SdkWorkerExit = { exitCode: number | null; signal: string | null };
export type SdkWorkerFatal = { kind: string; message: string };

/**
 * The SDK worker process or its pipe failed. Always a Home Base error: the
 * request never got an answer from Cursor because the local worker died or
 * its reply stream broke. Retryable with a fresh worker.
 */
export class SdkWorkerError extends Error {
  readonly hbSource = "homebase" as const;
  readonly hbReason: string;
  readonly hbTransient: boolean;
  readonly exit: SdkWorkerExit | null;
  readonly fatalKind?: string;

  constructor(
    reason: string,
    opts: { exit?: SdkWorkerExit | null; fatalKind?: string; transient?: boolean } = {},
  ) {
    super(`sdk-worker: ${reason}`);
    this.name = "SdkWorkerError";
    this.hbReason = reason;
    this.hbTransient = opts.transient ?? true;
    this.exit = opts.exit ?? null;
    this.fatalKind = opts.fatalKind;
  }
}

const SDK_WORKER_EXIT_REASONS: Record<number, string> = {
  66: "could not read a message from Home Base (corrupt frame)",
  70: "crashed on an uncaught exception",
};

function lastUsefulLine(lines: string[] | undefined): string {
  for (let i = (lines?.length || 0) - 1; i >= 0; i--) {
    const l = String(lines![i] || "").trim();
    if (l) return l.length > 200 ? `${l.slice(0, 199)}…` : l;
  }
  return "";
}

/** One sentence saying how the SDK worker failed (exit code, signal, fatal frame, last log line). */
export function describeSdkWorkerFailure(p: {
  exit: SdkWorkerExit | null;
  fatal?: SdkWorkerFatal | null;
  readError?: string;
  stderrTail?: string[];
  /** Phase, e.g. "before it was ready". */
  when?: string;
}): string {
  const who = "the Cursor SDK worker process";
  const f = p.fatal;
  let what: string;
  if (f?.kind === "ipc_read") {
    what = `${who} could not read a message from Home Base (${f.message}) and exited`;
  } else if (f?.kind === "uncaught_exception") {
    what = `${who} crashed on an uncaught exception: ${f.message}`;
  } else if (f) {
    what = `${who} crashed: ${f.message}`;
  } else if (p.exit?.signal) {
    const oom = p.exit.signal === "SIGKILL" ? " (often the out-of-memory killer)" : "";
    what = `${who} was killed by ${p.exit.signal}${oom}`;
  } else if (p.exit && p.exit.exitCode !== null) {
    const known = SDK_WORKER_EXIT_REASONS[p.exit.exitCode];
    what =
      p.exit.exitCode === 0
        ? `${who} exited unexpectedly (code 0)`
        : `${who} exited with code ${p.exit.exitCode}${known ? ` — ${known}` : ""}`;
  } else if (p.readError) {
    what = `Home Base could not read the reply stream from ${who} (${p.readError})`;
  } else {
    what = `${who} closed its reply stream without exiting`;
  }
  if (p.when) what = `${what} ${p.when}`;
  const tail = f ? "" : lastUsefulLine(p.stderrTail);
  return tail ? `${what}; last worker log: "${tail}"` : what;
}

/** Marks agent handles that own an SDK worker process (closed after each run). */
export const SDK_WORKER_HANDLE = Symbol.for("homebase.sdkWorkerHandle");

export function isSdkWorkerHandle(agent: unknown): boolean {
  return Boolean(
    agent && typeof agent === "object" && (agent as Record<symbol, unknown>)[SDK_WORKER_HANDLE],
  );
}

/** Rebuild an Error from a worker `error` frame, keeping SDK class/status/code. */
export function errorFromWorkerFrame(msg: Json): Error {
  const info =
    msg.errorInfo && typeof msg.errorInfo === "object"
      ? (msg.errorInfo as Record<string, unknown>)
      : {};
  const err = new Error(String(msg.error || info.message || "sdk-worker error")) as Error &
    Record<string, unknown>;
  if (typeof info.name === "string" && info.name) err.name = info.name;
  for (const k of ["code", "status", "isRetryable", "requestId"] as const) {
    if (info[k] !== undefined) err[k] = info[k];
  }
  return err;
}

function signalName(sig: unknown): string | null {
  return sig == null || sig === "" ? null : String(sig);
}

async function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((resolve) => {
        t = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (t) clearTimeout(t);
  }
}

type ToolDef = {
  description?: string;
  inputSchema?: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<string>;
};

type SdkRunDone = {
  status?: string;
  result?: string;
  error?: { message?: string; code?: string };
  /** CLI TokenUsage forwarded from the worker's `run.wait()`. */
  usage?: unknown;
  /** CLI model selection forwarded from the worker's `run.wait()`. */
  model?: unknown;
};

type AgentRunLike = {
  id?: string;
  status?: string;
  stream: () => AsyncIterable<unknown>;
  wait: () => Promise<SdkRunDone>;
  cancel?: () => Promise<void> | void;
};

type AgentHandleLike = {
  agentId?: string;
  send: (
    message:
      | string
      | {
          text: string;
          images?: Array<{
            data: string;
            mimeType: string;
            dimension?: { width: number; height: number };
          }>;
        },
    options?: {
      mode?: string;
      onDelta?: (args: { update: Record<string, unknown> }) => void | Promise<void>;
    },
  ) => Promise<AgentRunLike>;
  close?: () => Promise<void> | void;
};

/** True when this executable is the Bun runtime, not the compiled Home Base binary. */
export function isBunExecPath(execPath: string): boolean {
  const base = basename(execPath).toLowerCase();
  // pnpm/npm installs of bun expose execPath as ".../bun/bin/bun.exe" even on Linux.
  return base === "bun" || base === "bun.exe" || base.startsWith("bun-");
}

function resolveSdkWorkerCmd(): string[] {
  const exec = process.execPath;
  if (isBunExecPath(exec)) {
    // Direct worker module — avoid loading entry.ts (ensureAskpass / app boot).
    const worker = join(import.meta.dir, "cursor_sdk_worker.ts");
    return [exec, "run", worker];
  }
  return [exec, "--cursor-sdk-worker"];
}

export type SdkWorkerScope = { jobId?: string; chatKey?: string };

const sdkWorkerAls = new AsyncLocalStorage<SdkWorkerScope>();

/** Bind later SDK worker spawns in this async chain to a job and/or chat. */
export function enterSdkWorkerScope(scope: SdkWorkerScope): void {
  // Replace the previous store. Merging would keep a prior jobId after a later
  // chat-only bind, so cancel of job A could match chat B's worker.
  sdkWorkerAls.enterWith({ jobId: scope.jobId, chatKey: scope.chatKey });
}

/** Current SDK worker bind for this async chain. */
export function getSdkWorkerScope(): SdkWorkerScope | undefined {
  return sdkWorkerAls.getStore();
}

type LiveSdkWorker = {
  pid: number;
  cwd: string;
  jobId?: string;
  chatKey?: string;
  kill: () => Promise<void>;
};

const liveSdkWorkers = new Set<LiveSdkWorker>();

/** Track a live SDK worker so cancel can stop it. Returns an untrack function. */
export function trackSdkWorker(entry: LiveSdkWorker): () => void {
  liveSdkWorkers.add(entry);
  return () => {
    liveSdkWorkers.delete(entry);
  };
}

/**
 * Stop SDK workers that belong to a cancelled job or chat.
 * At least one of jobId, chatKey, or cwd is required so a cancel cannot
 * wipe every worker on the laptop.
 */
export async function killSdkWorkers(match: {
  jobId?: string;
  chatKey?: string;
  cwd?: string;
}): Promise<number> {
  if (!match.jobId && !match.chatKey && !match.cwd) return 0;
  const hits = [...liveSdkWorkers].filter((w) => {
    if (match.jobId && w.jobId !== match.jobId) return false;
    if (match.chatKey && w.chatKey !== match.chatKey) return false;
    if (match.cwd && w.cwd !== match.cwd) return false;
    return true;
  });
  await Promise.all(
    hits.map(async (w) => {
      liveSdkWorkers.delete(w);
      try {
        await w.kill();
      } catch {
        /* already gone */
      }
    }),
  );
  return hits.length;
}

/** Refuse a worker whose uid is not the checkout owner (including uid 0). */
export function assertSdkWorkerUid(got: number, expected: number): void {
  if (got !== expected) {
    throw new Error(`sdk-worker uid mismatch: got ${got}, expected ${expected}`);
  }
}

/** True when homebased is root and the checkout owner is a real non-root user. */
export function shouldRunSdkAsOwner(cwd: string): boolean {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    return false;
  }
  const owner = resolveProjectOwner(cwd);
  return owner.uid > 0 && owner.uid !== 0;
}

/**
 * Spawn a short-lived setpriv child and return its real getuid()/getgid().
 * Used by unit/harness tests (HOMEBASE_SDK_PROBE=1).
 */
export async function probeSdkOwnerChildUid(
  cwd: string,
  owner?: SeatUser,
): Promise<SdkWorkerReady> {
  const seat = owner && owner.uid > 0 ? owner : resolveProjectOwner(cwd);
  const session = await spawnSdkWorkerSession(seat, { probe: true });
  try {
    return session.ready;
  } finally {
    await session.kill();
  }
}

type PumpWaiter = {
  reject: (e: Error) => void;
  promise?: Promise<unknown>;
};

/**
 * Settle every in-flight IPC waiter when the pump dies (ipc bad size, EOF, …).
 * A `.catch` is attached before `reject` so a done-promise that `send()` created
 * but the caller has not awaited yet cannot become an unhandledRejection.
 */
export function failSdkPumpWaiters(
  pumpError: Error,
  groups: Array<Iterable<PumpWaiter>>,
): void {
  for (const group of groups) {
    for (const w of group) {
      if (w.promise) void w.promise.catch(() => undefined);
      try {
        w.reject(pumpError);
      } catch {
        /* one waiter must not strand the rest */
      }
    }
  }
}

type WorkerSession = {
  ready: SdkWorkerReady;
  proc: Subprocess;
  send: (obj: Json) => void;
  next: () => Promise<Json>;
  kill: () => Promise<void>;
  /** Last stderr lines from the worker (newest last). */
  stderrTail: () => string[];
  /** Exit code/signal once the worker has exited, or null if still running after `graceMs`. */
  exitStatus: (graceMs: number) => Promise<SdkWorkerExit | null>;
};

const STDERR_TAIL_LINES = 12;

/**
 * 1.26: merge a bot's injected secrets into a worker env without letting
 * them shadow anything Home Base itself set (HOME, PATH, HOMEBASE_*, …).
 */
export function mergeInjectedEnv(
  base: Record<string, string>,
  extra?: Record<string, string>,
): Record<string, string> {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    if (k in out || k.startsWith("HOMEBASE_")) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Env for every SDK worker spawn (probe and real runs). Always strips the same
 * git discovery vars our hook-root check does (GIT_DIR, GIT_WORK_TREE,
 * GIT_CEILING_DIRECTORIES, …), including any copy from the seat login or a
 * bot's injected env, so the SDK's I1 and our check agree.
 */
export function buildSdkWorkerEnv(
  seat: SeatUser,
  opts: { probe?: boolean; extraEnv?: Record<string, string>; scratch?: string } = {},
): Record<string, string> {
  const scratch = opts.scratch || `/tmp/homebase-sdk-${seat.uid}-${process.pid}`;
  const login = loginEnvForUser(seat);
  const env: Record<string, string> = {
    ...login,
    HOME: seat.home,
    USER: seat.name,
    LOGNAME: seat.name,
    HOMEBASE_SDK_WORKER: "1",
    HOMEBASE_HOME: scratch,
    HOMEBASE_RUNTIME: join(scratch, ".runtime"),
    TMPDIR: scratch,
  };
  if (opts.probe) env.HOMEBASE_SDK_PROBE = "1";
  delete env.HOMEBASE_SELF_TEST;
  const merged = opts.probe ? env : mergeInjectedEnv(env, opts.extraEnv);
  const out = stripGitDiscoveryVars(merged);
  // H9-PATH: the SDK resolves `git` through this PATH, and the login-env PATH starts with
  // bot-writable ~/.local/bin, ~/.bun/bin and pnpm. Put Home Base's trusted git dir first
  // (it holds only a `git` symlink to the absolute system git) and tell the worker where
  // it is (the worker's HOMEBASE_RUNTIME is a scratch dir, so it can't derive it).
  delete out.HB_TRUSTED_BIN_DIR;
  delete out.CURSOR_API_KEY;
  for (const key of Object.keys(out)) {
    const value = out[key] || "";
    if (value.includes("hb_mcp_") || key === "HOMEBASE_HOOK_SECRET") delete out[key];
  }
  try {
    const t = ensureTrustedGit();
    out.PATH = withTrustedFirst(out.PATH || "", t.dir);
    out.HB_TRUSTED_BIN_DIR = t.dir;
  } catch {
    /* bot runs are refused by the guard (gitResolutionProblems); other runs keep going */
  }
  return out;
}

async function spawnSdkWorkerSession(
  seat: SeatUser,
  opts: { probe?: boolean; extraEnv?: Record<string, string>; guardCwd?: string; isolateRuntime?: boolean; cwd?: string } = {},
): Promise<WorkerSession> {
  const inner = resolveSdkWorkerCmd();
  if (opts.probe) inner.push("--probe");

  const prefix = setprivPrefix(seat);
  let cmd = inner;
  let egressStop: (() => Promise<void>) | null = null;
  let egressEnv: Record<string, string> | null = null;
  if (opts.isolateRuntime) {
    const { probeSandbox, buildWorkerHostArgv } = await import("./recursive/guard");
    const probe = probeSandbox();
    if (!probe.ok || !probe.bwrap) throw new Error("sandbox unavailable");
    if (typeof process.getuid === "function" && process.getuid() === 0 && !prefix) {
      throw new Error("sandbox unavailable");
    }
    const project = opts.cwd || opts.guardCwd;
    if (!project) throw new Error("sandbox unavailable");
    const scratch = `/tmp/homebase-sdk-${seat.uid}-${process.pid}`;
    try { mkdirSync(scratch, { recursive: true }); } catch { /* best-effort */ }
    // bwrap is the outer process. setpriv, when needed, runs inside it
    // (guard keeps CAP_SETUID for the drop). Do not wrap again with
    // vaultHidingArgv — that would put setpriv under a second bwrap and
    // fail with setresuid EPERM / exit 127.
    const { startCursorEgressProxy } = await import("./egress_proxy");
    const egress = await startCursorEgressProxy();
    cmd = buildWorkerHostArgv({
      bwrap: probe.bwrap,
      inner,
      setpriv: prefix,
      project,
      scratch,
      egressDir: egress.dir,
    });
    egressStop = () => egress.stop();
    egressEnv = {
      HTTPS_PROXY: "http://127.0.0.1:3128",
      HTTP_PROXY: "http://127.0.0.1:3128",
      https_proxy: "http://127.0.0.1:3128",
      http_proxy: "http://127.0.0.1:3128",
      HOMEBASE_EGRESS_SOCK: egress.sandboxSock,
    };
  } else if (typeof process.getuid === "function" && process.getuid() === 0 && !prefix) {
    throw new Error(
      "setpriv/runuser required to run Cursor SDK jobs as checkout owner",
    );
  } else {
    // setpriv/runuser stays outside bwrap; vault hide wraps only the worker.
    cmd = argvWithVaultHide(inner, prefix);
  }

  const scratch = `/tmp/homebase-sdk-${seat.uid}-${process.pid}`;
  try {
    mkdirSync(scratch, { recursive: true });
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      Bun.spawnSync(["chown", `${seat.uid}:${seat.gid}`, scratch]);
      Bun.spawnSync(["chmod", "700", scratch]);
    }
  } catch {
    /* best-effort */
  }

  const env = buildSdkWorkerEnv(seat, { probe: opts.probe, extraEnv: opts.extraEnv, scratch });
  if (egressEnv) {
    Object.assign(env, egressEnv);
    delete env.NO_PROXY;
    delete env.no_proxy;
  }

  // Bot runs: check the exact env the worker will get (PATH included) BEFORE spawning.
  // The worker repeats it inside itself right before Agent.create/resume.
  if (opts.guardCwd) {
    const problems = [...gitResolutionProblems(env)];
    if (problems.length === 0) problems.push(...sdkRootDriftProblems(opts.guardCwd, sdkExactMergeEnv(env)));
    if (problems.length) throw new BotHookError(problems.join("; "));
  }

  const proc = spawn(cmd, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  if (egressStop) void proc.exited.finally(() => void egressStop?.());

  const stdout = proc.stdout as ReadableStream<Uint8Array>;
  const reader = stdout.getReader() as ByteReader;
  const buf = { cur: new Uint8Array(0) };

  const tail: string[] = [];
  const stderrDone = (async () => {
    try {
      const err = proc.stderr;
      if (err && typeof err !== "number") {
        const r = (err as ReadableStream<Uint8Array>).getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          const chunk = dec.decode(value).trim();
          if (!chunk) continue;
          appendTrace("info", `sdk-worker: ${chunk}`, "cursor");
          for (const line of chunk.split(/\r?\n/)) {
            if (!line.trim()) continue;
            tail.push(line);
            if (tail.length > STDERR_TAIL_LINES) tail.shift();
          }
        }
      }
    } catch (e) {
      appendTrace(
        "warn",
        `sdk-worker stderr ended: ${e instanceof Error ? e.message : String(e)}`,
        "cursor",
      );
    }
  })();

  const exitStatus = async (graceMs: number): Promise<SdkWorkerExit | null> => {
    const exited = await within(proc.exited.then(() => true), graceMs, false);
    if (!exited) return null;
    // Let the last stderr lines land in the tail before describing the exit.
    await within(stderrDone, 500, undefined);
    return { exitCode: proc.exitCode ?? null, signal: signalName(proc.signalCode) };
  };

  // Attach a handler before the race so a late readFrame rejection (the loser
  // after the child exits) cannot surface as an unhandledRejection.
  const readyRead = readFrame(reader, buf);
  void readyRead.catch(() => undefined);
  let readyMsg: Json;
  try {
    readyMsg = await Promise.race([
      readyRead,
      proc.exited.then(() => {
        throw new IpcFrameError("ipc_eof", "ipc EOF");
      }),
    ]);
  } catch (e) {
    const eof = e instanceof IpcFrameError && e.code === "ipc_eof";
    const exit = await exitStatus(eof ? 2000 : 0);
    if (!exit) {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }
    const hint =
      exit?.exitCode === 127
        ? " (often setpriv/runuser or a missing binary)"
        : "";
    throw new SdkWorkerError(
      describeSdkWorkerFailure({
        exit,
        readError: eof ? undefined : e instanceof Error ? e.message : String(e),
        stderrTail: tail,
        when: `before it was ready${hint}`,
      }),
      { exit, transient: false },
    );
  }
  if (String(readyMsg.type) !== "ready") {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
    throw new SdkWorkerError(
      `the Cursor SDK worker process sent "${String(readyMsg.type)}" instead of ready`,
      { transient: false },
    );
  }
  const ready: SdkWorkerReady = {
    uid: Number(readyMsg.uid),
    gid: Number(readyMsg.gid),
    pid: Number(readyMsg.pid) || (proc.pid ?? -1),
    ...(typeof readyMsg.bun === "string" ? { bun: readyMsg.bun } : {}),
  };
  const workerCwd = opts.cwd || opts.guardCwd;
  registerSdkWorker(ready.pid, { cwd: workerCwd });
  if (proc.pid && proc.pid !== ready.pid) registerSdkWorker(proc.pid, { cwd: workerCwd });

  const stdin = proc.stdin as {
    write: (b: Uint8Array) => number | boolean | Promise<number | void> | void;
    end?: () => void;
  };
  const framed = new FramedWriter(stdin);
  const send = (obj: Json) => {
    framed.sendFire(obj);
  };

  let killed: Promise<void> | null = null;
  return {
    ready,
    proc,
    send,
    next: () => readFrame(reader, buf),
    stderrTail: () => [...tail],
    exitStatus,
    // Ask the worker to close its agent and exit; only signal it if it does not.
    kill: () =>
      (killed ??= (async () => {
        unregisterSdkWorker(ready.pid);
        if (proc.pid) unregisterSdkWorker(proc.pid);
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        await within(framed.send({ type: "close" }).catch(() => undefined), 1000, undefined);
        try {
          stdin.end?.();
        } catch {
          /* ignore */
        }
        if (await within(proc.exited.then(() => true), 3000, false)) return;
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
        if (await within(proc.exited.then(() => true), 2000, false)) return;
        try {
          proc.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        await within(proc.exited.then(() => undefined), 2000, undefined);
      })()),
  };
}

/**
 * Create an Agent-compatible handle that runs inside a setpriv child as `owner`.
 * Homebase custom tools execute back in the parent via IPC.
 */
export async function createOwnerSdkAgentHandle(opts: {
  cwd: string;
  apiKey: string;
  model: string;
  modelParams?: Array<{ id: string; value: string }>;
  mode: string;
  agentId?: string | null;
  tools: Record<string, ToolDef>;
  owner?: SeatUser;
  /** 1.26: per-bot inline MCP servers (secret values resolved; never logged). */
  mcpServers?: Record<string, InlineMcpServer>;
  onMcpAuthRequest?: (req: McpAuthRequestLike) => Promise<McpAuthDecisionLike | undefined>;
  /** 1.26: this bot's injected secrets — env of this worker process only. */
  extraEnv?: Record<string, string>;
  /** 1.27: approval hook for bot runs (written into the workspace by the worker). */
  hook?: BotHookConfig;
  botRun?: boolean;
  /** Recursive worker: hide HOMEBASE runtime (and the holdout store) from shell and tools. */
  isolateRuntime?: boolean;
}): Promise<{ agent: AgentHandleLike; childUid: number; childGid: number; childPid: number }> {
  const seat =
    opts.owner && opts.owner.uid > 0
      ? opts.owner
      : resolveProjectOwner(opts.cwd);
  const session = await spawnSdkWorkerSession(seat, {
    probe: false,
    extraEnv: opts.extraEnv,
    guardCwd: opts.botRun || opts.hook ? opts.cwd : undefined,
    isolateRuntime: opts.isolateRuntime,
    cwd: opts.cwd,
  });

  const currentUid = typeof process.getuid === "function" ? process.getuid() : -1;
  const expectUid = opts.isolateRuntime && currentUid !== 0 ? currentUid : seat.uid;
  try {
    assertSdkWorkerUid(session.ready.uid, expectUid);
  } catch (e) {
    await session.kill();
    throw e;
  }

  appendTrace(
    "info",
    `sdk-worker started pid=${session.ready.pid} uid=${session.ready.uid} gid=${session.ready.gid} bun=${session.ready.bun || "?"} owner=${seat.name} cwd=${opts.cwd}`,
    "cursor",
  );

  const toolMeta: Record<
    string,
    { description?: string; inputSchema?: Record<string, unknown> }
  > = {};
  for (const [name, t] of Object.entries(opts.tools)) {
    toolMeta[name] = {
      description: t.description,
      inputSchema: t.inputSchema,
    };
  }

  const waiters = new Map<
    string,
    { resolve: (m: Json) => void; reject: (e: Error) => void; promise: Promise<unknown> }
  >();
  const runDeltas = new Map<
    string,
    (update: Record<string, unknown>) => void | Promise<void>
  >();
  const runDone = new Map<
    string,
    {
      resolve: (r: SdkRunDone) => void;
      reject: (e: Error) => void;
      promise: Promise<unknown>;
    }
  >();

  let pumpError: Error | null = null;
  let fatal: SdkWorkerFatal | null = null;
  let closing = false;
  const pump = (async () => {
    try {
      for (;;) {
        const msg = await session.next();
        const type = String(msg.type || "");
        if (type === "mcp_auth_req") {
          session.send(await answerWorkerMcpAuth(msg, opts.onMcpAuthRequest));
          continue;
        }
        if (type === "tool_req") {
          const callId = String(msg.callId || "");
          const name = String(msg.name || "");
          const args = (msg.args || {}) as Record<string, unknown>;
          const tool = opts.tools[name];
          try {
            const result = tool
              ? await tool.execute(args)
              : `unknown tool: ${name}`;
            session.send({ type: "tool_res", callId, result: String(result) });
          } catch (e) {
            session.send({
              type: "tool_res",
              callId,
              error: e instanceof Error ? e.message : String(e),
            });
          }
          continue;
        }
        if (type === "delta") {
          const runId = String(msg.runId || "");
          const cb = runDeltas.get(runId);
          if (cb && msg.update && typeof msg.update === "object") {
            await cb(msg.update as Record<string, unknown>);
          }
          continue;
        }
        if (type === "send_done") {
          const runId = String(msg.runId || "");
          const w = runDone.get(runId);
          if (w) {
            runDone.delete(runId);
            runDeltas.delete(runId);
            const result = (msg.result || {}) as SdkRunDone;
            w.resolve(result);
          }
          continue;
        }
        if (type === "fault") {
          const e = (msg.error || {}) as { message?: unknown };
          appendTrace(
            "warn",
            `sdk-worker pid=${session.ready.pid} ${String(msg.kind || "fault")} (run continues): ${String(e.message || "?")}`,
            "cursor",
          );
          continue;
        }
        if (type === "fatal" || (type === "error" && !msg.reqId)) {
          const e = (msg.error && typeof msg.error === "object" ? msg.error : {}) as {
            message?: unknown;
          };
          fatal = {
            kind: String(msg.kind || "crash"),
            message: String(e.message || (typeof msg.error === "string" ? msg.error : "") || "?"),
          };
          appendTrace(
            "error",
            `sdk-worker pid=${session.ready.pid} fatal ${fatal.kind}: ${fatal.message}`,
            "cursor",
          );
          continue;
        }
        if (
          type === "created" ||
          type === "send_started" ||
          type === "error" ||
          type === "cancelled" ||
          type === "closed" ||
          type === "pong"
        ) {
          const reqId = String(msg.reqId || "");
          if (reqId && waiters.has(reqId)) {
            const w = waiters.get(reqId)!;
            waiters.delete(reqId);
            if (type === "error") {
              w.reject(errorFromWorkerFrame(msg));
            } else {
              w.resolve(msg);
            }
          }
          if (type === "closed") break;
          continue;
        }
      }
    } catch (e) {
      if (closing) {
        pumpError = new SdkWorkerError("the Cursor SDK worker process was closed", {
          transient: false,
        });
      } else {
        const eof = e instanceof IpcFrameError && e.code === "ipc_eof";
        const readError = e instanceof Error ? e.message : String(e ?? "pump end");
        // EOF means the worker is exiting: wait briefly for its exit code. A corrupt
        // frame means the stream is out of sync, so the worker is useless — stop it.
        const exit = eof ? await session.exitStatus(2000) : null;
        if (!eof) void session.kill();
        const reason = describeSdkWorkerFailure({
          exit,
          fatal,
          readError: eof ? undefined : readError,
          stderrTail: session.stderrTail(),
        });
        pumpError = new SdkWorkerError(reason, { exit, fatalKind: fatal?.kind });
        appendTrace(
          "error",
          `sdk-worker pid=${session.ready.pid} bun=${session.ready.bun || "?"} failed: ${reason} (${readError})`,
          "cursor",
        );
      }
      // Mark every waiter handled before reject so a frame error (ipc bad size)
      // cannot become an unhandledRejection when send() has not returned yet.
      failSdkPumpWaiters(pumpError, [waiters.values(), runDone.values()]);
      waiters.clear();
      runDone.clear();
    }
  })();
  void pump.catch((err) => {
    appendTrace(
      "error",
      `sdk-worker pump: ${err instanceof Error ? err.message : String(err)}`,
      "cursor",
    );
  });

  const request = (obj: Json, timeoutMs = 120_000): Promise<Json> => {
    if (pumpError) return Promise.reject(pumpError);
    const reqId = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    let resolveW!: (m: Json) => void;
    let rejectW!: (e: Error) => void;
    const promise = new Promise<Json>((resolve, reject) => {
      resolveW = resolve;
      rejectW = reject;
    });
    // Handled even if the caller has not awaited yet (pump can reject first).
    void promise.catch(() => undefined);
    const t = setTimeout(() => {
      waiters.delete(reqId);
      rejectW(
        Object.assign(new Error(`sdk-worker request timeout (${obj.type})`), {
          hbSource: "timeout",
          hbTimer: "SDK worker request timer",
          hbLimitMs: timeoutMs,
          hbReason: `Home Base got no answer from its Cursor SDK worker for the "${String(obj.type)}" request`,
        }),
      );
    }, timeoutMs);
    waiters.set(reqId, {
      resolve: (m) => {
        clearTimeout(t);
        resolveW(m);
      },
      reject: (e) => {
        clearTimeout(t);
        rejectW(e);
      },
      promise,
    });
    session.send({ ...obj, reqId });
    return promise;
  };

  let created: Json;
  try {
    created = await request(buildWorkerCreateMessage({ ...opts, toolMeta }));
  } catch (e) {
    closing = true;
    await session.kill();
    throw e;
  }

  const agentId =
    created.agentId != null ? String(created.agentId) : undefined;

  const scope = sdkWorkerAls.getStore();
  let untrack: () => void = () => undefined;
  const agent: AgentHandleLike & { [SDK_WORKER_HANDLE]: true } = {
    [SDK_WORKER_HANDLE]: true,
    agentId,
    send: async (message, options) => {
      const runId = `run${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      if (options?.onDelta) {
        runDeltas.set(runId, (update) => options.onDelta!({ update }));
      }
      let resolveDone!: (r: SdkRunDone) => void;
      let rejectDone!: (e: Error) => void;
      const donePromise = new Promise<SdkRunDone>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
      });
      // send() may throw before the caller reaches wait(); the rejection must
      // still be handled or Bun logs unhandledRejection and the chat looks hung.
      void donePromise.catch(() => undefined);
      runDone.set(runId, { resolve: resolveDone, reject: rejectDone, promise: donePromise });
      const started = await request({
        type: "send",
        runId,
        message,
        mode: options?.mode,
      });
      const run: AgentRunLike = {
        id: started.id != null ? String(started.id) : runId,
        stream: async function* () {
          /* deltas delivered via onDelta */
        },
        wait: () => donePromise,
        cancel: async () => {
          session.send({ type: "cancel", runId });
        },
      };
      return run;
    },
    close: async () => {
      closing = true;
      untrack();
      await session.kill();
      await pump.catch(() => undefined);
    },
  };

  untrack = trackSdkWorker({
    pid: session.ready.pid,
    cwd: opts.cwd,
    jobId: scope?.jobId,
    chatKey: scope?.chatKey,
    kill: async () => {
      closing = true;
      untrack();
      await session.kill();
      await pump.catch(() => undefined);
    },
  });

  return {
    agent,
    childUid: session.ready.uid,
    childGid: session.ready.gid,
    childPid: session.ready.pid,
  };
}

/** 1.26: the worker `create` frame (exported for tests). */
export function buildWorkerCreateMessage(opts: {
  apiKey: string;
  cwd: string;
  model: string;
  modelParams?: Array<{ id: string; value: string }>;
  mode: string;
  agentId?: string | null;
  toolMeta: Record<string, { description?: string; inputSchema?: Record<string, unknown> }>;
  mcpServers?: Record<string, InlineMcpServer>;
  onMcpAuthRequest?: unknown;
  hook?: BotHookConfig;
  botRun?: boolean;
}): Json {
  const servers =
    opts.mcpServers && Object.keys(opts.mcpServers).length ? opts.mcpServers : undefined;
  return {
    type: "create",
    apiKey: opts.apiKey,
    cwd: opts.cwd,
    model: opts.model,
    ...(opts.modelParams?.length ? { modelParams: opts.modelParams } : {}),
    mode: opts.mode,
    agentId: opts.agentId || null,
    tools: opts.toolMeta,
    ...(servers ? { mcpServers: servers as unknown as Json } : {}),
    mcpAuth: Boolean(opts.onMcpAuthRequest),
    ...(opts.hook ? { hook: opts.hook as unknown as Json } : {}),
    ...(opts.botRun ? { botRun: true } : {}),
  } as Json;
}

/** 1.26: answer a worker's MCP sign-in request (default: reject). */
export async function answerWorkerMcpAuth(
  msg: Json,
  handler?: (req: McpAuthRequestLike) => Promise<McpAuthDecisionLike | undefined>,
): Promise<Json> {
  const authId = String((msg as { authId?: unknown }).authId || "");
  const serverName = String((msg as { serverName?: unknown }).serverName || "");
  const toolCallId = String((msg as { toolCallId?: unknown }).toolCallId || "");
  let decision: McpAuthDecisionLike | undefined;
  try {
    decision = handler ? await handler({ serverName, toolCallId }) : undefined;
  } catch (e) {
    decision = { kind: "rejected", reason: e instanceof Error ? e.message : String(e) };
  }
  return {
    type: "mcp_auth_res",
    authId,
    decision: (decision || { kind: "rejected", reason: "sign-in not available" }) as unknown as Json,
  };
}
