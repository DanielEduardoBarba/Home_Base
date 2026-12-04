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
  isCrossSide,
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

  test("one-way: A→B grant never lets B read A; revoke removes only that direction", async () => {
    const a = await createBot({ name: "OneA" });
    const b = await createBot({ name: "OneB" });
    grantTranscriptRead(a.id, b.id);
    grantTranscriptRead(b.id, a.id);
    revokeTranscriptRead(a.id, b.id);
    await expect(readBotTranscript(a.id, b.id)).rejects.toThrow(/hasn't granted/);
    expect(await readBotTranscript(b.id, a.id)).toContain("Transcript of OneA");
    expect(revokeTranscriptRead(a.id, b.id).ok).toBe(false); // already gone
  });

  test("no grant, including a guessed id: unknown ids are 'not found', real ids still refused", async () => {
    const a = await createBot({ name: "Guesser" });
    const b = await createBot({ name: "Victim" });
    await expect(readBotTranscript(a.id, "0123456789abcdef")).rejects.toThrow(/bot not found/);
    await expect(readBotTranscript(a.id, b.id)).rejects.toThrow(/hasn't granted/);
    await expect(readBotTranscript(a.id, b.slug)).rejects.toThrow(/hasn't granted/); // slug guess
    // A grant to some other bot doesn't help.
    const c = await createBot({ name: "Third" });
    grantTranscriptRead(a.id, c.id);
    await expect(readBotTranscript(a.id, b.id)).rejects.toThrow(/hasn't granted/);
    // A grant held by a different reader doesn't help either.
    grantTranscriptRead(c.id, b.id);
    await expect(readBotTranscript(a.id, b.id)).rejects.toThrow(/hasn't granted/);
  });

  test("cross-side (devcon1 ↔ personal) needs confirmCrossSide; same side / unassigned don't", async () => {
    expect(isCrossSide("devcon1", "personal")).toBe(true);
    expect(isCrossSide("personal", "devcon1")).toBe(true);
    expect(isCrossSide("devcon1", "devcon1")).toBe(false);
    expect(isCrossSide("unassigned", "personal")).toBe(false);
    const dev = await createBot({ name: "DevBot", side: "devcon1" });
    const home = await createBot({ name: "HomeBot", side: "personal" });
    const dev2 = await createBot({ name: "DevBot2", side: "devcon1" });
    for (const [r, tg] of [[dev, home], [home, dev]] as const) {
      expect(() => grantTranscriptRead(r.id, tg.id, { readerSide: r.side, targetSide: tg.side })).toThrow(/confirmCrossSide/);
      expect(hasTranscriptGrant(r.id, tg.id)).toBe(false);
      const g = grantTranscriptRead(r.id, tg.id, { readerSide: r.side, targetSide: tg.side, confirmCrossSide: true });
      expect(g.crossSide).toBe(true);
    }
    expect(grantTranscriptRead(dev.id, dev2.id, { readerSide: "devcon1", targetSide: "devcon1" }).crossSide).toBeUndefined();
  });

  test("operator MCP grant tool enforces the cross-side confirm", async () => {
    const dev = await createBot({ name: "McpDev", side: "devcon1" });
    const home = await createBot({ name: "McpHome", side: "personal" });
    const op = buildHomebaseTools("operator-project", false, { chatId: "c" }, "mcp");
    const tool = op.homebase_bot_transcript_grant!;
    expect(tool).toBeDefined();
    expect(String(await tool.execute({ readerBotId: dev.id, targetBotId: home.id }))).toContain("confirmCrossSide");
    expect(hasTranscriptGrant(dev.id, home.id)).toBe(false);
    expect(String(await tool.execute({ readerBotId: dev.id, targetBotId: home.id, confirmCrossSide: true }))).toContain(
      '"crossSide":true',
    );
  });
});
