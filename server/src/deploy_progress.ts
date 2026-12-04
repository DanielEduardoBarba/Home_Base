/**
 * Deploy progress (build.sh → .runtime/deploy_progress.json → SPA top bar).
 * Survives the brief window when homebased is stopped: the client keeps the
 * last snapshot in sessionStorage and shows "Server restarting — please wait".
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RUNTIME_DIR } from "./config";

export type DeployPhase =
  | "idle"
  | "scheduled"
  | "building"
  | "installing"
  | "restarting"
  | "done"
  | "failed";

export type DeployProgress = {
  active: boolean;
  percent: number;
  step: string;
  phase: DeployPhase;
  updatedAt: number;
  version?: string;
};

const PATH = () => join(RUNTIME_DIR, "deploy_progress.json");

/** Hide a finished/failed banner after this long (ms). */
export const DEPLOY_DONE_TTL_MS = 45_000;

const EMPTY: DeployProgress = {
  active: false,
  percent: 0,
  step: "",
  phase: "idle",
  updatedAt: 0,
};

function clampPercent(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v)));
}

function normalizePhase(raw: unknown): DeployPhase {
  const s = String(raw || "").trim().toLowerCase();
  if (
    s === "scheduled" ||
    s === "building" ||
    s === "installing" ||
    s === "restarting" ||
    s === "done" ||
    s === "failed" ||
    s === "idle"
  ) {
    return s;
  }
  return "building";
}

export function deployProgressPath(): string {
  return PATH();
}

export function readDeployProgress(now = Date.now()): DeployProgress {
  try {
    const path = PATH();
    if (!existsSync(path)) return { ...EMPTY };
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DeployProgress>;
    const updatedAt =
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : 0;
    let phase = normalizePhase(raw.phase);
    let active = raw.active === true;
    let percent = clampPercent(raw.percent);
    const step = String(raw.step || "").slice(0, 200);
    const version = raw.version ? String(raw.version).slice(0, 40) : undefined;

    // Auto-idle a stale "done"/"failed" so the bar does not stick forever.
    if (
      !active &&
      (phase === "done" || phase === "failed") &&
      updatedAt > 0 &&
      now - updatedAt > DEPLOY_DONE_TTL_MS
    ) {
      return { ...EMPTY, updatedAt };
    }
    // Stale active (crashed deploy) — treat as failed after 20 minutes.
    if (active && updatedAt > 0 && now - updatedAt > 20 * 60_000) {
      active = false;
      phase = "failed";
    }
    if (phase === "idle" && !active && !step) return { ...EMPTY, updatedAt };

    return { active, percent, step, phase, updatedAt, version };
  } catch {
    return { ...EMPTY };
  }
}

export function writeDeployProgress(input: {
  percent: number;
  step: string;
  phase?: DeployPhase;
  active?: boolean;
  version?: string;
}): DeployProgress {
  const phase = input.phase || "building";
  const active =
    input.active !== undefined
      ? input.active
      : phase !== "done" && phase !== "failed" && phase !== "idle";
  const next: DeployProgress = {
    active,
    percent: clampPercent(input.percent),
    step: String(input.step || "").slice(0, 200),
    phase,
    updatedAt: Date.now(),
    version: input.version ? String(input.version).slice(0, 40) : undefined,
  };
  try {
    const path = PATH();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(next)}\n`, { mode: 0o644 });
  } catch {
    /* deploy may race ownership; UI still has last snapshot */
  }
  return next;
}

export function clearDeployProgress(): void {
  try {
    const path = PATH();
    if (existsSync(path)) unlinkSync(path);
  } catch {
    /* ignore */
  }
}

/** Whether the SPA should show the top deploy bar for this snapshot. */
export function deployProgressVisible(p: DeployProgress, now = Date.now()): boolean {
  if (p.active) return true;
  if (p.phase === "restarting") return true;
  if (
    (p.phase === "done" || p.phase === "failed") &&
    p.updatedAt > 0 &&
    now - p.updatedAt < DEPLOY_DONE_TTL_MS
  ) {
    return true;
  }
  return false;
}
