/**
 * Where a chat/agent failure came from, in words the operator can act on.
 *
 * Every chat error the UI shows goes through classifyAgentError +
 * formatAgentError. A failure is only attributed to Cursor (the model
 * provider) when there is evidence of an upstream response: an HTTP status,
 * a provider error code, an SDK error class that only comes from an upstream
 * reply, or a terminal error reported by the agent run itself. Anything else
 * that fails inside Home Base (the server, the SDK worker process, the pipe
 * between them, a local proxy) is a Home Base error.
 */
import { randomBytes } from "node:crypto";

export type AgentErrorSource = "homebase" | "provider" | "network" | "timeout";

export const AGENT_ERROR_LABELS: Record<AgentErrorSource, string> = {
  homebase: "Home Base error",
  provider: "Cursor/model provider error",
  network: "Network error",
  timeout: "Timeout",
};

export const HOP_HOMEBASE_TO_CURSOR = "Home Base → Cursor API";

export type AgentErrorInfo = {
  source: AgentErrorSource;
  label: string;
  /** One-line concrete reason (secrets redacted). */
  reason: string;
  /** Short correlation id that also appears in the server logs. */
  ref: string;
  status?: number;
  code?: string;
  /** Network hop that failed, e.g. "Home Base → Cursor API". */
  hop?: string;
  /** Timer that fired, e.g. "bot first-token timer". */
  timer?: string;
  limitMs?: number;
  /** Upstream request id when the provider sent one. */
  requestId?: string;
  /** Safe to retry automatically when the run produced no output yet. */
  transient: boolean;
};

/**
 * Optional fields any thrown error may carry so Home Base code can say exactly
 * what failed (SdkWorkerError, request timeouts, …). Plain objects work too.
 */
export type HomeBaseErrorTags = {
  hbSource?: AgentErrorSource;
  hbReason?: string;
  hbHop?: string;
  hbTimer?: string;
  hbLimitMs?: number;
  hbTransient?: boolean;
};

export type ClassifyContext = {
  /** Correlation id for this run (one is generated when omitted). */
  ref?: string;
  /**
   * "run-result": the agent run itself ended with status error (its own
   * report). "thrown": an exception on the Home Base side (default).
   */
  origin?: "run-result" | "thrown";
};

const MAX_REASON = 400;

export function newErrorRef(): string {
  return `hb-${randomBytes(3).toString("hex")}`;
}

/** Strip key-shaped secrets before a reason is shown or logged. */
export function redactErrorText(raw: string): string {
  let s = String(raw ?? "").trim();
  s = s.replace(/(CURSOR_API_KEY|api[_-]?key|authorization|bearer|token)\s*[=:]\s*\S+/gi, "$1=***");
  s = s.replace(/\bkey_[a-zA-Z0-9_-]{12,}\b/g, "key_***");
  s = s.replace(/\bgrok_[a-zA-Z0-9_-]{12,}\b/g, "grok_***");
  s = s.replace(/\bcrsr_[a-zA-Z0-9_-]{12,}\b/g, "crsr_***");
  s = s.replace(/\bsk-[a-zA-Z0-9_-]{10,}\b/g, "sk-***");
  s = s.replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{12,}/gi, "Bearer ***");
  return s;
}

function clip(s: string, max = MAX_REASON): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

type Facts = HomeBaseErrorTags & {
  message: string;
  name?: string;
  code?: string;
  status?: number;
  isRetryable?: boolean;
  requestId?: string;
};

function pick<T>(o: Record<string, unknown>, k: string, test: (v: unknown) => v is T): T | undefined {
  const v = o[k];
  return test(v) ? v : undefined;
}
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

/** Stored run errors are "[code] message". */
function withCodePrefix(facts: Facts): Facts {
  const m = /^\[([a-z0-9_.-]{2,64})\]\s*(.*)$/is.exec(facts.message);
  if (m) {
    facts.code ??= m[1];
    facts.message = m[2] || facts.message;
  }
  return facts;
}

