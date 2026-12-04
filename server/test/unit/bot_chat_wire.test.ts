import { describe, expect, test } from "bun:test";
import {
  historySliceForBots,
  selectBotWireWindow,
  slimBotTabsForClient,
  stepFromTool,
} from "../../src/bot_chat_wire";

describe("bot_chat_wire", () => {
  test("wire window is conversational only — tools never ship", () => {
    const messages = [
      { id: "u1", role: "user", text: "hi" },
      { id: "a1", role: "assistant", text: "**Manny:** hello" },
      ...Array.from({ length: 80 }, (_, i) => ({
        id: `t${i}`,
        role: "tool",
        text: "",
        tool: { name: "shell", status: "done", output: "x".repeat(5000) },
      })),
      { id: "u2", role: "user", text: "again" },
      { id: "a2", role: "assistant", text: "**DevCon1 Developer:** on it" },
    ];
    const win = selectBotWireWindow(messages, 20);
    expect(win.messages.every((m) => m.role !== "tool")).toBe(true);
    expect(win.messages.some((m) => m.id === "u2")).toBe(true);
    expect(win.messages.some((m) => m.id === "a2")).toBe(true);
    expect(win.historyTotal).toBe(4);
    expect(JSON.stringify(win.messages).length).toBeLessThan(200_000);
  });

  test("history pages older convo only", () => {
    const messages = [
      { id: "u1", role: "user", text: "1" },
      { id: "t1", role: "tool", text: "" },
      { id: "a1", role: "assistant", text: "one" },
      { id: "u2", role: "user", text: "2" },
      { id: "t2", role: "tool", text: "" },
      { id: "a2", role: "assistant", text: "two" },
    ];
    const page = historySliceForBots(messages, "u2", 10);
    expect(page.messages.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect(page.total).toBe(4);
    expect(page.done).toBe(true);
  });

  test("tool activity ships as tiny step rows — labels only, never payloads", () => {
    const messages = [
      { id: "u1", role: "user", text: "fix it" },
      {
        id: "t1",
        role: "tool",
        text: "",
        tool: {
          name: "shell",
          status: "completed",
          command: "bun test\nsecond line",
          output: "SECRET-OUTPUT".repeat(500),
        },
      },
      {
        id: "t2",
        role: "tool",
        text: "",
        tool: {
          name: "StrReplace",
          status: "error",
          path: "/home/me/proj/src/deep/file.ts",
          before: "BEFORE".repeat(500),
          after: "AFTER".repeat(500),
        },
      },
      { id: "th", role: "thinking", text: "private reasoning" },
      { id: "a1", role: "assistant", text: "done" },
      {
        id: "t3",
        role: "tool",
        text: "",
        tool: { name: "homebase_browser_fill", status: "running", detail: "hunter2" },
      },
    ];
    const win = selectBotWireWindow(messages, 20);
    expect(win.messages.map((m) => `${m.role}:${m.id}`)).toEqual([
      "user:u1",
      "step:t1",
      "step:t2",
      "assistant:a1",
      // Activity after the last message (an in-flight turn) rides at the tail.
      "step:t3",
    ]);
    expect(win.messages[1]!.step).toEqual({
      id: "t1",
      kind: "shell",
      label: "bun test",
      status: "done",
    });
    expect(win.messages[2]!.step).toEqual({
      id: "t2",
      kind: "edit",
      label: "Edit …/src/deep/file.ts",
      status: "error",
    });
    // Typed text never becomes a label.
    expect(win.messages[4]!.step).toEqual({
      id: "t3",
      kind: "browser",
      label: "Fill in a field",
      status: "running",
    });
    const wire = JSON.stringify(win.messages);
    expect(wire).not.toContain("SECRET-OUTPUT");
    expect(wire).not.toContain("BEFORE");
    expect(wire).not.toContain("hunter2");
    expect(wire).not.toContain("private reasoning");
    // Counts stay conversational so history paging is unaffected.
    expect(win.historyTotal).toBe(2);
    expect(win.historyFrom).toBe(0);
  });

  test("step labels describe the action", () => {
    const label = (tool: Parameters<typeof stepFromTool>[0]) => stepFromTool(tool, "x");
    expect(label({ name: "homebase_browser_navigate", detail: "https://example.com/a" })).toMatchObject({
      kind: "browser",
      label: "Go to a page — https://example.com/a",
    });
    expect(label({ name: "homebase_browser_ask_human", detail: "log in" })).toMatchObject({
      kind: "browser",
      label: "Ask you to take over",
    });
    expect(label({ name: "homebase_team_message", detail: "Nova" })).toMatchObject({
      kind: "team",
      label: "Message a teammate",
    });
    expect(label({ name: "homebase_bot_remember" })).toMatchObject({ kind: "memory" });
    expect(label({ name: "Read", path: "README.md" })).toMatchObject({
      kind: "read",
      label: "Read README.md",
    });
    expect(label({ name: "Grep", detail: "TODO" })).toMatchObject({
      kind: "search",
      label: "Search TODO",
    });
    expect(label({ name: "WebSearch", detail: "bun docs" })).toMatchObject({ kind: "web" });
    expect(label({ name: "shell", status: "cancelled", command: "sleep 9" })).toMatchObject({
      status: "stopped",
    });
  });

  test("a long tool storm between two messages is summarized, newest kept", () => {
    const messages = [
      { id: "u1", role: "user", text: "go" },
      ...Array.from({ length: 200 }, (_, i) => ({
        id: `t${i}`,
        role: "tool",
        text: "",
        tool: { name: "shell", status: "completed", command: `step ${i}` },
      })),
      { id: "a1", role: "assistant", text: "finished" },
    ];
    const win = selectBotWireWindow(messages, 20);
    const steps = win.messages.filter((m) => m.role === "step");
    expect(steps).toHaveLength(30);
    expect((steps[0]!.step as { label: string }).label).toBe("step 0");
    expect((steps[5]!.step as { label: string }).label).toBe("171 more steps");
    expect((steps[29]!.step as { label: string }).label).toBe("step 199");
    expect(win.messages[win.messages.length - 1]!.id).toBe("a1");
  });

  test("history pages bring each message's own steps, with no gaps or repeats", () => {
    const tool = (id: string) => ({
      id,
      role: "tool",
      text: "",
      tool: { name: "shell", status: "completed", command: id },
    });
    const messages = [
      { id: "u1", role: "user", text: "1" },
      tool("t1"),
      { id: "a1", role: "assistant", text: "one" },
      { id: "u2", role: "user", text: "2" },
      tool("t2"),
      tool("t3"),
      { id: "a2", role: "assistant", text: "two" },
    ];
    // Client holds the newest two conversational messages (window of 2).
    const win = selectBotWireWindow(messages, 2);
    expect(win.messages.map((m) => m.id)).toEqual(["u2", "t2", "t3", "a2"]);
    expect(win.historyFrom).toBe(2);
    // It pages before its oldest row…
    const page = historySliceForBots(messages, "u2", 10);
    expect(page.messages.map((m) => m.id)).toEqual(["u1", "t1", "a1"]);
    expect(page.done).toBe(true);
    // …and paging from a step row lands on the same boundary.
    const fromStep = historySliceForBots(messages, "t2", 10);
    expect(fromStep.messages.map((m) => m.id)).toEqual(["u1", "t1", "a1", "u2"]);
  });

  test("room messages keep who spoke and their step trail", () => {
    const messages = [
      { id: "u1", role: "user", text: "@Nova go", mentions: ["b2"], clientId: "c1" },
      {
        id: "a1",
        role: "assistant",
        text: "done",
        bot: { id: "b2", name: "Nova" },
        turn: { status: "done", reason: "operator" },
        steps: [{ id: "s1", kind: "shell", label: "bun test", status: "done" }],
      },
      { id: "n1", role: "system", text: "Paused here", note: "info" },
    ];
    const win = selectBotWireWindow(messages, 20);
    expect(win.messages).toHaveLength(3);
    expect(win.messages[0]).toMatchObject({ mentions: ["b2"], clientId: "c1" });
    expect(win.messages[1]).toMatchObject({
      bot: { id: "b2", name: "Nova" },
      turn: { status: "done", reason: "operator" },
      steps: [{ id: "s1", kind: "shell", label: "bun test", status: "done" }],
    });
    expect(win.messages[2]).toMatchObject({ role: "system", note: "info" });
  });

  test("slimBotTabsForClient sets history markers", () => {
    const [tab] = slimBotTabsForClient([
      {
        id: "c",
        messages: Array.from({ length: 30 }, (_, i) => ({
          id: `u${i}`,
          role: i % 2 === 0 ? "user" : "assistant",
          text: `m${i}`,
        })),
      },
    ]);
    expect(tab!.historyTotal).toBe(30);
    expect((tab!.messages as unknown[]).length).toBeLessThanOrEqual(60);
  });
});
