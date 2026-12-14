/**
 * Every chat/agent error says where it came from. A failure is only called a
 * Cursor/model provider error when there is evidence of an upstream reply.
 */
import { describe, expect, test } from "bun:test";
import {
  chatRetryDelayMs,
  chatRetryMax,
  classifyAgentError,
  classifyRunResultError,
  formatAgentError,
  shouldRetryChatRun,
  type AgentErrorInfo,
} from "../../src/agent_errors";
import { describeSdkWorkerFailure, SdkWorkerError } from "../../src/cursor_sdk_host";
import { IpcFrameError } from "../../src/ipc_framing";

const REF = "hb-abc123";
const c = (err: unknown, origin?: "run-result" | "thrown") => classifyAgentError(err, { ref: REF, origin });

describe("Home Base failures are never Cursor errors", () => {
  test("a broken pipe to the SDK worker (the 'Agent stream interrupted' case)", () => {
    for (const err of [
      new IpcFrameError("ipc_eof", "ipc EOF"),
      new IpcFrameError("ipc_bad_size", "ipc bad size 1094795585"),
      new Error("ipc JSON parse failed (JSON Parse error: Expected '}') near: {\"type\":\"delta\""),
      "ipc bad size 99",
    ]) {
      const i = c(err);
      expect(i.source).toBe("homebase");
      expect(i.label).toBe("Home Base error");
      expect(i.reason).toContain("local Cursor SDK worker process broke");
      expect(i.transient).toBe(true);
    }
  });

  test("a dead SDK worker reports its exit code, signal and last log line", () => {
    const exited = new SdkWorkerError(
      describeSdkWorkerFailure({
        exit: { exitCode: 1, signal: null },
        stderrTail: ["", "error: socket closed unexpectedly"],
      }),
    );
    const i = c(exited);
    expect(i.source).toBe("homebase");
    expect(i.reason).toBe(
      'the Cursor SDK worker process exited with code 1; last worker log: "error: socket closed unexpectedly"',
    );
    expect(i.transient).toBe(true);

    expect(describeSdkWorkerFailure({ exit: { exitCode: null, signal: "SIGKILL" } })).toBe(
      "the Cursor SDK worker process was killed by SIGKILL (often the out-of-memory killer)",
    );
    expect(describeSdkWorkerFailure({ exit: { exitCode: 70, signal: null } })).toContain(
      "crashed on an uncaught exception",
    );
    expect(
      describeSdkWorkerFailure({
        exit: { exitCode: 66, signal: null },
        fatal: { kind: "ipc_read", message: "ipc bad size 1094795585" },
        stderrTail: ["noise"],
      }),
    ).toBe(
      "the Cursor SDK worker process could not read a message from Home Base (ipc bad size 1094795585) and exited",
    );
    expect(describeSdkWorkerFailure({ exit: null, readError: "ipc bad size 7" })).toBe(
      "Home Base could not read the reply stream from the Cursor SDK worker process (ipc bad size 7)",
    );
  });

  test("a local proxy refusing the connection is Home Base, not the internet", () => {
    const i = c(new Error("connect ECONNREFUSED 127.0.0.1:3128"));
    expect(i.source).toBe("homebase");
    expect(i.reason).toContain("local Home Base service");
  });

  test("the local agent store busy lock is Home Base", () => {
    const busy = Object.assign(new Error("Agent a1 already has active run r1"), { name: "AgentBusyError" });
    expect(c(busy).source).toBe("homebase");
  });

  test("an unknown exception thrown inside Home Base is a Home Base error with its class", () => {
    const i = c(new TypeError("Cannot read properties of undefined (reading 'data')"));
    expect(i.source).toBe("homebase");
    expect(i.reason).toBe("TypeError: Cannot read properties of undefined (reading 'data')");
    expect(i.transient).toBe(false);
  });

  test("wait() throwing inside the worker (error.thrown) is not attributed to Cursor", () => {
    const i = classifyRunResultError(
      { status: "error", error: { message: "Cannot find module 'sharp'", thrown: true } },
      REF,
    );
    expect(i.source).toBe("homebase");
  });
});

describe("Cursor/model provider errors carry the upstream status or code", () => {
  test("HTTP statuses", () => {
    const limited = c(Object.assign(new Error("Too many requests"), { name: "RateLimitError", status: 429 }));
    expect(limited).toMatchObject({ source: "provider", status: 429, transient: true });
    expect(limited.reason).toBe("HTTP 429 (rate or usage limit): Too many requests");

    const capped = c(Object.assign(new Error("You've hit your usage limit for this plan"), { status: 429 }));
    expect(capped.transient).toBe(false);

    const auth = c(Object.assign(new Error("Invalid API key"), { name: "AuthenticationError", status: 401 }));
    expect(auth).toMatchObject({ source: "provider", status: 401, transient: false });
    expect(auth.reason).toContain("HTTP 401");

    const server = c(Object.assign(new Error("upstream overloaded"), { status: 503, code: "unavailable" }));
    expect(server).toMatchObject({ source: "provider", status: 503, transient: true });
  });

  test("provider codes from a run result, including stored '[code] message' text", () => {
    const r = classifyRunResultError(
      { status: "error", error: { message: "model is overloaded", code: "resource_exhausted" }, requestId: "req-1" },
      REF,
    );
    expect(r).toMatchObject({ source: "provider", code: "resource_exhausted", requestId: "req-1", transient: true });
    expect(c("[unauthenticated] bad key")).toMatchObject({ source: "provider", code: "unauthenticated" });
  });

  test("a run that reports its own error with no code is the provider's run", () => {
    const i = classifyRunResultError({ status: "error", error: { message: "Model refused the request" } }, REF);
    expect(i.source).toBe("provider");
    expect(i.reason).toBe("the Cursor agent run ended with an error: Model refused the request");
    expect(classifyRunResultError({ status: "failed" }, REF).reason).toContain("ended with status failed");
  });
});

