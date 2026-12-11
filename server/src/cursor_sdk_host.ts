/**
 * HB-OWN-02: Spawn Cursor SDK jobs as a setpriv/runuser child of the checkout
 * owner (real uid/gid/groups), not just HOME/USER env on a root process.
 */
import type { InlineMcpServer } from "./bot_connectors";
import type { BotHookConfig } from "./bot_hooks";
import type { McpAuthDecisionLike, McpAuthRequestLike } from "./bot_connector_auth";
import { spawn, type Subprocess } from "bun";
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
import {
  FramedWriter,
  readFrame,
  type ByteReader,
  type Json,
} from "./ipc_framing";

export type SdkWorkerReady = {
  uid: number;
  gid: number;
  pid: number;
};

type ToolDef = {
  description?: string;
  inputSchema?: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<string>;
};

type AgentRunLike = {
  id?: string;
  status?: string;
  stream: () => AsyncIterable<unknown>;
  wait: () => Promise<{
    status?: string;
    result?: string;
    error?: { message?: string; code?: string };
  }>;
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

function resolveSdkWorkerCmd(): string[] {
  const exec = process.execPath;
  const base = basename(exec).toLowerCase();
  // pnpm/npm installs of bun expose execPath as ".../bun/bin/bun.exe" even on Linux.
  const isBun =
    base === "bun" || base === "bun.exe" || base.startsWith("bun-");
  if (isBun) {
    // Direct worker module — avoid loading entry.ts (ensureAskpass / app boot).
    const worker = join(import.meta.dir, "cursor_sdk_worker.ts");
    return [exec, "run", worker];
  }
  return [exec, "--cursor-sdk-worker"];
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
};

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

  void (async () => {
    try {
      const err = proc.stderr;
      if (err && typeof err !== "number") {
        const r = (err as ReadableStream<Uint8Array>).getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          const line = dec.decode(value).trim();
          if (line) appendTrace("info", `sdk-worker: ${line}`, "cursor");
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

  // Attach a handler before the race so a late readFrame rejection (the loser
  // after the child exits) cannot surface as an unhandledRejection.
  const readyRead = readFrame(reader, buf);
  void readyRead.catch(() => undefined);
  const readyMsg = await Promise.race([
    readyRead,
    proc.exited.then((code) => {
      const hint =
        code === 127
          ? " — often setpriv/runuser or a missing binary (check Logs for sdk-worker stderr)"
          : "";
      throw new Error(`sdk-worker exited before ready (${code ?? "?"})${hint}`);
    }),
  ]);
  if (String(readyMsg.type) !== "ready") {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
    throw new Error(`sdk-worker expected ready, got ${readyMsg.type}`);
  }
  const ready: SdkWorkerReady = {
    uid: Number(readyMsg.uid),
    gid: Number(readyMsg.gid),
    pid: Number(readyMsg.pid) || (proc.pid ?? -1),
  };

  const stdin = proc.stdin as {
    write: (b: Uint8Array) => number | boolean | Promise<number | void> | void;
    end?: () => void;
  };
  const framed = new FramedWriter(stdin);
  const send = (obj: Json) => {
    framed.sendFire(obj);
  };

  return {
    ready,
    proc,
    send,
    next: () => readFrame(reader, buf),
    kill: async () => {
      try {
        await framed.send({ type: "close" });
      } catch {
        /* ignore */
      }
      try {
        stdin.end?.();
      } catch {
        /* ignore */
      }
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      try {
        await proc.exited;
      } catch {
        /* ignore */
      }
    },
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
}): Promise<{ agent: AgentHandleLike; childUid: number; childGid: number }> {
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
  if (session.ready.uid !== expectUid) {
    await session.kill();
    throw new Error(
      `sdk-worker uid mismatch: got ${session.ready.uid}, expected ${expectUid}`,
    );
  }

  appendTrace(
    "info",
    `sdk-worker started uid=${session.ready.uid} gid=${session.ready.gid} owner=${seat.name} cwd=${opts.cwd}`,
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
      resolve: (r: {
        status?: string;
        result?: string;
        error?: { message?: string; code?: string };
      }) => void;
      reject: (e: Error) => void;
      promise: Promise<unknown>;
    }
  >();

  let pumpError: Error | null = null;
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
            const result = (msg.result || {}) as {
              status?: string;
              result?: string;
              error?: { message?: string; code?: string };
            };
            w.resolve(result);
          }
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
              w.reject(new Error(String(msg.error || "sdk-worker error")));
            } else {
              w.resolve(msg);
            }
          } else if (type === "error" && !reqId) {
            pumpError = new Error(String(msg.error || "sdk-worker error"));
          }
          if (type === "closed") break;
          continue;
        }
      }
    } catch (e) {
      pumpError =
        e instanceof Error ? e : new Error(String(e ?? "sdk-worker pump end"));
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
      rejectW(new Error(`sdk-worker request timeout (${obj.type})`));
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

  const created = await request(buildWorkerCreateMessage({ ...opts, toolMeta }));

  const agentId =
    created.agentId != null ? String(created.agentId) : undefined;

  const agent: AgentHandleLike = {
    agentId,
    send: async (message, options) => {
      const runId = `run${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      if (options?.onDelta) {
        runDeltas.set(runId, (update) => options.onDelta!({ update }));
      }
      let resolveDone!: (r: {
        status?: string;
        result?: string;
        error?: { message?: string; code?: string };
      }) => void;
      let rejectDone!: (e: Error) => void;
      const donePromise = new Promise<{
        status?: string;
        result?: string;
        error?: { message?: string; code?: string };
      }>((resolve, reject) => {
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
      await session.kill();
      await pump.catch(() => undefined);
    },
  };

  return {
    agent,
    childUid: session.ready.uid,
    childGid: session.ready.gid,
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
