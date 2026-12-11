/**
 * Per-job token usage from the Cursor run result.
 *
 * `run.wait()` resolves to a RunResult. When the CLI reports usage, that
 * object carries `usage` (TokenUsage: `inputTokens`, `outputTokens`,
 * `totalTokens`, plus cache fields) and `model` (`{ id }` or a string).
 * Stream `token-delta` events are not counts of the job. A field the result
 * omits stays null — this module never fills a gap from another field.
 */

export type CursorJobUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  model: string | null;
};

export const EMPTY_JOB_USAGE: CursorJobUsage = {
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
  model: null,
};

/** A finite, non-negative count the CLI actually sent. Anything else is null. */
export function finiteToken(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function modelId(v: unknown): string | null {
  if (typeof v === "string") {
    const s = v.trim();
    return s ? s.slice(0, 128) : null;
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const id = String((v as { id?: unknown }).id ?? "").trim();
    return id ? id.slice(0, 128) : null;
  }
  return null;
}

/**
 * Read `usage` and `model` off a `run.wait()` result (also the worker's
 * `send_done.result`, which forwards those two fields).
 */
export function usageFromCliResult(cliResult: unknown): CursorJobUsage {
  const r =
    cliResult && typeof cliResult === "object" && !Array.isArray(cliResult)
      ? (cliResult as Record<string, unknown>)
      : {};
  const u =
    r.usage && typeof r.usage === "object" && !Array.isArray(r.usage)
      ? (r.usage as Record<string, unknown>)
      : null;
  if (!u) {
    return { ...EMPTY_JOB_USAGE, model: modelId(r.model) };
  }
  return {
    inputTokens: finiteToken(u.inputTokens ?? u.input_tokens),
    outputTokens: finiteToken(u.outputTokens ?? u.output_tokens),
    totalTokens: finiteToken(u.totalTokens ?? u.total_tokens),
    model: modelId(r.model),
  };
}

/** Add reported counts. A null on either side stays null until a real count arrives, and is never treated as zero. */
export function mergeCursorJobUsage(
  prev: CursorJobUsage | null | undefined,
  next: CursorJobUsage,
): CursorJobUsage {
  const add = (a: number | null | undefined, b: number | null): number | null => {
    if (typeof a !== "number") return b;
    if (b == null) return a;
    return a + b;
  };
  return {
    inputTokens: add(prev?.inputTokens, next.inputTokens),
    outputTokens: add(prev?.outputTokens, next.outputTokens),
    totalTokens: add(prev?.totalTokens, next.totalTokens),
    model: next.model ?? prev?.model ?? null,
  };
}

/** Usage previously stored on the job record. Absent means this job predates the field. */
export function parseStoredJobUsage(raw: unknown): CursorJobUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  return {
    inputTokens: finiteToken(o.inputTokens),
    outputTokens: finiteToken(o.outputTokens),
    totalTokens: finiteToken(o.totalTokens),
    model: modelId(o.model),
  };
}