function factsOf(err: unknown): Facts {
  if (err == null) return { message: "" };
  if (typeof err === "string") return withCodePrefix({ message: err });
  if (typeof err !== "object") return { message: String(err) };
  const o = err as Record<string, unknown>;
  const message = isStr(o.message) ? o.message : err instanceof Error ? err.message : "";
  const status = pick(o, "status", isNum) ?? pick(o, "statusCode", isNum);
  const rawCode = pick(o, "code", isStr);
  const facts: Facts = {
    message,
    name: pick(o, "name", isStr),
    // The SDK uses "error"/"unknown" as placeholder codes; they say nothing.
    code: rawCode && !/^(error|unknown)$/i.test(rawCode) ? rawCode : undefined,
    status,
    isRetryable: pick(o, "isRetryable", isBool),
    requestId: pick(o, "requestId", isStr),
    hbSource: pick(o, "hbSource", isStr) as AgentErrorSource | undefined,
    hbReason: pick(o, "hbReason", isStr),
    hbHop: pick(o, "hbHop", isStr),
    hbTimer: pick(o, "hbTimer", isStr),
    hbLimitMs: pick(o, "hbLimitMs", isNum),
    hbTransient: pick(o, "hbTransient", isBool),
  };
  // A nested SDK error (worker errorInfo / run error) may carry the status.
  const info = o.errorInfo ?? o.cause;
  if (info && typeof info === "object" && info !== err) {
    const inner = factsOf(info);
    facts.status ??= inner.status;
    facts.code ??= inner.code;
    facts.name ??= inner.name;
    facts.isRetryable ??= inner.isRetryable;
    facts.requestId ??= inner.requestId;
  }
  return withCodePrefix(facts);
}

const IPC_RE = /\bipc (EOF|bad size|JSON parse|json|error|encode failed)\b|\bjson parse\b|\bsdk-worker\b/i;
const NETWORK_RE =
  /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EPIPE|ERR_HTTP2_[A-Z_]+|UND_ERR_[A-Z_]+)\b|socket hang up|fetch failed|network (error|is unreachable)|connection (reset|refused|closed|lost|stalled)|stream (was )?(reset|closed|terminated)|GOAWAY|TLS|certificate|getaddrinfo/i;
const LOOPBACK_RE = /\b(127\.0\.0\.1|localhost|::1|\[::1\])\b|egress proxy/i;
const USAGE_CAP_RE = /usage|quota|spend|billing|plan limit|limit reached|out of (credits|requests)|exceeded your/i;

const PROVIDER_CODES: Record<string, { transient: boolean; note?: string }> = {
  resource_exhausted: { transient: true, note: "rate or usage limit" },
  rate_limit: { transient: true, note: "rate limit" },
  rate_limited: { transient: true, note: "rate limit" },
  unavailable: { transient: true, note: "service unavailable" },
  internal: { transient: true, note: "provider internal error" },
  deadline_exceeded: { transient: true, note: "provider deadline exceeded" },
  aborted: { transient: true },
  unauthenticated: { transient: false, note: "API key rejected" },
  permission_denied: { transient: false, note: "permission denied" },
  invalid_argument: { transient: false, note: "request rejected" },
  failed_precondition: { transient: false },
  not_found: { transient: false },
  unimplemented: { transient: false },
  feature_unavailable: { transient: false },
};

const NETWORK_CODES = new Set(["connection_stalled", "abort_err"]);

function statusNote(status: number): string {
  if (status === 401) return "API key rejected";
  if (status === 403) return "forbidden";
  if (status === 404) return "not found";
  if (status === 408) return "request timeout";
  if (status === 413) return "request too large";
  if (status === 429) return "rate or usage limit";
  if (status >= 500) return "provider server error";
  return "request rejected";
}

function info(
  source: AgentErrorSource,
  reason: string,
  ref: string,
  extra: Partial<Omit<AgentErrorInfo, "source" | "label" | "reason" | "ref">> = {},
): AgentErrorInfo {
  return {
    source,
    label: AGENT_ERROR_LABELS[source],
    reason: clip(redactErrorText(reason) || "unknown failure"),
    ref,
    transient: false,
    ...extra,
  };
}

