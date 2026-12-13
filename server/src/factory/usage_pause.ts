/**
 * Dan-only Factory usage pause line (percent). Default 40.
 * UI Settings only — never exposed as an MCP write.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import { logWarn } from "../console_log";

export const DEFAULT_USAGE_PAUSE_PERCENT = 40;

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

/**
 * Load Dan's usage pause percent. Missing file → default 40.
 * Corrupt / invalid file → UNKNOWN (no silent 40 fallback).
 */
export function loadUsagePause(): UsagePauseLoad {
  const path = usagePauseSettingsPath();
  if (!existsSync(path)) {
    return { status: "ok", percent: DEFAULT_USAGE_PAUSE_PERCENT };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return corrupt(e instanceof Error ? e.message : "unreadable");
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

/** Percent for Settings UI. Corrupt file → default (GET still needs a number). */
export function loadUsagePausePercent(): number {
  const loaded = loadUsagePause();
  if (loaded.status === "ok") return loaded.percent;
  return DEFAULT_USAGE_PAUSE_PERCENT;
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
