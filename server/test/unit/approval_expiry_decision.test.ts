/**
 * Decision-time expiry. A pending unattended card whose expiresAt is already
 * past must not be approved or dismissed, must be stored as expired, and must
 * not start a replay. An unexpired card still approves and dismisses as before.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { handleCursorMessage } from "../../src/cursor";
import {
  APPROVAL_EXPIRED_ERROR,
  _reloadUnattendedApprovalsForTests,
  listParkedAndPendingApprovals,
  listPending,
  requestApproval,
  resolveApproval,
  setPolicy,
} from "../../src/approvals";
import {
  _awaitLastUnattendedRunForTests,
  _resetUnattendedApprovalsForTests,
  _setUnattendedActionRunnerForTests,
  _setUnattendedHoldForTests,
  getUnattendedCard,
  patchUnattendedCard,
} from "../../src/unattended_approvals";

const runs: string[] = [];

async function park(command: string): Promise<string> {
  await requestApproval({
    unattended: true,
    kind: "shell",
    tool: "Shell",
    detail: command,
    command,
    projectId: "expiry-proj",
    chatId: "expiry-chat",
  });
  const card = listPending().find((p) => p.command === command);
  if (!card?.id) throw new Error(`missing pending card for ${command}`);
  return card.id;
}

describe("approval expiry is enforced when the human decides", () => {
  beforeEach(() => {
    setPolicy("ask");
    _resetUnattendedApprovalsForTests();
    _reloadUnattendedApprovalsForTests();
    runs.length = 0;
    _setUnattendedActionRunnerForTests((card) => {
      runs.push(card.id);
    });
    _setUnattendedHoldForTests(60_000);
  });

  afterEach(() => {
    _setUnattendedActionRunnerForTests(null);
    _setUnattendedHoldForTests(null);
    _resetUnattendedApprovalsForTests();
    setPolicy("ask");
  });

  test("an expired pending card cannot be approved, is stored expired, and does not replay", async () => {
    const id = await park("approve-after-expiry");
    patchUnattendedCard(id, { expiresAt: Date.now() - 1_000 });
    expect(getUnattendedCard(id)?.status).toBe("pending");

    expect(resolveApproval(id, true)).toEqual({ ok: false, error: APPROVAL_EXPIRED_ERROR });
    await _awaitLastUnattendedRunForTests();

    expect(getUnattendedCard(id)?.status).toBe("expired");
    expect(listPending().some((p) => p.id === id)).toBe(false);
    expect(runs).toEqual([]);
    // A second approve stays refused and still does not replay.
    expect(resolveApproval(id, true)).toEqual({ ok: false });
    await _awaitLastUnattendedRunForTests();
    expect(runs).toEqual([]);
  });

  test("an expired pending card cannot be dismissed and is stored expired, not declined", async () => {
    const id = await park("dismiss-after-expiry");
    patchUnattendedCard(id, { expiresAt: Date.now() - 5 });
    expect(getUnattendedCard(id)?.status).toBe("pending");

    expect(resolveApproval(id, false)).toEqual({ ok: false, error: APPROVAL_EXPIRED_ERROR });
    await _awaitLastUnattendedRunForTests();

    expect(getUnattendedCard(id)?.status).toBe("expired");
    expect(runs).toEqual([]);
  });

  test("an unexpired card can still be approved once and dismissed", async () => {
    const approveId = await park("approve-while-fresh");
    expect(getUnattendedCard(approveId)!.expiresAt).toBeGreaterThan(Date.now());
    expect(resolveApproval(approveId, true)).toEqual({ ok: true });
    await _awaitLastUnattendedRunForTests();
    expect(runs).toEqual([approveId]);
    expect(getUnattendedCard(approveId)?.status).toBe("ran");

    const dismissId = await park("dismiss-while-fresh");
    expect(resolveApproval(dismissId, false)).toEqual({ ok: true });
    await _awaitLastUnattendedRunForTests();
    expect(getUnattendedCard(dismissId)?.status).toBe("declined");
    expect(runs).toEqual([approveId]);
  });

  test("websocket approve and dismiss of an expired card return an error and do not replay", async () => {
    const approveId = await park("ws-approve-after-expiry");
    patchUnattendedCard(approveId, { expiresAt: Date.now() - 1_000 });
    const approved: Record<string, unknown>[] = [];
    await handleCursorMessage(
      "expiry-proj",
      { type: "approve", id: approveId, allow: true },
      (data) => approved.push(data as Record<string, unknown>),
    );
    const approveMsg = approved.find((m) => m.type === "approval-resolved");
    expect(approveMsg?.ok).toBe(false);
    expect(approveMsg?.error).toBe(APPROVAL_EXPIRED_ERROR);
    expect(approveMsg?.allow).toBe(true);
    expect(getUnattendedCard(approveId)?.status).toBe("expired");

    const dismissId = await park("ws-dismiss-after-expiry");
    patchUnattendedCard(dismissId, { expiresAt: Date.now() - 1_000 });
    const dismissed: Record<string, unknown>[] = [];
    await handleCursorMessage(
      "expiry-proj",
      { type: "approve", id: dismissId, allow: false, denied: true },
      (data) => dismissed.push(data as Record<string, unknown>),
    );
    const dismissMsg = dismissed.find((m) => m.type === "approval-resolved");
    expect(dismissMsg?.ok).toBe(false);
    expect(dismissMsg?.error).toBe(APPROVAL_EXPIRED_ERROR);
    expect(dismissMsg?.allow).toBe(false);
    expect(getUnattendedCard(dismissId)?.status).toBe("expired");

    await _awaitLastUnattendedRunForTests();
    expect(runs).toEqual([]);
  });

  test("a card expired on disk is not pending in the UI list or the operator list", async () => {
    const id = await park("list-after-disk-expiry");
    const future = listPending().find((p) => p.id === id)!.expiresAt!;
    expect(future).toBeGreaterThan(Date.now());
    const past = Date.now() - 2_000;
    patchUnattendedCard(id, { status: "expired", expiresAt: past });

    // Home and back reads listPending(). The expired card must not come back as pending.
    expect(listPending().some((p) => p.id === id)).toBe(false);

    const row = listParkedAndPendingApprovals().find((c) => c.id === id);
    expect(row?.state).toBe("expired");
    expect(row?.expiresAt).toBe(past);
    expect(row?.expiresAt).not.toBe(future);
  });

  test("operator list does not keep the old future expiresAt after the disk card is expired", async () => {
    const id = await park("list-expired-no-future-deadline");
    const future = listPending().find((p) => p.id === id)!.expiresAt!;
    expect(future).toBeGreaterThan(Date.now());
    // Status flipped on disk; the in-memory card still has the original future expiresAt.
    patchUnattendedCard(id, { status: "expired" });

    const row = listParkedAndPendingApprovals().find((c) => c.id === id);
    expect(row?.state).toBe("expired");
    expect(row!.expiresAt).toBeLessThanOrEqual(Date.now());
    expect(row?.expiresAt).not.toBe(future);
    expect(listPending().some((p) => p.id === id)).toBe(false);
  });

  test("an elapsed disk deadline is reported expired, not as the in-memory future expiresAt", async () => {
    const id = await park("list-elapsed-deadline");
    const future = listPending().find((p) => p.id === id)!.expiresAt!;
    const past = Date.now() - 3_000;
    patchUnattendedCard(id, { expiresAt: past });
    expect(getUnattendedCard(id)?.status).toBe("pending");

    const row = listParkedAndPendingApprovals().find((c) => c.id === id);
    expect(row?.state).toBe("expired");
    expect(row?.expiresAt).toBe(past);
    expect(row?.expiresAt).not.toBe(future);
    expect(listPending().some((p) => p.id === id)).toBe(false);
    // Listing must not change the refusal sentence for a card that is still pending when decided.
    const fresh = await park("decide-without-listing-first");
    patchUnattendedCard(fresh, { expiresAt: Date.now() - 50 });
    expect(resolveApproval(fresh, true)).toEqual({ ok: false, error: APPROVAL_EXPIRED_ERROR });
  });
});
