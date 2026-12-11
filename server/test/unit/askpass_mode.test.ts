/**
 * The askpass writer and the security check share one mode.
 * A seat grant of 0750 is not tampering. A world bit, the wrong group,
 * or a group write bit is.
 */
import { chmodSync, chownSync, statSync } from "node:fs";
import { afterEach, describe, expect, test } from "bun:test";
import { listNotifications } from "../../src/notifications";
import { runSecurityCheck } from "../../src/security";
import { ASKPASS_MODE, ensureAskpass } from "../../src/sudo";

const seat = process.env.USER || "ubuntu";
const savedSeat = process.env.HOMEBASE_SEAT_USER;

function askpassAlerts(): { title: string }[] {
  return listNotifications({ limit: 50 }).items.filter((item) => item.title.startsWith("Askpass"));
}

afterEach(() => {
  if (savedSeat === undefined) delete process.env.HOMEBASE_SEAT_USER;
  else process.env.HOMEBASE_SEAT_USER = savedSeat;
});

describe("askpass mode", () => {
  test("the real write plus the seat grant does not alert", () => {
    process.env.HOMEBASE_SEAT_USER = seat;
    const path = ensureAskpass();
    const st = statSync(path);
    expect(st.mode & 0o777).toBe(ASKPASS_MODE);
    expect(st.uid).toBe(process.getuid?.() ?? -1);
    runSecurityCheck();
    runSecurityCheck();
    expect(askpassAlerts()).toEqual([]);
  });

  test("a world bit, the wrong group, and a group write each alert", () => {
    process.env.HOMEBASE_SEAT_USER = seat;
    const path = ensureAskpass();
    runSecurityCheck();
    expect(askpassAlerts()).toEqual([]);

    chmodSync(path, 0o755);
    runSecurityCheck();
    expect(askpassAlerts().some((item) => item.title === "Askpass permissions unsafe")).toBe(true);

    process.env.HOMEBASE_SEAT_USER = seat;
    ensureAskpass();
    runSecurityCheck();
    const beforeGroup = askpassAlerts().length;
    chownSync(path, process.getuid?.() ?? 0, 4);
    runSecurityCheck();
    expect(askpassAlerts().length).toBeGreaterThan(beforeGroup);

    ensureAskpass();
    runSecurityCheck();
    const beforeWrite = askpassAlerts().length;
    chmodSync(path, 0o770);
    runSecurityCheck();
    expect(askpassAlerts().length).toBeGreaterThan(beforeWrite);
    expect(askpassAlerts().at(-1)?.title).toBe("Askpass permissions unsafe");
  });
});
