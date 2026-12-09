/**
 * Factory phase 1 J1 — append-only ledger (hash chain, scrub, evidence rules).
 */
import { describe, expect, test, beforeEach } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { _resetBotsStoreForTests } from "../../src/bots";
import * as ledgerMod from "../../src/factory/ledger";
import {
  appendEntry,
  readEntries,
  verifyChain,
  _ledgerPathForTests,
  _resetLedgerForTests,
} from "../../src/factory/ledger";
import { _resetFloorsForTests, createFloor } from "../../src/factory/floors";

const actor = { type: "human" as const, id: "dan" };
const botActor = { type: "bot" as const, id: "bot_auditor", role: "auditor" };

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
});

describe("factory ledger", () => {
  test("module-shape: no update/delete/remove export", () => {
    const names = Object.keys(ledgerMod);
    expect(names).not.toContain("delete");
    expect(names).not.toContain("update");
    expect(names).not.toContain("remove");
    expect(names).toContain("appendEntry");
    expect(names).toContain("readEntries");
    expect(names).toContain("verifyChain");
  });

  test("two appends leave row 1 byte-identical (id, timestamp, body)", () => {
    const floor = createFloor({
      name: "LedgerByte",
      idea: "byte stability",
      createdBy: actor,
    });
    const path = _ledgerPathForTests(floor.id);
    const before = readFileSync(path, "utf8");
    const linesBefore = before.split("\n").filter(Boolean);
    // floor_created + Floor Manager bot_added + Auditor bot_added
    expect(linesBefore.length).toBe(3);
    const row1Before = linesBefore[0]!;

    appendEntry({
      floorId: floor.id,
      kind: "note",
      actor,
      evidence: [],
      evidenceNote: "extra note",
      ask: "anything new?",
    });

    const after = readFileSync(path, "utf8");
    const linesAfter = after.split("\n").filter(Boolean);
    expect(linesAfter.length).toBe(4);
    expect(linesAfter[0]).toBe(row1Before);

    const parsed = JSON.parse(row1Before);
    expect(parsed.id).toBeTruthy();
    expect(parsed.ts).toBeNumber();
    expect(parsed.kind).toBe("floor_created");
  });

  test("restart/reload keeps order and seq", () => {
    const floor = createFloor({
      name: "LedgerReload",
      idea: "reload order",
      createdBy: actor,
    });
    appendEntry({
      floorId: floor.id,
      kind: "note",
      actor,
      evidence: [{ type: "file", ref: "notes/a.md" }],
      claim: "first note",
    });
    appendEntry({
      floorId: floor.id,
      kind: "claim",
      actor: botActor,
      evidence: [{ type: "commit", ref: "abc123" }],
      claim: "built it",
      source: "bot",
    });

    // Simulate reload: read fresh from disk (no in-memory entry cache).
    const rows = readEntries(floor.id);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(rows.map((r) => r.kind)).toEqual([
      "floor_created",
      "bot_added",
      "bot_added",
      "note",
      "claim",
    ]);
    expect(rows[0]!.prevHash).toBe("0".repeat(64));
    expect(rows[1]!.prevHash).toBe(rows[0]!.hash);
    expect(rows[2]!.prevHash).toBe(rows[1]!.hash);
    expect(rows[3]!.prevHash).toBe(rows[2]!.hash);
    expect(rows[4]!.prevHash).toBe(rows[3]!.hash);
    expect(verifyChain(floor.id).ok).toBe(true);
  });

  test("tampered line fails verifyChain", () => {
    const floor = createFloor({
      name: "LedgerTamper",
      idea: "tamper detect",
      createdBy: actor,
    });
    appendEntry({
      floorId: floor.id,
      kind: "note",
      actor,
      evidence: [],
      evidenceNote: "ok",
    });
    expect(verifyChain(floor.id).ok).toBe(true);

    const path = _ledgerPathForTests(floor.id);
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const row = JSON.parse(lines[1]!);
    row.claim = "tampered body";
    lines[1] = JSON.stringify(row);
    writeFileSync(path, lines.join("\n") + "\n", { mode: 0o600 });

    const result = verifyChain(floor.id);
    expect(result.ok).toBe(false);
    expect(result.brokenAtSeq).toBe(2);
  });

  test("planted sk- / ghp_ / Bearer are scrubbed in file and return", () => {
    const floor = createFloor({
      name: "LedgerScrub",
      idea: "scrub secrets",
      createdBy: actor,
    });
    // Redacted placeholders — still assert scrubbing.
    const plantedAsk = "key sk-abcdefghijklmnopqrstuvwxyz012345 use it";
    const plantedClaim = "token ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const plantedNote = "header Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb";
    const plantedStep = "step sk-abcdefghijklmnopqrstuvwxyz012345";

    const entry = appendEntry({
      floorId: floor.id,
      kind: "note",
      actor: {
        ...actor,
        label: "label ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      },
      evidence: [],
      evidenceNote: plantedNote,
      ask: plantedAsk,
      claim: plantedClaim,
      step: plantedStep,
      data: {
        hint: "sk-abcdefghijklmnopqrstuvwxyz012345",
        nested: { auth: "Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb" },
      },
    });

    expect(entry.ask).not.toContain("sk-");
    expect(entry.claim).not.toContain("ghp_");
    expect(entry.evidenceNote).not.toMatch(/Bearer\s+\S/i);
    expect(entry.step).not.toContain("sk-");
    expect(entry.actor.label).not.toContain("ghp_");
    expect(JSON.stringify(entry.data)).not.toContain("sk-");
    expect(JSON.stringify(entry.data)).not.toMatch(/Bearer\s+eyJ/);
    expect(entry.ask).toContain("[redacted]");
    expect(entry.claim).toContain("[redacted]");

    const raw = readFileSync(_ledgerPathForTests(floor.id), "utf8");
    expect(raw).not.toContain("sk-abcdefghijklmnopqrstuvwxyz012345");
    expect(raw).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(raw).not.toMatch(/Bearer\s+eyJ/);

    const reloaded = readEntries(floor.id);
    const last = reloaded[reloaded.length - 1]!;
    expect(last.ask).not.toContain("sk-");
    expect(last.claim).not.toContain("ghp_");
    expect(last.step).not.toContain("sk-");
    expect(last.actor.label).not.toContain("ghp_");
  });

  test("evidence [] requires evidenceNote", () => {
    const floor = createFloor({
      name: "LedgerEvidence",
      idea: "evidence rule",
      createdBy: actor,
    });
    expect(() =>
      appendEntry({
        floorId: floor.id,
        kind: "note",
        actor,
        evidence: [],
      }),
    ).toThrow();

    const ok = appendEntry({
      floorId: floor.id,
      kind: "note",
      actor,
      evidence: [],
      evidenceNote: "no artifacts",
    });
    expect(ok.evidence).toEqual([]);
    expect(ok.evidenceNote).toBe("no artifacts");
  });

  test("human secret-shaped evidence ref → 400; bot → redacted", () => {
    const floor = createFloor({
      name: "LedgerEvRef",
      idea: "ref scrub",
      createdBy: actor,
    });
    expect(() =>
      appendEntry({
        floorId: floor.id,
        kind: "note",
        actor,
        evidence: [{ type: "log", ref: "sk-abcdefghijklmnopqrstuvwxyz012345" }],
        source: "human",
      }),
    ).toThrow();

    const botRow = appendEntry({
      floorId: floor.id,
      kind: "claim",
      actor: botActor,
      evidence: [{ type: "log", ref: "sk-abcdefghijklmnopqrstuvwxyz012345" }],
      claim: "saw a log",
      source: "bot",
    });
    expect(botRow.evidence[0]!.ref).toBe("[redacted]");
  });
});
