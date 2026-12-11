import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootControlPlane } from "../../src/boot_order";
import { RUNTIME_DIR } from "../../src/config";
import { describe, expect, test } from "bun:test";
import {
  _setVaultKeyPathForTests,
  bootSecretsVault,
  clearCursorApiKey,
  cursorApiKeyConfigured,
  decryptSecret,
  encryptSecret,
  getCursorCredentialsMeta,
  isValidSecretHint,
  loadCursorApiKey,
  sanitizeCursorApiKey,
  secretDisplayHint,
  setCursorApiKey,
  probeCursorApiKeyExchange,
  callbackAuthEnvSet,
  clearCallbackAuth,
  getCallbackAuthMeta,
  importCallbackAuthFromEnvIfNeeded,
  loadCallbackAuthFromVault,
  setCallbackAuth,
} from "../../src/secrets_vault";

describe("secrets_vault", () => {
  test("encrypt/decrypt round-trip", () => {
    const blob = encryptSecret("hello-secret");
    expect(decryptSecret(blob)).toBe("hello-secret");
    expect(decryptSecret("not-json")).toBeNull();
  });

  test("decrypt accepts legacy blobs that omit v", () => {
    const withV = JSON.parse(encryptSecret("legacy-ok")) as {
      v: number;
      iv: string;
      tag: string;
      ct: string;
    };
    const legacy = JSON.stringify({ iv: withV.iv, tag: withV.tag, ct: withV.ct });
    expect(decryptSecret(legacy)).toBe("legacy-ok");
    expect(decryptSecret(JSON.stringify({ ...withV, v: 99 }))).toBeNull();
  });

  test("secretDisplayHint never returns full secret", () => {
    expect(secretDisplayHint("short")).toBe("••••••••");
    expect(secretDisplayHint("12345678901")).toBe("••••••••"); // 11 < 12
    const long = "sk-abcdefghijklmnopqrstuvwxyz";
    const hint = secretDisplayHint(long);
    expect(hint).toBe("sk-a••••wxyz");
    expect(hint).not.toBe(long);
    expect(hint.includes(long.slice(4, -4))).toBe(false);
    expect(isValidSecretHint(hint)).toBe(true);
    expect(isValidSecretHint(long)).toBe(false);
  });

  test("cursor api key set and clear", () => {
    const prev = process.env.CURSOR_API_KEY;
    delete process.env.CURSOR_API_KEY;
    try {
      const meta = setCursorApiKey("sk-test-key-long-enough");
      expect(cursorApiKeyConfigured()).toBe(true);
      expect(loadCursorApiKey()).toBe("sk-test-key-long-enough");
      expect(meta.hint).toBe("sk-t••••ough");
      expect(getCursorCredentialsMeta()).toEqual({
        configured: true,
        hint: "sk-t••••ough",
        source: "vault",
        keyLoaded: true,
        envSet: true,
      });
      clearCursorApiKey();
      // env cleared; file gone — may still be false
      expect(cursorApiKeyConfigured()).toBe(false);
      expect(getCursorCredentialsMeta()).toEqual({
        configured: false,
        hint: null,
        source: "none",
        keyLoaded: false,
        envSet: false,
      });
    } finally {
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
      try {
        clearCursorApiKey();
      } catch {
        /* ignore */
      }
      if (prev) process.env.CURSOR_API_KEY = prev;
    }
  });

  test("sanitizeCursorApiKey strips trailing spaces and zero-width paste junk", () => {
    expect(sanitizeCursorApiKey("  grok_abc123def4567969  \n")).toBe("grok_abc123def4567969");
    expect(sanitizeCursorApiKey("\uFEFFgrok_abc\u200B123\u00A0")).toBe("grok_abc123");
    expect(sanitizeCursorApiKey("crsr_x\t\t")).toBe("crsr_x");
  });

  test("setCursorApiKey persists sanitized key (no trailing whitespace)", () => {
    const prev = process.env.CURSOR_API_KEY;
    try {
      clearCursorApiKey();
      setCursorApiKey("  grok_paste-with-trail-7969\n");
      expect(loadCursorApiKey()).toBe("grok_paste-with-trail-7969");
      expect(getCursorCredentialsMeta().hint).toBe("grok••••7969");
    } finally {
      try {
        clearCursorApiKey();
      } catch {
        /* ignore */
      }
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
    }
  });

  test("vault Cursor key wins over a stale CURSOR_API_KEY env override", () => {
    const prev = process.env.CURSOR_API_KEY;
    try {
      clearCursorApiKey();
      process.env.CURSOR_API_KEY = "crsr_stale-env-override-zzzz";
      expect(loadCursorApiKey()).toBe("crsr_stale-env-override-zzzz");
      expect(getCursorCredentialsMeta().source).toBe("env");
      setCursorApiKey("grok_vault-key-wins-over-env-7969");
      expect(loadCursorApiKey()).toBe("grok_vault-key-wins-over-env-7969");
      expect(getCursorCredentialsMeta().source).toBe("vault");
      expect(getCursorCredentialsMeta().hint).toBe("grok••••7969");
      // Simulate systemd leftover env after a restart: vault must still win.
      process.env.CURSOR_API_KEY = "crsr_stale-env-override-zzzz";
      expect(loadCursorApiKey()).toBe("grok_vault-key-wins-over-env-7969");
    } finally {
      try {
        clearCursorApiKey();
      } catch {
        /* ignore */
      }
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
    }
  });

  test("callback auth set/clear never returns plaintext; env is only a boolean warning", () => {
    const prev = process.env.HOMEBASE_CALLBACK_AUTH;
    delete process.env.HOMEBASE_CALLBACK_AUTH;
    try {
      clearCallbackAuth();
      expect(getCallbackAuthMeta()).toEqual({
        configured: false,
        hint: null,
        envSet: false,
      });
      const secret = "Bearer vault-callback-token-long";
      const meta = setCallbackAuth(secret);
      expect(meta.configured).toBe(true);
      expect(meta.hint).toBe("Bear••••long");
      expect(meta.envSet).toBe(false);
      expect(JSON.stringify(meta)).not.toContain(secret);
      expect(loadCallbackAuthFromVault()).toBe(secret);
      expect(getCallbackAuthMeta().hint).not.toBe(secret);

      process.env.HOMEBASE_CALLBACK_AUTH = "Bearer leftover-env-token-zzzz";
      const warned = getCallbackAuthMeta();
      expect(warned.envSet).toBe(true);
      expect(callbackAuthEnvSet()).toBe(true);
      expect(JSON.stringify(warned)).not.toContain("leftover-env-token");
      expect(JSON.stringify(warned)).not.toContain(secret);
      // env is not used as the vault value
      expect(loadCallbackAuthFromVault()).toBe(secret);

      clearCallbackAuth();
      expect(getCallbackAuthMeta()).toEqual({
        configured: false,
        hint: null,
        envSet: true,
      });
    } finally {
      try {
        clearCallbackAuth();
      } catch {
        /* ignore */
      }
      if (prev === undefined) delete process.env.HOMEBASE_CALLBACK_AUTH;
      else process.env.HOMEBASE_CALLBACK_AUTH = prev;
    }
  });

  test("one-time env import fills an empty vault and does not overwrite an existing one", () => {
    const prev = process.env.HOMEBASE_CALLBACK_AUTH;
    try {
      clearCallbackAuth();
      process.env.HOMEBASE_CALLBACK_AUTH = "Bearer import-me-token-aaaa";
      const first = importCallbackAuthFromEnvIfNeeded();
      expect(first).toEqual({ imported: true, envSet: true });
      expect(loadCallbackAuthFromVault()).toBe("Bearer import-me-token-aaaa");

      process.env.HOMEBASE_CALLBACK_AUTH = "Bearer should-not-overwrite-bbbb";
      const second = importCallbackAuthFromEnvIfNeeded();
      expect(second).toEqual({ imported: false, envSet: true });
      expect(loadCallbackAuthFromVault()).toBe("Bearer import-me-token-aaaa");
    } finally {
      try {
        clearCallbackAuth();
      } catch {
        /* ignore */
      }
      if (prev === undefined) delete process.env.HOMEBASE_CALLBACK_AUTH;
      else process.env.HOMEBASE_CALLBACK_AUTH = prev;
    }
  });

  test("an 8-byte vault key is refused at boot and stays byte-identical", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-vault-bad-"));
    const path = join(dir, "secrets_vault.key");
    const bad = Buffer.from("12345678");
    writeFileSync(path, bad, { mode: 0o600 });
    const before = readFileSync(path);
    _setVaultKeyPathForTests(path);
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((part) => String(part)).join(" "));
    };
    try {
      expect(() => bootSecretsVault()).toThrow(/8 bytes, not 32/);
      expect(Buffer.compare(readFileSync(path), before)).toBe(0);
      expect(readFileSync(path).equals(bad)).toBe(true);
      expect(errors.some((line) => line.includes("8 bytes, not 32") && line.includes("unchanged"))).toBe(
        true,
      );
    } finally {
      console.error = orig;
      _setVaultKeyPathForTests(null);
    }
  });

  test("a missing vault key is created with mode 600, and a later boot decrypts with that same key", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-vault-new-"));
    const path = join(dir, "secrets_vault.key");
    _setVaultKeyPathForTests(path);
    try {
      bootSecretsVault();
      const created = readFileSync(path);
      expect(created.length).toBe(32);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const blob = encryptSecret("kept-across-restart");
      const afterEncrypt = readFileSync(path);
      expect(Buffer.compare(afterEncrypt, created)).toBe(0);
      bootSecretsVault();
      expect(Buffer.compare(readFileSync(path), created)).toBe(0);
      expect(decryptSecret(blob)).toBe("kept-across-restart");
    } finally {
      _setVaultKeyPathForTests(null);
    }
  });

  test("a bad vault key is refused before hook_secret or sudo-askpass are created", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-vault-boot-"));
    const path = join(dir, "secrets_vault.key");
    writeFileSync(path, Buffer.from("12345678"), { mode: 0o600 });
    const secretPath = join(RUNTIME_DIR, "hook_secret");
    const askpassPath = join(RUNTIME_DIR, "sudo-askpass");
    const secretBefore = existsSync(secretPath) ? readFileSync(secretPath) : null;
    const askpassBefore = existsSync(askpassPath) ? readFileSync(askpassPath) : null;
    _setVaultKeyPathForTests(path);
    try {
      expect(() => bootControlPlane()).toThrow(/8 bytes, not 32/);
      const secretAfter = existsSync(secretPath) ? readFileSync(secretPath) : null;
      const askpassAfter = existsSync(askpassPath) ? readFileSync(askpassPath) : null;
      expect(secretAfter === null ? secretBefore === null : secretBefore !== null && secretAfter.equals(secretBefore)).toBe(
        true,
      );
      expect(askpassAfter === null ? askpassBefore === null : askpassBefore !== null && askpassAfter.equals(askpassBefore)).toBe(
        true,
      );
    } finally {
      _setVaultKeyPathForTests(null);
    }
  });
});
