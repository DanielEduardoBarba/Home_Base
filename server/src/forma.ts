/**
 * Forma 3D viewer integration (opt-in, third-party code).
 *
 * https://github.com/wrong-nebula/forma — a headless 3D modeling engine (CLI renders PNG previews).
 *
 * Safety model:
 *  - `config/forma.json` pins the repo URL and a full commit SHA. `enabled` is false by default.
 *  - Nothing here runs at import, startup, build or deploy. Install only runs from
 *    `startFormaInstall()`, which the HTTP route calls on Dan's explicit click, and only when Forma is
 *    enabled and the caller echoes the pinned SHA.
 *  - Install = fetch the pinned SHA → verify HEAD == pinned SHA → `cargo build --release --locked`,
 *    falling back to a project-local `npm install forma-3d@<pinned version>` (scripts disabled).
 *  - Every spawn is an argv array (no shell), with a minimal environment and a timeout. Under
 *    systemd/root the build drops to the seat user.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { extname, join, relative, resolve, sep } from "node:path";
import pinned from "../../config/forma.json";
import { RUNTIME_DIR, ensureRuntimeDirs, type Project } from "./config";
import { detectSeatUser, loginEnvForUser, wrapArgvForUser } from "./shell_env";

/* ------------------------------------------------------------------ config */

const REPO_RE = /^https:\/\/github\.com\/wrong-nebula\/forma(\.git)?$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const NPM_PKG = "forma-3d";

export type FormaConfig = {
  enabled: boolean;
  repo: string;
  commit: string;
  npmPackage: string;
  npmVersion: string;
};

export class FormaError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** Pinned values from config/forma.json, validated. Throws if the file was tampered with. */
export function formaPinned(raw: Record<string, unknown> = pinned as Record<string, unknown>): FormaConfig {
  const repo = String(raw.repo || "");
  const commit = String(raw.commit || "");
  const npmPackage = String(raw.npmPackage || "");
  const npmVersion = String(raw.npmVersion || "");
  if (!REPO_RE.test(repo)) throw new FormaError("forma.json: repo must be the wrong-nebula/forma GitHub URL", 500);
  if (!SHA_RE.test(commit)) throw new FormaError("forma.json: commit must be a full 40-hex SHA", 500);
  if (npmPackage !== NPM_PKG) throw new FormaError("forma.json: unexpected npm package", 500);
  if (!SEMVER_RE.test(npmVersion)) throw new FormaError("forma.json: npmVersion must be x.y.z", 500);
  return { enabled: raw.enabled === true, repo, commit, npmPackage, npmVersion };
}

/* ------------------------------------------------------------------- paths */

const dirs = () => {
  // HOMEBASE_FORMA_DIR is a test hook (read lazily so each test file can isolate itself).
  const root = process.env.HOMEBASE_FORMA_DIR ? resolve(process.env.HOMEBASE_FORMA_DIR) : join(RUNTIME_DIR, "forma");
  return {
    root,
    src: join(root, "src"),
    npm: join(root, "npm"),
    work: join(root, "work"),
    log: join(root, "install.log"),
    install: join(root, "install.json"),
    state: join(root, "state.json"),
  };
};

/* ------------------------------------------------------------------- state */