describe("network and timeouts say which hop and which timer", () => {
  test("transport failures between Home Base and the Cursor API", () => {
    for (const err of [
      new Error("read ECONNRESET"),
      new Error("fetch failed"),
      Object.assign(new Error("stream stalled"), { code: "connection_stalled" }),
      Object.assign(new Error("Network error"), { name: "NetworkError" }),
    ]) {
      const i = c(err);
      expect(i.source).toBe("network");
      expect(i.hop).toBe("Home Base → Cursor API");
      expect(i.transient).toBe(true);
    }
  });

  test("Home Base timers", () => {
    const req = c(new Error("sdk-worker request timeout (send)"));
    expect(req).toMatchObject({ source: "timeout", timer: "SDK worker request timer", limitMs: 120_000 });
    const tool = c(new Error("tool homebase_shell timed out"));
    expect(tool).toMatchObject({ source: "timeout", timer: "Home Base tool-call timer", limitMs: 600_000 });
    const tagged = c({ hbSource: "timeout", hbTimer: "bot first-token timer", hbLimitMs: 60_000, hbReason: "No reply" });
    expect(formatAgentError(tagged)).toBe(
      "Timeout (bot first-token timer, limit 1 min): No reply. [ref hb-abc123]",
    );
  });
});

describe("formatting", () => {
  test("label, hop/timer, reason and ref", () => {
    expect(formatAgentError(c(new Error("read ECONNRESET")))).toBe(
      "Network error (Home Base → Cursor API): read ECONNRESET. [ref hb-abc123]",
    );
    expect(formatAgentError(c(new IpcFrameError("ipc_eof", "ipc EOF")))).toBe(
      "Home Base error: the link between Home Base and its local Cursor SDK worker process broke (ipc EOF). [ref hb-abc123]",
    );
  });

  test("a generated ref is short and log-friendly", () => {
    expect(classifyAgentError(new Error("x")).ref).toMatch(/^hb-[0-9a-f]{6}$/);
  });

  test("secrets never reach the reason", () => {
    const i = c(new Error("401 Unauthorized: api_key=crsr_0123456789abcdefghij Bearer abcdefghijklmnopqrstuvwxyz"));
    expect(i.reason).not.toContain("crsr_0123456789abcdefghij");
    expect(i.reason).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });
});

describe("retry policy", () => {
  const transient = c(new Error("read ECONNRESET"));
  const base = { retriesDone: 0, sawOutput: false, aborted: false, maxRetries: 2 };

  test("retries only transient failures that streamed nothing and were not stopped", () => {
    expect(shouldRetryChatRun(transient, base)).toBe(true);
    expect(shouldRetryChatRun(transient, { ...base, sawOutput: true })).toBe(false);
    expect(shouldRetryChatRun(transient, { ...base, aborted: true })).toBe(false);
    expect(shouldRetryChatRun(transient, { ...base, retriesDone: 2 })).toBe(false);
    const auth = c(Object.assign(new Error("bad key"), { status: 401 }));
    expect(shouldRetryChatRun(auth, base)).toBe(false);
  });

  test("exponential backoff with jitter; rate limits wait longer; env overrides", () => {
    const mid = () => 0.5;
    const env = {} as NodeJS.ProcessEnv;
    const net: Pick<AgentErrorInfo, "status" | "code"> = {};
    expect(chatRetryDelayMs(1, net, env, mid)).toBe(1500);
    expect(chatRetryDelayMs(2, net, env, mid)).toBe(3000);
    expect(chatRetryDelayMs(1, { status: 429 }, env, mid)).toBe(4500);
    expect(chatRetryDelayMs(9, { status: 429 }, env, mid)).toBe(15_000);
    expect(chatRetryDelayMs(1, net, env, () => 0)).toBe(1200);
    expect(chatRetryDelayMs(1, net, env, () => 1)).toBe(1800);
    expect(chatRetryDelayMs(1, net, { HOMEBASE_CHAT_RETRY_BASE_MS: "10" } as NodeJS.ProcessEnv, mid)).toBe(10);
    expect(chatRetryMax(env)).toBe(2);
    expect(chatRetryMax({ HOMEBASE_CHAT_RETRY_MAX: "0" } as NodeJS.ProcessEnv)).toBe(0);
    expect(chatRetryMax({ HOMEBASE_CHAT_RETRY_MAX: "99" } as NodeJS.ProcessEnv)).toBe(5);
  });
});
