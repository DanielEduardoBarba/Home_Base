/**
 * Host desktop notifications (notify-send). Off unless the owner turns them on.
 * Missing or corrupt files read as off. Security-class events ignore this switch.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordActivity } from "./activity_audit";
import { SECURITY_DIR, ensureRuntimeDirs } from "./config";

export const DESKTOP_NOTIFICATIONS_ROUTE = "/api/settings/desktop-notifications";
export const DESKTOP_NOTIFICATIONS_FILE = "desktop_notifications.json";

const statePath = () => join(SECURITY_DIR, DESKTOP_NOTIFICATIONS_FILE);

export type DesktopNotificationsStatus = {
  enabled: boolean;
  changedAt: number | null;
  changedBy: string | null;
};

function readStored(): DesktopNotificationsStatus {
  const path = statePath();
  if (!existsSync(path)) return { enabled: false, changedAt: null, changedBy: null };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.enabled !== true) {
      return { enabled: false, changedAt: null, changedBy: null };
    }
    return {
      enabled: true,
      changedAt: typeof raw.changedAt === "number" ? raw.changedAt : null,
      changedBy: typeof raw.changedBy === "string" ? raw.changedBy : null,
    };
  } catch {
    return { enabled: false, changedAt: null, changedBy: null };
  }
}

export function desktopNotificationsEnabled(): boolean {
  return readStored().enabled === true;
}

export function desktopNotificationsStatus(): DesktopNotificationsStatus {
  return readStored();
}

export function setDesktopNotifications(input: {
  enabled: boolean;
  changedBy: string;
  peerIp?: string;
}): DesktopNotificationsStatus {
  ensureRuntimeDirs();
  mkdirSync(SECURITY_DIR, { recursive: true, mode: 0o700 });
  const from = desktopNotificationsEnabled();
  const body = {
    enabled: input.enabled === true,
    changedAt: Date.now(),
    changedBy: input.changedBy,
  };
  const tmp = `${statePath()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(body) + "\n", { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, statePath());
  try {
    chmodSync(statePath(), 0o600);
  } catch {
    /* ignore */
  }
  recordActivity({
    source: "web",
    kind: "desktop_notifications_toggle",
    summary: `Desktop notifications ${from ? "on" : "off"} → ${body.enabled ? "on" : "off"}`,
    detail: { actorId: input.changedBy, from, to: body.enabled },
    actor: input.changedBy,
    peerIp: input.peerIp,
  });
  return desktopNotificationsStatus();
}
