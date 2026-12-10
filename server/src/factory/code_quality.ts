/**
 * Code Quality Factory Bot role.
 * A prompt, the slop list, and a verdict schema. Build, QA, and Release
 * read one gate: an open High finding blocks. The role does not edit code,
 * commit, or merge.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_DIR, ensureRuntimeDirs, loadProjects } from "../config";
import { appendEntry } from "./ledger";
import type { Floor } from "./floors";
import { buildTightSandboxArgv, probeSandbox } from "../recursive/guard";

export const CODE_QUALITY_ROLE = "code_quality";

export const SLOP_RULES = [
  "duplication",
  "dead_code",
  "one_caller_wrapper",
  "speculative_abstraction",
  "narrating_comment",
  "stale_comment",
  "todo_stub",
  "vague_name",
  "giant_function",
  "giant_file",
  "deep_nesting",
  "magic_number",
  "swallowed_error",
  "catch_all",
  "silent_fallback",
  "impossible_case",
  "hallucinated_api",
  "unpinned_dependency",
  "unneeded_dependency",
  "debug_output",
  "weak_test",
  "out_of_scope",
] as const;

export type SlopRule = (typeof SLOP_RULES)[number];

const RULE_SET = new Set<string>(SLOP_RULES);

export const CODE_QUALITY_PROMPT = [
  "You are Code Quality. QA asks whether it works. You ask whether a person can maintain it.",
  "Push for the simplest design. Do not judge features or design taste.",
  "Never edit app code, never commit, and never merge.",
  "Review only the diff. Each finding needs a severity (High, Medium, or Low), a file:line that appears in that diff, the rule it breaks, and the simpler fix.",
  "Rules: " + SLOP_RULES.join(", ") + ".",
  "Tools you may run, and only these: tsc --noEmit; eslint complexity, max-lines, and max-lines-per-function; jscpd.",
  "Reply with one JSON object and nothing else: {\"verdict\":\"CLEAN\"|\"NEEDS WORK\",\"findings\":[{\"severity\":\"High\"|\"Medium\"|\"Low\",\"file\":\"path\",\"line\":1,\"rule\":\"duplication\",\"fix\":\"shorter fix\"}]}",
  "CLEAN means findings is empty. An open High is NEEDS WORK.",
].join("\n");

export const CODING_STANDARD = [
  "Naming: plain words a reader already uses; no abbreviations that hide the thing.",
  "Size: a function stays under 80 lines, a file under 400, nesting under 4.",
  "Errors: surface them. No empty catch, no catch-all that continues, no silent fallback.",
  "Dependencies: add one only when the Floor needs it, and pin the exact version.",
].join(" ");

export function codeQualityInstructions(): string {
  return CODE_QUALITY_PROMPT;
}

/** Spec 1 and Plan. The standard is copied onto every Developer checklist. */
export function specPlanCodeQuality(stage: string): {
  joinsCritic: boolean;
  standard: string;
  checklist: string[];
} {
  if (stage !== "spec1" && stage !== "plan") {
    return { joinsCritic: false, standard: "", checklist: [] };
  }
  return {
    joinsCritic: true,
    standard: CODING_STANDARD,
    checklist: developerChecklist([]),
  };
}

export function developerChecklist(items: string[]): string[] {
  return [`Coding standard: ${CODING_STANDARD}`, ...items];
}

export type Finding = {
  severity: "High" | "Medium" | "Low";
  file: string;
  line: number;
  rule: SlopRule;
  fix: string;
};

export type ParsedReview =
  | { ok: true; verdict: "CLEAN" | "NEEDS WORK"; findings: Finding[] }
  | { ok: false; reason: string };

const SEVERITY = new Set(["High", "Medium", "Low"]);

