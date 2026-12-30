import {
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { AUTH_PATH, JWT_SECRET_PATH, type Project } from "./config";
import { isMcpDebugAccessPath } from "./mcp_debug_guard";
import {
  assertSelfDeployPathAllowed,
  isSelfDeploySecretPath,
  selfDeployDir,
  selfDeployHelperPath,
} from "./self_deploy";

function realOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function protectedFsPaths(): string[] {
  const raw = [
    JWT_SECRET_PATH,
    AUTH_PATH,
    selfDeployHelperPath(),
    selfDeployDir(),
    "/etc/sudoers.d/homebase-self-deploy",
    "/etc/sudoers.d",
    "/var/lib/homebased-self-deploy",
    "/var/lib/homebased-expo",
  ];
  const out = new Set<string>();
  for (const p of raw) {
    out.add(resolve(p));
    out.add(realOrResolve(p));
  }
  return [...out];
}

/**
 * Resolve a path even when the final component is a dangling symlink.
 * Relative targets are resolved against the link's directory. Chains are followed.
 */
export function resolveFsTarget(absPath: string): string {
  let current = resolve(absPath);
  const seen = new Set<string>();
  for (let i = 0; i < 40; i++) {
    if (seen.has(current)) throw new Error("Permission denied — symlink loop");
    seen.add(current);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      const parent = dirname(current);
      if (parent === current) return current;
      return join(resolveFsTarget(parent), basename(current));
    }
    if (!st.isSymbolicLink()) {
      const parent = dirname(current);
      if (parent === current) return current;
      return join(resolveFsTarget(parent), basename(current));
    }
    const link = readlinkSync(current);
    current = resolve(dirname(current), link);
  }
  throw new Error("Permission denied — symlink chain too long");
}

function finalComponentIsSymlink(absPath: string): boolean {
  try {
    return lstatSync(resolve(absPath)).isSymbolicLink();
  } catch {
    return false;
  }
}

function candidateIsProtected(candidate: string): boolean {
  const resolved = resolve(candidate);
  if (isSelfDeploySecretPath(resolved) || isMcpDebugAccessPath(resolved)) return true;
  for (const prot of protectedFsPaths()) {
    if (resolved === prot || resolved.startsWith(prot + "/")) return true;
  }
  return false;
}

/** Refuse lexical paths and symlink targets that land on self-deploy or session secrets. */
export function assertFsSecretSafe(absPath: string): void {
  const lexical = resolve(absPath);
  const resolved = resolveFsTarget(lexical);
  for (const candidate of [lexical, resolved]) {
    assertSelfDeployPathAllowed(candidate);
    if (candidateIsProtected(candidate)) {
      throw new Error("Permission denied — protected Home Base secret path");
    }
  }
}

/** Writes must not follow a symlink, including a dangling one. */
export function assertFsWriteSafe(absPath: string): void {
  assertFsSecretSafe(absPath);
  if (finalComponentIsSymlink(absPath)) {
    throw new Error("Permission denied — refusing to follow a symlink");
  }
}

function assertProjectTreeWritable(project: Project): void {
  const { pathOverlapsProtectedTree } = require("./protected_paths") as typeof import("./protected_paths");
  if (pathOverlapsProtectedTree(project.path)) {
    throw new Error("Permission denied — protected Home Base tree is read-only");
  }
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
  ".expo",
  "__pycache__",
  ".pnpm-store",
  "coverage",
  ".turbo",
  ".cache",
]);

/** Folder names hidden from listings (and skipped in folder downloads) unless `all`. */
export function skippedDirNames(): string[] {
  return [...SKIP_DIRS];
}

