import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

  test("cursor surface cannot submit while the Apple toggle is off", async () => {
    const projectDir = join(root, "clock-cursor");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "eas.json"), "{}\n");
    upsertProjectFromInput({ id: "clock-cursor", name: "Clock Cursor", path: projectDir });
    creds.saveExpoAuth({ kind: "token", token: TOKEN });
    creds.saveAppleAuth({ kind: "asc", keyId: "KEYID12", issuerId: "issuer-id-value", p8: P8 });
    const cursorTools = tools.buildHomebaseTools("clock-cursor", false, {}, "cursor");
    const raw = await cursorTools.homebase_expo_submit!.execute({ projectId: "clock-cursor", buildId: "latest" });
    expect(raw).toContain("MCP submit to Apple is off");
    expect(raw).not.toContain('"ok": true');
  });

  test("submit writes the Apple key to a temp file and removes it", async () => {
    const projectDir = join(root, "clock-key");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "eas.json"), "{}\n");
    upsertProjectFromInput({ id: "clock-key", name: "Clock Key", path: projectDir });
    creds.saveExpoAuth({ kind: "token", token: TOKEN });
    creds.saveAppleAuth({ kind: "asc", keyId: "KEYID12", issuerId: "issuer-id-value", p8: P8 });
    creds.setMcpSubmitAllowed("clock-key", true);
    const stub = join(root, "eas-stub.sh");
    const seen = join(root, "asc-seen.txt");
    writeFileSync(
      stub,
      `#!/bin/sh\nstat -c '%a' "$EXPO_ASC_API_KEY_PATH" > ${JSON.stringify(seen)}\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(stub, 0o755);
    process.env.HOMEBASE_EXPO_EAS_BIN = stub;
    const job = eas.startExpoSubmit({
      projectId: "clock-key",
      buildId: "latest",
      who: "owner",
      source: "gui",
      mcp: false,
      ownerGui: true,
      confirm: true,
    });
    for (let i = 0; i < 40 && eas.readExpoJob(job.id)?.state === "running"; i++) {
      await Bun.sleep(50);
    }
    expect(readFileSync(seen, "utf8").trim()).toBe("600");
    expect(existsSync(join(process.env.HOMEBASE_EXPO_DIR!, "asc.p8"))).toBe(false);
    const leftovers = readdirSync(process.env.HOMEBASE_EXPO_DIR!).filter((name) => name.startsWith("asc-"));
    expect(leftovers).toEqual([]);
    delete process.env.HOMEBASE_EXPO_EAS_BIN;
  });

  test("a symlinked vault key is refused and status is unhealthy", () => {
    creds.saveExpoAuth({ kind: "token", token: TOKEN });
    const key = join(process.env.HOMEBASE_EXPO_DIR!, "vault.key");
    const real = join(process.env.HOMEBASE_EXPO_DIR!, "vault.key.real");
    writeFileSync(real, readFileSync(key), { mode: 0o600 });
    const { unlinkSync } = require("node:fs") as typeof import("node:fs");
    unlinkSync(key);
    symlinkSync(real, key);
    const status = creds.expoCredentialStatus();
    expect(status.healthy).toBe(false);
    expect(status.slots.expoToken.saved).toBe(false);
    expect(lstatSync(key).isSymbolicLink()).toBe(true);
  });

  test("tampered ciphertext reports an error instead of an empty store", () => {
    creds.saveExpoAuth({ kind: "token", token: TOKEN });
    const path = join(process.env.HOMEBASE_EXPO_DIR!, "credentials.enc");
    writeFileSync(path, "{\"v\":1,\"iv\":\"AAAA\",\"tag\":\"AAAA\",\"ct\":\"AAAA\"}\n", { mode: 0o600 });
    chmodSync(path, 0o600);
    const status = creds.expoCredentialStatus();
    expect(status.healthy).toBe(false);
    expect(status.error || "").toMatch(/unhealthy|authentication|credential/i);
    expect(() => creds.expoSecretsForRunner("clock")).toThrow();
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
