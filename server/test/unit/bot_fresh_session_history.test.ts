/**
 * Fresh bot agent sessions must restore prior conversational turns so
 * follow-ups keep context after restart / resume miss / stuck-agent drop.
 */
import { describe, expect, test } from "bun:test";
import { botFreshSessionHistoryAppendix } from "../../src/bot_chat_wire";

describe("botFreshSessionHistoryAppendix", () => {
  test("restores prior turns and omits the current user bubble", () => {
    const appendix = botFreshSessionHistoryAppendix(
      [
        { role: "user", text: "Ship the invoice export" },
        { role: "assistant", text: "Working on the CSV now" },
        { role: "user", text: "Any update?" },
      ],
      "Any update?",
    );
    expect(appendix).toContain("Earlier in this chat");
    expect(appendix).toContain("Ship the invoice export");
    expect(appendix).toContain("Working on the CSV now");
    expect(appendix).not.toMatch(/Operator: Any update\?\s*$/m);
    expect(appendix).toContain("[End of earlier chat]");
  });

  test("empty when there is nothing prior", () => {
    expect(botFreshSessionHistoryAppendix([], "hi")).toBe("");
    expect(botFreshSessionHistoryAppendix([{ role: "user", text: "hi" }], "hi")).toBe("");
    expect(botFreshSessionHistoryAppendix([{ role: "system", text: "noise" }], "hi")).toBe("");
  });
});