/** Classify any thrown error, run-result error, or message into a source + reason. */
export function classifyAgentError(err: unknown, ctx: ClassifyContext = {}): AgentErrorInfo {
  const ref = ctx.ref || newErrorRef();
  const f = factsOf(err);
  const msg = f.message || (f.code ? f.code : "") || "unknown failure";
  const code = f.code ? f.code.toLowerCase() : undefined;
  const base = {
    ...(f.status ? { status: f.status } : {}),
    ...(f.code ? { code: f.code } : {}),
    ...(f.requestId ? { requestId: f.requestId } : {}),
  };

  // 1. Home Base code already said exactly what failed.
  if (f.hbSource && AGENT_ERROR_LABELS[f.hbSource]) {
    return info(f.hbSource, f.hbReason || msg, ref, {
      ...base,
      ...(f.hbHop ? { hop: f.hbHop } : {}),
      ...(f.hbTimer ? { timer: f.hbTimer } : {}),
      ...(f.hbLimitMs ? { limitMs: f.hbLimitMs } : {}),
      transient: f.hbTransient ?? false,
    });
  }

  // 2. The pipe to the local SDK worker broke — never a Cursor error.
  if (code === "ipc_eof" || code === "ipc_bad_size" || code === "ipc_bad_json" || IPC_RE.test(msg)) {
    const reqTimeout = /sdk-worker request timeout \(([a-z_]+)\)/i.exec(msg);
    if (reqTimeout) {
      return info(
        "timeout",
        `Home Base got no answer from its Cursor SDK worker for the "${reqTimeout[1]}" request`,
        ref,
        { timer: "SDK worker request timer", limitMs: 120_000 },
      );
    }
    return info(
      "homebase",
      `the link between Home Base and its local Cursor SDK worker process broke (${msg})`,
      ref,
      { ...base, transient: true },
    );
  }

  // 3. Tool calls that Home Base runs for the agent.
  const toolTimeout = /^tool (\S+) timed out/i.exec(msg);
  if (toolTimeout) {
    return info("timeout", `the Home Base tool ${toolTimeout[1]} did not finish`, ref, {
      timer: "Home Base tool-call timer",
      limitMs: 600_000,
    });
  }

  // 4. Local busy lock in the SDK's on-disk agent store.
  if (f.name === "AgentBusyError" || /already has active run|locking protocol/i.test(msg)) {
    return info("homebase", `the local agent session still had an active run (${msg})`, ref, base);
  }

  // 5. An upstream HTTP status is the strongest evidence.
  if (f.status && f.status >= 400 && f.status <= 599) {
    const capped = f.status === 429 && USAGE_CAP_RE.test(msg);
    const transient = !capped && (f.status === 429 || f.status === 408 || f.status >= 500);
    return info(
      "provider",
      `HTTP ${f.status}${f.code ? ` ${f.code}` : ""} (${statusNote(f.status)}): ${msg}`,
      ref,
      { ...base, transient },
    );
  }

  // 6. Provider / transport error codes.
  if (code && NETWORK_CODES.has(code)) {
    return info("network", `${f.code}: ${msg}`, ref, {
      ...base,
      hop: HOP_HOMEBASE_TO_CURSOR,
      transient: true,
    });
  }
  if (code && PROVIDER_CODES[code]) {
    const p = PROVIDER_CODES[code]!;
    const capped = (code === "resource_exhausted" || code.startsWith("rate")) && USAGE_CAP_RE.test(msg);
    return info("provider", `${f.code}${p.note ? ` (${p.note})` : ""}: ${msg}`, ref, {
      ...base,
      transient: p.transient && !capped,
    });
  }

  // 7. SDK error classes that only come from an upstream reply.
  if (f.name === "RateLimitError") {
    return info("provider", `rate or usage limit: ${msg}`, ref, {
      ...base,
      transient: !USAGE_CAP_RE.test(msg),
    });
  }
  if (f.name === "AuthenticationError") {
    return info("provider", `API key rejected: ${msg}`, ref, base);
  }

  // 8. Transport failures. Loopback means a local Home Base service, not the internet.
  if (NETWORK_RE.test(msg) || (f.name === "NetworkError" && !f.status)) {
    if (LOOPBACK_RE.test(msg)) {
      return info("homebase", `a local Home Base service refused or dropped the connection (${msg})`, ref, base);
    }
    return info("network", msg, ref, { ...base, hop: HOP_HOMEBASE_TO_CURSOR, transient: true });
  }

  if (f.name === "ConfigurationError") {
    return info("provider", `request rejected: ${msg}`, ref, base);
  }

  // 9. The agent run reported its own terminal error.
  if (ctx.origin === "run-result") {
    return info("provider", `the Cursor agent run ended with an error: ${msg}`, ref, {
      ...base,
      transient: f.isRetryable === true,
    });
  }

  // 10. Anything else failed on this machine.
  const where = f.name && /Error$/.test(f.name) && f.name !== "Error" ? `${f.name}: ` : "";
  return info("homebase", `${where}${msg}`, ref, base);
}

