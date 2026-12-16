/**
 * Link-in-place host folders into the Work project list.
 *
 * Shared by HTTP (/api/fs/folder-*, /api/projects/link) and MCP
 * (homebase_folder_search, homebase_project_link_folder). Validates paths with
 * realpath under a configurable allow-list; never copies, moves, or chmods the
 * folder — only registers a reference in projects.json.
 *
 * Allow roots: HOMEBASE_FOLDER_LINK_ROOTS (colon/comma-separated absolute paths).
 * Default: seat home, ~/APP_PROJECTS, ~/MCP_WORKSPACES (existing dirs only).
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  BUNDLE_ROOT,
  CONFIG_DIR,
  ROOT,
  RUNTIME_DIR,
  loadProjects,
  slugId,
  upsertProjectFromInput,
  type Project,
} from "./config";

export class FolderLinkError extends Error {
  status: number;
  existingProjectId?: string;
  constructor(message: string, status = 400, existingProjectId?: string) {
    super(message);
    this.name = "FolderLinkError";
    this.status = status;
    this.existingProjectId = existingProjectId;
  }
}

/** Path segments that are never browsable / linkable. */
export const SECRET_DIR_NAMES = new Set([
  ".ssh",
  ".secrets",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".password-store",
  ".netrc",
]);

/**
 * Absolute system roots that are always denied (exact or any descendant).
 * /tmp is intentionally omitted so test/scratch trees under mkdtemp remain usable
 * when listed in HOMEBASE_FOLDER_LINK_ROOTS.
 */
const ALWAYS_DENY_PREFIXES = [
  "/proc",
  "/sys",
  "/dev",
  "/etc",
  "/boot",
  "/root",
  "/var",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/lib32",
  "/libx32",
];

const SKIP_SEARCH_NAMES = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".cache",
  "dist",
  "build",
  ".next",
  ".turbo",
]);

const DEFAULT_SEARCH_DEPTH = 6;
const DEFAULT_SEARCH_LIMIT = 50;
const DEFAULT_SEARCH_MS = 2000;

/** Seat home without spawning logname (avoids zombie hangs under bun test). */
function seatHome(): string {
  const envHome = (process.env.HOMEBASE_SEAT_HOME || process.env.HOME || "").trim();
  if (envHome) return resolve(envHome);
  try {
    return resolve(homedir() || "/");
  } catch {
    return "/";
  }
}

