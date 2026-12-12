/**
 * Floor code-quality gate. One plain function. It does not start a Cursor run.
 *
 * The diff is `startingSha` plus untracked files that are not ignored. Those
 * files are intent-added only on a copy of the git index (`GIT_INDEX_FILE`).
 * The real index is never updated. A temp patch (mode 0600) is what gitleaks
 * reads, and it is removed when the check returns.
 */
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { RUNTIME_DIR } from "../config";
import { runOperatorCmd } from "../operator_git_env";
import { redactSecrets } from "../redact";

export const CODE_QUALITY_REASONS = [
  "pass",
  "empty",
  "secret",
  "slop",
  "gitleaks_missing",
  "gitleaks_report",
  "diff_failed",
] as const;

export type CodeQualityReason = (typeof CODE_QUALITY_REASONS)[number];

export function isCodeQualityReason(value: string): value is CodeQualityReason {
  return (CODE_QUALITY_REASONS as readonly string[]).includes(value);
}

export type CodeQualityFinding = {
  id: string;
  path: string;
  line: number;
  rule: string;
  text: string;
};

export type CodeQualityReport = {
  ok: boolean;
  reason: CodeQualityReason;
  secrets: CodeQualityFinding[];
  slop: CodeQualityFinding[];
  at: number;
};

const MAX_FINDINGS = 20;
const DUP_LINE_MIN = 6;

function findingId(path: string, line: number, rule: string): string {
  return createHash("sha256").update(`${rule}\n${path}\n${line}`).digest("hex").slice(0, 16);
}

function shortText(text: string): string {
  const scrubbed = redactSecrets(text).replace(/\s+/g, " ").trim();
  return (scrubbed || "finding").slice(0, 160);
}

function porcelain(cwd: string): string {
  const r = runOperatorCmd("git", ["status", "--porcelain"], { cwd, timeoutMs: 8_000 });
  return String(r.stdout || "");
}

function gitIndexPath(cwd: string): string | null {
  const r = runOperatorCmd("git", ["rev-parse", "--git-path", "index"], {
    cwd,
    timeoutMs: 8_000,
  });
  if (r.code !== 0) return null;
  const rel = String(r.stdout || "").trim();
  if (!rel) return null;
  return isAbsolute(rel) ? rel : join(cwd, rel);
}

/**
 * Diff `startingSha` through a throwaway index. Untracked, non-ignored paths
 * are `git add -N`'d only on that copy. Returns the patch and whether
 * `git status --porcelain` matched before and after.
 */
export function diffAgainstStartingSha(
  cwd: string,
  startingSha: string,
): { diff: string; porcelainSame: boolean; error?: string } {
  if (!/^[0-9a-f]{7,40}$/i.test(startingSha)) {
    return { diff: "", porcelainSame: true, error: "missing startingSha" };
  }
  const before = porcelain(cwd);
  const dir = join(RUNTIME_DIR, "code-quality");
  mkdirSync(dir, { recursive: true });
  const indexCopy = join(dir, `index-${randomBytes(6).toString("hex")}`);
  let diff = "";
  let error = "";
  try {
    const realIndex = gitIndexPath(cwd);
    if (realIndex && existsSync(realIndex)) copyFileSync(realIndex, indexCopy);
    else writeFileSync(indexCopy, "", { mode: 0o600 });
    const extraEnv = { GIT_INDEX_FILE: indexCopy };
    const listed = runOperatorCmd(
      "git",
      ["ls-files", "--others", "--exclude-standard", "-z"],
      { cwd, timeoutMs: 8_000, extraEnv },
    );
    const paths = String(listed.stdout || "")
      .split("\0")
      .map((p) => p.trim())
      .filter(Boolean);
    if (paths.length) {
      const added = runOperatorCmd("git", ["add", "-N", "--", ...paths], {
        cwd,
        timeoutMs: 20_000,
        extraEnv,
      });
      if (added.code !== 0) {
        error = String(added.stderr || added.stdout || "git add failed").trim() || "git add failed";
      }
    }
    if (!error) {
      const out = runOperatorCmd("git", ["diff", "--no-ext-diff", "--binary", startingSha], {
        cwd,
        timeoutMs: 20_000,
        extraEnv,
      });
      if (out.code !== 0) {
        error = String(out.stderr || out.stdout || "git diff failed").trim() || "git diff failed";
      } else {
        diff = String(out.stdout || "");
      }
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    rmSync(indexCopy, { force: true });
  }
  const after = porcelain(cwd);
  return { diff, porcelainSame: before === after, ...(error ? { error } : {}) };
}

type AddedLine = { path: string; line: number; text: string };

function addedLines(diff: string): AddedLine[] {
  const out: AddedLine[] = [];
  let path = "";
  let newLine = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = / b\/(.+)$/.exec(raw);
      path = m?.[1] || "";
      newLine = 0;
      continue;
    }
    if (raw.startsWith("@@")) {
      const m = /\+(\d+)/.exec(raw);
      newLine = m ? Number(m[1]) - 1 : 0;
      continue;
    }
    if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("\\")) continue;
    if (raw.startsWith("+")) {
      newLine += 1;
      out.push({ path, line: newLine, text: raw.slice(1) });
      continue;
    }
    if (raw.startsWith("-")) continue;
    newLine += 1;
  }
  return out;
}

