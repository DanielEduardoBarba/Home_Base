/**
 * The askpass writer and the security check share one mode.
 * A seat grant of 0750 is not tampering. A world bit, the wrong group,
 * or a group write bit is.
 */
import { chmodSync, chownSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { listNotifications } from "../../src/notifications";
import { runSecurityCheck } from "../../src/security";
import { ASKPASS_MODE, askpassMatchesIntent, ensureAskpass } from "../../src/sudo";

const seat = process.env.USER || "ubuntu";
const savedSeat = process.env.HOMEBASE_SEAT_USER;
const savedRuntime = process.env.HOMEBASE_RUNTIME;
let runtime = "";

function otherGroup(): number | null {
  const primary = process.getgid?.() ?? 0;
  const groups = typeof process.getgroups === "function" ? process.getgroups() : [];
  return groups.find((gid) => gid !== primary) ?? null;
}

function askpassAlerts(): { title: string }[] {
  return listNotifications({ limit: 50 }).items.filter((item) => item.title.startsWith("Askpass"));
}

beforeEach(() => {
  runtime = mkdtempSync(join(tmpdir(), "hb-askpass-"));
  process.env.HOMEBASE_RUNTIME = runtime;
  process.env.HOMEBASE_SEAT_USER = seat;
});

afterEach(() => {
  if (savedSeat === undefined) delete process.env.HOMEBASE_SEAT_USER;
  else process.env.HOMEBASE_SEAT_USER = savedSeat;
  if (savedRuntime === undefined) delete process.env.HOMEBASE_RUNTIME;
  else process.env.HOMEBASE_RUNTIME = savedRuntime;
  rmSync(runtime, { recursive: true, force: true });
});

describe("askpass mode", () => {
  test("the real write plus the seat grant does not alert", () => {
    const path = ensureAskpass();
    const st = statSync(path);
    expect(st.mode & 0o777).toBe(ASKPASS_MODE);
    expect(st.uid).toBe(process.getuid?.() ?? -1);
    runSecurityCheck();
    runSecurityCheck();
    expect(askpassAlerts()).toEqual([]);
  });

  test("a world bit, the wrong group, and a group write each alert", () => {
    const path = ensureAskpass();
    runSecurityCheck();
    expect(askpassAlerts()).toEqual([]);

    chmodSync(path, 0o755);
    runSecurityCheck();
    expect(askpassAlerts().some((item) => item.title === "Askpass permissions unsafe")).toBe(true);

    ensureAskpass();
    runSecurityCheck();
    const beforeGroup = askpassAlerts().length;
    const other = otherGroup();
    if (other != null) {
      chownSync(path, process.getuid?.() ?? 0, other);
      runSecurityCheck();
      expect(askpassAlerts().length).toBeGreaterThan(beforeGroup);
    } else {
      expect(
        askpassMatchesIntent({
          mode: ASKPASS_MODE,
          uid: process.getuid?.() ?? 0,
          gid: (process.getgid?.() ?? 0) + 1,
        }),
      ).toBe(false);
    }

    ensureAskpass();
    runSecurityCheck();
    const beforeWrite = askpassAlerts().length;
    chmodSync(path, 0o770);
    runSecurityCheck();
    expect(askpassAlerts().length).toBeGreaterThan(beforeWrite);
    expect(askpassAlerts().at(-1)?.title).toBe("Askpass permissions unsafe");
  });
});
