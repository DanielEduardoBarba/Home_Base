import { describe, expect, test } from "bun:test";
import {
  BOT_LEVEL_DEFAULT,
  BOT_LEVEL_MAX,
  COLLAB_LEVEL_META,
  DEPTH_LEVEL_META,
  collabPolicy,
  collabRoomLines,
  collabSoloLines,
  depthPolicy,
  depthProtocolLines,
  normalizeBotLevel,
  pickDepthModelParams,
} from "../../src/bot_levels";

describe("bot levels", () => {
  test("missing or junk levels default to 3; values clamp to 1..5", () => {
    expect(BOT_LEVEL_DEFAULT).toBe(3);
    expect(normalizeBotLevel(undefined)).toBe(BOT_LEVEL_DEFAULT);
    expect(normalizeBotLevel("nope")).toBe(BOT_LEVEL_DEFAULT);
    expect(normalizeBotLevel(0)).toBe(1);
    expect(normalizeBotLevel(99)).toBe(5);
    expect(normalizeBotLevel("3")).toBe(3);
    expect(normalizeBotLevel(2.6)).toBe(3);
    expect(COLLAB_LEVEL_META).toHaveLength(BOT_LEVEL_MAX);
    expect(DEPTH_LEVEL_META).toHaveLength(BOT_LEVEL_MAX);
  });

  test("collaboration grows monotonically with the level", () => {
    const levels = [1, 2, 3, 4, 5].map((l) => collabPolicy(l));
    for (let i = 1; i < levels.length; i++) {
      expect(levels[i]!.maxTurns).toBeGreaterThan(levels[i - 1]!.maxTurns);
      expect(levels[i]!.maxPairHops).toBeGreaterThanOrEqual(levels[i - 1]!.maxPairHops);
      expect(levels[i]!.maxCycles).toBeGreaterThanOrEqual(levels[i - 1]!.maxCycles);
    }
    const solo = levels[0]!;
    expect(solo.botToBot).toBe(false);
    expect(solo.peerReview).toBe(false);
    expect(solo.wrapUp).toBe(false);
    expect(solo.selfFollowUps).toBe(false);
    expect(solo.maxDmHops).toBe(0);

    expect(levels[1]!.botToBot).toBe(true);
    expect(levels[1]!.peerReview).toBe(false);
    expect(levels[2]!.peerReview).toBe(true);
    expect(levels[2]!.unpromptedPeers).toBe(false);
    expect(levels[3]!.unpromptedPeers).toBe(true);
    expect(levels[3]!.wrapUp).toBe(true);

    const def = collabPolicy(undefined);
    expect(def.level).toBe(BOT_LEVEL_DEFAULT);
    expect(def.name).toBe("Team");
    expect(collabPolicy(BOT_LEVEL_MAX).name).toBe("Full crew");
    expect(collabPolicy(BOT_LEVEL_MAX).maxCycles).toBe(3);
  });

  test("only the top reasoning depth runs a separate double-check pass", () => {
    expect([1, 2, 3, 4, 5].map((l) => depthPolicy(l).verifyPass)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(depthPolicy(1).effort).toBe("low");
    expect(depthPolicy(5).effort).toBe("max");
    expect(depthPolicy(undefined).level).toBe(BOT_LEVEL_DEFAULT);
  });

  test("prompt protocols get stricter as the dials go up", () => {
    expect(depthProtocolLines(1).join(" ")).toContain("briefly");
    const deep = depthProtocolLines(5).join(" ");
    expect(deep).not.toContain("briefly");
    expect(deep).toContain("double-check pass");
    expect(depthProtocolLines(5).length).toBeGreaterThan(depthProtocolLines(3).length);
    expect(depthProtocolLines(3).length).toBeGreaterThan(depthProtocolLines(2).length);

    // Every depth keeps simple things simple: the rigor is scoped to real work,
    // and that scoping comes before any of it.
    for (const level of [2, 3, 4, 5]) {
      const lines = depthProtocolLines(level);
      expect(lines[0]).toContain("Match your effort to the ask");
      expect(lines[1]).toContain("Lead with the answer");
      expect(lines[2]).toContain("standard for real work");
      const rigorAt = lines.findIndex((l) => l.includes("restate the goal"));
      expect(rigorAt).toBeGreaterThan(2);
    }
    expect(depthProtocolLines(1)).toHaveLength(1);

    expect(collabSoloLines(1).join(" ")).toContain("Do not message other bots");
    expect(collabSoloLines(5).join(" ")).toContain("homebase_team_message");
    expect(collabSoloLines(5).join(" ")).not.toContain("Do not message other bots");
    expect(collabSoloLines(2).join(" ")).not.toContain("homebase_bot_followup");
    expect(collabSoloLines(4).join(" ")).toContain("homebase_bot_followup");

    expect(collabRoomLines(1).join(" ")).toContain("does not wake");
    expect(collabRoomLines(2).join(" ")).toContain("@mention");
    expect(collabRoomLines(2).join(" ")).not.toContain("independent review");
    expect(collabRoomLines(3).join(" ")).toContain("independent review");
  });

  test("model effort follows the depth and never exceeds what the model offers", () => {
    const effort = [
      {
        id: "effort",
        values: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "max" }],
      },
    ];
    expect(pickDepthModelParams(effort, 5)).toEqual([{ id: "effort", value: "max" }]);
    // xhigh is not offered — fall back to the strongest value below it.
    expect(pickDepthModelParams(effort, 4)).toEqual([{ id: "effort", value: "high" }]);
    expect(pickDepthModelParams(effort, 3)).toEqual([{ id: "effort", value: "high" }]);
    expect(pickDepthModelParams(effort, 2)).toEqual([{ id: "effort", value: "medium" }]);
    expect(pickDepthModelParams(effort, 1)).toEqual([{ id: "effort", value: "low" }]);

    // A model that only goes up to "high" tops out there at max depth.
    const capped = [{ id: "thinking", values: [{ value: "low" }, { value: "high" }] }];
    expect(pickDepthModelParams(capped, 5)).toEqual([{ id: "thinking", value: "high" }]);

    // Unrelated parameters and unknown values are left alone (model default).
    expect(pickDepthModelParams([{ id: "context", values: [{ value: "500k" }] }], 5)).toBeUndefined();
    expect(pickDepthModelParams([{ id: "effort", values: [{ value: "turbo" }] }], 5)).toBeUndefined();
    expect(pickDepthModelParams(undefined, 5)).toBeUndefined();
    expect(pickDepthModelParams([], 5)).toBeUndefined();
  });
});