/**
 * Classify a `run.wait()` result whose status is error/failed. The SDK worker
 * marks `error.thrown` when wait() threw instead of reporting a result.
 */
export function classifyRunResultError(
  result: { status?: string; error?: unknown; requestId?: unknown } | null | undefined,
  ref?: string,
): AgentErrorInfo {
  const e = (result?.error && typeof result.error === "object" ? result.error : {}) as Record<
    string,
    unknown
  >;
  const message =
    (typeof e.message === "string" && e.message.trim()) ||
    (typeof result?.error === "string" && result.error.trim()) ||
    `the agent run ended with status ${String(result?.status || "error")}`;
  const requestId =
    typeof e.requestId === "string"
      ? e.requestId
      : typeof result?.requestId === "string"
        ? result.requestId
        : undefined;
  return classifyAgentError(
    { ...e, message, ...(requestId ? { requestId } : {}) },
    { ref, origin: e.thrown === true ? "thrown" : "run-result" },
  );
}

/** Automatic retries for a chat turn that failed transiently before any output (default 2). */
export function chatRetryMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.HOMEBASE_CHAT_RETRY_MAX);
  if (env.HOMEBASE_CHAT_RETRY_MAX !== undefined && Number.isFinite(raw) && raw >= 0) {
    return Math.min(5, Math.floor(raw));
  }
  return 2;
}

/** Exponential backoff with ±20% jitter; rate limits back off 3× longer. Capped at 15s. */
export function chatRetryDelayMs(
  retryNumber: number,
  i: Pick<AgentErrorInfo, "status" | "code">,
  env: NodeJS.ProcessEnv = process.env,
  rand: () => number = Math.random,
): number {
  const rawBase = Number(env.HOMEBASE_CHAT_RETRY_BASE_MS);
  const base =
    env.HOMEBASE_CHAT_RETRY_BASE_MS !== undefined && Number.isFinite(rawBase) && rawBase >= 0
      ? rawBase
      : 1500;
  const rateLimited = i.status === 429 || /^(resource_exhausted|rate_limit(ed)?)$/i.test(i.code || "");
  const exp = base * (rateLimited ? 3 : 1) * 2 ** Math.max(0, retryNumber - 1);
  return Math.min(15_000, Math.round(exp * (0.8 + 0.4 * rand())));
}

/**
 * Retry only when it cannot repeat side effects: the failure is transient, the
 * failed attempt streamed nothing (so no tool ran and no text was shown), and
 * nobody stopped the run.
 */
export function shouldRetryChatRun(
  i: AgentErrorInfo,
  s: { retriesDone: number; sawOutput: boolean; aborted: boolean; maxRetries: number },
): boolean {
  return i.transient && !s.sawOutput && !s.aborted && s.retriesDone < s.maxRetries;
}

/** "Label (hop / timer): reason [ref hb-xxxxxx]" — the text every chat error shows. */
export function formatAgentError(i: AgentErrorInfo): string {
  const where: string[] = [];
  if (i.hop) where.push(i.hop);
  if (i.timer) where.push(i.limitMs ? `${i.timer}, limit ${formatLimit(i.limitMs)}` : i.timer);
  const head = where.length ? `${i.label} (${where.join("; ")})` : i.label;
  const reason = /[.!?…]$/.test(i.reason) ? i.reason : `${i.reason}.`;
  return `${head}: ${reason} [ref ${i.ref}]`;
}

export function formatLimit(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} min`;
  if (ms >= 1000) return `${Math.round(ms / 1000)}s`;
  return `${ms}ms`;
}

/** Fields broadcast with a chat `error` event so the UI can title it by source. */
export function agentErrorEventFields(i: AgentErrorInfo): Record<string, unknown> {
  return {
    source: i.source,
    label: i.label,
    reason: i.reason,
    ref: i.ref,
    ...(i.status ? { status: i.status } : {}),
    ...(i.code ? { code: i.code } : {}),
    ...(i.hop ? { hop: i.hop } : {}),
    ...(i.timer ? { timer: i.timer } : {}),
    ...(i.limitMs ? { limitMs: i.limitMs } : {}),
  };
}