const MAX_READ_BYTES = 1_500_000;
const MAX_WRITE_BYTES = 1_500_000;
/** Stays under Bun.serve's default 128 MiB request body cap. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export function isPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (code === 'EACCES' || code === 'EPERM') return true
  const msg = err instanceof Error ? err.message : String(err)
  return /eacces|eperm|permission denied/i.test(msg)
}

export function permissionDeniedMessage(path: string): string {
  return `Permission denied — Home Base can't read ${path}`
}

function isAbsoluteApiPath(path: string): boolean {
  return (path || "").startsWith("/");
}

function resolvePath(project: Project, path: string): string {
  const raw = (path || "").trim();
  if (raw.includes("\0")) throw new Error("Invalid path");
  if (isAbsoluteApiPath(raw)) return resolve(raw);
  const root = resolve(project.path);
  if (!raw || raw === ".") return root;
  const target = resolve(join(root, raw));
  const rel = relative(root, target);
  if (rel.startsWith("..") || resolve(join(root, rel)) !== target) {
    // Also reject if target is outside root
    if (!target.startsWith(root + "/") && target !== root) {
      throw new Error("Path escapes project root");
    }
  }
  return target;
}

function entryPath(requestPath: string, child: string): string {
  if (isAbsoluteApiPath(requestPath)) return child;
  const rel = requestPath.replace(/^\/+|\/+$/g, "");
  const name = basename(child);
  return rel ? `${rel}/${name}` : name;
}

export function listDir(
  project: Project,
  rel = "",
  includeIgnored = false,
): { path: string; entries: unknown[]; includeIgnored: boolean } {
  const target = resolvePath(project, rel);
  assertFsSecretSafe(target);
  if (!existsSync(target)) throw new Error("not_found");
  try {
    const st = statSync(target);
    if (!st.isDirectory()) throw new Error("not_dir");
  } catch (e) {
    if (e instanceof Error && e.message === "not_dir") throw e;
    if (isPermissionError(e)) throw new Error(permissionDeniedMessage(target));
    throw e;
  }
  const absMode = isAbsoluteApiPath(rel);
  let names: string[];
  try {
    names = readdirSync(target);
  } catch (e) {
    if (isPermissionError(e)) throw new Error(permissionDeniedMessage(target));
    throw e;
  }
  const children = names
    .map((name) => join(target, name))
    .sort((a, b) => {
      const ad = statSync(a).isDirectory() ? 0 : 1;
      const bd = statSync(b).isDirectory() ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return basename(a).toLowerCase().localeCompare(basename(b).toLowerCase());
    });
  const items = [];
  for (const child of children) {
    const name = basename(child);
    if (isSelfDeploySecretPath(child) || isSelfDeploySecretPath(realOrResolve(child))) continue;
    try {
      assertFsSecretSafe(child);
    } catch {
      continue;
    }
    if (!includeIgnored && SKIP_DIRS.has(name)) continue;
    let size = 0;
    let isDir = false;
    try {
      const cst = statSync(child);
      isDir = cst.isDirectory();
      size = isDir ? 0 : cst.size;
    } catch {
      /* ignore */
    }
    items.push({
      name,
      path: entryPath(rel, child).replace(/\\/g, "/"),
      type: isDir ? "dir" : "file",
      size,
      ignored: SKIP_DIRS.has(name),
    });
  }
  return {
    path: absMode ? target : rel || ".",
    entries: items,
    includeIgnored,
  };
}

function guessLanguage(path: string): string {
  const ext = extname(path).toLowerCase();
  const map: Record<string, string> = {
    ".py": "python",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "jsx",
    ".json": "json",
    ".md": "markdown",
    ".css": "css",
    ".html": "html",
    ".sh": "shell",
  };
  return map[ext] || "plaintext";
}

export function readFile(
  project: Project,
  rel: string,
): { path: string; content: string; size: number; language: string } {
  const path = resolvePath(project, rel);
  assertFsSecretSafe(path);
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error("not_found");
  const size = statSync(path).size;
  if (size > MAX_READ_BYTES) throw new Error(`File too large to edit in browser (${size} bytes)`);
  const raw = readFileSync(path);
  let text: string;
  try {
    if (raw.subarray(0, 8192).includes(0)) throw new Error("nul");
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new Error("Binary file — cannot open in text editor");
  }
  const outPath = isAbsoluteApiPath(rel) ? path : rel;
  return { path: outPath, content: text, size, language: guessLanguage(outPath) };
}

export function writeFile(
  project: Project,
  rel: string,
  content: string,
): { path: string; size: number; ok: boolean } {
  if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
    throw new Error("Content too large");
  }
  assertProjectTreeWritable(project);
  const path = resolvePath(project, rel);
  assertFsWriteSafe(path);
  const existed = existsSync(path);
  if (existed && statSync(path).isDirectory()) throw new Error("is_dir");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
  if (!existed) adoptParentOwner(path);
  const outPath = isAbsoluteApiPath(rel) ? path : rel;
  return { path: outPath, size: statSync(path).size, ok: true };
}

function outPathFor(rel: string, abs: string, project: Project): string {
  if (isAbsoluteApiPath(rel)) return abs;
  return relative(resolve(project.path), abs).replace(/\\/g, "/") || ".";
}

/**
 * homebased runs as root: hand new entries to whoever owns the folder they
 * landed in so the seat user can still edit/commit them (HB-OWN-01).
 */
function adoptParentOwner(abs: string): void {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  try {
    const parent = statSync(dirname(abs));
    if (parent.uid === 0) return;
    chownSync(abs, parent.uid, parent.gid);
  } catch {
    /* best effort */
  }
}

/** A single path segment: no separators, not `.`/`..`, no NUL. */
export function validEntryName(name: string): string {
  const n = String(name || "").trim();
  if (!n || n === "." || n === ".." || /[/\\\0]/.test(n)) {
    throw new Error("Invalid name");
  }
  if (Buffer.byteLength(n, "utf8") > 255) throw new Error("Name too long");
  return n;
}

