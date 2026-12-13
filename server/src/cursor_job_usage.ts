/**
 * Per-job token usage from the Cursor run result.
 *
 * `run.wait()` resolves to a RunResult. When the CLI reports usage, that
 * object carries `usage` (TokenUsage: `inputTokens`, `outputTokens`,
 * `totalTokens`, plus cache fields) and `model` (`{ id }` or a string).
 * Stream `token-delta` events are not counts of the job. A field the result
 * omits stays null — this module never fills a gap from another field.
 *
 * `source` is the AI provider lane: cursor | grok | other | unknown.
 * Missing or unrecognized values become "unknown" — never dropped, never
 * silently defaulted to "cursor".
 */

export type UsageSource = "cursor" | "grok" | "other" | "unknown";

/**
 * Lanes with no writer yet (only cursor.ts tags "cursor").
 * API/web show these as "no data source yet" when the count is still 0.
 */
export const USAGE_SOURCES_WITHOUT_PRODUCER: readonly UsageSource[] = ["grok", "other"];

export const NO_DATA_SOURCE_YET = "no data source yet" as const;

export type CursorJobUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  model: string | null;
  source: UsageSource;
};

export type UsageBySource = Record<UsageSource, number>;

export type UsageSourceDisplay = number | typeof NO_DATA_SOURCE_YET;

export type UsageBySourceDisplay = Record<UsageSource, UsageSourceDisplay>;

export const EMPTY_JOB_USAGE: CursorJobUsage = {
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
  model: null,
  source: "unknown",
};

export function emptyUsageBySource(): UsageBySource {
  return { cursor: 0, grok: 0, other: 0, unknown: 0 };
}

/** Missing / garbage → "unknown". Never invents "cursor". */
export function normalizeUsageSource(raw: unknown): UsageSource {
  if (raw == null) return "unknown";
  const s = String(raw).trim().toLowerCase();
  if (s === "cursor" || s === "grok" || s === "other" || s === "unknown") return s;
  return "unknown";
}

/** 0 on a lane with no producer → "no data source yet"; otherwise the count. */
export function formatUsageSourceTokens(
  source: UsageSource,
  tokens: number,
): UsageSourceDisplay {
  if (
    tokens === 0 &&
    (USAGE_SOURCES_WITHOUT_PRODUCER as readonly string[]).includes(source)
  ) {
    return NO_DATA_SOURCE_YET;
  }
  return tokens;
}

export function usageBySourceDisplay(bag: UsageBySource): UsageBySourceDisplay {
  return {
    cursor: formatUsageSourceTokens("cursor", bag.cursor),
    grok: formatUsageSourceTokens("grok", bag.grok),
    other: formatUsageSourceTokens("other", bag.other),
    unknown: formatUsageSourceTokens("unknown", bag.unknown),
  };
}

/** Calendar day in the server's local time zone (not UTC). */
export function usageDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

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
 * The CLI calls the auto route "default" (see listModels, which aliases that
 * id to "auto"). Store the requested name instead of "default". A real id
 * from the CLI is kept. When the CLI sends no model, use the requested model.
 */
export function mapUsageModel(reported: string | null, requested?: string | null): string | null {
  const req = String(requested || "").trim().slice(0, 128);
  if (!reported) return req || null;
  if (reported === "default") {
    if (!req || req === "default" || req === "auto") return "auto";
    return req;
  }
  return reported;
}

/**
 * Read `usage` and `model` off a `run.wait()` result (also the worker's
 * `send_done.result`, which forwards those two fields).
 *
 * Source: prefer `usage.source`, else `opts.source`. Absent → "unknown".
 */
export function usageFromCliResult(
  cliResult: unknown,
  requestedModel?: string | null,
  opts?: { source?: unknown },
): CursorJobUsage {
  const r =
    cliResult && typeof cliResult === "object" && !Array.isArray(cliResult)
      ? (cliResult as Record<string, unknown>)
      : {};
  const u =
    r.usage && typeof r.usage === "object" && !Array.isArray(r.usage)
      ? (r.usage as Record<string, unknown>)
      : null;
  const model = mapUsageModel(modelId(r.model), requestedModel);
  const rawSource =
    u && Object.prototype.hasOwnProperty.call(u, "source") ? u.source : opts?.source;
  const source = normalizeUsageSource(rawSource);
  if (!u) {
    return { ...EMPTY_JOB_USAGE, model, source };
  }
  return {
    inputTokens: finiteToken(u.inputTokens ?? u.input_tokens),
    outputTokens: finiteToken(u.outputTokens ?? u.output_tokens),
    totalTokens: finiteToken(u.totalTokens ?? u.total_tokens),
    model,
    source,
  };
}

