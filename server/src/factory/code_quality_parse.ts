/**
 * Code Quality Factory Bot role.
 * A prompt, the slop list, and a verdict schema. Build, QA, and Release
 * read one gate: an open High finding blocks. The role does not edit code,
 * commit, or merge.
 */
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

/** Map a tool rule onto the slop list so openHighBlocks can judge it. */
export function toolSlopRule(rule: string): SlopRule {
  if (rule === "max-lines") return "giant_file";
  if (rule === "complexity" || rule === "max-lines-per-function") return "giant_function";
  if (rule.startsWith("TS")) return "impossible_case";
  return "out_of_scope";
}

/** High tool findings, as the same JSON the model gate parses. */
export function toolHighText(findings: Array<{ severity: string; file: string; line: number; rule: string }>): string | null {
  const highs = findings.filter((row) => row.severity === "High");
  if (!highs.length) return null;
  return JSON.stringify({
    verdict: "NEEDS WORK",
    findings: highs.map((row) => ({
      severity: "High",
      file: row.file,
      line: row.line,
      rule: toolSlopRule(row.rule),
      fix: "Fix the tool finding",
    })),
  });
}