/** New-file line numbers that a unified diff actually shows. */
export function linesInDiff(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file = "";
  let next = 0;
  for (const raw of String(diff || "").split("\n")) {
    const plus = /^\+\+\+ (?:b\/)?(.+)$/.exec(raw);
    if (plus && plus[1] !== "/dev/null") {
      file = plus[1]!.trim();
      if (!out.has(file)) out.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (!file || raw.startsWith("---") || raw.startsWith("diff ") || raw.startsWith("index ")) continue;
    if (raw.startsWith("+")) {
      out.get(file)!.add(next);
      next += 1;
    } else if (raw.startsWith("-")) {
      continue;
    } else if (raw.startsWith("\\")) {
      continue;
    } else {
      out.get(file)!.add(next);
      next += 1;
    }
  }
  return out;
}

/** Lines the diff actually adds. Context lines are not changes. */
export function changedLinesInDiff(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file = "";
  let next = 0;
  for (const raw of String(diff || "").split("\n")) {
    const plus = /^\+\+\+ (?:b\/)?(.+)$/.exec(raw);
    if (plus && plus[1] !== "/dev/null") {
      file = plus[1]!.trim();
      if (!out.has(file)) out.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (!file || raw.startsWith("---") || raw.startsWith("diff ") || raw.startsWith("index ")) continue;
    if (raw.startsWith("+")) {
      out.get(file)!.add(next);
      next += 1;
    } else if (raw.startsWith("-") || raw.startsWith("\\")) {
      continue;
    } else {
      next += 1;
    }
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Strict JSON. A file:line outside the diff rejects the review. */
export function parseCodeQualityReview(text: string, diff: string): ParsedReview {
  const raw = String(text || "").trim();
  if (!raw) return { ok: false, reason: "code quality output is empty" };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "code quality output is not JSON" };
  }
  const rec = asRecord(body);
  if (!rec) return { ok: false, reason: "code quality output is not an object" };
  const verdict = rec.verdict;
  if (verdict !== "CLEAN" && verdict !== "NEEDS WORK") {
    return { ok: false, reason: "verdict must be CLEAN or NEEDS WORK" };
  }
  if (!Array.isArray(rec.findings)) return { ok: false, reason: "findings must be an array" };
  const shown = linesInDiff(diff);
  const findings: Finding[] = [];
  for (const item of rec.findings) {
    const row = asRecord(item);
    if (!row) return { ok: false, reason: "finding is not an object" };
    const severity = String(row.severity || "");
    const file = String(row.file || "").trim();
    const line = row.line;
    const rule = String(row.rule || "").trim();
    const fix = String(row.fix || "").trim();
    if (!SEVERITY.has(severity)) return { ok: false, reason: "finding severity is not High, Medium, or Low" };
    if (!file || !Number.isInteger(line) || Number(line) < 1) {
      return { ok: false, reason: "finding file:line is missing" };
    }
    if (!RULE_SET.has(rule)) return { ok: false, reason: `finding rule is not on the slop list: ${rule}` };
    if (!fix) return { ok: false, reason: "finding is missing the simpler fix" };
    const lines = shown.get(file);
    if (!lines || !lines.has(Number(line))) {
      return { ok: false, reason: `finding file:line is not in the diff: ${file}:${line}` };
    }
    findings.push({
      severity: severity as Finding["severity"],
      file,
      line: Number(line),
      rule: rule as SlopRule,
      fix,
    });
  }
  const high = findings.some((f) => f.severity === "High");
  if (verdict === "CLEAN" && findings.length > 0) {
    return { ok: false, reason: "CLEAN cannot include findings" };
  }
  if (verdict === "NEEDS WORK" && findings.length === 0) {
    return { ok: false, reason: "NEEDS WORK requires a finding" };
  }
  if (high && verdict !== "NEEDS WORK") {
    return { ok: false, reason: "an open High finding is NEEDS WORK" };
  }
  return { ok: true, verdict, findings };
}

/**
 * The one gate. Build, QA, and Release call this. High blocks.
 * Medium and Low do not. Unparseable output fails closed.
 */
export function openHighBlocks(text: string, diff: string): {
  blocked: boolean;
  reason: string;
  verdict: "CLEAN" | "NEEDS WORK" | null;
} {
  const parsed = parseCodeQualityReview(text, diff);
  if (!parsed.ok) return { blocked: true, reason: parsed.reason, verdict: null };
  if (parsed.findings.some((f) => f.severity === "High")) {
    return { blocked: true, reason: "open High code-quality finding", verdict: "NEEDS WORK" };
  }
  return { blocked: false, reason: "", verdict: parsed.verdict };
}

const GATED_STAGES = new Set(["build", "qa", "release"]);

export function codeQualityModelChoice(settings: { codeQualityModel?: string } | null | undefined): {
  model: string;
  auto: boolean;
  note: string | null;
} {
  const raw = String(settings?.codeQualityModel || "").trim();
  if (!raw || raw.toLowerCase() === "auto") {
    return {
      model: "auto",
      auto: true,
      note: "Code Quality is running on Auto because this Floor set no other model.",
    };
  }
  return { model: raw, auto: false, note: null };
}

/** Ledger note when the Floor left the role on Auto. */
export function noteCodeQualityModel(
  floorId: string,
  settings: { codeQualityModel?: string } | null | undefined,
): { model: string; noted: boolean } {
  const choice = codeQualityModelChoice(settings);
  if (!choice.note) return { model: choice.model, noted: false };
  appendEntry({
    floorId,
    kind: "note",
    actor: { type: "system", id: "factory" },
    evidence: [],
    evidenceNote: choice.note,
    data: { role: CODE_QUALITY_ROLE, model: "auto" },
    source: "system",
  });
  return { model: "auto", noted: true };
}

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const QUALITY_DIR = join(dirname(fileURLToPath(import.meta.url)), "quality");
const TOOL_TIMEOUT_MS = 20_000;

const CONFIG_FILE =
  /^(?:eslint\.config\..+|\.eslintrc.*|tsconfig.*\.json|\.jscpd.*|jscpd\.json|knip\..+|\.knip.*|package\.json|vitest\.config\..+|vite\.config\..+)$/;

export type ToolFinding = { tool: string; file: string; line: number; rule: string };

export type QualityToolRun = {
  name: string;
  code: number | null;
  output: string;
  timedOut: boolean;
  failClosed: string | null;
  /** The environment the sandbox actually received. Only PATH, HOME, and LANG. */
  env: Record<string, string>;
};

export type StoredCodeQuality = {
  head: string;
  text: string;
  diff: string;
  model: string;
  blockedReason: string | null;
  findings: ToolFinding[];
  tools: QualityToolRun[];
};

type ToolHook = {
  timeoutMs?: number;
  binRoot?: string;
  argv?: Partial<Record<"tsc" | "eslint" | "jscpd", string[]>>;
};

const repoForTests = new Map<string, string>();
let toolHook: ToolHook | null = null;

export function _setCodeQualityRepoForTests(floorId: string, repo: string | null): void {
  if (repo) repoForTests.set(floorId, repo);
  else repoForTests.delete(floorId);
}

export function _setCodeQualityToolsForTests(hook: ToolHook | null): void {
  toolHook = hook;
}

function floorRepo(floor: { id: string; workspaceProjectId?: string }): string | null {
  const hooked = repoForTests.get(floor.id);
  if (hooked) return hooked;
  const projectId = String(floor.workspaceProjectId || "").trim();
  if (!projectId) return null;
  try {
    const path = String(loadProjects().get(projectId)?.path || "").trim();
    return path || null;
  } catch {
    return null;
  }
}

function gitCommandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (
      key.startsWith("GIT_CONFIG") ||
      key.startsWith("HOMEBASE_") ||
      key === "GIT_DIR" ||
      key === "GIT_WORK_TREE" ||
      /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)(?:_|$)|API_KEY/i.test(key)
    ) {
      continue;
    }
    env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function gitQuiet(repo: string, args: string[], binary = false): { status: number | null; stdout: string | Buffer; stderr: string } {
  const r = spawnSync(
    "git",
    ["-C", repo, "-c", "core.fsmonitor=", "-c", "commit.gpgsign=false", ...args],
    {
      timeout: TOOL_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      encoding: binary ? undefined : "utf8",
      env: gitCommandEnv(),
    },
  );
  return {
    status: r.status,
    stdout: r.stdout || (binary ? Buffer.alloc(0) : ""),
    stderr: String(r.stderr || ""),
  };
}

function gitHead(repo: string): string | null {
  const r = gitQuiet(repo, ["rev-parse", "HEAD"]);
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  const sha = r.stdout.trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

function gitShow(repo: string, head: string): string | null {
  const r = gitQuiet(repo, ["show", "--format=", "--unified=0", head]);
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  return r.stdout;
}

function reviewFile(floorId: string): string {
  const id = String(floorId || "").trim();
  if (!/^fl_[a-f0-9]+$/.test(id)) throw new Error("invalid floor id");
  return join(RUNTIME_DIR, "factory", "code_quality", `${id}.json`);
}

export function readCodeQualityReview(floorId: string): StoredCodeQuality | null {
  let path: string;
  try {
    path = reviewFile(floorId);
  } catch {
    return null;
  }
  if (!existsSync(path)) return null;
  try {
    const row = JSON.parse(readFileSync(path, "utf8")) as StoredCodeQuality;
    if (!row || typeof row.head !== "string") return null;
    return row;
  } catch {
    return null;
  }
}

function writeStored(floorId: string, row: StoredCodeQuality): void {
  ensureRuntimeDirs();
  const path = reviewFile(floorId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(row), { mode: 0o600 });
}

function stripConfigs(root: string): void {
  const walk = (dir: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        if (CONFIG_FILE.test(name)) {
          try { unlinkSync(path); } catch { /* a later tool failure closes the review */ }
        }
        continue;
      }
      if (st.isDirectory()) {
        walk(path);
        continue;
      }
      if (CONFIG_FILE.test(name)) {
        try { unlinkSync(path); } catch { /* same */ }
      }
    }
  };
  walk(root);
}