function pickSource(prev: UsageSource | undefined, next: UsageSource): UsageSource {
  if (next !== "unknown") return next;
  if (prev && prev !== "unknown") return prev;
  return "unknown";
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
    source: pickSource(prev?.source, next.source),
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
    source: normalizeUsageSource(o.source),
  };
}

export type UsageJobLike = {
  id: string;
  startedAt: number;
  finishedAt?: number;
  usage?: CursorJobUsage;
  overTokenCap?: boolean;
};

export type UsageJobRow = {
  id: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens: number;
  source: UsageSource;
  bySource: UsageBySource;
  model?: string;
  overTokenCap?: boolean;
  day: string;
};

/** Per-run view derived from {@link UsageJobRow} (same id/total/source/day). */
export type UsageRunRow = {
  id: string;
  totalTokens: number;
  source: UsageSource;
  bySource: UsageBySource;
  model?: string;
  day: string;
};

export type UsageDayRow = {
  day: string;
  totalTokens: number;
  bySource: UsageBySource;
};

export type AggregatedJobUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  complete: boolean;
  bySource: UsageBySource;
  /** Same counts as bySource; pending producer lanes show "no data source yet" at 0. */
  bySourceDisplay: UsageBySourceDisplay;
  byRun: UsageRunRow[];
  byDay: UsageDayRow[];
  jobs: UsageJobRow[];
  overCap: Array<{ id: string; totalTokens: number }>;
};

function runRowFromJob(row: UsageJobRow): UsageRunRow {
  return {
    id: row.id,
    totalTokens: row.totalTokens,
    source: row.source,
    bySource: row.bySource,
    ...(row.model ? { model: row.model } : {}),
    day: row.day,
  };
}

/**
 * Floor / API rollup: totals by source per job (row), per run, and per day.
 * Parts in `bySource` always sum to `totalTokens`.
 * `byRun` is derived from `jobs` (one shape).
 */
export function aggregateJobsUsageBySource(jobs: UsageJobLike[]): AggregatedJobUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let complete = true;
  const bySource = emptyUsageBySource();
  const byDayMap = new Map<string, UsageDayRow>();
  const rows: UsageJobRow[] = [];
  const overCap: Array<{ id: string; totalTokens: number }> = [];

  for (const job of jobs) {
    const total = job.usage?.totalTokens;
    if (typeof total !== "number") {
      complete = false;
      continue;
    }
    const input = job.usage?.inputTokens;
    const output = job.usage?.outputTokens;
    if (typeof input === "number") inputTokens += input;
    if (typeof output === "number") outputTokens += output;
    totalTokens += total;
    const source = normalizeUsageSource(job.usage?.source);
    bySource[source] += total;
    const day = usageDayKey(job.finishedAt ?? job.startedAt);
    const runBag = emptyUsageBySource();
    runBag[source] = total;
    let dayRow = byDayMap.get(day);
    if (!dayRow) {
      dayRow = { day, totalTokens: 0, bySource: emptyUsageBySource() };
      byDayMap.set(day, dayRow);
    }
    dayRow.totalTokens += total;
    dayRow.bySource[source] += total;
    rows.push({
      id: job.id,
      ...(typeof input === "number" ? { inputTokens: input } : {}),
      ...(typeof output === "number" ? { outputTokens: output } : {}),
      totalTokens: total,
      source,
      bySource: { ...runBag },
      ...(job.usage?.model ? { model: job.usage.model } : {}),
      ...(job.overTokenCap ? { overTokenCap: true } : {}),
      day,
    });
    if (job.overTokenCap) overCap.push({ id: job.id, totalTokens: total });
  }

  const byDay = [...byDayMap.values()].sort((a, b) => a.day.localeCompare(b.day));
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    complete,
    bySource,
    bySourceDisplay: usageBySourceDisplay(bySource),
    byRun: rows.map(runRowFromJob),
    byDay,
    jobs: rows,
    overCap,
  };
}
