import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "hb-expo-"));
process.env.HOMEBASE_EXPO_TEST = "1";
process.env.HOMEBASE_EXPO_DIR = join(root, "expo");
process.env.HOMEBASE_HOME = root;
process.env.HOMEBASE_RUNTIME = join(root, ".runtime");
mkdirSync(process.env.HOMEBASE_RUNTIME, { recursive: true });

const creds = await import("../../src/expo_credentials");
const eas = await import("../../src/expo_eas");
const { redactSecrets } = await import("../../src/redact");
const tools = await import("../../src/homebase_tools");
const { upsertProjectFromInput } = await import("../../src/config");

const TOKEN = "expo_test_token_value_123456";
const P8 = "-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAwggE8AgEAAoIBAQ\n-----END PRIVATE KEY-----";

afterEach(() => {
  creds.clearExpoCredentialFilesForTests();
});

describe("expo credentials and EAS gate", () => {
  test("encrypts credentials and status never returns the secret", () => {
    creds.saveExpoAuth({ kind: "token", token: TOKEN });
    const status = creds.expoCredentialStatus();
    expect(status.authMode).toBe("token");
    expect(status.slots.expoToken.saved).toBe(true);
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    const blob = readFileSync(join(process.env.HOMEBASE_EXPO_DIR!, "credentials.enc"), "utf8");
    expect(blob).not.toContain(TOKEN);
    expect(statSync(join(process.env.HOMEBASE_EXPO_DIR!, "credentials.enc")).mode & 0o777).toBe(0o600);
    expect(statSync(join(process.env.HOMEBASE_EXPO_DIR!, "vault.key")).mode & 0o777).toBe(0o600);
  });

  test("password mode stays unused until the owner switches to it", () => {
    creds.saveExpoAuth({ kind: "token", token: TOKEN });
    creds.saveExpoAuth({ kind: "password", username: "dan", password: "expo-password-secret" });
    expect(creds.effectiveAuthMode("clock")).toBe("token");
    const tokenSecrets = creds.expoSecretsForRunner("clock");
    expect(tokenSecrets.mode).toBe("token");
    expect(tokenSecrets.expoToken).toBe(TOKEN);
    expect(tokenSecrets.expoPassword).toBeUndefined();
    creds.setProjectAuthMode("clock", "password");
    const passwordSecrets = creds.expoSecretsForRunner("clock");
    expect(passwordSecrets.mode).toBe("password");
    expect(passwordSecrets.expoPassword?.username).toBe("dan");
    expect(passwordSecrets.expoToken).toBeUndefined();
  });

  test("MCP submit stays off until the owner allows it", () => {
    expect(creds.mcpSubmitAllowed("clock")).toBe(false);
    expect(creds.expoBuildAllowed("clock")).toBe(true);
    const projectDir = join(root, "clock");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "eas.json"), "{}\n");
    upsertProjectFromInput({ id: "clock", name: "Clock", path: projectDir });
    creds.saveExpoAuth({ kind: "token", token: TOKEN });
    creds.saveAppleAuth({ kind: "asc", keyId: "KEYID12", issuerId: "issuer-id-value", p8: P8 });
    expect(() =>
      eas.startExpoSubmit({
        projectId: "clock",
        buildId: "latest",
        who: "mcp",
        source: "mcp",
        mcp: true,
      }),
    ).toThrow(/MCP submit to Apple is off/);
  });

  test("redacts Expo tokens and Apple key material", () => {
    creds.saveExpoAuth({ kind: "token", token: TOKEN });
    creds.loadExpoCredentialRedactor();
    const out = redactSecrets(`EXPO_TOKEN=${TOKEN} ${P8}`);
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain("BEGIN PRIVATE KEY");
  });

  test("MCP credentials status returns saved yes/no only", async () => {
    creds.saveExpoAuth({ kind: "token", token: TOKEN });
    const mcpTools = tools.buildMcpTools();
    expect(mcpTools.homebase_expo_credentials_status).toBeDefined();
    expect(mcpTools.homebase_expo_credentials_set).toBeUndefined();
    const raw = await mcpTools.homebase_expo_credentials_status!.execute({});
    expect(raw).toContain('"expoSaved": true');
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain("authMode");
  });
});
