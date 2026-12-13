/**
 * Floor usage API must not include byRun. Empty {} fails: the rollup keys stay.
 * Calls the real GET /api/factory/floors/:id handler.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { upsertProjectFromInput } from "../../src/config";
import { _resetBotsStoreForTests } from "../../src/bots";
import { _resetCursorJobsForTests } from "../../src/cursor_jobs";
import { createFactoryFloor, MCP_ACTOR } from "../../src/factory/lifecycle";
import { _resetFloorsForTests } from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { usagePauseSettingsPath } from "../../src/factory/usage_pause";

const PASSWORD = "Usage-api-no-byrun-1!";
const dirs: string[] = [];

const USAGE_KEYS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "complete",
  "bySource",
  "bySourceDisplay",
  "byDay",
  "jobs",
  "overCap",
] as const;

function resetPauseFile(): void {
  const path = usagePauseSettingsPath();
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    /* missing */
  }
}

afterEach(() => {
  resetPauseFile();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usage API response has no byRun key and keeps the rollup keys", async () => {
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _resetCursorJobsForTests();

  const repo = mkdtempSync(join(tmpdir(), "hb-norun-"));
  dirs.push(repo);
  upsertProjectFromInput({ path: repo, id: "norun", name: "No Run" });
  const floor = createFactoryFloor({
    projectId: "norun",
    title: "No byRun",
    brief: "rollup keys only",
    actor: MCP_ACTOR,
  });

  // Corrupt pause file: the real gate returns UNKNOWN without a live usage fetch.
  const pausePath = usagePauseSettingsPath();
  mkdirSync(dirname(pausePath), { recursive: true });
  writeFileSync(pausePath, "{not-json\n", { mode: 0o600 });

  const session = await auth.issueJwt({ kind: "session", subject: "dan" });
  const res = await app.request(`http://127.0.0.1/api/factory/floors/${floor.id}`, {
    headers: { authorization: `Bearer ${session.token}` },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { jobUsage?: Record<string, unknown> };
  const jobUsage = body.jobUsage;
  expect(jobUsage).toBeTruthy();
  expect(jobUsage).not.toEqual({});
  expect(jobUsage).not.toHaveProperty("byRun");
  for (const key of USAGE_KEYS) {
    expect(jobUsage).toHaveProperty(key);
  }
  const bySource = jobUsage?.bySource as Record<string, unknown>;
  expect(bySource).toEqual(
    expect.objectContaining({
      cursor: expect.any(Number),
      grok: expect.any(Number),
      other: expect.any(Number),
      unknown: expect.any(Number),
    }),
  );
  expect(Array.isArray(jobUsage?.jobs)).toBe(true);
  expect(Array.isArray(jobUsage?.byDay)).toBe(true);
});
