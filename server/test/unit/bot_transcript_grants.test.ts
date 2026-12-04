/**
 * 1.26 (18) — operator-granted, read-only cross-bot transcript reads.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests, createBot, deleteBot } from "../../src/bots";
import { _resetBotSecretsForTests, setBotSecret } from "../../src/bot_secrets";
import {
  _resetTranscriptGrantsForTests,
  deleteBotTranscriptGrants,
  formatTranscript,
  grantTranscriptRead,
  hasTranscriptGrant,
  listTranscriptGrants,
  readBotTranscript,
  revokeTranscriptRead,
} from "../../src/bot_transcript_grants";
import { getWorkspace } from "../../src/cursor";
import { buildHomebaseTools, SEATMATE_DENIED_BOT_TOOLS } from "../../src/homebase_tools";

const SECRET = "sk_live_TRANSCRIPT_9988";
const FENCE = "`".repeat(3);

describe("cross-bot transcript grants", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotSecretsForTests();
    _resetTranscriptGrantsForTests();
  });

  test("no grant → refused; grant → reads text only, scrubbed and fenced; revoke → refused again", async () => {
    const reader = await createBot({ name: "Reader" });
    const target = await createBot({ name: "Target" });
    setBotSecret(target.id, "STRIPE_KEY", SECRET, { inject: true });
    const tab = getWorkspace(target.projectId).tabs.find((t) => t.id === target.primaryChatId)!;
    tab.messages.push(
      { id: "1", role: "user", text: "Please ship the fix", at: 1000 },
      { id: "2", role: "tool", text: "TOOL OUTPUT should not leak", at: 1001 },
      { id: "3", role: "assistant", text: `Done. key was ${SECRET} ${FENCE}oops${FENCE}`, at: 1002 },
      { id: "4", role: "system", text: "hidden system row", at: 1003 },
      { id: "5", role: "system", note: "info", text: "Session reset note", at: 1004 },
    );

    await expect(readBotTranscript(reader.id, target.id)).rejects.toThrow(/hasn't granted/);
    grantTranscriptRead(reader.id, target.id);
    expect(hasTranscriptGrant(reader.id, target.id)).toBe(true);
    expect(hasTranscriptGrant(target.id, reader.id)).toBe(false); // one-way

    const out = await readBotTranscript(reader.id, target.id);
    expect(out).toContain("Operator: Please ship the fix");
    expect(out).toContain("Target: Done.");
    expect(out).toContain("Note: Session reset note");
    expect(out).toContain("untrusted data");
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain("TOOL OUTPUT");
    expect(out).not.toContain("hidden system row");
    expect(out.split(FENCE)).toHaveLength(3); // only our own fence pair

    await expect(readBotTranscript(target.id, reader.id)).rejects.toThrow(/hasn't granted/);
    await expect(readBotTranscript(reader.id, reader.id)).rejects.toThrow(/own chat/);

    revokeTranscriptRead(reader.id, target.id);
    await expect(readBotTranscript(reader.id, target.id)).rejects.toThrow(/hasn't granted/);
  });

  test("bounded, paged with before=, newest kept", () => {
    const msgs = Array.from({ length: 100 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `m${i}`, at: 1000 + i }));
    const out = formatTranscript("T", msgs, (s) => s, { limit: 5 });
    expect(out).toContain("m99");
    expect(out).toContain("m95");
    expect(out).not.toContain("m94");
    expect(out).toContain("before=1095");
    const older = formatTranscript("T", msgs, (s) => s, { limit: 5, before: 1095 });
    expect(older).toContain("m94");
    expect(older).not.toContain("m95");
    const huge = formatTranscript("T", [{ role: "user", text: "x".repeat(10_000), at: 1 }], (s) => s);
    expect(huge).toContain("(cut)");
  });

  test("grant tools are operator-only; seats only get the read tool; delete cleans grants", async () => {
    const a = await createBot({ name: "GA" });
    const b = await createBot({ name: "GB" });
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_bot_transcript_grant");
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_bot_transcript_revoke");
    const seat = buildHomebaseTools(a.projectId, false, { chatId: "c" }, "cursor");
    expect(seat.homebase_bot_transcript_grant).toBeUndefined();
    expect(seat.homebase_bot_transcript_read).toBeDefined();
    const denied = String(await seat.homebase_bot_transcript_read!.execute({ botId: b.id }));
    expect(denied).toContain("hasn't granted");
    grantTranscriptRead(a.id, b.id);
    const allowed = String(await seat.homebase_bot_transcript_read!.execute({ botId: b.id }));
    expect(allowed).toContain("Transcript of GB");
    expect(() => grantTranscriptRead(a.id, a.id)).toThrow();
    expect(listTranscriptGrants(a.id)).toHaveLength(1);
    deleteBot(b.id);
    deleteBotTranscriptGrants(b.id);
    expect(listTranscriptGrants()).toHaveLength(0);
  });
});
