import { describe, expect, test } from "bun:test";
import {
  historySliceForBots,
  selectBotWireWindow,
  slimBotTabsForClient,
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
