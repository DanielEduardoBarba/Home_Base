/**
 * Dan-only Factory usage pause line (percent). Default 40.
 * UI Settings only — never exposed as an MCP write.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";

export const DEFAULT_USAGE_PAUSE_PERCENT = 40;

const MIN = 1;
const MAX = 100;

type FileShape = { version: 1; percent: number };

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

export function loadUsagePausePercent(): number {
  const path = usagePauseSettingsPath();
  if (!existsSync(path)) return DEFAULT_USAGE_PAUSE_PERCENT;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<FileShape>;
    if (!raw || raw.version !== 1 || typeof raw.percent !== "number") {
      return DEFAULT_USAGE_PAUSE_PERCENT;
    }
    return clampPercent(Math.trunc(raw.percent));
  } catch {
    return DEFAULT_USAGE_PAUSE_PERCENT;
  }
}

export function saveUsagePausePercent(percent: number): number {
  const next = clampPercent(Math.trunc(percent));
  ensureRuntimeDirs();
  const path = usagePauseSettingsPath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const body: FileShape = { version: 1, percent: next };
  writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
  return next;
}
