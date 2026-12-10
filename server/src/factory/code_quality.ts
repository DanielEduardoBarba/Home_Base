/**
 * Code Quality Factory Bot role.
 * A prompt, the slop list, and a verdict schema. Build, QA, and Release
 * read one gate: an open High finding blocks. The role does not edit code,
 * commit, or merge.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendEntry } from "./ledger";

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
  "Tools you may run, and only these: tsc --noEmit; eslint complexity, max-lines, and max-lines-per-function; knip; jscpd.",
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
  const line = `Coding standard: ${CODING_STANDARD}`;
  const rest = items.filter((item) => item !== line);
  return [line, ...rest];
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
export function openHighBlocks(text: string, diff: string): { blocked: boolean; reason: string } {
  const parsed = parseCodeQualityReview(text, diff);
  if (!parsed.ok) return { blocked: true, reason: parsed.reason };
  if (parsed.findings.some((f) => f.severity === "High")) {
    return { blocked: true, reason: "open High code-quality finding" };
  }
  return { blocked: false, reason: "" };
}

const GATED_STAGES = new Set(["build", "qa", "release"]);

/** Stage gate entry. Build and QA do not each keep a copy of the High check. */
export function stageReadsCodeQuality(
  stage: string,
  text: string,
  diff: string,
): { blocked: boolean; reason: string } {
  if (!GATED_STAGES.has(stage)) return { blocked: false, reason: "" };
  return openHighBlocks(text, diff);
}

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
    source: "human",
  });
  return { model: "auto", noted: true };
}

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function toolBin(name: string): string {
  return join(SERVER_ROOT, "node_modules", ".bin", name);
}

/** Exact commands the role runs. Versions are the pinned devDependencies. */
export function codeQualityToolPlan(cwd: string): { name: string; cmd: string; args: string[] }[] {
  const root = resolve(cwd);
  return [
    { name: "tsc", cmd: toolBin("tsc"), args: ["--noEmit", "--pretty", "false"] },
    {
      name: "eslint",
      cmd: toolBin("eslint"),
      args: [
        "--no-eslintrc",
        "--parser",
        "@typescript-eslint/parser",
        "--rule",
        "complexity: [error, 15]",
        "--rule",
        "max-lines: [error, 400]",
        "--rule",
        "max-lines-per-function: [error, 80]",
        "--ext",
        ".ts,.js",
        root,
      ],
    },
    { name: "knip", cmd: toolBin("knip"), args: ["--no-progress", "--workspace", root] },
    { name: "jscpd", cmd: toolBin("jscpd"), args: [root, "--min-lines", "5", "--reporters", "console"] },
  ];
}

export function runCodeQualityTools(cwd: string): { name: string; code: number | null; output: string }[] {
  return codeQualityToolPlan(cwd).map((tool) => {
    if (!existsSync(tool.cmd)) {
      return { name: tool.name, code: null, output: "tool is not installed" };
    }
    const ran = spawnSync(tool.cmd, tool.args, {
      cwd: resolve(cwd),
      encoding: "utf8",
      timeout: 60_000,
    });
    return {
      name: tool.name,
      code: ran.status,
      output: `${ran.stdout || ""}\n${ran.stderr || ""}`.slice(0, 4000),
    };
  });
}
