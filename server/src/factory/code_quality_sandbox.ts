/**
 * Sandboxed tsc, eslint, and jscpd against one explicit commit.
 * git show and git archive go through the operator git env, never a worker HEAD.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOperatorCmd } from "../operator_git_env";
import { buildTightSandboxArgv, probeSandbox } from "../recursive/guard";
import { changedLinesInDiff } from "./code_quality_parse";

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const QUALITY_DIR = join(dirname(fileURLToPath(import.meta.url)), "quality");
const TOOL_TIMEOUT_MS = 20_000;
const CONFIG_FILE =
  /^(?:eslint\.config\..+|\.eslintrc.*|tsconfig.*\.json|\.jscpd.*|jscpd\.json|knip\..+|\.knip.*|package\.json|vitest\.config\..+|vite\.config\..+)$/;

export type ToolFinding = {
  tool: string;
  file: string;
  line: number;
  rule: string;
  severity: "High" | "Low";
};

export type QualityToolRun = {
  name: string;
  code: number | null;
  output: string;
  timedOut: boolean;
  failClosed: string | null;
  env: Record<string, string>;
};

/** Injected only by tests. Production callers omit this. */
export type QualityDeps = {
  timeoutMs?: number;
  binRoot?: string;
  argv?: Partial<Record<"tsc" | "eslint" | "jscpd", string[]>>;
  unlink?: (path: string) => void;
};

export type ScanResult = {
  diff: string;
  tools: QualityToolRun[];
  findings: ToolFinding[];
  blockedReason: string | null;
};

type GitOut = { status: number | null; stdout: string | Buffer; stderr: string };

function operatorGit(repo: string, args: string[], binary: boolean): GitOut {
  const built = buildOperatorCmd("git", args, { cwd: repo });
  if ("error" in built) return { status: null, stdout: binary ? Buffer.alloc(0) : "", stderr: built.error };
  const ran = spawnSync(built.file, built.args, {
    cwd: repo,
    env: built.env,
    timeout: TOOL_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    encoding: binary ? undefined : "utf8",
  });
  return { status: ran.status, stdout: ran.stdout || (binary ? Buffer.alloc(0) : ""), stderr: String(ran.stderr || "") };
}

export function commitObject(repo: string, sha: string): boolean {
  const ran = operatorGit(repo, ["cat-file", "-t", sha], false);
  return ran.status === 0 && String(ran.stdout).trim() === "commit";
}

/** Explicit refs/heads name. Never rev-parse HEAD. */
export function branchCommit(repo: string, branch: string): string | null {
  const ran = operatorGit(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], false);
  if (ran.status !== 0 || typeof ran.stdout !== "string") return null;
  const sha = ran.stdout.trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

export function branchNameOk(repo: string, branch: string): boolean {
  if (!branch || /^(?:head|@)$/i.test(branch) || branch.includes("..") || branch.startsWith("-")) return false;
  const ran = operatorGit(repo, ["check-ref-format", "--branch", branch], false);
  return ran.status === 0;
}

function listNames(dir: string): string[] | null {
  try {
    return readdirSync(dir);
  } catch {
    return null;
  }
}

function remainingConfigs(root: string): string[] | null {
  const left: string[] = [];
  const walk = (dir: string): boolean => {
    const names = listNames(dir);
    if (!names) return false;
    for (const name of names) {
      const path = join(dir, name);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        return false;
      }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (!walk(path)) return false;
      } else if (CONFIG_FILE.test(name)) {
        left.push(path);
      }
    }
    return true;
  };
  return walk(root) ? left : null;
}

function stripConfigs(root: string, unlinkFile: (path: string) => void): string | null {
  const walk = (dir: string): string | null => {
    const names = listNames(dir);
    if (!names) return "could not read the scanned tree";
    for (const name of names) {
      const path = join(dir, name);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        return "could not read the scanned tree";
      }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        const nested = walk(path);
        if (nested) return nested;
        continue;
      }
      if (!CONFIG_FILE.test(name)) continue;
      try {
        unlinkFile(path);
      } catch {
        /* the check below fails closed if the file is still there */
      }
    }
    return null;
  };
  const walked = walk(root);
  const left = remainingConfigs(root);
  if (walked) return walked;
  if (!left) return "could not read the scanned tree";
  if (left.length) return "config file remained";
  return null;
}