function archiveHead(repo: string, head: string, dest: string): string | null {
  mkdirSync(dest, { recursive: true });
  const tar = gitQuiet(repo, ["archive", "--format=tar", head], true);
  if (tar.status !== 0 || !Buffer.isBuffer(tar.stdout) || tar.stdout.length === 0) {
    return "git archive failed";
  }
  const extracted = spawnSync("tar", ["-x", "-C", dest], { input: tar.stdout, timeout: TOOL_TIMEOUT_MS });
  if (extracted.status !== 0) return "could not extract the scanned tree";
  stripConfigs(dest);
  return null;
}

function nodeBinary(): string | null {
  for (const path of ["/exec-daemon/node", "/usr/local/bin/node", "/usr/bin/node"]) {
    if (existsSync(path)) return path;
  }
  const found = spawnSync("which", ["node"], { encoding: "utf8", timeout: 5_000 });
  const line = found.stdout?.trim().split("\n")[0] || "";
  return line && existsSync(line) ? line : null;
}

function toolBin(name: string): string {
  return join(toolHook?.binRoot || SERVER_ROOT, "node_modules", ".bin", name);
}

function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(path);
      else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(name)) out.push(path);
    }
  };
  walk(root);
  return out;
}

function writeTsconfig(home: string, copy: string): string {
  const base = JSON.parse(readFileSync(join(QUALITY_DIR, "tsconfig.json"), "utf8")) as {
    compilerOptions: Record<string, unknown>;
  };
  const file = join(home, "tsconfig.json");
  writeFileSync(
    file,
    JSON.stringify({
      compilerOptions: base.compilerOptions,
      files: sourceFiles(copy),
    }),
  );
  return file;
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
    return {
      code: null,
      output: "",
      timedOut: false,
      failClosed: probe.reason || "sandbox unavailable",
      env,
    };
  }
  const full = buildTightSandboxArgv({
    bwrap: probe.bwrap,
    cwd: opts.cwd,
    scratch: opts.home,
    // env -u drops the PWD bwrap sets from --chdir. The child keeps PATH, HOME, and LANG.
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
  if (!rel || rel.startsWith("..") || rel.startsWith("/") || rel.includes("/../")) return null;
  return rel;
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function rememberFinding(
  found: ToolFinding[],
  changed: Map<string, Set<number>>,
  copyRoot: string,
  tool: string,
  file: string,
  row: number,
  rule: string,
): void {
  const rel = toRepoPath(file, copyRoot);
  if (!rel) return;
  if (!changed.get(rel)?.has(row)) return;
  found.push({ tool, file: rel, line: row, rule });
}

/** Tool hits on added lines only, rewritten to repo-relative paths. */
export function mapToolFindings(tool: string, output: string, copyRoot: string, diff: string): ToolFinding[] {
  const changed = changedLinesInDiff(diff);
  const found: ToolFinding[] = [];
  const text = stripAnsi(output);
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
            if (!message?.ruleId || !message.line || message.severity !== 2) continue;
            rememberFinding(found, changed, copyRoot, tool, String(row.filePath || ""), message.line, message.ruleId);
          }
        }
        return found;
      }
    } catch {
      /* fall through to the line parser */
    }
  }
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const tsc = /^(.*)\((\d+),\d+\):\s*(?:error|warning)\s+(\S+):\s*(.*)$/.exec(line);
    if (!tsc) continue;
    rememberFinding(found, changed, copyRoot, tool, tsc[1]!, Number(tsc[2]), tsc[3]!);
  }
  return found;
}

