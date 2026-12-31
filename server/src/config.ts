import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPortListening } from "./ports";
import { writeUnityMcpBridgePort } from "./unity_mcp_port";

const here = dirname(fileURLToPath(import.meta.url));

export function bundleRoot(): string {
  const override = (process.env.HOMEBASE_BUNDLE_ROOT || "").trim();
  if (override) return resolve(override);
  // Source tree: server/src → repo root. Prefer the checkout when present so
  // ./build.sh --setup/--run never pick /usr/share just because prod is installed.
  const sourceRoot = resolve(here, "../..");
  if (existsSync(join(sourceRoot, "build.sh"))) return sourceRoot;
  // Bun --compile: import.meta is inside the binary; use execPath (…/dist/homebase
  // → repo root) so local probes don't inherit a stale /usr/share VERSION.
  try {
    const execDir = dirname(process.execPath);
    const fromDist = resolve(execDir, "..");
    if (existsSync(join(fromDist, "build.sh"))) return fromDist;
    if (existsSync(join(execDir, "VERSION"))) return execDir;
  } catch {
    /* ignore */
  }
  const share = "/usr/share/homebased";
  if (existsSync(join(share, "web", "dist", "index.html"))) return share;
  return sourceRoot;
}

export function homeRoot(): string {
  const env = (process.env.HOMEBASE_HOME || "").trim();
  if (env) return resolve(env);
  const bundle = bundleRoot();
  if (existsSync(join(bundle, "build.sh"))) return bundle;
  for (const candidate of ["/var/lib/homebased", "/var/lib/homebase"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "/var/lib/homebased";
}

export const BUNDLE_ROOT = bundleRoot();
export const ROOT = homeRoot();

function loadDotEnv(path: string): void {
  try {
    if (!existsSync(path)) return;
    const text = readFileSync(path, "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    /* seat helpers may lack read on root .env */
  }
}

loadDotEnv(join(ROOT, ".env"));

export const RUNTIME_DIR = resolve(
  process.env.HOMEBASE_RUNTIME || join(ROOT, ".runtime"),
);
export const CONFIG_DIR = join(ROOT, "config");
export const PROJECTS_PATH = resolve(
  process.env.HOMEBASE_PROJECTS || join(CONFIG_DIR, "projects.json"),
);
export const AGENTS_PATH = join(RUNTIME_DIR, "agents.json");
export const LOCKOUT_PATH = join(RUNTIME_DIR, "lockout.json");
export const MCP_LOCKOUT_PATH = join(RUNTIME_DIR, "mcp_lockout.json");
/** Separate backoff for local-seat password recovery attempts. */
export const LOCAL_LOCKOUT_PATH = join(RUNTIME_DIR, "local_lockout.json");
/** Written into lockout files from 1.20.3 on. Absence means a pre-1.20.3 / 1.19.x file. */
export const LOCKOUT_SCHEMA_VERSION = 2;
export const SECURITY_DIR = join(RUNTIME_DIR, "security");
export const TRUSTED_DEVICES_PATH = join(RUNTIME_DIR, "trusted_devices.json");
export const NOTIFICATIONS_PATH = join(RUNTIME_DIR, "notifications.jsonl");
export const AUTH_PATH = join(RUNTIME_DIR, "auth.json");
export const JWT_SECRET_PATH = join(RUNTIME_DIR, "jwt_secret");

/**
 * Seat login for ACL grants (avoids importing shell_env from config — circular
 * via sudo). Must match detectSeatUser() closely: under systemd User=root there
 * is often no SUDO_USER/logname, but Chrome still launches as the X11 seat via
 * setpriv. If we return "" here, setfacl never runs and mask::--- stays stuck.
 */
function passwdNameForUid(uid: string): string {
  try {
    const out = spawnSync("getent", ["passwd", uid], { encoding: "utf8" });
    const name = String(out.stdout || "")
      .split(":")[0]
      ?.trim();
    if (name && name !== "root") return name;
  } catch {
    /* ignore */
  }
  return "";
}

function seatLoginForAcl(): string {
  const envName = (
    process.env.SUDO_USER ||
    process.env.HOMEBASE_SEAT_USER ||
    ""
  ).trim();
  if (envName && envName !== "root") return envName;

  const viewUid = (process.env.HOMEBASE_VIEW_UID || "").trim();
  if (viewUid && /^\d+$/.test(viewUid) && viewUid !== "0") {
    const fromView = passwdNameForUid(viewUid);
    if (fromView) return fromView;
  }

  // Same X11 path as detectSeatUser — homebased.service sets HOMEBASE_DISPLAY=:0.
  for (const display of [
    process.env.HOMEBASE_DISPLAY,
    process.env.DISPLAY,
    ":0",
  ]) {
    if (!display) continue;
    const n = display.replace(/^:/, "").split(".")[0] || "0";
    const sock = `/tmp/.X11-unix/X${n}`;
    if (!existsSync(sock)) continue;
    const st = spawnSync("stat", ["-c", "%u", sock], { encoding: "utf8" });
    if (st.status !== 0) continue;
    const uid = String(st.stdout || "").trim();
    if (!uid || uid === "0") continue;
    const fromX = passwdNameForUid(uid);
    if (fromX) return fromX;
  }

  try {
    const out = spawnSync("logname", { encoding: "utf8" });
    const name = String(out.stdout || "").trim();
    if (name && name !== "root") return name;
  } catch {
    /* ignore */
  }
  try {
    if (typeof process.getuid === "function" && process.getuid() > 0) {
      const out = spawnSync("id", ["-un"], { encoding: "utf8" });
      const name = String(out.stdout || "").trim();
      if (name && name !== "root") return name;
    }
  } catch {
    /* ignore */
  }
  return "";
}

/**
 * Chrome is launched as the seat user via setpriv, but RUNTIME_DIR is 0700 root.
 * chmod 0700 also clears the POSIX ACL mask (mask::---), so a named-user
 * entry like u:daniel:r-x becomes ineffective and Chrome dies before DevTools
 * binds ("Chrome DevTools not ready"). Grant seat traverse on RUNTIME_DIR and
 * full access on the browser tree; chown browser when running as root.
 */
export function grantSeatBrowserRuntimeAccess(): void {
  const seatName = seatLoginForAcl();
  if (!seatName || seatName === "root") return;
  if (!existsSync(RUNTIME_DIR)) return;

  const setfaclBin = Bun.which("setfacl") || "/usr/bin/setfacl";
  const idBin = Bun.which("id") || "/usr/bin/id";
  const browserDir = join(RUNTIME_DIR, "browser");

  const getfaclBin = Bun.which("getfacl") || "/usr/bin/getfacl";
  const applyRuntimeAcl = (): boolean => {
    // Traverse-only on the secrets root — do not grant list/read of sibling files.
    // Open mask explicitly: stuck mask::--- makes u:seat:* appear in getfacl but deny at access.
    // Two calls: some hosts apply only the first -m when mask is already ---.
    const u = spawnSync(
      setfaclBin,
      ["-m", `u:${seatName}:--x`, RUNTIME_DIR],
      { encoding: "utf8" },
    );
    const m = spawnSync(
      setfaclBin,
      ["-m", "m::x", RUNTIME_DIR],
      { encoding: "utf8" },
    );
    if (u.status !== 0 || m.status !== 0) {
      console.warn(
        `[homebase] setfacl RUNTIME_DIR for ${seatName} failed: u=${String(u.stderr || u.status)} m=${String(m.stderr || m.status)}`,
      );
      return false;
    }
    try {
      const acl = String(
        spawnSync(getfaclBin, ["-p", RUNTIME_DIR], { encoding: "utf8" })
          .stdout || "",
      );
      return !/mask::---/.test(acl) && new RegExp(`user:${seatName}:--x`).test(acl);
    } catch {
      return true;
    }
  };
  try {
    if (!applyRuntimeAcl()) applyRuntimeAcl();
  } catch {
    /* setfacl optional */
  }

  if (!existsSync(browserDir)) {
    try {
      mkdirSync(browserDir, { recursive: true, mode: 0o700 });
    } catch {
      /* ignore */
    }
  }
  if (existsSync(browserDir)) {
    try {
      const r = spawnSync(
        setfaclBin,
        ["-R", "-m", `u:${seatName}:rwx`, "-m", "m::rwx", browserDir],
        { encoding: "utf8" },
      );
      if (r.status !== 0) {
        console.warn(
          `[homebase] setfacl browser/ for ${seatName} failed: ${String(r.stderr || r.stdout || r.status)}`,
        );
      }
    } catch {
      /* ignore */
    }
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      try {
        const id = spawnSync(idBin, ["-u", seatName], { encoding: "utf8" });
        const gid = spawnSync(idBin, ["-g", seatName], { encoding: "utf8" });
        const uid = String(id.stdout || "").trim();
        const g = String(gid.stdout || "").trim();
        if (uid && g) {
          spawnSync("chown", ["-R", `${uid}:${g}`, browserDir], {
            encoding: "utf8",
          });
        }
      } catch {
        /* ignore */
      }
    }
  }
}

export function ensureRuntimeDirs(): void {
  for (const d of [
    ROOT,
    RUNTIME_DIR,
    join(RUNTIME_DIR, "logs"),
    join(RUNTIME_DIR, "chats"),
    join(RUNTIME_DIR, "vision"),
    join(RUNTIME_DIR, "browser"),
    join(RUNTIME_DIR, "browser", "profile"),
    join(RUNTIME_DIR, "browser", "shots"),
    SECURITY_DIR,
    CONFIG_DIR,
  ]) {
    try {
      mkdirSync(d, { recursive: true });
    } catch {
      /* ignore */
    }
  }
  // 1.27: the runtime folder holds secrets — owner-only (0700), and the secret files 0600,
  // also for installs created before this (default umask gave 0755 / 0644).
  // Do NOT chmod solely because group bits look open: after setfacl m::x the mode is
  // often 0710 (ACL mask mirrored into the group class). chmod 0700 clears mask::---
  // and undoes grantSeatBrowserRuntimeAccess — the live Isolated Chrome failure mode.
  for (const d of [RUNTIME_DIR, SECURITY_DIR]) {
    try {
      const mode = statSync(d).mode & 0o777;
      const otherOpen = (mode & 0o007) !== 0;
      const group = mode & 0o070;
      // 0710 = owner rwx + ACL mask execute only — leave it; grant re-applies ACL.
      const groupTooOpen = group !== 0 && group !== 0o010;
      if (otherOpen || groupTooOpen) chmodSync(d, 0o700);
    } catch {
      /* best effort */
    }
  }
  for (const f of RUNTIME_SECRET_FILES()) {
    try {
      if ((statSync(f).mode & 0o077) !== 0) chmodSync(f, 0o600);
    } catch {
      /* missing */
    }
  }
  // 1.29.29: re-apply after every chmod — mask::--- otherwise locks seat out of browser/.
  grantSeatBrowserRuntimeAccess();
}

/** Secret files under RUNTIME_DIR kept at 0600. */
export function RUNTIME_SECRET_FILES(): string[] {
  return [JWT_SECRET_PATH, AUTH_PATH, join(RUNTIME_DIR, "hook_secret"), join(RUNTIME_DIR, "gate_secret")];
}

export type PortDef = {
  id: string;
  port: number;
  label: string;
  health?: string;
};

export type ActionDef = {
  id: string;
  label: string;
  type: string;
  script: string;
  args: string[];
  kind: string;
  group: string;
  variant: string;
  hint: string;
  restartAction: string;
  compose: string[];
  env: Record<string, string>;
};

export type Project = {
  id: string;
  name: string;
  path: string;
  ports: PortDef[];
  actions: ActionDef[];
  stateDir: string;
  /** True when registered via link-in-place (folder stays where it is). */
  linked?: boolean;
  /**
   * Optional relative path inside the project for job evidence/report files.
   * Used by homebase_job_evidence_read. Absolute paths and `..` are ignored.
   */
  evidencePath?: string;
};

function actionFromRaw(raw: Record<string, unknown>): ActionDef {
  const envRaw = (raw.env as Record<string, string> | undefined) || {};
  const composeRaw = (raw.compose as unknown[]) || [];
  return {
    id: String(raw.id),
    label: String(raw.label || raw.id),
    type: String(raw.type || "script"),
    script: String(raw.script || ""),
    args: ((raw.args as unknown[]) || []).map(String),
    kind: String(raw.kind || "action"),
    group: String(raw.group || "main"),
    variant: String(raw.variant || "default"),
    hint: String(raw.hint || ""),
    restartAction: String(raw.restartAction || raw.restart_action || ""),
    compose: composeRaw.map(String),
    env: Object.fromEntries(
      Object.entries(envRaw).map(([k, v]) => [String(k), String(v)]),
    ),
  };
}

function presetsDir(): string {
  const bundled = join(BUNDLE_ROOT, "config", "presets");
  if (existsSync(bundled)) return bundled;
  return join(CONFIG_DIR, "presets");
}

export function loadPreset(name: string): Record<string, unknown> {
  const path = join(presetsDir(), `${name}.json`);
  if (!existsSync(path)) {
    throw new Error(`Unknown preset: ${name}`);
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return applyPresetRecursiveDefault(raw);
}

/**
 * Preset/template Recursive flag. An explicit boolean is kept.
 * Missing or non-boolean becomes off (same value as the app-wide fresh-install default).
 * settings.ts imports this module, so the constant is not imported back.
 */
export function applyPresetRecursiveDefault(raw: Record<string, unknown>): Record<string, unknown> {
  if (typeof raw.recursive === "boolean") return raw;
  return { ...raw, recursive: false };
}

export function listPresets(): { id: string; name: string }[] {
  const dir = presetsDir();
  if (!existsSync(dir)) return [];
  const out: { id: string; name: string }[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
        id?: string;
        name?: string;
      };
      out.push({
        id: String(raw.id || id),
        name: String(raw.name || raw.id || id),
      });
    } catch {
      out.push({ id, name: id });
    }
  }
  return out;
}

export function slugId(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "")
      .replace(/^-+|-+$/g, "") || "app"
  );
}

