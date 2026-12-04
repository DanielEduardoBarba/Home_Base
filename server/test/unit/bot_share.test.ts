/**
 * 1.26.2 — bot→operator share cards: confinement, link sanitize, fence parse.
 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import {
  normalizeShareLink,
  normalizeShares,
  parseShareFence,
  resolveShareDownload,
  stageShareFile,
} from "../../src/bot_share";

const root = mkdtempSync(join(tmpdir(), "hb-share-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("bot share links", () => {
  test("accepts http(s) and strips credentials/hash", () => {
    const s = normalizeShareLink("https://user:secret@example.com/a?q=1#token", "Docs");
    expect(s.kind).toBe("link");
    expect(s.url).toBe("https://example.com/a?q=1");
    expect(s.host).toBe("example.com");
    expect(s.title).toBe("Docs");
    expect(JSON.stringify(s)).not.toContain("secret");
  });

  test("rejects non-http schemes", () => {
    expect(() => normalizeShareLink("javascript:alert(1)")).toThrow(/http/);
    expect(() => normalizeShareLink("data:text/html,hi")).toThrow(/http/);
  });
});

describe("bot share files", () => {
  test("stages a workspace text file under shares/ with preview", () => {
    const ws = mkdtempSync(join(root, "ws-"));
    writeFileSync(join(ws, "notes.txt"), "hello operator\nline 2\n");
    const card = stageShareFile(ws, "notes.txt");
    expect(card.kind).toBe("file");
    expect(card.path).toMatch(/^shares\/\d{4}-\d{2}-\d{2}\/notes\.txt$/);
    expect(card.preview?.kind).toBe("text");
    expect(card.preview?.text).toContain("hello operator");
    const dl = resolveShareDownload(ws, card.path);
    expect(dl.name).toBe("notes.txt");
    expect(dl.size).toBeGreaterThan(0);
  });

  test("refuses symlink escape", () => {
    const ws = mkdtempSync(join(root, "ws-link-"));
    const outside = mkdtempSync(join(root, "out-"));
    writeFileSync(join(outside, "secret.txt"), "nope");
    symlinkSync(join(outside, "secret.txt"), join(ws, "trap.txt"));
    expect(() => stageShareFile(ws, "trap.txt")).toThrow(/plain file|workspace/i);
  });

  test("normalizeShares drops unsafe paths", () => {
    const clean = normalizeShares([
      { kind: "file", id: "1", name: "x.txt", path: "../../etc/passwd", size: 1, mimeType: "text/plain" },
      {
        kind: "file",
        id: "2",
        name: "ok.txt",
        path: "shares/2026-05-01/ok.txt",
        size: 3,
        mimeType: "text/plain",
      },
      { kind: "link", id: "3", url: "https://example.org/x" },
    ]);
    expect(clean).toHaveLength(2);
    expect(clean[0]).toMatchObject({ kind: "file", path: "shares/2026-05-01/ok.txt" });
    expect(clean[1]).toMatchObject({ kind: "link", host: "example.org" });
  });

  test("normalizeShares strips javascript: from generic-kind urls", () => {
    const clean = normalizeShares([
      { kind: "calendar", id: "g1", title: "Meet", url: "javascript:alert(1)" },
      { kind: "ticket", id: "g2", title: "Bug", url: "https://example.com/t/1#frag" },
      { kind: "note", id: "g3", title: "Only text", text: "hi" },
    ]);
    expect(clean).toHaveLength(3);
    expect(clean[0]).toMatchObject({ kind: "calendar", title: "Meet" });
    expect((clean[0] as { url?: string }).url).toBeUndefined();
    expect(clean[1]).toMatchObject({
      kind: "ticket",
      url: "https://example.com/t/1",
    });
    expect(clean[2]).toMatchObject({ kind: "note", title: "Only text", text: "hi" });
  });
});

describe("share fence", () => {
  test("parses ```homebase-share JSON block", () => {
    const raw =
      'Here you go:\n```homebase-share\n{"kind":"link","url":"https://example.com/r"}\n```\nThanks';
    const { shares, textWithout } = parseShareFence(raw);
    expect(shares).toHaveLength(1);
    expect(shares[0]).toMatchObject({ kind: "link", host: "example.com" });
    expect(textWithout).toContain("Here you go");
    expect(textWithout).not.toContain("homebase-share");
  });
});
