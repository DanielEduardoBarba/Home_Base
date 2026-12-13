/**
 * A real filesystem read error that is not ENOENT — including an error with
 * no `code` — logs and returns UNKNOWN. Missing file is `err.code === "ENOENT"`
 * only. readFileSync is not stubbed.
 */
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import * as consoleLog from "../../src/console_log";
import {
  DEFAULT_USAGE_PAUSE_PERCENT,
  USAGE_PAUSE_FILE_UNREADABLE_NOTE,
  loadUsagePause,
  usagePauseSettingsPath,
} from "../../src/factory/usage_pause";

function restorePausePath(): void {
  const path = usagePauseSettingsPath();
  try {
    chmodSync(dirname(path), 0o700);
  } catch {
    /* parent missing */
  }
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    /* missing */
  }
}

afterEach(() => {
  restorePausePath();
});

test("non-ENOENT read error with no code logs and returns UNKNOWN", () => {
  const warns: string[] = [];
  const spy = spyOn(consoleLog, "logWarn").mockImplementation((msg: string) => {
    warns.push(String(msg));
  });
  try {
    const path = usagePauseSettingsPath();
    restorePausePath();

    // Pause path points at a directory. readFileSync raises a real EISDIR.
    mkdirSync(path, { recursive: true });
    const asDir = loadUsagePause();
    expect(asDir.status).toBe("UNKNOWN");
    expect(asDir).not.toEqual({
      status: "ok",
      percent: DEFAULT_USAGE_PAUSE_PERCENT,
    });
    expect(
      warns.some((w) => w.includes(USAGE_PAUSE_FILE_UNREADABLE_NOTE)),
    ).toBe(true);
    expect(warns.some((w) => /usage pause file corrupt/i.test(w))).toBe(true);

    // Parent is a real directory with mode 000, so open is EACCES (not ENOENT).
    // existsSync reports the path missing; an error with no code takes this
    // same branch (`code === "ENOENT"` is the only missing-file case).
    warns.length = 0;
    rmSync(path, { recursive: true, force: true });
    mkdirSync(dirname(path), { recursive: true });
    chmodSync(dirname(path), 0o000);
    const blocked = loadUsagePause();
    expect(blocked.status).toBe("UNKNOWN");
    expect(blocked).not.toEqual({
      status: "ok",
      percent: DEFAULT_USAGE_PAUSE_PERCENT,
    });
    expect(
      String((blocked as { reason?: string }).reason || ""),
    ).toContain(USAGE_PAUSE_FILE_UNREADABLE_NOTE);
    expect(
      warns.some((w) => w.includes(USAGE_PAUSE_FILE_UNREADABLE_NOTE)),
    ).toBe(true);
    expect(warns.some((w) => /usage pause file corrupt/i.test(w))).toBe(true);
  } finally {
    spy.mockRestore();
    restorePausePath();
  }
});