function fatalToolExit(name: string, code: number | null): string | null {
  if (code === null) return `${name} did not run`;
  if ((name === "eslint" || name === "tsc") && code >= 2) return `${name} failed closed`;
  return null;
}

export function codeQualityToolPlan(copy: string, home: string): { name: "tsc" | "eslint" | "jscpd"; argv: string[] }[] {
  return [
    { name: "tsc", argv: [toolBin("tsc"), "--noEmit", "--pretty", "false", "-p", join(home, "tsconfig.json")] },
    {
      name: "eslint",
      argv: [
        toolBin("eslint"),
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
        toolBin("jscpd"),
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

/**
 * Sandboxed tsc, eslint, and jscpd against a git archive of `head`.
 * Called when a Code Quality claim is recorded. Never scans the working tree.
 */
export function reviewBuildLoop(
  floor: Floor,
  input: { head: string; text: string; diff: string },
): StoredCodeQuality {
  const choice = noteCodeQualityModel(floor.id, floor.settings);
  const head = String(input.head || "").trim();
  const repo = floorRepo(floor);
  const stored: StoredCodeQuality = {
    head,
    text: String(input.text || ""),
    diff: String(input.diff || ""),
    model: choice.model,
    blockedReason: null,
    findings: [],
    tools: [],
  };
  const validHead = /^[0-9a-f]{40}$/.test(head);
  if (!validHead || !repo) {
    stored.blockedReason = "no code quality review for this head";
    if (validHead) writeStored(floor.id, stored);
    return stored;
  }
  const scratchRoot = mkdtempSync(join(tmpdir(), "hb-cq-scan-"));
  try {
    const copy = join(scratchRoot, "copy");
    const home = join(scratchRoot, "home");
    const toolDir = join(scratchRoot, "tools");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(home, "jscpd-out"), { recursive: true });
    const archived = archiveHead(repo, head, copy);
    if (archived) {
      stored.blockedReason = archived;
      writeStored(floor.id, stored);
      return stored;
    }
    const shown = gitShow(repo, head);
    if (shown != null && shown.trim()) stored.diff = shown;
    const node = nodeBinary();
    if (!node) {
      stored.blockedReason = "node is not installed";
      writeStored(floor.id, stored);
      return stored;
    }
    mkdirSync(toolDir, { recursive: true });
    symlinkSync(node, join(toolDir, "node"));
    writeTsconfig(home, copy);
    const extra = [node, toolDir];
    const timeoutMs = toolHook?.timeoutMs ?? TOOL_TIMEOUT_MS;
    for (const tool of codeQualityToolPlan(copy, home)) {
      const argv = toolHook?.argv?.[tool.name] ?? tool.argv;
      const bin = argv[0] || "";
      if (!bin || !existsSync(bin)) {
        const fail = `${tool.name} is not installed`;
        stored.tools.push({
          name: tool.name,
          code: null,
          output: fail,
          timedOut: false,
          failClosed: fail,
          env: { PATH: toolDir, HOME: home, LANG: "C.UTF-8" },
        });
        stored.blockedReason = fail;
        break;
      }
      const ran = runQualityCommand({ cwd: copy, argv, home, toolDir, extraRoBind: extra, timeoutMs });
      const failClosed = ran.failClosed ? `${tool.name} ${ran.failClosed}` : fatalToolExit(tool.name, ran.code);
      stored.tools.push({
        name: tool.name,
        code: ran.code,
        output: ran.output,
        timedOut: ran.timedOut,
        failClosed,
        env: ran.env,
      });
      if (!failClosed) stored.findings.push(...mapToolFindings(tool.name, ran.output, copy, stored.diff));
      if (failClosed) {
        stored.blockedReason = failClosed;
        break;
      }
    }
    writeStored(floor.id, stored);
    return stored;
  } catch (err) {
    stored.blockedReason = err instanceof Error ? err.message : "code quality scan failed";
    try { writeStored(floor.id, stored); } catch { /* the gate stays closed without a review */ }
    return stored;
  } finally {
    try { rmSync(scratchRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** Build, QA, and Release. Missing review, wrong head, tool failure, or an open High all block. */
export function loadCodeQualityGate(floor: Floor): { blocked: boolean; reason: string } {
  if (!GATED_STAGES.has(floor.stage)) return { blocked: false, reason: "" };
  const repo = floorRepo(floor);
  const head = repo ? gitHead(repo) : null;
  if (!head) return { blocked: true, reason: "no code quality review for this head" };
  const stored = readCodeQualityReview(floor.id);
  if (!stored || stored.head !== head) {
    return {
      blocked: true,
      reason: stored ? "code quality review is for a different head" : "no code quality review for this head",
    };
  }
  if (stored.blockedReason) return { blocked: true, reason: stored.blockedReason };
  if (!String(stored.text || "").trim()) return { blocked: true, reason: "no code quality review for this head" };
  const gate = openHighBlocks(stored.text, stored.diff);
  return { blocked: gate.blocked, reason: gate.reason };
}