/**
 * Paths Files must never delete or move: `/`, top-level system folders,
 * the project root itself, and any folder above it.
 */
function assertMutable(project: Project, abs: string): void {
  const target = resolve(abs);
  const root = resolve(project.path);
  if (target === "/" || dirname(target) === "/") {
    throw new Error(`Refusing to modify protected path ${target}`);
  }
  if (target === root || root.startsWith(`${target}/`)) {
    throw new Error(`Refusing to modify the project root ${target}`);
  }
}

/** Like `existsSync`, but a dangling symlink still counts as an entry. */
function entryExists(abs: string): boolean {
  try {
    lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

export function createEntry(
  project: Project,
  rel: string,
  kind: "file" | "dir",
): { path: string; type: "file" | "dir"; ok: boolean } {
  assertProjectTreeWritable(project);
  const abs = resolvePath(project, rel);
  assertFsWriteSafe(abs);
  validEntryName(basename(abs));
  if (existsSync(abs)) throw new Error("exists");
  if (!existsSync(dirname(abs)) || !statSync(dirname(abs)).isDirectory()) {
    throw new Error("not_found");
  }
  if (kind === "dir") mkdirSync(abs);
  else writeFileSync(abs, "", { flag: "wx" });
  adoptParentOwner(abs);
  return { path: outPathFor(rel, abs, project), type: kind, ok: true };
}

export function renameEntry(
  project: Project,
  fromRel: string,
  toRel: string,
): { from: string; path: string; ok: boolean } {
  assertProjectTreeWritable(project);
  const from = resolvePath(project, fromRel);
  const to = resolvePath(project, toRel);
  assertFsSecretSafe(from);
  assertFsWriteSafe(to);
  validEntryName(basename(to));
  if (!entryExists(from)) throw new Error("not_found");
  assertMutable(project, from);
  assertMutable(project, to);
  if (from !== to && entryExists(to)) throw new Error("exists");
  if (to.startsWith(`${from}/`)) throw new Error("Cannot move a folder inside itself");
  if (!existsSync(dirname(to)) || !statSync(dirname(to)).isDirectory()) {
    throw new Error(`Destination folder not found: ${dirname(to)}`);
  }
  if (from !== to) renameSync(from, to);
  return {
    from: outPathFor(fromRel, from, project),
    path: outPathFor(toRel, to, project),
    ok: true,
  };
}

export function deleteEntry(
  project: Project,
  rel: string,
  opts: { recursive?: boolean } = {},
): { path: string; type: "file" | "dir"; ok: boolean } {
  assertProjectTreeWritable(project);
  const abs = resolvePath(project, rel);
  assertFsSecretSafe(abs);
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    throw new Error("not_found");
  }
  assertMutable(project, abs);
  const isDir = st.isDirectory();
  if (isDir && !opts.recursive && readdirSync(abs).length > 0) {
    throw new Error("not_empty");
  }
  rmSync(abs, { recursive: isDir, force: false });
  return { path: outPathFor(rel, abs, project), type: isDir ? "dir" : "file", ok: true };
}

export function uploadFile(
  project: Project,
  dirRel: string,
  name: string,
  bytes: Uint8Array,
  opts: { overwrite?: boolean } = {},
): { path: string; size: number; replaced: boolean; ok: boolean } {
  if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new Error("too_large");
  assertProjectTreeWritable(project);
  const dir = resolvePath(project, dirRel);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error("not_found");
  const abs = join(dir, validEntryName(name));
  assertFsWriteSafe(abs);
  const existed = existsSync(abs);
  if (existed) {
    if (statSync(abs).isDirectory()) throw new Error("is_dir");
    if (!opts.overwrite) throw new Error("exists");
  }
  writeFileSync(abs, bytes);
  if (!existed) adoptParentOwner(abs);
  return {
    path: outPathFor(dirRel, abs, project),
    size: statSync(abs).size,
    replaced: existed,
    ok: true,
  };
}

/** Resolve a download target: a regular file, or a folder (served as .tar.gz). */
export function resolveDownload(
  project: Project,
  rel: string,
): { abs: string; name: string; type: "file" | "dir"; size: number } {
  const abs = resolvePath(project, rel);
  assertFsSecretSafe(abs);
  let st;
  try {
    st = statSync(abs);
  } catch (e) {
    if (isPermissionError(e)) throw new Error(permissionDeniedMessage(abs));
    throw new Error("not_found");
  }
  if (st.isDirectory()) {
    if (abs === "/") throw new Error("Refusing to archive /");
    return { abs, name: basename(abs), type: "dir", size: 0 };
  }
  if (!st.isFile()) throw new Error("Not a regular file");
  return { abs, name: basename(abs), type: "file", size: st.size };
}

/** `Content-Disposition` with an ASCII fallback plus RFC 5987 UTF-8 name. */
export function attachmentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]+/g, "_").replace(/["\\]/g, "_") || "download";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
