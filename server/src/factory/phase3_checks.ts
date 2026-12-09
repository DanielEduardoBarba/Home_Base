/**
 * Per-Floor "What Dan checks: UI" list.
 * The operator adds a correction. Later screenshot runs enforce it.
 */
import { HttpError } from "../auth";
import { isVerifiedHumanActor } from "./actor";
import { getFloor } from "./floors";
import { appendVersion, readVersions, type VersionRow } from "./phase3_log";
import type { JudgeState, JudgeTheme, JudgeViewport } from "./phase3_playground";
import { assertPhase3Flag } from "./phase3_settings";
import { scrubText } from "./scrub";

export type DanCheckScope = {
  viewport?: JudgeViewport;
  theme?: JudgeTheme;
  state?: JudgeState;
};

export type DanUiCheck = {
  id: string;
  text: string;
  expectText: string[];
  forbidText: string[];
  appliesTo: DanCheckScope;
};

export type DanCheckResult = {
  id: string;
  ok: boolean;
  reason?: string;
};

const BUCKET = "dan_checks";

export function parseDanCorrection(text: string): Pick<DanUiCheck, "expectText" | "forbidText" | "appliesTo"> {
  const raw = String(text || "");
  const forbidText: string[] = [];
  const expectText: string[] = [];
  const taken = new Set<string>();
  for (const match of raw.matchAll(/\bnot\s+"([^"]+)"/gi)) {
    const phrase = match[1]?.trim();
    if (phrase) {
      forbidText.push(phrase);
      taken.add(phrase);
    }
  }
  for (const match of raw.matchAll(/"([^"]+)"/g)) {
    const phrase = match[1]?.trim();
    if (phrase && !taken.has(phrase)) expectText.push(phrase);
  }
  const appliesTo: DanCheckScope = {};
  if (/\bsmall\b/i.test(raw)) appliesTo.viewport = "small";
  if (/\blarge\b/i.test(raw)) appliesTo.viewport = "large";
  if (/\blight\b/i.test(raw)) appliesTo.theme = "light";
  if (/\bdark\b/i.test(raw)) appliesTo.theme = "dark";
  if (/\blong[- ]text\b/i.test(raw)) appliesTo.state = "long-text";
  else if (/\berror\b/i.test(raw)) appliesTo.state = "error";
  else if (/\bempty\b/i.test(raw)) appliesTo.state = "empty";
  return { expectText, forbidText, appliesTo };
}

export function listDanChecks(floorId: string): DanUiCheck[] {
  return readVersions<DanUiCheck>(BUCKET, floorId).map((row) => row.record);
}

export function addDanUiCheck(floorId: string, text: string, actor: unknown): VersionRow<DanUiCheck> {
  if (actor && typeof actor === "object" && (actor as { type?: string }).type === "bot") {
    throw new HttpError(403, "bot actors cannot add a UI check");
  }
  if (!isVerifiedHumanActor(actor)) throw new HttpError(403, "verified human session required");
  const floor = getFloor(floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  assertPhase3Flag(floor.id, "screenshotJudge");
  const cleaned = scrubText(String(text || "")).trim();
  if (!cleaned) throw new HttpError(400, "correction text is required");
  if (cleaned.length > 500) throw new HttpError(400, "correction text is too long");
  const parsed = parseDanCorrection(cleaned);
  const row = appendVersion<DanUiCheck>(BUCKET, floor.id, {
    id: `ui_${listDanChecks(floor.id).length + 1}`,
    text: cleaned,
    expectText: parsed.expectText,
    forbidText: parsed.forbidText,
    appliesTo: parsed.appliesTo,
  });
  return row;
}

export type VisibleShot = {
  viewport: JudgeViewport;
  theme: JudgeTheme;
  state: JudgeState;
  text: string;
};

function scopeMatches(scope: DanCheckScope, shot: VisibleShot): boolean {
  if (scope.viewport && scope.viewport !== shot.viewport) return false;
  if (scope.theme && scope.theme !== shot.theme) return false;
  if (scope.state && scope.state !== shot.state) return false;
  return true;
}

export function enforceDanChecks(checks: DanUiCheck[], shots: VisibleShot[]): {
  ok: boolean;
  results: DanCheckResult[];
} {
  const results: DanCheckResult[] = [];
  for (const check of checks) {
    if (check.expectText.length === 0 && check.forbidText.length === 0) {
      results.push({ id: check.id, ok: false, reason: "correction is not checkable" });
      continue;
    }
    const matched = shots.filter((shot) => scopeMatches(check.appliesTo, shot));
    if (matched.length === 0) {
      results.push({ id: check.id, ok: false, reason: "no screenshot matched this check" });
      continue;
    }
    let reason = "";
    for (const shot of matched) {
      for (const phrase of check.expectText) {
        if (!shot.text.includes(phrase)) {
          reason = `missing "${phrase}" on ${shot.viewport} ${shot.theme} ${shot.state}`;
          break;
        }
      }
      if (reason) break;
      for (const phrase of check.forbidText) {
        if (shot.text.includes(phrase)) {
          reason = `found "${phrase}" on ${shot.viewport} ${shot.theme} ${shot.state}`;
          break;
        }
      }
      if (reason) break;
    }
    results.push(reason ? { id: check.id, ok: false, reason } : { id: check.id, ok: true });
  }
  return { ok: results.every((item) => item.ok), results };
}
