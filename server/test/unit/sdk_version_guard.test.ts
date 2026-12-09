/**
 * 1.3.x fallback guards. They are inert when the loaded SDK is 1.4.2
 * (onMcpAuthRequest + model-call-completed exist). Tests pass "1.3.1" to
 * simulate that older surface without changing the pin.
 */
import { describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import { buildSdkAgentOptions } from "../../src/sdk_agent_options";
import { getBotSpend, _resetBotSpendForTests } from "../../src/bot_spend";
import {
  mcpAuthFailClosedReason,
  readCursorSdkVersion,
  reportTokenSpend,
  tokenSpendLabel,
  _resetCursorSdkVersionCacheForTests,
} from "../../src/cursor_sdk_version";

const authServers = {
  gmail: {
    type: "http" as const,
    url: "https://gmail.example/mcp",
    auth: { CLIENT_ID: "client-id" },
  },
};
const plainServers = {
  fs: { type: "stdio" as const, command: "npx", args: ["srv"] },
};

describe("SDK 1.3.x guards (inert on 1.4.2)", () => {
  test("the process loaded exactly 1.4.2 and /api/version and /api/health report it", async () => {
    _resetCursorSdkVersionCacheForTests();
    expect(readCursorSdkVersion()).toBe("1.4.2");
    const version = (await (await app.request("http://localhost/api/version")).json()) as { cursorSdk?: string };
    const health = (await (await app.request("http://localhost/api/health")).json()) as Record<string, unknown>;
    expect(version.cursorSdk).toBe("1.4.2");
    expect(health.ok).toBe(true);
    expect(typeof health.version).toBe("string");
    expect(health.cursorSdk).toBeUndefined();
    const { bootstrapPassword, issueJwt, passwordIsSet } = await import("../../src/auth");
    if (!passwordIsSet()) bootstrapPassword("Health-test-pass-1!");
    const session = await issueJwt({ kind: "session" });
    const authed = (await (await app.request("http://localhost/api/health", {
      headers: { authorization: `Bearer ${session.token}` },
    })).json()) as { cursorSdk?: string };
    expect(authed.cursorSdk).toBe("1.4.2");
  });

  test("OAuth connectors fail closed on 1.3.1 and pass on 1.4.2", () => {
    const old = mcpAuthFailClosedReason(authServers, "1.3.1");
    expect(old).toMatch(/sign-in/i);
    expect(old).toContain("gmail");
    expect(old).toContain("1.3.1");
    expect(() =>
      buildSdkAgentOptions({
        apiKey: "k",
        model: { id: "auto" },
        cwd: "/tmp/ws",
        customTools: {},
        mode: "agent",
        mcpServers: authServers,
        sdkVersion: "1.3.1",
      }),
    ).toThrow(/sign-in/i);

    expect(mcpAuthFailClosedReason(authServers, "1.4.2")).toBeNull();
    expect(mcpAuthFailClosedReason(plainServers, "1.3.1")).toBeNull();
    const ok = buildSdkAgentOptions({
      apiKey: "k",
      model: { id: "auto" },
      cwd: "/tmp/ws",
      customTools: {},
      mode: "agent",
      mcpServers: authServers,
      sdkVersion: "1.4.2",
    });
    expect(ok.create.mcpServers).toEqual(authServers);

    // Production path (no sdkVersion) uses the loaded 1.4.2 and does not throw.
    expect(() =>
      buildSdkAgentOptions({
        apiKey: "k",
        model: { id: "auto" },
        cwd: "/tmp/ws",
        customTools: {},
        mode: "agent",
        mcpServers: authServers,
      }),
    ).not.toThrow();
  });

  test("missing model-call usage is unknown, never 0 or $0; 1.4.2 reports a number", () => {
    expect(reportTokenSpend(0, "1.3.1")).toEqual({ tokensKnown: false, tokenSpend: "unknown" });
    expect(reportTokenSpend(40, "1.3.1").tokenSpend).toBe("unknown");
    expect(tokenSpendLabel(0, "1.3.1")).toBe("unknown");
    expect(tokenSpendLabel(0, "1.3.1")).not.toBe("$0");
    expect(tokenSpendLabel(0, "1.3.1")).not.toMatch(/\$0|\b0 tokens\b/);
    expect(reportTokenSpend(0, "1.4.0")).toEqual({ tokensKnown: true, tokenSpend: 0 });
    expect(reportTokenSpend(12, "1.4.2")).toEqual({ tokensKnown: true, tokenSpend: 12 });
    expect(tokenSpendLabel(1200, "1.4.2")).toBe("1,200");

    _resetBotSpendForTests();
    const missing = getBotSpend("sdk-13", Date.now(), "1.3.1");
    expect(missing.tokensKnown).toBe(false);
    expect(missing.tokenSpend).toBe("unknown");
    expect(JSON.stringify(missing)).not.toContain('"$0"');
    expect(missing.usage.tokens).toBe(0);

    const known = getBotSpend("sdk-14", Date.now(), "1.4.2");
    expect(known.tokensKnown).toBe(true);
    expect(known.tokenSpend).toBe(0);

    const live = getBotSpend("sdk-live", Date.now());
    expect(live.tokensKnown).toBe(true);
    expect(typeof live.tokenSpend).toBe("number");
  });
});
