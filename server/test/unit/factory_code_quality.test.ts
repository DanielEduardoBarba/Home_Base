/**
 * Code Quality: parser, the one High gate, Spec 1/Plan, and the Auto ledger note.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createFloor } from "../../src/factory/floors";
import { readEntries } from "../../src/factory/ledger";
import { auditClaim } from "../../src/factory/auditor";
import { registerItems } from "../../src/factory/progress";
import { applySettingsPatch, defaultsFor } from "../../src/factory/settings";
import {
  codeQualityInstructions,
  codeQualityModelChoice,
  codeQualityToolPlan,
  developerChecklist,
  noteCodeQualityModel,
  openHighBlocks,
  parseCodeQualityReview,
  specPlanCodeQuality,
} from "../../src/factory/code_quality";

const DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -10,3 +10,4 @@",
  " keep",
  "+added",
  " keep2",
].join("\n");

function review(severity: "High" | "Medium" | "Low", file = "src/app.ts", line = 11): string {
  return JSON.stringify({
    verdict: "NEEDS WORK",
    findings: [{ severity, file, line, rule: "duplication", fix: "Call the shared helper" }],
  });
}

const human = { type: "human" as const, id: "dan" };

describe("code quality parser and gate", () => {
  test("an open High blocks the stage and a fixed High unblocks it", () => {
    const blocked = openHighBlocks(review("High"), DIFF);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain("High");
    const fixed = openHighBlocks(review("Low"), DIFF);
    expect(fixed.blocked).toBe(false);
    const clean = openHighBlocks(JSON.stringify({ verdict: "CLEAN", findings: [] }), DIFF);
    expect(clean.blocked).toBe(false);
  });

  test("Medium and Low do not block", () => {
    expect(openHighBlocks(review("Medium"), DIFF).blocked).toBe(false);
    expect(openHighBlocks(review("Low"), DIFF).blocked).toBe(false);
  });

  test("unparseable output fails closed", () => {
    expect(openHighBlocks("not json", DIFF).blocked).toBe(true);
    expect(openHighBlocks("{\"verdict\":\"MAYBE\",\"findings\":[]}", DIFF).blocked).toBe(true);
    expect(openHighBlocks("", DIFF).blocked).toBe(true);
  });

  test("a finding with a bogus file:line is rejected", () => {
    const parsed = parseCodeQualityReview(review("High", "src/missing.ts", 4), DIFF);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain("not in the diff");
    const offLine = parseCodeQualityReview(review("Low", "src/app.ts", 99), DIFF);
    expect(offLine.ok).toBe(false);
  });

  test("the coding standard joins Spec 1 and Plan and every Developer checklist", () => {
    const spec = specPlanCodeQuality("spec1");
    const plan = specPlanCodeQuality("plan");
    expect(spec.joinsCritic).toBe(true);
    expect(plan.joinsCritic).toBe(true);
    expect(spec.standard).toMatch(/Dependencies/);
    expect(spec.checklist[0]).toContain("Coding standard:");
    const checklist = developerChecklist(["ship the button"]);
    expect(checklist[0]).toContain(spec.standard);
    expect(checklist).toContain("ship the button");
    expect(specPlanCodeQuality("build").joinsCritic).toBe(false);
    const floor = createFloor({
      name: "Checklist quality",
      idea: "the standard is on the list",
      createdBy: human,
      isDevcon1: false,
    });
    for (const stage of ["spec1", "plan", "build"] as const) {
      registerItems({
        floorId: floor.id,
        stage,
        actor: human,
        items: [{ label: "ship the button", weight: 1 }],
      });
      const entry = readEntries(floor.id)
        .filter((row) => row.kind === "items_registered" && row.stage === stage)
        .at(-1);
      const lines = entry?.data?.checklist as string[];
      const source = specPlanCodeQuality(stage === "plan" ? "plan" : "spec1");
      expect(lines[0]).toContain(source.standard);
      expect(lines).toContain("ship the button");
    }
  });

  test("the role prompt refuses edits", () => {
    expect(codeQualityInstructions()).toMatch(/Never edit app code/);
  });

  test("a Floor with no Code Quality model runs on Auto and the ledger notes it", () => {
    expect(defaultsFor(false).codeQualityModel).toBe("auto");
    const choice = codeQualityModelChoice({});
    expect(choice.model).toBe("auto");
    expect(choice.note).toMatch(/Auto/);
    const named = codeQualityModelChoice({ codeQualityModel: "composer-2" });
    expect(named.auto).toBe(false);
    expect(named.note).toBeNull();
    const floor = createFloor({
      name: "Auto quality",
      idea: "default model",
      createdBy: human,
      isDevcon1: false,
    });
    const noted = noteCodeQualityModel(floor.id, floor.settings);
    expect(noted.model).toBe("auto");
    expect(noted.noted).toBe(true);
    const rows = readEntries(floor.id);
    const note = rows.find((row) => String(row.evidenceNote || "").includes("running on Auto"));
    expect(note?.source).toBe("system");
    expect(note?.actor.type).toBe("system");
    expect(noteCodeQualityModel(floor.id, { codeQualityModel: "composer-2" }).noted).toBe(false);
  });

  test("the Auditor rejects a Code Quality claim whose file:line is not in the diff", async () => {
    const floor = createFloor({
      name: "Auditor quality",
      idea: "cite the diff",
      createdBy: human,
      isDevcon1: false,
    });
    applySettingsPatch(floor.id, { auditorEnabled: true }, { actor: human });
    const sha = "a".repeat(40);
    const bad = await auditClaim({
      floorId: floor.id,
      step: "code_quality",
      ask: "review the diff",
      claim: review("High", "src/nope.ts", 1),
      commitSha: sha,
      evidence: [{ type: "commit", ref: sha }],
      dev: { diff: DIFF, buildOk: true, outOfScope: [] },
    });
    expect(bad.record?.verdict).toBe("unverified");
    const good = await auditClaim({
      floorId: floor.id,
      step: "code_quality",
      ask: "review the diff",
      claim: review("Low"),
      commitSha: sha,
      evidence: [{ type: "commit", ref: sha }],
      dev: { diff: DIFF, buildOk: true, outOfScope: [] },
    });
    expect(good.record?.verdict).toBe("match");
  });

  test("the role calls tsc, eslint, and jscpd with fixed configs", () => {
    const plan = codeQualityToolPlan("/tmp/hb-cq-copy", "/tmp/hb-cq-home");
    expect(plan.map((tool) => tool.name)).toEqual(["tsc", "eslint", "jscpd"]);
    const eslint = plan.find((tool) => tool.name === "eslint");
    expect(eslint?.argv).toContain("--config");
    expect(eslint?.argv).toContain("--no-config-lookup");
    expect(eslint?.argv.join(" ")).toContain("eslint.config.mjs");
    const tsc = plan.find((tool) => tool.name === "tsc");
    expect(tsc?.argv).toContain("--noEmit");
    expect(tsc?.argv).toContain("-p");
    expect(tsc?.argv.join(" ")).toContain("tsconfig.json");
    const jscpd = plan.find((tool) => tool.name === "jscpd");
    expect(jscpd?.argv).toContain("--config");
    expect(jscpd?.argv.join(" ")).toContain("jscpd.json");
    for (const tool of plan) {
      expect(tool.argv[0]).toContain("node_modules/.bin/");
      expect(existsSync(tool.argv[0]!)).toBe(true);
    }
  });
});
