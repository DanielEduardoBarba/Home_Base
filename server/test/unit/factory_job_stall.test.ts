import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtime = mkdtempSync(join(tmpdir(), "hb-job-stall-rt-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, '{"projects":[]}\n');

import { describe, expect, test } from "bun:test";

// Imported after the env above: src/config resolves paths on first import.
const { cursorRunStallMs, jobStallMs, botRunIdleTooLong } = await import("../../src/cursor");

describe("factory job stall", () => {
  test("a job on a normal project has a stall limit", () => {
    expect(jobStallMs("e7b8e41a6782")).toBe(20 * 60_000);
    expect(cursorRunStallMs("monofone", "e7b8e41a6782")).toBe(20 * 60_000);
  });

  test("a normal project chat with no job keeps no stall limit", () => {
    expect(jobStallMs(undefined)).toBe(0);
    expect(jobStallMs("")).toBe(0);
    expect(cursorRunStallMs("monofone")).toBe(0);
  });

  test("a bot chat still uses the bot stall limit", () => {
    expect(cursorRunStallMs("hb-bot-devcon1-developer")).toBe(20 * 60_000);
    expect(cursorRunStallMs("hb-bot-devcon1-developer", "job1")).toBe(20 * 60_000);
  });

  test("the run loop arms the stall timer from that limit", async () => {
    const src = await Bun.file(new URL("../../src/cursor.ts", import.meta.url)).text();
    expect(src).toContain("cursorRunStallMs(projectId, opts.jobId)");
    expect(src).not.toContain("const stallMs = botStallMs(projectId);");
    expect(src).toContain('isBotProjectId(projectId) ? "bot inactivity timer" : "job inactivity timer"');
  });

  test("a silent job is stopped after the limit, and not before", () => {
    const stallMs = cursorRunStallMs("monofone", "e7b8e41a6782");
    const base = {
      lastActivityAt: 0,
      stallMs,
      toolsInFlight: 0,
      toolStallMs: 60 * 60_000,
    };
    expect(botRunIdleTooLong({ ...base, now: 19 * 60_000 })).toBe(false);
    expect(botRunIdleTooLong({ ...base, now: 21 * 60_000 })).toBe(true);
  });

  test("a job tool that never finishes is stopped at the tool cap", () => {
    const stallMs = cursorRunStallMs("monofone", "e7b8e41a6782");
    const base = {
      lastActivityAt: 0,
      stallMs,
      toolsInFlight: 1,
      toolStallMs: 60 * 60_000,
    };
    expect(botRunIdleTooLong({ ...base, now: 30 * 60_000 })).toBe(false);
    expect(botRunIdleTooLong({ ...base, now: 61 * 60_000 })).toBe(true);
  });
});
