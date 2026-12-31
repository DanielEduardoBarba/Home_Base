/**
 * Soft / hard wipe of runtime user data.
 * Soft keeps auth, PIN, Cursor key, WG/CF, JWT secret, projects.
 * Hard clears user settings (localhost-gated at the route).
 *
 * bots.json and bot_routines.json live under RUNTIME_DIR and are wiped by
 * hardReset's RUNTIME_DIR wipe (softReset keeps them so Reset data cannot
 * destroy Bots). hardReset also removes ~/BOT_WORKSPACES (or the env override).
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  AUTH_PATH,
  CONFIG_DIR,
  JWT_SECRET_PATH,
  NOTIFICATIONS_PATH,
  PROJECTS_PATH,
  RUNTIME_DIR,
  ensureRuntimeDirs,
} from "./config";
import { logWarn } from "./console_log";
import { dropAllChatState } from "./cursor";
import { clearLegal } from "./legal_state";
import { clearOnboarding } from "./onboarding_state";
import { clearCursorApiKey } from "./secrets_vault";

const KEEP_SOFT = new Set([
  "auth.json",
  "jwt_secret",
  "app_pin.json",
  "sdk_worker_cap.json",
  "cursor_api_key.enc",
  "callback_auth.enc",
  "callback_auth.hint",
  "secrets_vault.key",
  "sudo_vault.key",
  "sudo_vault.enc",
  "sudo_vault.meta.json",
  "self_deploy.key",
  "self_deploy.pass.enc",
  "self_deploy.json",
  "self_deploy.audit.jsonl",
  "self-deploy",
  "wireguard",
  "cloudflare_tunnel.json",
  "cloudflare_token.enc",
  "remote_access.json",
  "onboarding.json",
  "legal.json",
  "server_identity.json",
  "mcp_server.json",
  "mcp_tokens.json",
  "presence_ui_token",
  "email_alerts.json",
  "email_alerts.secrets.enc",
  "contingency.json",
  "contingency.script.enc",
  "activity",
  "logs",
]);

function wipeDirContents(dir: string, keepNames?: Set<string>): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const name of readdirSync(dir)) {
    if (keepNames?.has(name)) continue;
    try {
      rmSync(join(dir, name), { recursive: true, force: true });
      n += 1;
    } catch {
      /* ignore */
    }
  }
  return n;
}

export function softReset(): { ok: boolean; removed: number } {
  ensureRuntimeDirs();
  let removed = 0;
  // Chats
  removed += wipeDirContents(join(RUNTIME_DIR, "chats"));
  // …and the in-memory copy, or the chats stay listed and get re-saved.
  try {
    dropAllChatState();
  } catch {
    /* ignore */
  }
  // Home Access widgets only. Reset data leaves bots.json (roster + memory)
  // and BOT_WORKSPACES files alone so a Reset cannot destroy Bots.
  const homeAccess = join(RUNTIME_DIR, "home_access.json");
  if (existsSync(homeAccess)) {
    try {
      unlinkSync(homeAccess);
      removed += 1;
    } catch {
      /* ignore */
    }
  }
  // Notifications
  if (existsSync(NOTIFICATIONS_PATH)) {
    try {
      unlinkSync(NOTIFICATIONS_PATH);
      removed += 1;
    } catch {
      /* ignore */
    }
  }
  // Misc runtime (agents, security monitor, lockout stays? soft keeps auth — clear lockout)
  for (const name of [
    "agents.json",
    "security_monitor.json",
    "lockout.json",
    "mcp_lockout.json",
    "security/desktop_notifications.json",
  ]) {
    const p = join(RUNTIME_DIR, name);
    if (existsSync(p)) {
      try {
        unlinkSync(p);
        removed += 1;
      } catch {
        /* ignore */
      }
    }
  }
  return { ok: true, removed };
}

/**
 * Remove bot workspace root contents + the root dir itself.
 * Safety: only delete when basename is BOT_WORKSPACES or the path equals the
 * HOMEBASE_BOT_WORKSPACES_ROOT override. Never delete "/" or the seat home.
 * Refuse a symlink root (or a path whose realpath differs from resolve(), i.e.
 * a symlink in the chain) so an override cannot follow a link and wipe its target.
 */
function wipeBotWorkspacesRoot(): number {
  let root: string;
  try {
    const { botWorkspacesRoot } = require("./bots") as typeof import("./bots");
    root = resolve(botWorkspacesRoot());
  } catch {
    return 0;
  }
  if (!root || root === "/" || root === resolve("/")) return 0;
  const override = (process.env.HOMEBASE_BOT_WORKSPACES_ROOT || "").trim();
  const overrideOk = Boolean(override) && resolve(override) === root;
  const basenameOk = basename(root) === "BOT_WORKSPACES";
  if (!basenameOk && !overrideOk) return 0;
  // Refuse to wipe a path that looks like a home directory.
  let home = "";
  try {
    const { detectSeatUser } = require("./shell_env") as typeof import("./shell_env");
    home = resolve(detectSeatUser().home || "");
    if (home && root === home) return 0;
  } catch {
    /* ignore */
  }
  if (!existsSync(root)) return 0;
  let real = root;
  try {
    if (lstatSync(root).isSymbolicLink()) return 0;
    real = realpathSync(root);
  } catch {
    return 0;
  }
  if (!real || real === "/" || real === resolve("/") || real !== root) return 0;
  if (home && real === home) return 0;
  if (!overrideOk && home) {
    const expected = resolve(home, "BOT_WORKSPACES");
    if (real !== expected) return 0;
  }
  let n = wipeDirContents(real);
  try {
    rmSync(real, { recursive: true, force: true });
    n += 1;
  } catch {
    /* ignore */
  }
  return n;
}

export function hardReset(): { ok: boolean; removed: number; warnings: string[] } {
  ensureRuntimeDirs();
  const warnings: string[] = [];
  let debugDir = "";
  try {
    const { mcpDebugAccessDir } = require("./mcp_debug_guard") as typeof import("./mcp_debug_guard");
    debugDir = mcpDebugAccessDir();
    rmSync(debugDir, { recursive: true, force: true });
  } catch (err) {
    const path = debugDir || "(unknown MCP debug access directory)";
    const message = err instanceof Error ? err.message : String(err);
    const warning = `failed to remove MCP debug access directory ${path}: ${message}`;
    logWarn(warning, "system-reset");
    warnings.push(warning);
  }
  let removed = softReset().removed;
  // Wipe almost everything under runtime (includes bots.json + bot_routines.json).
  removed += wipeDirContents(RUNTIME_DIR, new Set(["logs"]));
  // Clear logs contents but keep dir
  removed += wipeDirContents(join(RUNTIME_DIR, "logs"));
  // Erase everything also removes Bot workspace files on disk.
  removed += wipeBotWorkspacesRoot();
  clearCursorApiKey();
  clearOnboarding();
  clearLegal();
  for (const p of [AUTH_PATH, JWT_SECRET_PATH]) {
    if (existsSync(p)) {
      try {
        unlinkSync(p);
        removed += 1;
      } catch {
        /* ignore */
      }
    }
  }
  // Empty projects registry
  try {
    writeFileSync(
      PROJECTS_PATH,
      '{\n  "projects": []\n}\n',
      { mode: 0o644 },
    );
    removed += 1;
  } catch {
    /* ignore */
  }
  // Cloudflare / leftover enc files already wiped via RUNTIME_DIR
  void KEEP_SOFT;
  void CONFIG_DIR;
  return { ok: true, removed, warnings };
}