/** Parse HOMEBASE_FOLDER_LINK_ROOTS or build the default allow-list. */
export function folderLinkAllowedRoots(): string[] {
  const env = (process.env.HOMEBASE_FOLDER_LINK_ROOTS || "").trim();
  const raw = env
    ? env.split(/[,:]+/).map((s) => s.trim()).filter(Boolean)
    : defaultAllowedRootCandidates();
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (!r.startsWith("/")) continue;
    try {
      if (!existsSync(r) || !statSync(r).isDirectory()) continue;
      const real = realpathSync(r);
      if (seen.has(real)) continue;
      // Drop roots that are themselves always-denied (e.g. /etc).
      if (isAlwaysDeniedRealpath(real).denied) continue;
      seen.add(real);
      out.push(real);
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}

function defaultAllowedRootCandidates(): string[] {
  const home = seatHome();
  const candidates = [
    home,
    join(home, "APP_PROJECTS"),
    join(home, "MCP_WORKSPACES"),
  ];
  return candidates.filter((p) => {
    try {
      return existsSync(p) && statSync(p).isDirectory();
    } catch {
      return false;
    }
  });
}

function pathSegments(abs: string): string[] {
  return abs.split(sep).filter(Boolean);
}

function isUnder(child: string, root: string): boolean {
  if (child === root) return true;
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return child.startsWith(prefix);
}

function appProjectsRoot(): string | null {
  const home = seatHome();
  const p = join(home, "APP_PROJECTS");
  try {
    if (existsSync(p)) return realpathSync(p);
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Always-deny check on an already-realpathed absolute directory.
 * Does not consult the allow-list.
 */
export function isAlwaysDeniedRealpath(realPath: string): {
  denied: boolean;
  reason?: string;
} {
  const abs = resolve(realPath);
  if (abs === "/") {
    return { denied: true, reason: "path is denied: /" };
  }
  for (const prefix of ALWAYS_DENY_PREFIXES) {
    if (abs === prefix || isUnder(abs, prefix)) {
      return { denied: true, reason: `path is under denied root: ${prefix}` };
    }
  }

  const protectedRoots: { path: string; reason: string }[] = [
    { path: RUNTIME_DIR, reason: "path is inside Home Base runtime" },
    { path: CONFIG_DIR, reason: "path is inside Home Base config" },
    { path: BUNDLE_ROOT, reason: "path is inside the Home Base install/source tree" },
  ];
  // Production data homes only — do not blanket-deny ROOT when it is a
  // checkout or a test scratch (TMPDIR often lives under HOMEBASE_HOME).
  for (const prod of ["/var/lib/homebased", "/var/lib/homebase"]) {
    protectedRoots.push({
      path: prod,
      reason: "path is inside Home Base data directory",
    });
  }
  // If ROOT is one of those prod homes, cover its realpath too.
  if (ROOT === "/var/lib/homebased" || ROOT === "/var/lib/homebase") {
    protectedRoots.push({
      path: ROOT,
      reason: "path is inside Home Base data directory",
    });
  }

  for (const p of protectedRoots) {
    let real = p.path;
    try {
      if (existsSync(p.path)) real = realpathSync(p.path);
    } catch {
      /* keep */
    }
    if (isUnder(abs, resolve(real))) {
      return { denied: true, reason: p.reason };
    }
  }

  const segs = pathSegments(abs);
  for (const seg of segs) {
    if (seg === "hb-forma-merged" || seg.startsWith("hb-forma-merged")) {
      return { denied: true, reason: "path is an hb-forma-merged folder" };
    }
    if (SECRET_DIR_NAMES.has(seg)) {
      return { denied: true, reason: `path contains secret folder: ${seg}` };
    }
  }

  const appRoot = appProjectsRoot();
  if (appRoot && isUnder(abs, appRoot)) {
    const rel = abs.slice(appRoot.length).split(sep).filter(Boolean);
    if (rel.includes("Home_Base")) {
      return {
        denied: true,
        reason: "path is a Home_Base folder under APP_PROJECTS",
      };
    }
  }

  return { denied: false };
}

/** Whether a child name should be hidden from browse listings. */
export function isDeniedBrowseChildName(name: string): boolean {
  if (!name || name === "." || name === "..") return true;
  if (SECRET_DIR_NAMES.has(name)) return true;
  if (name === "hb-forma-merged" || name.startsWith("hb-forma-merged")) return true;
  if (name === "Home_Base") return true;
  if (SKIP_SEARCH_NAMES.has(name)) return true;
  return false;
}

function realpathOrThrow(input: string): string {
  const trimmed = String(input || "").trim();
  if (!trimmed || !trimmed.startsWith("/")) {
    throw new FolderLinkError("path must be an absolute directory");
  }
  if (trimmed.includes("\0")) {
    throw new FolderLinkError("invalid path");
  }
  // Resolve .. and . before realpath so traversal attempts are normalized.
  const abs = resolve(trimmed);
  try {
    if (!existsSync(abs)) {
      throw new FolderLinkError(`path does not exist: ${abs}`);
    }
    const st = lstatSync(abs);
    // Follow one realpath at the leaf (resolves symlink targets).
    const real = realpathSync(abs);
    if (!statSync(real).isDirectory()) {
      throw new FolderLinkError(`path is not a directory: ${real}`);
    }
    // If the leaf itself was a symlink, real already points outside if escaped.
    void st;
    return real;
  } catch (e) {
    if (e instanceof FolderLinkError) throw e;
    throw new FolderLinkError(
      e instanceof Error ? e.message : String(e),
    );
  }
}

/**
 * Normalize with realpath, require directory, enforce allow-list + always-deny.
 * Symlink escapes fail because the resolved path must sit inside an allowed root.
 */
export function assertLinkableFolder(input: string): string {
  const real = realpathOrThrow(input);
  const denied = isAlwaysDeniedRealpath(real);
  if (denied.denied) {
    throw new FolderLinkError(denied.reason || "path is denied", 403);
  }
  const roots = folderLinkAllowedRoots();
  if (roots.length === 0) {
    throw new FolderLinkError(
      "no folder-link allow roots configured (set HOMEBASE_FOLDER_LINK_ROOTS)",
      403,
    );
  }
  const inside = roots.some((r) => isUnder(real, r));
  if (!inside) {
    throw new FolderLinkError(
      `path is outside allowed roots: ${real}`,
      403,
    );
  }
  return real;
}

/** Find a registered project whose path realpaths to the same directory. */
export function findProjectByRealpath(realPath: string): Project | null {
  const want = resolve(realPath);
  for (const p of loadProjects().values()) {
    try {
      if (!existsSync(p.path)) continue;
      const rp = realpathSync(p.path);
      if (rp === want) return p;
    } catch {
      if (resolve(p.path) === want) return p;
    }
  }
  return null;
}

export type FolderChild = { name: string; path: string };

export function browseFolders(pathInput?: string): {
  roots: string[];
  path: string | null;
  children: FolderChild[];
} {
  const roots = folderLinkAllowedRoots();
  const trimmed = String(pathInput || "").trim();
  if (!trimmed) {
    return {
      roots,
      path: null,
      children: roots.map((r) => ({ name: basename(r) || r, path: r })),
    };
  }
  const real = assertLinkableFolder(trimmed);
  const children: FolderChild[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(real);
  } catch (e) {
    throw new FolderLinkError(
      e instanceof Error ? e.message : String(e),
    );
  }
  for (const name of entries.sort()) {
    if (isDeniedBrowseChildName(name)) continue;
    const child = join(real, name);
    try {
      const st = lstatSync(child);
      if (!st.isDirectory() && !st.isSymbolicLink()) continue;
      // Resolve; hide if realpath escapes or is denied.
      let childReal: string;
      try {
        childReal = realpathSync(child);
      } catch {
        continue;
      }
      if (!statSync(childReal).isDirectory()) continue;
      if (isAlwaysDeniedRealpath(childReal).denied) continue;
      if (!roots.some((r) => isUnder(childReal, r))) continue;
      children.push({ name, path: childReal });
    } catch {
      continue;
    }
  }
  return { roots, path: real, children };
}

export type FolderSearchHit = { name: string; path: string };

export function searchFolders(
  query: string,
  opts?: { maxDepth?: number; limit?: number; maxMs?: number },
): { roots: string[]; query: string; results: FolderSearchHit[] } {
  const q = String(query || "").trim().toLowerCase();
  if (!q) {
    return { roots: folderLinkAllowedRoots(), query: "", results: [] };
  }
  const maxDepth = Math.min(
    Math.max(1, Number(opts?.maxDepth) || DEFAULT_SEARCH_DEPTH),
    12,
  );
  const limit = Math.min(
    Math.max(1, Number(opts?.limit) || DEFAULT_SEARCH_LIMIT),
    100,
  );
  const maxMs = Math.min(
    Math.max(100, Number(opts?.maxMs) || DEFAULT_SEARCH_MS),
    10_000,
  );
  const roots = folderLinkAllowedRoots();
  const results: FolderSearchHit[] = [];
  const started = Date.now();

  function walk(dir: string, depth: number): void {
    if (results.length >= limit) return;
    if (Date.now() - started > maxMs) return;
    if (depth > maxDepth) return;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (results.length >= limit) return;
      if (Date.now() - started > maxMs) return;
      if (isDeniedBrowseChildName(name)) continue;
      if (SKIP_SEARCH_NAMES.has(name)) continue;
      const child = join(dir, name);
      try {
        const st = lstatSync(child);
        if (!st.isDirectory() && !st.isSymbolicLink()) continue;
        let childReal: string;
        try {
          childReal = realpathSync(child);
        } catch {
          continue;
        }
        if (!statSync(childReal).isDirectory()) continue;
        if (isAlwaysDeniedRealpath(childReal).denied) continue;
        if (!roots.some((r) => isUnder(childReal, r))) continue;
        if (name.toLowerCase().includes(q)) {
          results.push({ name, path: childReal });
        }
        walk(childReal, depth + 1);
      } catch {
        continue;
      }
    }
  }

  for (const root of roots) {
    if (results.length >= limit) break;
    walk(root, 0);
  }
  return { roots, query: q, results };
}

export function linkFolderInPlace(input: {
  path: string;
  name?: string;
  id?: string;
  preset?: string;
}): Project {
  const real = assertLinkableFolder(input.path);
  const dup = findProjectByRealpath(real);
  if (dup) {
    throw new FolderLinkError(
      `folder already linked as project "${dup.id}"`,
      409,
      dup.id,
    );
  }
  const id = String(input.id || "").trim() || slugId(basename(real));
  if (loadProjects().has(id)) {
    // Same id, different path — refuse rather than overwrite a different project.
    const existing = loadProjects().get(id)!;
    let existingReal = resolve(existing.path);
    try {
      if (existsSync(existing.path)) existingReal = realpathSync(existing.path);
    } catch {
      /* keep */
    }
    if (existingReal !== real) {
      throw new FolderLinkError(
        `project id "${id}" already registered at a different path`,
        409,
        id,
      );
    }
  }
  // Register only — no mkdir, copy, chown, or workspace creation.
  return upsertProjectFromInput({
    path: real,
    name: String(input.name || "").trim() || basename(real),
    id,
    preset: input.preset,
    linked: true,
  });
}

/** Parent path for breadcrumb UI (null at an allowed root). */
export function folderParentWithinRoots(path: string): string | null {
  const roots = folderLinkAllowedRoots();
  const real = resolve(path);
  if (roots.some((r) => r === real)) return null;
  const parent = dirname(real);
  if (parent === real) return null;
  if (roots.some((r) => isUnder(parent, r) || parent === r)) return parent;
  return null;
}