/** Check an absolute host path before adding a project (wizard folder step). */
export function statHostPath(input: string): {
  path: string;
  exists: boolean;
  isDirectory?: boolean;
  error?: string;
} {
  const trimmed = String(input || "").trim();
  if (!trimmed || !trimmed.startsWith("/")) {
    return { path: trimmed, exists: false, error: "path must be an absolute directory" };
  }
  if (trimmed.includes("\0")) {
    return { path: trimmed, exists: false, error: "invalid path" };
  }
  const abs = resolve(trimmed);
  try {
    if (!existsSync(abs)) {
      return { path: abs, exists: false, error: `path does not exist: ${abs}` };
    }
    if (!statSync(abs).isDirectory()) {
      return { path: abs, exists: true, isDirectory: false, error: `path is not a directory: ${abs}` };
    }
    return { path: abs, exists: true, isDirectory: true };
  } catch (e) {
    return {
      path: abs,
      exists: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * Next free api/web/expo triplet (4X00 / 3X00 / 8X00) not used by any project.
 * Used when MCP workspaces get the example Run/Ship preset.
 */
export function nextDevPortTriplet(): {
  api: number;
  web: number;
  expo: number;
} {
  const used = new Set<number>();
  for (const p of loadProjects().values()) {
    for (const port of p.ports || []) {
      const n = Number(port.port);
      if (Number.isFinite(n)) used.add(n);
    }
  }
  for (let h = 1; h <= 9; h++) {
    const api = 4000 + h * 100;
    const web = 3000 + h * 100;
    const expo = 8000 + h * 100;
    if (!used.has(api) && !used.has(web) && !used.has(expo)) {
      return { api, web, expo };
    }
  }
  // Last resort — dense high ports
  for (let api = 4400; api < 4900; api += 10) {
    const web = api - 1000;
    const expo = api + 4000;
    if (!used.has(api) && !used.has(web) && !used.has(expo)) {
      return { api, web, expo };
    }
  }
  return { api: 4990, web: 3990, expo: 8990 };
}

/** True when the checkout looks like a Home Base app (has ./build.sh). */
export function looksLikeAppWorkspace(absPath: string): boolean {
  const root = resolve(absPath);
  return existsSync(join(root, "build.sh"));
}

/** True when the folder is a Unity project (ProjectSettings/ProjectVersion.txt). */
export function looksLikeUnityWorkspace(absPath: string): boolean {
  const root = resolve(absPath);
  return existsSync(join(root, "ProjectSettings", "ProjectVersion.txt"));
}

/** Ports already claimed by registered projects. */
export function usedProjectPorts(exceptPath?: string): Set<number> {
  const skip = exceptPath ? resolve(exceptPath) : "";
  const used = new Set<number>();
  for (const p of loadProjects().values()) {
    if (skip && resolve(p.path) === skip) continue;
    for (const port of p.ports || []) {
      const n = Number(port.port);
      if (Number.isFinite(n) && n > 0) used.add(n);
    }
  }
  return used;
}

/**
 * Next free port starting at `start`, skipping ports used by projects and
 * currently listening sockets (ss).
 */
export function nextFreeUnityPort(
  start: number,
  used: Set<number> = usedProjectPorts(),
  span = 200,
): number {
  const base = Number.isFinite(start) && start > 0 ? Math.floor(start) : 6400;
  for (let p = base; p < base + span; p++) {
    if (used.has(p)) continue;
    try {
      if (isPortListening(p)) continue;
    } catch {
      /* ss unavailable — still skip used */
    }
    return p;
  }
  return base;
}

/** Pick a free WebGL preview port near the Unity preset default. */
export function nextUnityWebglPort(start = 8410): number {
  return nextFreeUnityPort(start, usedProjectPorts());
}

/** Pick a free Coplay MCP bridge port near the Unity preset default (6400). */
export function nextUnityBridgePort(start = 6400): number {
  return nextFreeUnityPort(start, usedProjectPorts());
}

/**
 * Allocate unique webgl + mcp-bridge ports for a Unity workspace.
 * Reuses ports already stored for the same absolute path (e.g. lastmanholdout 8411/6400).
 */
export function allocateUnityPorts(opts: { path?: string } = {}): {
  webgl: number;
  bridge: number;
} {
  const abs = opts.path ? resolve(String(opts.path).trim()) : "";
  let keepWebgl: number | undefined;
  let keepBridge: number | undefined;
  if (abs) {
    for (const p of loadProjects().values()) {
      if (resolve(p.path) !== abs) continue;
      const w = Number((p.ports || []).find((x) => x.id === "webgl")?.port);
      const b = Number((p.ports || []).find((x) => x.id === "mcp-bridge")?.port);
      if (Number.isFinite(w) && w > 0) keepWebgl = w;
      if (Number.isFinite(b) && b > 0) keepBridge = b;
      break;
    }
  }
  if (keepWebgl != null && keepBridge != null) {
    return { webgl: keepWebgl, bridge: keepBridge };
  }
  const used = usedProjectPorts(abs || undefined);
  const webgl = keepWebgl ?? nextFreeUnityPort(8410, used);
  used.add(webgl);
  const bridge = keepBridge ?? nextFreeUnityPort(6400, used);
  return { webgl, bridge };
}

/**
 * Build upsert input for an MCP workspace: empty folder stays bare; Unity
 * projects get the unity preset; app checkouts (build.sh) get example Run/Ship.
 */
export function mcpWorkspaceUpsertFields(opts: {
  path: string;
  id?: string;
  name?: string;
  preset?: string;
}): {
  path: string;
  id?: string;
  name?: string;
  preset?: string;
  ports?: unknown[];
} {
  const abs = resolve(String(opts.path || "").trim());
  const base = {
    path: abs,
    id: opts.id,
    name: opts.name,
  };
  const forced = String(opts.preset || "").trim();
  if (forced === "unity" || (!forced && looksLikeUnityWorkspace(abs))) {
    const { webgl, bridge } = allocateUnityPorts({ path: abs });
    return {
      ...base,
      preset: "unity",
      ports: [
        { id: "webgl", label: "WebGL", port: webgl },
        { id: "mcp-bridge", label: "MCP Bridge", port: bridge },
      ],
    };
  }
  if (forced) {
    return { ...base, preset: forced };
  }
  if (!looksLikeAppWorkspace(abs)) return base;
  const ports = nextDevPortTriplet();
  return {
    ...base,
    preset: "example",
    ports: [
      { id: "api", label: "API", port: ports.api, health: "/health" },
      { id: "web", label: "Web", port: ports.web },
      { id: "expo", label: "Expo", port: ports.expo },
    ],
  };
}

/**
 * If an MCP/app project has build.sh but no Run/Ship actions (e.g. after a
 * deploy wiped projects.json and reconcile re-added it bare), apply example.
 */
export function healEmptyAppProject(project: Project): Project | null {
  if (project.actions?.length) return null;
  if (
    !looksLikeAppWorkspace(project.path) &&
    !looksLikeUnityWorkspace(project.path)
  ) {
    return null;
  }
  return upsertProjectFromInput(
    mcpWorkspaceUpsertFields({
      path: project.path,
      id: project.id,
      name: project.name,
    }),
  );
}

const UNITY_WEBGL_ACTION_IDS = new Set([
  "webgl",
  "webgl_serve",
  "webgl_live",
]);
const UNITY_BRIDGE_ACTION_IDS = new Set(["editor", "mcp-bridge"]);

/**
 * Flow the project's allocated ports into Unity action args + env.
 * Never leave a hard-coded 8410 (or stale -l N) when the workspace has its own webgl port.
 */
export function syncUnityActionPorts(
  actions: Record<string, unknown>[],
  ports: { id?: string; port?: number }[],
): Record<string, unknown>[] {
  const webglPort = ports.find((p) => p.id === "webgl")?.port;
  const bridgePort = ports.find((p) => p.id === "mcp-bridge")?.port;
  const webglStr =
    webglPort != null && Number.isFinite(Number(webglPort))
      ? String(webglPort)
      : null;
  const bridgeStr =
    bridgePort != null && Number.isFinite(Number(bridgePort))
      ? String(bridgePort)
      : null;
  if (!webglStr && !bridgeStr) return actions;

  return actions.map((a) => {
    const id = String(a.id || "");
    const env: Record<string, string> = {
      ...((a.env as Record<string, string> | undefined) || {}),
    };
    let args = Array.isArray(a.args) ? a.args.map(String) : [];
    let script = a.script != null ? String(a.script) : undefined;
    let touched = false;

    if (webglStr && UNITY_WEBGL_ACTION_IDS.has(id)) {
      env.UNITY_WEBGL_PORT = webglStr;
      if (args.length === 0 || /^\d+$/.test(args[0] || "")) {
        args = args.length === 0 ? [webglStr] : [webglStr, ...args.slice(1)];
      } else {
        const li = args.findIndex(
          (x, i) => x === "-l" && /^\d+$/.test(args[i + 1] || ""),
        );
        if (li >= 0) args[li + 1] = webglStr;
        else args = args.map((x) => (x === "8410" ? webglStr : x));
      }
      if (script) {
        const next = script
          .replace(/(-l\s+)\d+/g, `$1${webglStr}`)
          .replace(/\b8410\b/g, webglStr);
        if (next !== script) script = next;
      }
      touched = true;
    }

    if (bridgeStr && UNITY_BRIDGE_ACTION_IDS.has(id)) {
      env.UNITY_MCP_PORT = bridgeStr;
      touched = true;
    }

    if (!touched) return a;
    return {
      ...a,
      args,
      env,
      ...(script !== undefined ? { script } : {}),
    };
  });
}

/** Upsert from preset name and/or raw fields (used by REST + Chat tools). */
export function upsertProjectFromInput(input: {
  path: string;
  preset?: string;
  id?: string;
  name?: string;
  ports?: unknown[];
  actions?: unknown[];
  /** Mark as link-in-place (no copy/move); persisted on the project record. */
  linked?: boolean;
}): Project {
  const abs = resolve(String(input.path || "").trim());
  if (!abs) throw new Error("path required");
  if (!abs.startsWith("/")) throw new Error("path must be absolute");
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new Error(`path does not exist or is not a directory: ${abs}`);
  }
  const { pathOverlapsProtectedTree } = require("./protected_paths") as typeof import("./protected_paths");
  if (pathOverlapsProtectedTree(abs)) {
    const alreadyRegistered = [...loadProjects().values()].some(
      (p) => resolve(p.path) === abs,
    );
    if (!alreadyRegistered) {
      throw new Error("project path is inside a protected Home Base tree");
    }
  }
  let raw: Record<string, unknown>;
  if (input.preset) {
    raw = { ...loadPreset(input.preset) };
    delete raw.path;
  } else {
    raw = {
      ports: input.ports || [],
      actions: input.actions || [],
    };
  }
  raw.path = abs;
  raw.id = String(input.id || raw.id || slugId(basename(abs)));
  raw.name = String(input.name || raw.name || basename(abs));
  if (input.linked === true) raw.linked = true;
  if (input.ports) {
    raw.ports = input.ports;
  } else if (String(input.preset || "") === "unity") {
    // POST /api/projects + Chat upsert: never ship hard-coded 8410/6400 from the preset.
    const { webgl, bridge } = allocateUnityPorts({ path: abs });
    raw.ports = [
      { id: "webgl", label: "WebGL", port: webgl },
      { id: "mcp-bridge", label: "MCP Bridge", port: bridge },
    ];
  }
  if (input.actions) raw.actions = input.actions;
  // Unity: keep live-webgl / serve action listen port in sync with project webgl port.
  if (Array.isArray(raw.actions) && Array.isArray(raw.ports)) {
    raw.actions = syncUnityActionPorts(
      raw.actions as Record<string, unknown>[],
      raw.ports as { id?: string; port?: number }[],
    );
  }
  const project = upsertProject(raw);
  // Persist Coplay bridge port into MCPForUnity PortManager config (+ EditorPrefs hint).
  try {
    const bridge = Number(
      (project.ports || []).find((p) => p.id === "mcp-bridge")?.port,
    );
    if (
      Number.isFinite(bridge) &&
      bridge > 0 &&
      (String(input.preset || "") === "unity" ||
        looksLikeUnityWorkspace(abs) ||
        (project.ports || []).some((p) => p.id === "mcp-bridge"))
    ) {
      writeUnityMcpBridgePort(abs, bridge);
    }
  } catch {
    /* non-fatal */
  }
  return project;
}

export function deleteProject(id: string): boolean {
  const want = String(id || "").trim();
  if (!want) throw new Error("project id required");
  ensureProjectsFile();
  const data = JSON.parse(
    readFileSync(PROJECTS_PATH, "utf8") || '{"projects":[]}',
  ) as { projects?: Record<string, unknown>[] };
  const projects = Array.isArray(data.projects) ? data.projects : [];
  const next = projects.filter((p) => String(p?.id) !== want);
  if (next.length === projects.length) return false;
  data.projects = next;
  writeFileSync(PROJECTS_PATH, `${JSON.stringify(data, null, 2)}\n`);
  return true;
}

/** Seed / refresh the Home Base repo itself as a project. */
export function seedHomebaseProject(repoRoot?: string): Project {
  const root = resolve(repoRoot || BUNDLE_ROOT);
  return upsertProjectFromInput({
    path: root,
    preset: "homebase",
    id: "homebase",
    name: "Home Base",
  });
}

function ensureProjectsFile(): void {
  ensureRuntimeDirs();
  if (existsSync(PROJECTS_PATH)) return;
  const example = join(BUNDLE_ROOT, "config", "projects.example.json");
  const seed = existsSync(example)
    ? readFileSync(example, "utf8")
    : '{\n  "projects": []\n}\n';
  writeFileSync(PROJECTS_PATH, seed.endsWith("\n") ? seed : `${seed}\n`);
}

/** Insert or replace a project raw object in config/projects.json. */
export function upsertProject(raw: Record<string, unknown>): Project {
  const id = String(raw.id || "").trim();
  if (!id) throw new Error("project id required");
  const path = String(raw.path || "").trim();
  if (!path) throw new Error("project path required");
  ensureProjectsFile();
  const data = JSON.parse(readFileSync(PROJECTS_PATH, "utf8") || '{"projects":[]}') as {
    projects?: Record<string, unknown>[];
  };
  const projects = Array.isArray(data.projects) ? [...data.projects] : [];
  let replaced = false;
  for (let i = 0; i < projects.length; i++) {
    if (String(projects[i]?.id) === id) {
      projects[i] = raw;
      replaced = true;
      break;
    }
  }
  if (!replaced) projects.push(raw);
  data.projects = projects;
  writeFileSync(PROJECTS_PATH, `${JSON.stringify(data, null, 2)}\n`);
  const ports = ((raw.ports as Record<string, unknown>[]) || []).map((p) => ({
    id: String(p.id),
    port: Number(p.port),
    label: String(p.label || ""),
    health: p.health != null ? String(p.health) : undefined,
  }));
  return {
    id,
    name: String(raw.name || id),
    path,
    ports,
    actions: ((raw.actions as Record<string, unknown>[]) || []).map(actionFromRaw),
    stateDir: String(raw.stateDir || raw.state_dir || ""),
    ...(raw.linked === true ? { linked: true } : {}),
  };
}

export function loadProjects(): Map<string, Project> {
  const map = new Map<string, Project>();
  if (!existsSync(PROJECTS_PATH)) return map;
  try {
    const data = JSON.parse(readFileSync(PROJECTS_PATH, "utf8")) as {
      projects?: Record<string, unknown>[];
    };
    for (const raw of data.projects || []) {
      const ports = ((raw.ports as Record<string, unknown>[]) || []).map((p) => ({
        id: String(p.id),
        port: Number(p.port),
        label: String(p.label || ""),
        health: p.health != null ? String(p.health) : undefined,
      }));
      const proj: Project = {
        id: String(raw.id),
        name: String(raw.name || raw.id),
        path: String(raw.path),
        ports,
        actions: ((raw.actions as Record<string, unknown>[]) || []).map(
          actionFromRaw,
        ),
        stateDir: String(raw.stateDir || raw.state_dir || ""),
        ...(raw.linked === true ? { linked: true } : {}),
        ...(typeof raw.evidencePath === "string" && raw.evidencePath.trim()
          ? { evidencePath: raw.evidencePath.trim() }
          : typeof raw.evidence_path === "string" && raw.evidence_path.trim()
            ? { evidencePath: raw.evidence_path.trim() }
            : {}),
      };
      map.set(proj.id, proj);
    }
  } catch {
    /* empty */
  }
  return map;
}

export function readVersion(): string {
  for (const p of [
    join(BUNDLE_ROOT, "VERSION"),
    join(ROOT, "VERSION"),
    "/usr/share/homebased/VERSION",
  ]) {
    try {
      if (existsSync(p)) {
        const v = readFileSync(p, "utf8").trim().split("\n")[0]?.trim();
        if (v) return v;
      }
    } catch {
      /* continue */
    }
  }
  return "0.0.0";
}

/** 1.27 — build stamp written by build.sh (commit, build time, deploy time); nulls when absent. */
export function readBuildInfo(): { commit: string | null; builtAt: string | null; deployedAt: string | null } {
  for (const p of [join(BUNDLE_ROOT, "BUILD_INFO"), join(ROOT, "BUILD_INFO"), "/usr/share/homebased/BUILD_INFO"]) {
    try {
      if (!existsSync(p)) continue;
      const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
      const commit = s(raw.commit);
      return {
        commit: commit && /^[0-9a-f]{7,40}$/.test(commit) ? commit : null,
        builtAt: s(raw.builtAt),
        deployedAt: s(raw.deployedAt),
      };
    } catch {
      /* continue */
    }
  }
  const env = (process.env.HOMEBASE_COMMIT || "").trim();
  return { commit: /^[0-9a-f]{7,40}$/.test(env) ? env : null, builtAt: null, deployedAt: null };
}

export function isBackupBinary(): boolean {
  return process.env.HOMEBASE_RUNNING_BACKUP === "1";
}

export function bindHost(): string {
  return (process.env.HOMEBASE_HOST || "0.0.0.0").trim() || "0.0.0.0";
}

export function bindPort(): number {
  const raw = (process.env.HOMEBASE_PORT || "8080").trim();
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 8080;
}

/** Comma/space-separated IPs or CIDRs of reverse proxies allowed to set X-Forwarded-For. */
export function trustedProxyList(): string[] {
  return (process.env.HOMEBASE_TRUSTED_PROXIES || "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