function extractArchive(repo: string, sha: string, dest: string): string | null {
  mkdirSync(dest, { recursive: true });
  const tar = operatorGit(repo, ["-c", "core.attributesFile=/dev/null", "archive", "--format=tar", sha], true);
  if (tar.status !== 0 || !Buffer.isBuffer(tar.stdout) || tar.stdout.length === 0) return "git archive failed";
  const extracted = spawnSync("tar", ["-x", "-C", dest], { input: tar.stdout, timeout: TOOL_TIMEOUT_MS });
  if (extracted.status !== 0) return "could not extract the scanned tree";
  return null;
}

type PackageProject = { dir: string; options: Record<string, unknown> };

const RESOLUTION_KEYS = [
  "jsx",
  "jsxImportSource",
  "lib",
  "types",
  "paths",
  "baseUrl",
  "module",
  "moduleResolution",
  "target",
  "allowImportingTsExtensions",
  "moduleDetection",
  "esModuleInterop",
  "resolveJsonModule",
  "strict",
  "noUnusedLocals",
  "noUnusedParameters",
  "verbatimModuleSyntax",
] as const;

function packageDirs(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    const names = listNames(dir);
    if (!names) return;
    if (names.includes("package.json")) out.push(dir);
    for (const name of names) {
      if (name === "node_modules" || name === ".git") continue;
      const path = join(dir, name);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory() && !st.isSymbolicLink()) walk(path);
    }
  };
  walk(root);
  return out;
}

function readProjects(copy: string): PackageProject[] {
  return packageDirs(copy).map((dir) => {
    let options: Record<string, unknown> = {};
    const tsconfig = join(dir, "tsconfig.json");
    if (existsSync(tsconfig)) {
      try {
        const parsed = JSON.parse(readFileSync(tsconfig, "utf8")) as { compilerOptions?: Record<string, unknown> };
        const raw = parsed.compilerOptions || {};
        for (const key of RESOLUTION_KEYS) {
          if (raw[key] !== undefined) options[key] = raw[key];
        }
      } catch {
        options = {};
      }
    }
    return { dir: relative(copy, dir), options };
  });
}

function moduleBinds(nodeModules: string): string[] {
  const binds = new Set<string>([nodeModules]);
  const names = listNames(nodeModules) || [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const path = join(nodeModules, name);
    try {
      if (!lstatSync(path).isSymbolicLink()) continue;
      const real = realpathSync(path);
      binds.add(lstatSync(real).isDirectory() ? real : dirname(real));
    } catch {
      /* a broken link stays a real TS2307 */
    }
  }
  return [...binds];
}

function attachCheckoutModules(repo: string, copy: string, projects: PackageProject[]): string[] {
  const binds: string[] = [];
  for (const project of projects) {
    const realNm = join(repo, project.dir, "node_modules");
    const dest = join(copy, project.dir, "node_modules");
    if (existsSync(dest) || !existsSync(realNm)) continue;
    try {
      if (!lstatSync(realNm).isDirectory()) continue;
    } catch {
      continue;
    }
    symlinkSync(realNm, dest);
    binds.push(...moduleBinds(realNm));
  }
  return binds;
}

function projectSources(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    const names = listNames(current);
    if (!names) return;
    for (const name of names) {
      if (name === "node_modules" || name === ".git" || name === "dist" || name === ".next") continue;
      const path = join(current, name);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(path);
      else if (/\.(?:ts|tsx)$/.test(name) && !name.endsWith(".test.ts")) out.push(path);
    }
  };
  walk(dir);
  return out;
}

function showCommit(repo: string, sha: string): string | null {
  const ran = operatorGit(
    repo,
    ["show", "--no-ext-diff", "--no-textconv", "--format=", "--unified=0", sha],
    false,
  );
  if (ran.status !== 0 || typeof ran.stdout !== "string") return null;
  return ran.stdout;
}

function nodeBinary(): string | null {
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const path = join(dir, "node");
    if (existsSync(path)) return path;
  }
  for (const path of ["/usr/local/bin/node", "/usr/bin/node"]) {
    if (existsSync(path)) return path;
  }
  return null;
}

function toolBin(name: string, binRoot?: string): string {
  return join(binRoot || SERVER_ROOT, "node_modules", ".bin", name);
}

function writeTsconfig(home: string, copy: string, project: PackageProject, index: number): string | null {
  const base = JSON.parse(readFileSync(join(QUALITY_DIR, "tsconfig.json"), "utf8")) as {
    compilerOptions: Record<string, unknown>;
  };
  const dir = join(copy, project.dir);
  const files = projectSources(dir);
  if (!files.length) return null;
  const options: Record<string, unknown> = { ...base.compilerOptions, ...project.options, baseUrl: dir, noEmit: true };
  if (files.some((file) => file.endsWith(".tsx")) && options.jsx == null) options.jsx = "react-jsx";
  const file = join(home, `tsconfig-${index}.json`);
  writeFileSync(file, JSON.stringify({ compilerOptions: options, files }));
  return file;
}

