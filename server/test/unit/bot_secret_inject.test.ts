import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../../src/config";
import { _resetBotsStoreForTests, createBot } from "../../src/bots";
import {
  _resetBotSecretsForTests,
  botInjectedSecretEnv,
  listBotSecretNames,
  deleteBotSecret,
  isReservedBotSecretName,
  normalizeBotSecretName,
  scrubBotSecretValues,
  setBotSecret,
  setBotSecretInject,
} from "../../src/bot_secrets";
import { botAgentMcpOptions } from "../../src/bot_mcp_wiring";
import { mergeInjectedEnv } from "../../src/cursor_sdk_host";
import { redactSecrets } from "../../src/redact";
import { appendTrace, listTrace } from "../../src/trace";
import { scrubBotTranscriptSecrets } from "../../src/cursor";

const A_VAL = "sk_live_AAAA_injected_9876";
const B_VAL = "sk_live_BBBB_injected_5432";

describe("per-bot secret env injection (1.26)", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotSecretsForTests();
  });

  test("only inject=true secrets reach the run env, and only for their own bot", async () => {
    const a = await createBot({ name: "InjA" });
    const b = await createBot({ name: "InjB" });
    setBotSecret(a.id, "STRIPE_KEY", A_VAL, { inject: true });
    setBotSecret(a.id, "CONNECTOR_ONLY", "connector_only_value_1");
    setBotSecret(b.id, "STRIPE_KEY", B_VAL);
    expect(botInjectedSecretEnv(a.id)).toEqual({ STRIPE_KEY: A_VAL });
    expect(botInjectedSecretEnv(b.id)).toEqual({});
    setBotSecretInject(b.id, "STRIPE_KEY", true);
    expect(botInjectedSecretEnv(b.id)).toEqual({ STRIPE_KEY: B_VAL });
    expect(botInjectedSecretEnv(a.id)).toEqual({ STRIPE_KEY: A_VAL });

    const optsA = await botAgentMcpOptions(a.projectId, "chat-1");
    const optsB = await botAgentMcpOptions(b.projectId, "chat-1");
    expect(optsA.injectedEnv).toEqual({ STRIPE_KEY: A_VAL });
    expect(optsB.injectedEnv).toEqual({ STRIPE_KEY: B_VAL });
    expect((await botAgentMcpOptions("some-repo", "c")).injectedEnv).toBeUndefined();

    // Names only leave the module (with the flag); never values.
    const listed = JSON.stringify(listBotSecretNames(a.id));
    expect(listed).toContain('"inject":true');
    expect(listed).not.toContain(A_VAL);
    expect(readFileSync(join(RUNTIME_DIR, "bot_secrets.json"), "utf8")).not.toContain(A_VAL);
    // Turning the flag off removes it from the env.
    setBotSecretInject(a.id, "STRIPE_KEY", false);
    expect(botInjectedSecretEnv(a.id)).toEqual({});
  });

  test("injected env never shadows Home Base's own worker env; risky names refused", () => {
    const merged = mergeInjectedEnv(
      { HOME: "/home/seat", PATH: "/usr/bin", HOMEBASE_SDK_WORKER: "1" },
      { HOME: "/evil", STRIPE_KEY: "v", HOMEBASE_X: "y" },
    );
    expect(merged).toEqual({ HOME: "/home/seat", PATH: "/usr/bin", HOMEBASE_SDK_WORKER: "1", STRIPE_KEY: "v" });
    for (const n of ["PATH", "LD_PRELOAD", "LD_AUDIT", "BASH_ENV", "GIT_SSH_COMMAND", "HOMEBASE_TOKEN", "NODE_OPTIONS"]) {
      expect(() => normalizeBotSecretName(n)).toThrow();
    }
  });

  test("injected values are scrubbed from logs/trace and from the bot's transcript", async () => {
    const a = await createBot({ name: "ScrubA" });
    const b = await createBot({ name: "ScrubB" });
    setBotSecret(a.id, "API_TOKEN_A", A_VAL, { inject: true });
    setBotSecret(b.id, "OTHER", B_VAL, { inject: true });

    expect(redactSecrets(`echo ${A_VAL} done`)).toBe("echo [bot secret API_TOKEN_A] done");
    const line = appendTrace("info", `worker said ${B_VAL}`, "test");
    expect(line.message).not.toContain(B_VAL);
    expect(JSON.stringify(listTrace(500).items)).not.toContain(B_VAL);

    expect(scrubBotSecretValues(a.id, `x ${A_VAL} ${B_VAL}`)).toBe(`x [bot secret API_TOKEN_A] ${B_VAL}`);

    // Wait for cursor.ts's lazy scrubber hookup.
    for (let i = 0; i < 50 && !scrubBotTranscriptSecrets(a.projectId, { t: A_VAL }); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const ws = {
      tabs: [
        {
          messages: [
            { role: "assistant", content: `Your key is ${A_VAL}` },
            { role: "tool", tool: { result: `STRIPE=${A_VAL}\nOTHER=${B_VAL}` } },
          ],
        },
      ],
    };
    expect(scrubBotTranscriptSecrets(a.projectId, ws)).toBe(true);
    const out = JSON.stringify(ws);
    expect(out).not.toContain(A_VAL);
    expect(out).toContain("[bot secret API_TOKEN_A]");
    // Bot B's value is not part of bot A's transcript scrub (never shared)…
    expect(out).toContain(B_VAL);
    // …and non-bot projects are untouched.
    const repo = { content: A_VAL };
    expect(scrubBotTranscriptSecrets("my-repo", repo)).toBe(false);
    expect(repo.content).toBe(A_VAL);
  });

  test("tool-config env names are refused (QA B2) while plain credential names pass", async () => {
    const refused = [
      "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_GLOBAL", "GIT_SSH", "GIT_SSH_COMMAND",
      "GIT_PROXY_COMMAND", "GIT_EXEC_PATH", "GIT_DIR", "GIT_PAGER", "GIT_ASKPASS", "PERL5OPT", "PERL5LIB", "RUBYOPT",
      "NODE_PATH", "NODE_OPTIONS", "PAGER", "EDITOR", "VISUAL", "XDG_CONFIG_HOME", "SSH_ASKPASS", "GCONV_PATH",
      "BASH_FUNC_X", "ZDOTDIR", "PYTHONHOME", "PYTHONPATH", "CURL_HOME", "HTTPS_PROXY", "SSL_CERT_FILE",
      "NPM_CONFIG_SCRIPT_SHELL", "JAVA_TOOL_OPTIONS", "HOMEBASE_X", "LD_AUDIT", "DYLD_INSERT_LIBRARIES", "CURSOR_X",
    ];
    for (const n of refused) {
      expect(isReservedBotSecretName(n)).toBe(true);
      expect(() => normalizeBotSecretName(n)).toThrow(/reserved/);
    }
    for (const n of ["STRIPE_KEY", "GITHUB_TOKEN", "OPENAI_API_KEY", "MAIL_PASS", "GIT_AUTHOR_NAME", "AWS_SECRET_ACCESS_KEY"]) {
      expect(isReservedBotSecretName(n)).toBe(false);
      expect(normalizeBotSecretName(n)).toBe(n);
    }
  });

  test("a stored secret whose name became reserved is never injected but can still be deleted", async () => {
    const a = await createBot({ name: "LegacyName" });
    setBotSecret(a.id, "PLAIN_TOKEN", "plain_token_value_1", { inject: true });
    // Simulate a row stored before PAGER became reserved.
    const file = join(RUNTIME_DIR, "bot_secrets.json");
    const store = JSON.parse(readFileSync(file, "utf8"));
    store.bots[a.id].PAGER = { ...store.bots[a.id].PLAIN_TOKEN };
    writeFileSync(file, JSON.stringify(store));
    const env = botInjectedSecretEnv(a.id);
    expect(env.PAGER).toBeUndefined();
    expect(env.PLAIN_TOKEN).toBe("plain_token_value_1");
    expect(deleteBotSecret(a.id, "PAGER").ok).toBe(true);
  });
});
