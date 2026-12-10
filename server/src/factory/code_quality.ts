/**
 * Code Quality role. Parser, sandbox, and gate live in their own modules.
 * This file keeps the existing import path.
 */
export {
  CODE_QUALITY_ROLE,
  CODING_STANDARD,
  CODE_QUALITY_PROMPT,
  SLOP_RULES,
  changedLinesInDiff,
  codeQualityInstructions,
  codeQualityModelChoice,
  developerChecklist,
  linesInDiff,
  noteCodeQualityModel,
  openHighBlocks,
  parseCodeQualityReview,
  specPlanCodeQuality,
  toolHighText,
  toolSlopRule,
} from "./code_quality_parse";
export type { Finding, ParsedReview, SlopRule } from "./code_quality_parse";

export {
  branchCommit,
  codeQualityToolPlan,
  commitObject,
  mapToolFindings,
  runQualityCommand,
  scanCommit,
} from "./code_quality_sandbox";
export type { QualityCommand, QualityDeps, QualityToolRun, ToolFinding } from "./code_quality_sandbox";

export {
  assertCommitPromotable,
  assertRepoCommitPromotable,
  loadCodeQualityGate,
  readCodeQualityReview,
  resolvePromotedCommit,
  reviewBuildLoop,
} from "./code_quality_gate";
export type { StoredCodeQuality } from "./code_quality_gate";
