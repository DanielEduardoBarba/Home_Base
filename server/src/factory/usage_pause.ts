/**
 * Dan-only Factory usage pause line (percent). Default 40.
 * UI Settings only — never exposed as an MCP write.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import { logWarn } from "../console_log";

export const DEFAULT_USAGE_PAUSE_PERCENT = 40;

/** User-facing note when the pause file is corrupt or unreadable (never invent 40). */
export const USAGE_PAUSE_FILE_UNREADABLE_NOTE = "file unreadable";

const MIN = 1;
const MAX = 100;

type FileShape = { version: 1; percent: number };

export type UsagePauseLoad =
  | { status: "ok"; percent: number }
  | { status: "UNKNOWN"; reason: string };

export function usagePauseSettingsPath(): string {
  return join(RUNTIME_DIR, "factory", "usage_pause.json");
}

function clampPercent(n: number): number {
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new HttpError(400, "usage pause percent must be an integer");
  }
  if (n < MIN || n > MAX) {
    throw new HttpError(400, `usage pause percent must be ${MIN}..${MAX}`);
  }
  return n;
}

function corrupt(reason: string): UsagePauseLoad {
  logWarn(`usage pause file corrupt: ${reason}`, {
    source: "factory",
    fields: { path: usagePauseSettingsPath() },
  });
  return { status: "UNKNOWN", reason: `usage pause file corrupt: ${reason}` };
}

function readErrorCode(e: unknown): unknown {
  if (!e || typeof e !== "object" || !("code" in e)) return undefined;
  return (e as { code?: unknown }).code;
}

/**
 * Load Dan's usage pause percent.
 * Missing file is `err.code === "ENOENT"` only → default 40.
 * Any other read error, including one with no code, logs and returns UNKNOWN
 * (Floor start then waits on Dan). Corrupt / invalid file → UNKNOWN too.
 */
export function loadUsagePause(): UsagePauseLoad {
  const path = usagePauseSettingsPath();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (readErrorCode(e) === "ENOENT") {
      return { status: "ok", percent: DEFAULT_USAGE_PAUSE_PERCENT };
    }
    return corrupt(USAGE_PAUSE_FILE_UNREADABLE_NOTE);
  }
  if (!String(text || "").trim()) {
    return corrupt("empty");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return corrupt("bad JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return corrupt("not an object");
  }
  const body = raw as Partial<FileShape>;
  if (body.version !== 1) {
    return corrupt("wrong version");
  }
  if (typeof body.percent === "string") {
    return corrupt("percent is a string");
  }
  if (typeof body.percent !== "number") {
    return corrupt("percent missing or not a number");
  }
  if (!Number.isFinite(body.percent) || !Number.isInteger(body.percent)) {
    return corrupt("percent must be an integer");
  }
  const n = Math.trunc(body.percent);
  if (n < MIN || n > MAX) {
    return corrupt(`percent out of range ${MIN}..${MAX}`);
  }
  return { status: "ok", percent: n };
}

export function saveUsagePausePercent(percent: number): number {
  const next = clampPercent(Math.trunc(percent));
  ensureRuntimeDirs();
  const path = usagePauseSettingsPath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const body: FileShape = { version: 1, percent: next };
  writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  return next;
}