function pushSlop(
  slop: CodeQualityFinding[],
  path: string,
  line: number,
  rule: string,
  text: string,
): void {
  if (slop.length >= MAX_FINDINGS) return;
  slop.push({
    id: findingId(path, line, rule),
    path: shortText(path),
    line,
    rule,
    text: shortText(text),
  });
}

/** Braces, punctuation, and short lines repeat in real diffs and are not copies. */
function trivialAddedLine(text: string): boolean {
  const t = text.trim();
  if (t.length < 8) return true;
  return !/[A-Za-z]{2,}/.test(t);
}

function duplicateBlocks(lines: AddedLine[], slop: CodeQualityFinding[]): void {
  const rows = lines.filter((row) => !trivialAddedLine(row.text));
  const texts = rows.map((row) => row.text.trim());
  const seen = new Set<string>();
  for (let i = 0; i + DUP_LINE_MIN <= texts.length; i++) {
    const block = texts.slice(i, i + DUP_LINE_MIN).join("\n");
    if (seen.has(block)) continue;
    for (let j = i + DUP_LINE_MIN; j + DUP_LINE_MIN <= texts.length; j++) {
      if (texts.slice(j, j + DUP_LINE_MIN).join("\n") !== block) continue;
      seen.add(block);
      const at = rows[j];
      if (at) pushSlop(slop, at.path, at.line, "duplicate-block", block.split("\n")[0] || "block");
      break;
    }
  }
}

function slopFromDiff(diff: string): CodeQualityFinding[] {
  const slop: CodeQualityFinding[] = [];
  const lines = addedLines(diff);
  for (const row of lines) {
    const t = row.text;
    if (/console\.log\s*\(/.test(t) || /\bprint\s*\(/.test(t) || /\bdebugger\b/.test(t)) {
      pushSlop(slop, row.path, row.line, "debug-print", t);
    }
    if (
      /^\s*expect\(\s*true\s*\)\s*\.\s*to(?:Be|Equal)\(\s*true\s*\)\s*;?\s*$/.test(t) ||
      /^\s*assert(?:\.(?:ok|equal))?\(\s*true\s*(?:,\s*true\s*)?\)\s*;?\s*$/.test(t) ||
      /^\s*assert\s+True\s*$/.test(t)
    ) {
      pushSlop(slop, row.path, row.line, "assert-true", t);
    }
  }

  const counts = new Map<string, { n: number; path: string; line: number }>();
  for (const row of lines) {
    const key = row.text.trim();
    if (!key || trivialAddedLine(key)) continue;
    const prev = counts.get(key);
    if (prev) prev.n += 1;
    else counts.set(key, { n: 1, path: row.path, line: row.line });
  }
  for (const [text, info] of counts) {
    if (info.n >= DUP_LINE_MIN) pushSlop(slop, info.path, info.line, "duplicate-lines", text);
  }
  duplicateBlocks(lines, slop);

  const byPath = new Map<string, string[]>();
  for (const row of lines) {
    const list = byPath.get(row.path) || [];
    list.push(row.text);
    byPath.set(row.path, list);
  }
  for (const [path, bodyLines] of byPath) {
    const source = bodyLines.join("\n");
    const re = /catch\s*(?:\(\s*([A-Za-z_$][\w$]*)\s*\))?\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source))) {
      const binding = m[1] || "";
      let depth = 1;
      let i = m.index + m[0].length;
      while (i < source.length && depth > 0) {
        const ch = source[i];
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
        i += 1;
      }
      const body = source.slice(m.index + m[0].length, Math.max(m.index + m[0].length, i - 1));
      const stripped = body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").trim();
      const usesError = binding ? new RegExp(`\\b${binding}\\b`).test(stripped) : false;
      const rethrows = /\bthrow\b/.test(stripped);
      if (!stripped || (!usesError && !rethrows)) {
        const line = source.slice(0, m.index).split("\n").length;
        pushSlop(slop, path, line, "swallowed-error", m[0]);
      }
    }
  }
  return slop;
}