export function codeQualityToolPlan(
  copy: string,
  home: string,
  binRoot?: string,
): { name: "tsc" | "eslint" | "jscpd"; argv: string[] }[] {
  const tsc = join(home, "tsconfig.json");
  return [
    { name: "tsc", argv: [toolBin("tsc", binRoot), "--noEmit", "--pretty", "false", "-p", tsc] },
    {
      name: "eslint",
      argv: [
        toolBin("eslint", binRoot),
        "--config",
        join(QUALITY_DIR, "eslint.config.mjs"),
        "--no-config-lookup",
        "--format",
        "json",
        "--no-error-on-unmatched-pattern",
        copy,
      ],
    },
    {
      name: "jscpd",
      argv: [
        toolBin("jscpd", binRoot),
        "--config",
        join(QUALITY_DIR, "jscpd.json"),
        "--reporters",
        "console",
        "--output",
        join(home, "jscpd-out"),
        copy,
      ],
    },
  ];
}

export type QualityCommand = {
  code: number | null;
  output: string;
  timedOut: boolean;
  failClosed: string | null;
  env: Record<string, string>;
};

/** One command in the quality sandbox. The only environment is PATH, HOME, and LANG. */
export function runQualityCommand(opts: {
  cwd: string;
  argv: string[];
  home: string;
  toolDir: string;
  extraRoBind: string[];
  timeoutMs?: number;
}): QualityCommand {
  const env = { PATH: opts.toolDir, HOME: opts.home, LANG: "C.UTF-8" };
  const probe = probeSandbox();
  if (!probe.ok || !probe.bwrap) {
    return { code: null, output: "", timedOut: false, failClosed: probe.reason || "sandbox unavailable", env };
  }
  const full = buildTightSandboxArgv({
    bwrap: probe.bwrap,
    cwd: opts.cwd,
    scratch: opts.home,
    argv: ["/usr/bin/env", "-u", "PWD", ...opts.argv],
    env,
    clearEnv: true,
    network: false,
    readOnlyRepo: true,
    extraRoBind: [...opts.extraRoBind, SERVER_ROOT],
    unsetEnv: ["PWD"],
  });
  const ran = spawnSync(full[0]!, full.slice(1), {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? TOOL_TIMEOUT_MS,
    killSignal: "SIGKILL",
    env,
    maxBuffer: 8 * 1024 * 1024,
  });
  const output = `${ran.stdout || ""}\n${ran.stderr || ""}`.slice(0, 8000);
  const timedOut = (ran.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if (timedOut) return { code: null, output, timedOut: true, failClosed: "timed out", env };
  if (ran.status === null) {
    return { code: null, output, timedOut: false, failClosed: ran.error?.message || "did not run", env };
  }
  return { code: ran.status, output, timedOut: false, failClosed: null, env };
}

function toRepoPath(file: string, copyRoot: string): string | null {
  const trimmed = file.trim().replace(/^\.\//, "");
  if (!trimmed || trimmed.includes("\0")) return null;
  const abs = trimmed.startsWith("/") ? resolve(trimmed) : resolve(copyRoot, trimmed);
  const root = resolve(copyRoot);
  if (abs !== root && !abs.startsWith(`${root}/`)) return null;
  const rel = relative(root, abs).replaceAll("\\", "/");
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) return null;
  return rel;
}

function remember(
  found: ToolFinding[],
  changed: Map<string, Set<number>>,
  copyRoot: string,
  tool: string,
  file: string,
  row: number,
  rule: string,
  severity: "High" | "Low",
): void {
  const rel = toRepoPath(file, copyRoot);
  if (!rel || !changed.get(rel)?.has(row)) return;
  found.push({ tool, file: rel, line: row, rule, severity });
}

/** Tool hits on added lines only, rewritten to repo-relative paths. */
export function mapToolFindings(tool: string, output: string, copyRoot: string, diff: string): ToolFinding[] {
  const changed = changedLinesInDiff(diff);
  const found: ToolFinding[] = [];
  const text = output.replace(/\u001b\[[0-9;]*m/g, "");
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (tool === "eslint" && start >= 0 && end > start) {
    try {
      const rows = JSON.parse(text.slice(start, end + 1)) as Array<{
        filePath?: string;
        messages?: Array<{ line?: number; ruleId?: string | null; severity?: number }>;
      }>;
      if (Array.isArray(rows)) {
        for (const row of rows) {
          for (const message of row.messages || []) {
            if (!message?.ruleId || !message.line) continue;
            const severity = message.severity === 2 ? "High" : "Low";
            remember(found, changed, copyRoot, tool, String(row.filePath || ""), message.line, message.ruleId, severity);
          }
        }
        return found;
      }
    } catch {
      /* fall through */
    }
  }
  for (const raw of text.split("\n")) {
    const tsc = /^(.*)\((\d+),\d+\):\s*error\s+(TS\d+):/.exec(raw.trim());
    if (!tsc) continue;
    remember(found, changed, copyRoot, tool, tsc[1]!, Number(tsc[2]), tsc[3]!, "High");
  }
  return found;
}

function fatalToolExit(name: string, code: number | null, output: string): string | null {
  if (code === null) return `${name} did not run`;
  if (name === "eslint" && code >= 2) return `${name} failed closed`;
  if (name === "tsc" && code !== 0 && !/error TS\d+/.test(output)) return `${name} failed closed`;
  return null;
}

/** Scan one commit. The sha is the caller's, not the working tree HEAD. */
export function scanCommit(repo: string, sha: string, deps: QualityDeps = {}): ScanResult {
  const out: ScanResult = { diff: "", tools: [], findings: [], blockedReason: null };
  const scratchRoot = mkdtempSync(join(tmpdir(), "hb-cq-scan-"));
  try {
    const copy = join(scratchRoot, "copy");
    const home = join(scratchRoot, "home");
    const toolDir = join(scratchRoot, "tools");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(home, "jscpd-out"), { recursive: true });
    const extracted = extractArchive(repo, sha, copy);
    if (extracted) {
      out.blockedReason = extracted;
      return out;
    }
    const projects = readProjects(copy);
    const stripped = stripConfigs(copy, deps.unlink || unlinkSync);
    if (stripped) {
      out.blockedReason = stripped;
      return out;
    }
    const modulePaths = attachCheckoutModules(repo, copy, projects.length ? projects : [{ dir: "", options: {} }]);
    const shown = showCommit(repo, sha);
    if (shown != null && shown.trim()) out.diff = shown;
    const node = nodeBinary();
    if (!node) {
      out.blockedReason = "node is not installed";
      return out;
    }
    mkdirSync(toolDir, { recursive: true });
    symlinkSync(node, join(toolDir, "node"));
    const layouts = projects.length ? projects : [{ dir: "", options: {} }];
    const tscProjects = layouts
      .map((project, index) => writeTsconfig(home, copy, project, index))
      .filter((file): file is string => Boolean(file));
    const tscBin = toolBin("tsc", deps.binRoot);
    const tscTools = tscProjects.map((project) => ({
      name: "tsc" as const,
      argv: [tscBin, "--noEmit", "--pretty", "false", "-p", project],
    }));
    const others = codeQualityToolPlan(copy, home, deps.binRoot).filter((tool) => tool.name !== "tsc");
    const timeoutMs = deps.timeoutMs ?? TOOL_TIMEOUT_MS;
    for (const tool of [...tscTools, ...others]) {
      const argv = deps.argv?.[tool.name] ?? tool.argv;
      const bin = argv[0] || "";
      if (!bin || !existsSync(bin)) {
        const fail = `${tool.name} is not installed`;
        out.tools.push({
          name: tool.name,
          code: null,
          output: fail,
          timedOut: false,
          failClosed: fail,
          env: { PATH: toolDir, HOME: home, LANG: "C.UTF-8" },
        });
        out.blockedReason = fail;
        break;
      }
      const ran = runQualityCommand({
        cwd: copy,
        argv,
        home,
        toolDir,
        extraRoBind: [node, toolDir, ...modulePaths],
        timeoutMs,
      });
      const failClosed = ran.failClosed ? `${tool.name} ${ran.failClosed}` : fatalToolExit(tool.name, ran.code, ran.output);
      out.tools.push({
        name: tool.name,
        code: ran.code,
        output: ran.output,
        timedOut: ran.timedOut,
        failClosed,
        env: ran.env,
      });
      if (!failClosed) out.findings.push(...mapToolFindings(tool.name, ran.output, copy, out.diff));
      if (failClosed) {
        out.blockedReason = failClosed;
        break;
      }
    }
    return out;
  } finally {
    try { rmSync(scratchRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