export type InstallStatus = "none" | "installing" | "ready" | "failed";
export type InstallState = {
  status: InstallStatus;
  method?: "cargo" | "npm";
  commit?: string;
  bin?: string;
  version?: string;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
};

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(path: string, data: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

let installing = false;

function ensureDirs(): void {
  ensureRuntimeDirs();
  const d = dirs();
  mkdirSync(d.root, { recursive: true });
  mkdirSync(d.work, { recursive: true });
  fixOwner(d.root);
  fixOwner(d.work);
}

function fixOwner(path: string): void {
  if (process.getuid?.() !== 0) return;
  const seat = detectSeatUser();
  if (seat.uid === 0) return;
  try {
    chownSync(path, seat.uid, seat.gid);
  } catch {
    /* best effort */
  }
}

function chownTree(path: string): void {
  if (process.getuid?.() !== 0) return;
  const seat = detectSeatUser();
  if (seat.uid === 0 || !existsSync(path)) return;
  spawnSync("chown", ["-R", `${seat.uid}:${seat.gid}`, path], { timeout: 60_000 });
}

export function readInstallState(): InstallState {
  const st = readJson<InstallState>(dirs().install, { status: "none" });
  // A previous process died mid-install: do not claim it is still running.
  if (st.status === "installing" && !installing) {
    return { ...st, status: "failed", error: st.error || "Install was interrupted (server restarted)" };
  }
  return st;
}

function writeInstallState(st: InstallState): void {
  ensureDirs();
  writeJsonAtomic(dirs().install, st);
}

/** Effective on/off: Settings override (runtime) wins over the shipped default (false). */
export function formaEnabled(): boolean {
  const cfg = formaPinned();
  const st = readJson<{ enabled?: boolean }>(dirs().state, {});
  return typeof st.enabled === "boolean" ? st.enabled : cfg.enabled;
}

export function setFormaEnabled(enabled: boolean): { enabled: boolean } {
  if (typeof enabled !== "boolean") throw new FormaError("enabled must be true or false");
  ensureDirs();
  writeJsonAtomic(dirs().state, { enabled, updatedAt: Date.now() });
  return { enabled };
}

/* --------------------------------------------------------------------- log */

const LOG_MAX = 200_000;

function logLine(line: string): void {
  try {
    ensureDirs();
    const p = dirs().log;
    appendFileSync(p, line.endsWith("\n") ? line : `${line}\n`);
    if (existsSync(p) && statSync(p).size > LOG_MAX * 2) {
      const buf = readFileSync(p);
      writeFileSync(p, buf.subarray(buf.length - LOG_MAX));
    }
  } catch {
    /* logging must never break install */
  }
}

export function readInstallLog(maxBytes = 12_000): string {
  try {
    const buf = readFileSync(dirs().log);
    return buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8");
  } catch {
    return "";
  }
}

/* ------------------------------------------------------------------ runner */

export type RunOpts = { cwd: string; env: Record<string, string>; timeoutMs: number; as?: "seat" | "self" };
export type RunResult = { code: number | null; stdout: string; timedOut: boolean };
export type Runner = (argv: string[], opts: RunOpts, onLine: (line: string) => void) => Promise<RunResult>;

/** Minimal env for third-party build tools: no Home Base secrets leak into build scripts. */
export function cleanBuildEnv(): Record<string, string> {
  const seat = detectSeatUser();
  const login = loginEnvForUser(seat);
  const env: Record<string, string> = {
    PATH: login.PATH || process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: seat.home,
    USER: seat.name,
    LANG: login.LANG || "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    CI: "1",
  };
  for (const k of ["CARGO_HOME", "RUSTUP_HOME", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"]) {
    const v = login[k] ?? process.env[k];
    if (v) env[k] = v;
  }
  return env;
}

export const defaultRunner: Runner = (argv, opts, onLine) =>
  new Promise((resolveRun) => {
    const full = opts.as === "self" ? argv : wrapArgvForUser(detectSeatUser(), argv);
    let stdout = "";
    let timedOut = false;
    let buf = "";
    const flush = (chunk: string, keep: boolean) => {
      if (keep) stdout = (stdout + chunk).slice(-20_000);
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    };
    let child;
    try {
      child = spawn(full[0]!, full.slice(1), { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      onLine(`spawn failed: ${e instanceof Error ? e.message : String(e)}`);
      resolveRun({ code: null, stdout, timedOut });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, opts.timeoutMs);
    child.stdout.on("data", (d: Buffer) => flush(d.toString("utf8"), true));
    child.stderr.on("data", (d: Buffer) => flush(d.toString("utf8"), false));
    child.on("error", (e) => {
      clearTimeout(timer);
      onLine(`spawn error: ${e.message}`);
      resolveRun({ code: null, stdout, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (buf) onLine(buf);
      resolveRun({ code, stdout, timedOut });
    });
  });

let runner: Runner = defaultRunner;
export function _setFormaRunnerForTests(r: Runner | null): void {
  runner = r || defaultRunner;
}
let whichFn: (bin: string) => boolean = (bin) => !!Bun.which(bin, { PATH: cleanBuildEnv().PATH });
export function _setFormaWhichForTests(f: ((bin: string) => boolean) | null): void {
  whichFn = f || ((bin) => !!Bun.which(bin, { PATH: cleanBuildEnv().PATH }));
}

/* ------------------------------------------------------------------ status */

export type FormaStatus = {
  enabled: boolean;
  pinned: { repo: string; commit: string; npmVersion: string };
  install: InstallState;
  installing: boolean;
  log: string;
  tools: { git: boolean; cargo: boolean; npm: boolean };
  note: string;
};

export function formaStatus(): FormaStatus {
  const cfg = formaPinned();
  const enabled = formaEnabled();
  const install = readInstallState();
  return {
    enabled,
    pinned: { repo: cfg.repo, commit: cfg.commit, npmVersion: cfg.npmVersion },
    install,
    installing,
    log: readInstallLog(),
    tools: { git: whichFn("git"), cargo: whichFn("cargo"), npm: whichFn("npm") },
    note: enabled
      ? install.status === "ready"
        ? "Installed. In a chat, a model path gets a View in Forma button."
        : "Third-party code. Install runs only when you press Install."
      : "Off. Nothing is downloaded or built until you press Install.",
  };
}

/* ----------------------------------------------------------------- install */

const T_GIT = 5 * 60_000;
const T_CARGO = 30 * 60_000;
const T_NPM = 10 * 60_000;

/**
 * Start the install. Only the HTTP route (a click by Dan) calls this. Returns as soon as the
 * install is running; poll `formaStatus()`. `done` resolves when the install finishes (tests).
 */
export function startFormaInstall(input: { confirmCommit: unknown }): { started: true; done: Promise<InstallState> } {
  const cfg = formaPinned();
  if (!formaEnabled()) throw new FormaError("Forma is off — turn it on first", 409);
  if (typeof input.confirmCommit !== "string" || input.confirmCommit !== cfg.commit) {
    throw new FormaError("Commit does not match the pinned SHA — refusing to install", 409);
  }
  if (installing) throw new FormaError("An install is already running", 409);
  installing = true;
  ensureDirs();
  const startedAt = Date.now();
  writeInstallState({ status: "installing", commit: cfg.commit, startedAt });
  const done = doInstall(cfg, startedAt).finally(() => {
    installing = false;
  });
  return { started: true, done };
}

async function step(
  label: string,
  argv: string[],
  cwd: string,
  timeoutMs: number,
): Promise<RunResult> {
  logLine(`$ ${argv.join(" ")}`);
  const r = await runner(argv, { cwd, env: cleanBuildEnv(), timeoutMs }, (l) => logLine(l));
  if (r.timedOut) logLine(`${label}: timed out after ${Math.round(timeoutMs / 1000)}s`);
  else logLine(`${label}: exit ${r.code}`);
  return r;
}

async function doInstall(cfg: FormaConfig, startedAt: number): Promise<InstallState> {
  const d = dirs();
  const fail = (error: string): InstallState => {
    logLine(`INSTALL FAILED: ${error}`);
    const st: InstallState = { status: "failed", commit: cfg.commit, startedAt, finishedAt: Date.now(), error };
    writeInstallState(st);
    return st;
  };
  try {
    writeFileSync(d.log, `# Forma install ${new Date().toISOString()}\n# repo ${cfg.repo}\n# pinned ${cfg.commit}\n`);
    // Fresh source dir every time (only ever our own dir).
    if (resolve(d.src) !== join(resolve(d.root), "src")) return fail("internal path check failed");
    rmSync(d.src, { recursive: true, force: true });
    mkdirSync(d.src, { recursive: true });
    fixOwner(d.src);

    const gitBase = ["git", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "core.hooksPath=/dev/null"];
    for (const [label, args] of [
      ["git init", ["init", "-q"]],
      ["git remote", ["remote", "add", "origin", cfg.repo]],
      ["git fetch pinned", ["fetch", "--depth", "1", "origin", cfg.commit]],
      ["git checkout", ["checkout", "--detach", "-q", "FETCH_HEAD"]],
    ] as Array<[string, string[]]>) {
      const base = args[0] === "init" || args[0] === "remote" ? ["git"] : gitBase;
      const r = await step(label, [...base, ...args], d.src, T_GIT);
      if (r.code !== 0) return fail(`${label} failed${r.timedOut ? " (timeout)" : ""}`);
    }
    const head = await step("verify HEAD", ["git", "rev-parse", "HEAD"], d.src, 30_000);
    const got = head.stdout.trim();
    if (head.code !== 0 || got !== cfg.commit) {
      rmSync(d.src, { recursive: true, force: true });
      return fail(`Checked-out commit ${got || "(none)"} is not the pinned ${cfg.commit} — removed the checkout`);
    }
    logLine(`verified HEAD == pinned ${cfg.commit}`);

    // 1) Native build (the repo's own "Option 2").
    if (whichFn("cargo")) {
      const b = await step("cargo build", ["cargo", "build", "--release", "--locked"], d.src, T_CARGO);
      const bin = join(d.src, "target", "release", "forma");
      if (b.code === 0 && existsSync(bin)) {
        const v = await step("forma --version", [bin, "--version"], d.src, 30_000);
        if (v.code === 0) {
          const st: InstallState = {
            status: "ready",
            method: "cargo",
            commit: cfg.commit,
            bin,
            version: v.stdout.trim(),
            startedAt,
            finishedAt: Date.now(),
          };
          writeInstallState(st);
          chownTree(d.root);
          logLine("INSTALL OK (cargo)");
          return st;
        }
      }
      logLine("cargo build did not produce a working binary — trying the npm fallback");
    } else {
      logLine("cargo not found — trying the npm fallback");
    }

    // 2) npm fallback (the repo's "Option 1"): project-local, pinned version, no lifecycle scripts.
    if (!whichFn("npm")) return fail("cargo build failed or is unavailable, and npm is not installed");
    let srcVersion = "";
    try {
      srcVersion = String((JSON.parse(readFileSync(join(d.src, "package.json"), "utf8")) as { version?: string }).version || "");
    } catch {
      /* handled below */
    }
    if (srcVersion !== cfg.npmVersion) {
      return fail(`npm fallback refused: pinned source is forma-3d ${srcVersion || "(unknown)"}, config pins ${cfg.npmVersion}`);
    }
    logLine(
      "NOTE: the npm package is published separately and is not verified to match the pinned git commit; only its version is checked.",
    );
    mkdirSync(d.npm, { recursive: true });
    fixOwner(d.npm);
    const n = await step(
      "npm install",
      ["npm", "install", "--prefix", d.npm, "--no-audit", "--no-fund", "--ignore-scripts", `${cfg.npmPackage}@${cfg.npmVersion}`],
      d.root,
      T_NPM,
    );
    const nbin = join(d.npm, "node_modules", ".bin", "forma-3d");
    if (n.code !== 0 || !existsSync(nbin)) return fail("npm install failed — see the log");
    const v = await step("forma-3d --version", [nbin, "--version"], d.root, 60_000);
    if (v.code !== 0) return fail("installed forma-3d does not run — see the log");
    const st: InstallState = {
      status: "ready",
      method: "npm",
      commit: cfg.commit,
      bin: nbin,
      version: v.stdout.trim(),
      startedAt,
      finishedAt: Date.now(),
    };
    writeInstallState(st);
    chownTree(d.root);
    logLine("INSTALL OK (npm)");
    return st;
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

/* ----------------------------------------------------------- chat hand-off */

const MODEL_EXTS = new Set([".glb", ".obj", ".stl"]);
const MAX_MODEL_BYTES = 50 * 1024 * 1024;
const PREVIEW_ID_RE = /^[a-f0-9]{16}$/;
const VIEWS = new Set(["iso", "quad", "front", "back", "right", "left", "top"]);

/** Resolve a model path from chat (relative to the project, or absolute inside it). Throws on escape. */
export function resolveModelPath(project: Pick<Project, "path">, raw: string): string {
  const p = String(raw || "").trim();
  if (!p || p.includes("\0") || p.length > 1000) throw new FormaError("path is required");
  if (!MODEL_EXTS.has(extname(p).toLowerCase())) throw new FormaError("only .glb, .obj and .stl files can be previewed");
  const root = realpathSync(resolve(project.path));
  const target = p.startsWith("/") ? resolve(p) : resolve(join(root, p));
  if (!existsSync(target)) throw new FormaError("file not found", 404);
  const real = realpathSync(target);
  const rel = relative(root, real);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("/")) {
    throw new FormaError("path escapes the project folder");
  }
  const st = statSync(real);
  if (!st.isFile()) throw new FormaError("not a file");
  if (st.size > MAX_MODEL_BYTES) throw new FormaError("model is larger than 50 MB");
  if (st.size === 0) throw new FormaError("model file is empty");
  return real;
}

export type PreviewResult = { ok: true; id: string; url: string; bytes: number; summary: string };

/** Copy a project model into a scratch folder and render it with Forma (fixed script, no user text in it). */
export async function renderFormaPreview(
  project: Pick<Project, "path">,
  input: { path: string; view?: string; size?: number },
): Promise<PreviewResult> {
  if (!formaEnabled()) throw new FormaError("Forma is off", 409);
  const inst = readInstallState();
  if (inst.status !== "ready" || !inst.bin) throw new FormaError("Forma is not installed yet", 409);
  const view = input.view ?? "iso";
  if (!VIEWS.has(view)) throw new FormaError("unknown view");
  const size = input.size ?? 768;
  if (!Number.isInteger(size) || size < 128 || size > 2048) throw new FormaError("size must be 128–2048");
  const src = resolveModelPath(project, input.path);
  const ext = extname(src).toLowerCase();
  ensureDirs();
  const id = randomBytes(8).toString("hex");
  const dir = join(dirs().work, id);
  mkdirSync(dir, { recursive: true });
  fixOwner(dir);
  copyFileSync(src, join(dir, `model${ext}`));
  writeFileSync(join(dir, "script.forma"), `m = load("model${ext}")\nm\n`);
  try {
    chmodSync(join(dir, `model${ext}`), 0o644);
    chmodSync(join(dir, "script.forma"), 0o644);
  } catch {
    /* ignore */
  }
  const lines: string[] = [];
  const r = await runner(
    [inst.bin, "render", "--size", String(size), "--view", view, "--out", "preview.png", "script.forma"],
    { cwd: dir, env: cleanBuildEnv(), timeoutMs: 120_000 },
    (l) => lines.push(l),
  );
  const png = join(dir, "preview.png");
  if (r.code !== 0 || !existsSync(png)) {
    rmSync(dir, { recursive: true, force: true });
    const why = (lines.join("\n") || r.stdout).trim().slice(-400);
    throw new FormaError(`Forma could not render this file${r.timedOut ? " (timed out)" : ""}${why ? `: ${why}` : ""}`, 422);
  }
  pruneOldPreviews();
  return { ok: true, id, url: `/api/forma/preview/${id}.png`, bytes: statSync(png).size, summary: r.stdout.trim().slice(0, 400) };
}

export function previewPngPath(id: string): string {
  if (!PREVIEW_ID_RE.test(String(id || ""))) throw new FormaError("bad preview id");
  const p = join(dirs().work, id, "preview.png");
  if (!existsSync(p)) throw new FormaError("preview not found", 404);
  return p;
}

/** Keep only the newest 30 preview folders. */
function pruneOldPreviews(): void {
  try {
    const w = dirs().work;
    const all = readdirSync(w)
      .filter((n) => PREVIEW_ID_RE.test(n))
      .map((n) => ({ n, t: statSync(join(w, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const old of all.slice(30)) rmSync(join(w, old.n), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
