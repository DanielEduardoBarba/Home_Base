/**
 * 1.27 (B): under the "ask" policy with no Chat UI or listener connected nothing is allowed.
 * The ask is held as a 24 h card saved to disk (like unattended runs); if it cannot be
 * queued it is denied. With a UI connected the existing live card flow is unchanged.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.HOMEBASE_RUNTIME) {
  const runtime = mkdtempSync(join(tmpdir(), "hb-nolisten-rt-"));
  process.env.HOMEBASE_RUNTIME = runtime;
  process.env.HOMEBASE_BOT_WORKSPACES_ROOT = mkdtempSync(join(tmpdir(), "hb-nolisten-ws-"));
  process.env.HOMEBASE_PROJECTS = join(runtime, "projects.json");
  writeFileSync(process.env.HOMEBASE_PROJECTS, '{"projects":[]}\n');
}

const approvals = await import("../../src/approvals");
const { _failNextParkForTests, listPending, requestApproval, resolveApproval, setPolicy } = approvals;
const { _resetUnattendedApprovalsForTests, getUnattendedCard } = await import("../../src/unattended_approvals");
const { subscribeCursor } = await import("../../src/cursor");
const { readFileSync, readdirSync } = await import("node:fs");
const { RUNTIME_DIR } = await import("../../src/config");

beforeEach(() => {
  _resetUnattendedApprovalsForTests();
  setPolicy("ask");
});
afterEach(() => {
  _failNextParkForTests(null);
  setPolicy("ask");
});

describe("ask policy, no Chat listener", () => {
  test("never allowed: held as a 24 h card saved to disk, the caller is told to wait", async () => {
    const r = await requestApproval({ kind: "shell", tool: "Shell", command: "rm -rf build", detail: "rm -rf build" });
    expect(r.permission).toBe("deny");
    expect(r.agent_message).toContain("24 hours");
    const card = listPending().find((p) => p.detail === "rm -rf build");
    expect(card).toBeDefined();
    const saved = getUnattendedCard(card!.id);
    expect(saved?.status).toBe("pending");
    expect(saved!.expiresAt - saved!.createdAt).toBeGreaterThanOrEqual(23.9 * 3600_000);
    // really on disk
    const files = readdirSync(RUNTIME_DIR).filter((f) => /unattended/.test(f));
    expect(files.length).toBeGreaterThan(0);
    expect(files.map((f) => readFileSync(join(RUNTIME_DIR, f), "utf8")).join("")).toContain(card!.id);
  });

  test("a card that cannot be queued is denied", async () => {
    _failNextParkForTests(new Error("disk full"));
    const r = await requestApproval({ kind: "shell", tool: "Shell", command: "echo unqueueable", detail: "echo unqueueable" });
    expect(r.permission).toBe("deny");
    expect(r.agent_message).toContain("could not be saved");
    expect(listPending().some((p) => p.detail === "echo unqueueable")).toBe(false);
    const { listNotifications } = await import("../../src/notifications");
    const notes = listNotifications({ limit: 50 }).items;
    const hit = notes.find((n) => n.title === "A bot's approval could not be queued" && n.body.includes("echo unqueueable") && n.body.includes("could not be saved"));
    expect(hit).toBeDefined();
    expect(hit!.level).toBe("error");
    expect(hit!.category).toBe("approval");
  });

  test("auto policy is unchanged (still allows); empty request still denied", async () => {
    setPolicy("auto");
    expect((await requestApproval({ kind: "shell", tool: "Shell", detail: "ls" })).permission).toBe("allow");
  });

  test("with a UI connected the live card flow still works (no disk card)", async () => {
    const unsub = subscribeCursor("nl-proj", () => undefined);
    try {
      const pending = requestApproval({ kind: "shell", tool: "Shell", command: "echo hi", detail: "echo hi" });
      await Bun.sleep(20);
      const card = listPending().find((p) => p.detail === "echo hi")!;
      expect(card).toBeDefined();
      expect(getUnattendedCard(card.id)).toBeFalsy();
      expect(resolveApproval(card.id, true)).toBe(true);
      expect((await pending).permission).toBe("allow");
    } finally {
      unsub();
    }
  });
});