function findGitleaks(): string | null {
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "gitleaks");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function runGitleaks(
  diff: string,
): Promise<{ state: "ok" | "missing" | "report"; secrets: CodeQualityFinding[] }> {
  const bin = findGitleaks();
  if (!bin) return { state: "missing", secrets: [] };
  const dir = join(RUNTIME_DIR, "code-quality");
  mkdirSync(dir, { recursive: true });
  const patch = join(dir, `patch-${randomBytes(6).toString("hex")}`);
  const report = join(dir, `report-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(patch, diff, { mode: 0o600 });
    const proc = Bun.spawn({
      cmd: [
        bin,
        "detect",
        "--no-git",
        "--source",
        patch,
        "--redact",
        "--no-banner",
        "--report-format",
        "json",
        "--report-path",
        report,
        "--exit-code",
        "1",
      ],
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    const code = await proc.exited;
    if (code !== 0 && code !== 1) return { state: "report", secrets: [] };
    if (!existsSync(report)) return { state: "ok", secrets: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(report, "utf8") || "[]");
    } catch {
      return { state: "report", secrets: [] };
    }
    if (!Array.isArray(parsed)) return { state: "report", secrets: [] };
    const secrets: CodeQualityFinding[] = [];
    for (const row of parsed) {
      if (!row || typeof row !== "object") continue;
      const rec = row as { File?: unknown; StartLine?: unknown; RuleID?: unknown };
      const path = String(rec.File || "diff").slice(0, 200);
      const line = Number(rec.StartLine) || 1;
      const rule = String(rec.RuleID || "secret").slice(0, 80);
      if (secrets.length >= MAX_FINDINGS) break;
      secrets.push({
        id: findingId(path, line, `secret:${rule}`),
        path: shortText(path),
        line,
        rule,
        text: rule,
      });
    }
    return { state: "ok", secrets };
  } catch {
    return { state: "missing", secrets: [] };
  } finally {
    rmSync(patch, { force: true });
    rmSync(report, { force: true });
  }
}

export function formatCodeQualityNote(report: CodeQualityReport): string {
  const lines = [`Code quality: ${report.reason}`];
  for (const f of [...report.secrets, ...report.slop].slice(0, MAX_FINDINGS)) {
    lines.push(`${f.path}:${f.line} ${f.rule}`);
  }
  return lines.join("\n");
}

/** Read the job diff and classify it. Starts zero Cursor runs. */
export async function checkFactoryCodeQuality(opts: {
  cwd: string;
  startingSha: string;
}): Promise<CodeQualityReport> {
  const at = Date.now();
  const scanned = diffAgainstStartingSha(opts.cwd, opts.startingSha);
  if (scanned.error) {
    return {
      ok: false,
      reason: "diff_failed",
      secrets: [],
      slop: [
        {
          id: findingId(opts.cwd, 0, "diff"),
          path: ".",
          line: 0,
          rule: "diff",
          text: shortText(scanned.error),
        },
      ],
      at,
    };
  }
  if (!scanned.porcelainSame) {
    return {
      ok: false,
      reason: "slop",
      secrets: [],
      slop: [
        {
          id: findingId(opts.cwd, 0, "porcelain"),
          path: ".",
          line: 0,
          rule: "porcelain",
          text: "git status changed during the check",
        },
      ],
      at,
    };
  }
  const diff = scanned.diff;
  const leaks = await runGitleaks(diff);
  const slop = slopFromDiff(diff);
  if (leaks.secrets.length) {
    return { ok: false, reason: "secret", secrets: leaks.secrets, slop, at };
  }
  if (leaks.state === "missing") {
    return { ok: false, reason: "gitleaks_missing", secrets: [], slop, at };
  }
  if (leaks.state === "report") {
    return { ok: false, reason: "gitleaks_report", secrets: [], slop, at };
  }
  if (slop.length) {
    return { ok: false, reason: "slop", secrets: [], slop, at };
  }
  if (!diff.trim()) {
    return { ok: true, reason: "empty", secrets: [], slop: [], at };
  }
  return { ok: true, reason: "pass", secrets: [], slop: [], at };
}
