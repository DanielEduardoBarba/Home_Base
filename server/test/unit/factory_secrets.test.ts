/**
 * Phase 4 Factory secrets: encryption at rest, metadata without values,
 * DevCon1 production refusal, rotate, usage log, and human-only routes.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { HttpError } from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { RUNTIME_DIR } from "../../src/config";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { EVALUATE_FLOOR_ACTION_CALL_SITES } from "../../src/factory/policy";
import {
  FACTORY_SECRETS_POLICY_CALL_SITE,
  _factorySecretPathsForTests,
  _resetFactorySecretsForTests,
  copyFactorySecretExternal,
  generateFactorySecret,
  injectFactorySecrets,
  listFactorySecrets,
  rotateFactorySecret,
  setFactorySecret,
} from "../../src/factory/secrets";
import { applySettingsPatch } from "../../src/factory/settings";
import { redactSecrets } from "../../src/redact";
import { decryptSecret } from "../../src/secrets_vault";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const actor = { type: "human" as const, id: "owner" };
const PASSWORD = "Factory-secrets-route-ok-1!";
const SENTINEL = "sk-factorytestsecretvalue123456";
const FORBIDDEN_KEYS = [
  "value",
  "hint",
  "length",
  "hash",
  "secret",
  "blob",
  "plaintext",
  "password",
  "ciphertext",
];

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _resetFactorySecretsForTests();
  _setFactoryInstanceForTests(false);
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

function floor(opts: { on?: boolean; devcon?: boolean } = {}) {
  const created = createFloor({
    name: "Secrets floor",
    idea: "phase 4 secrets",
    createdBy: actor,
    isDevcon1: opts.devcon !== false,
  });
  if (opts.on === false) return created;
  return applySettingsPatch(created.id, { phase4Enabled: true }, { actor });
}

function statusOf(fn: () => unknown): number {
  try {
    fn();
  } catch (err) {
    return err instanceof HttpError ? err.status : 0;
  }
  return 0;
}

function paths() {
  return _factorySecretPathsForTests();
}

function storedPlain(floorId: string, environment: string, name: string): string {
  const store = JSON.parse(readFileSync(paths().values, "utf8")) as {
    floors: Record<string, Record<string, Record<string, { blob: string }>>>;
  };
  const blob = store.floors[floorId]?.[environment]?.[name]?.blob;
  expect(typeof blob).toBe("string");
  const plain = decryptSecret(blob!);
  expect(plain).toBeTruthy();
  return plain!;
}

function assertNoForbiddenKeys(value: unknown, seen = new Set<object>()): void {
  if (!value || typeof value !== "object") return;
  if (seen.has(value as object)) return;
  seen.add(value as object);
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item, seen);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    expect(FORBIDDEN_KEYS).not.toContain(key);
    assertNoForbiddenKeys(child, seen);
  }
}

function assertAbsent(text: string, plain: string): void {
  expect(text.includes(plain)).toBe(false);
}

async function cookieHeaders() {
  const session = await auth.issueJwt({ kind: "session", subject: "owner" });
  const csrf = "csrf-factory-secrets";
  return {
    "content-type": "application/json",
    cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
    origin: "http://127.0.0.1",
    [CSRF_HEADER]: csrf,
  };
}

describe("factory secrets at rest", () => {
  test("a generated value is encrypted and missing from the file, metadata, and response", () => {
    const created = floor();
    const result = generateFactorySecret({
      floorId: created.id,
      actor,
      name: "DB_PASSWORD",
      environment: "test",
      kind: "db_password",
    });
    const plain = storedPlain(created.id, "test", "DB_PASSWORD");
    const values = readFileSync(paths().values, "utf8");
    const meta = readFileSync(paths().metadata, "utf8");
    const response = JSON.stringify(result);

    assertAbsent(values, plain);
    assertAbsent(meta, plain);
    assertAbsent(response, plain);
    expect(values).not.toBe(plain);
    expect(statSync(paths().values).mode & 0o777).toBe(0o600);
    expect(statSync(paths().metadata).mode & 0o777).toBe(0o600);
    assertNoForbiddenKeys(result);
    assertNoForbiddenKeys(JSON.parse(meta));
    expect(result.ref.name).toBe("DB_PASSWORD");
    expect(result.ref.environment).toBe("test");
    expect(result.ref.location.store).toBe("homebase_vault");
    expect(result.ref.createdBy).toEqual({ type: "human", id: "owner" });
    expect(typeof result.ref.createdAt).toBe("number");
    expect(result.ref.rotatedAt).toBeUndefined();
    expect(redactSecrets(`leak ${plain}`)).not.toContain(plain);
    expect(redactSecrets(`leak ${plain}`)).toContain("[factory secret DB_PASSWORD]");

    const listed = listFactorySecrets({ floorId: created.id, actor });
    assertNoForbiddenKeys(listed);
    assertAbsent(JSON.stringify(listed), plain);
  });

  test("a human-entered provider key is stored once and never echoed", () => {
    const created = floor();
    const result = setFactorySecret({
      floorId: created.id,
      actor,
      name: "PROVIDER_KEY",
      environment: "staging",
      value: SENTINEL,
    });
    const values = readFileSync(paths().values, "utf8");
    const meta = readFileSync(paths().metadata, "utf8");
    const ledger = readFileSync(join(RUNTIME_DIR, "factory", "ledger", `${created.id}.jsonl`), "utf8");
    assertAbsent(values, SENTINEL);
    assertAbsent(meta, SENTINEL);
    assertAbsent(JSON.stringify(result), SENTINEL);
    assertAbsent(ledger, SENTINEL);
    assertNoForbiddenKeys(result);
    assertNoForbiddenKeys(JSON.parse(meta));
    expect(storedPlain(created.id, "staging", "PROVIDER_KEY")).toBe(SENTINEL);

    const rows = readEntries(created.id).filter((entry) => entry.kind === "secret_ref");
    expect(rows.length).toBeGreaterThan(0);
    const row = rows[rows.length - 1]!;
    expect(row.data?.name).toBe("PROVIDER_KEY");
    expect(row.data?.environment).toBe("staging");
    expect(row.data?.location).toMatchObject({ store: "homebase_vault" });
    expect(typeof row.data?.createdAt).toBe("number");
    expect(row.data?.createdBy).toMatchObject({ type: "human", id: "owner" });
    expect(row.data?.value).toBeUndefined();
    expect(redactSecrets(`token ${SENTINEL}`)).not.toContain(SENTINEL);
  });

  test("the same name on another floor or environment is a different key", () => {
    const first = floor();
    const second = floor();
    generateFactorySecret({
      floorId: first.id,
      actor,
      name: "DB_PASSWORD",
      environment: "test",
      kind: "db_password",
    });
    generateFactorySecret({
      floorId: first.id,
      actor,
      name: "DB_PASSWORD",
      environment: "staging",
      kind: "db_password",
    });
    generateFactorySecret({
      floorId: second.id,
      actor,
      name: "DB_PASSWORD",
      environment: "test",
      kind: "db_password",
    });
    const testPlain = storedPlain(first.id, "test", "DB_PASSWORD");
    const stagingPlain = storedPlain(first.id, "staging", "DB_PASSWORD");
    const otherPlain = storedPlain(second.id, "test", "DB_PASSWORD");
    expect(testPlain).not.toBe(stagingPlain);
    expect(testPlain).not.toBe(otherPlain);
    expect(statusOf(() =>
      generateFactorySecret({
        floorId: first.id,
        actor,
        name: "DB_PASSWORD",
        environment: "test",
        kind: "db_password",
      }),
    )).toBe(409);
  });
});

describe("factory secrets policy", () => {
  test("phase 4 off refuses generate, rotate, set, list, and inject", () => {
    const created = floor({ on: false });
    const input = {
      floorId: created.id,
      actor,
      name: "DB_PASSWORD",
      environment: "test" as const,
      kind: "db_password" as const,
      value: SENTINEL,
    };
    expect(statusOf(() => generateFactorySecret(input))).toBe(403);
    expect(statusOf(() => setFactorySecret(input))).toBe(403);
    expect(statusOf(() => rotateFactorySecret(input))).toBe(403);
    expect(statusOf(() => listFactorySecrets({ floorId: created.id, actor }))).toBe(403);
    expect(statusOf(() =>
      injectFactorySecrets({ floorId: created.id, actor, environment: "test" }),
    )).toBe(403);
    expect(existsSync(paths().values)).toBe(false);
    expect(existsSync(paths().metadata)).toBe(false);
    expect(existsSync(paths().usage)).toBe(false);
    expect(EVALUATE_FLOOR_ACTION_CALL_SITES).toContain(FACTORY_SECRETS_POLICY_CALL_SITE);
  });

  test("production is refused on a DevCon1 Floor and allowed on a product Floor", () => {
    const devcon = floor();
    let reason = "";
    try {
      generateFactorySecret({
        floorId: devcon.id,
        actor,
        name: "DB_PASSWORD",
        environment: "production",
        kind: "db_password",
      });
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(403);
      reason = (err as HttpError).message;
    }
    expect(reason).toMatch(/production/);
    expect(reason).toMatch(/DevCon1/);
    expect(existsSync(paths().values)).toBe(false);

    const product = floor({ devcon: false });
    const result = generateFactorySecret({
      floorId: product.id,
      actor,
      name: "DB_PASSWORD",
      environment: "production",
      kind: "db_password",
    });
    expect(result.ref.environment).toBe("production");
    const plain = storedPlain(product.id, "production", "DB_PASSWORD");
    assertAbsent(JSON.stringify(result), plain);
    const store = JSON.parse(readFileSync(paths().values, "utf8")) as {
      floors: Record<string, Record<string, unknown>>;
    };
    expect(store.floors[devcon.id]?.production).toBeUndefined();
  });

  test("an unscoped list refuses when a DevCon1 Floor would include a production secret", async () => {
    const product = floor({ devcon: false });
    generateFactorySecret({
      floorId: product.id,
      actor,
      name: "DB_PASSWORD",
      environment: "test",
      kind: "db_password",
    });
    generateFactorySecret({
      floorId: product.id,
      actor,
      name: "WEBHOOK_SECRET",
      environment: "staging",
      kind: "webhook_secret",
    });
    generateFactorySecret({
      floorId: product.id,
      actor,
      name: "SIGNING_KEY",
      environment: "production",
      kind: "signing_key",
    });

    const open = listFactorySecrets({ floorId: product.id, actor });
    expect(open.secrets.map((ref) => ref.environment).sort()).toEqual([
      "production",
      "staging",
      "test",
    ]);

    const flipped = applySettingsPatch(
      product.id,
      { isDevcon1: true, phase4Enabled: true },
      { actor },
    );
    expect(flipped.isDevcon1).toBe(true);
    expect(flipped.settings.phase4Enabled).toBe(true);

    let reason = "";
    try {
      listFactorySecrets({ floorId: product.id, actor });
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(403);
      reason = (err as HttpError).message;
    }
    expect(reason).toMatch(/production/);
    expect(reason).toMatch(/DevCon1/);

    const headers = await cookieHeaders();
    const denied = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${product.id}/secrets`, { headers }),
    );
    expect(denied.status).toBe(403);
    const deniedText = await denied.text();
    expect(deniedText).toMatch(/production/);
    expect(deniedText).toMatch(/DevCon1/);

    const testOnly = listFactorySecrets({
      floorId: product.id,
      actor,
      environment: "test",
    });
    expect(testOnly.secrets.map((ref) => ref.environment)).toEqual(["test"]);
    expect(testOnly.secrets.map((ref) => ref.name)).toEqual(["DB_PASSWORD"]);

    const listed = await app.request(
      new Request(
        `http://127.0.0.1/api/factory/floors/${product.id}/secrets?environment=staging`,
        { headers },
      ),
    );
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { secrets: Array<{ environment: string; name: string }> };
    expect(listedBody.secrets.map((ref) => ref.environment)).toEqual(["staging"]);
    expect(listedBody.secrets.map((ref) => ref.name)).toEqual(["WEBHOOK_SECRET"]);

    expect(
      statusOf(() =>
        listFactorySecrets({ floorId: product.id, actor, environment: "production" }),
      ),
    ).toBe(403);

    const devcon = floor();
    generateFactorySecret({
      floorId: devcon.id,
      actor,
      name: "DB_PASSWORD",
      environment: "test",
      kind: "db_password",
    });
    const stillOpen = listFactorySecrets({ floorId: devcon.id, actor });
    expect(stillOpen.secrets.map((ref) => ref.environment)).toEqual(["test"]);
  });

  test("a bot cannot generate or inject, and reserved names are refused", () => {
    const created = floor();
    const bot = { type: "bot" as const, id: "floor-bot" };
    expect(statusOf(() =>
      generateFactorySecret({
        floorId: created.id,
        actor: bot,
        name: "DB_PASSWORD",
        environment: "test",
        kind: "db_password",
      }),
    )).toBe(403);
    expect(statusOf(() =>
      injectFactorySecrets({ floorId: created.id, actor: bot, environment: "test" }),
    )).toBe(403);
    expect(existsSync(paths().values)).toBe(false);
    expect(statusOf(() =>
      generateFactorySecret({
        floorId: created.id,
        actor,
        name: "PATH",
        environment: "test",
        kind: "db_password",
      }),
    )).toBe(400);
    expect(statusOf(() =>
      generateFactorySecret({
        floorId: created.id,
        actor,
        name: "DB_PASSWORD",
        environment: "test",
        kind: "stripe_live_key",
      }),
    )).toBe(400);
  });
});

describe("rotate, usage, and injection", () => {
  test("rotate replaces the value, sets rotatedAt, and only appends the usage log", () => {
    const created = floor();
    const generated = generateFactorySecret({
      floorId: created.id,
      actor,
      name: "SIGNING_KEY",
      environment: "test",
      kind: "signing_key",
    });
    const before = storedPlain(created.id, "test", "SIGNING_KEY");
    const usageBefore = readFileSync(paths().usage, "utf8");
    assertAbsent(usageBefore, before);
    expect(statSync(paths().usage).mode & 0o777).toBe(0o600);

    const rotated = rotateFactorySecret({
      floorId: created.id,
      actor,
      name: "SIGNING_KEY",
      environment: "test",
    });
    const after = storedPlain(created.id, "test", "SIGNING_KEY");
    const usageAfter = readFileSync(paths().usage, "utf8");
    expect(after).not.toBe(before);
    expect(rotated.ref.rotatedAt).toBeGreaterThanOrEqual(generated.ref.createdAt);
    expect(typeof rotated.ref.rotatedAt).toBe("number");
    assertAbsent(JSON.stringify(rotated), before);
    assertAbsent(JSON.stringify(rotated), after);
    assertAbsent(readFileSync(paths().values, "utf8"), before);
    assertAbsent(readFileSync(paths().values, "utf8"), after);
    expect(usageAfter.startsWith(usageBefore)).toBe(true);
    expect(usageAfter.length).toBeGreaterThan(usageBefore.length);
    assertAbsent(usageAfter, before);
    assertAbsent(usageAfter, after);

    const lines = usageAfter.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.action)).toEqual(["generate", "rotate"]);
    for (const line of lines) {
      expect(line.name).toBe("SIGNING_KEY");
      expect(line.environment).toBe("test");
      expect(line.actor).toEqual({ type: "human", id: "owner" });
      expect(typeof line.time).toBe("number");
      assertNoForbiddenKeys(line);
      assertAbsent(JSON.stringify(line), before);
      assertAbsent(JSON.stringify(line), after);
    }

    const rows = readEntries(created.id).filter((entry) => entry.kind === "secret_ref");
    expect(rows.length).toBe(2);
    const ledger = readFileSync(join(RUNTIME_DIR, "factory", "ledger", `${created.id}.jsonl`), "utf8");
    assertAbsent(ledger, before);
    assertAbsent(ledger, after);
    expect(rows[0]?.data?.createdBy).toMatchObject({ id: "owner" });
    expect(typeof rows[1]?.data?.rotatedAt).toBe("number");
  });

  test("a provider key is not rotated by the generator", () => {
    const created = floor();
    setFactorySecret({
      floorId: created.id,
      actor,
      name: "PROVIDER_KEY",
      environment: "test",
      value: SENTINEL,
    });
    const before = readFileSync(paths().values, "utf8");
    expect(statusOf(() =>
      rotateFactorySecret({
        floorId: created.id,
        actor,
        name: "PROVIDER_KEY",
        environment: "test",
      }),
    )).toBe(400);
    expect(readFileSync(paths().values, "utf8")).toBe(before);
    expect(storedPlain(created.id, "test", "PROVIDER_KEY")).toBe(SENTINEL);
  });

  test("inject returns env for deploy and records usage without an HTTP route", () => {
    const created = floor();
    generateFactorySecret({
      floorId: created.id,
      actor,
      name: "WEBHOOK_SECRET",
      environment: "staging",
      kind: "webhook_secret",
    });
    const plain = storedPlain(created.id, "staging", "WEBHOOK_SECRET");
    expect(listFactorySecrets({ floorId: created.id, actor }).secrets[0]?.lastUsedAt).toBeUndefined();
    const usageBefore = readFileSync(paths().usage, "utf8");
    const env = injectFactorySecrets({
      floorId: created.id,
      actor: { type: "system", id: "deploy" },
      environment: "staging",
    });
    expect(env.WEBHOOK_SECRET).toBe(plain);
    expect(Object.keys(env)).toEqual(["WEBHOOK_SECRET"]);
    const usageAfter = readFileSync(paths().usage, "utf8");
    expect(usageAfter.startsWith(usageBefore)).toBe(true);
    assertAbsent(usageAfter, plain);
    const last = JSON.parse(usageAfter.trim().split("\n").at(-1)!) as { action?: string; actor?: { id?: string } };
    expect(last.action).toBe("inject");
    expect(last.actor?.id).toBe("deploy");
    expect(listFactorySecrets({ floorId: created.id, actor }).secrets[0]?.lastUsedAt).toBeGreaterThan(0);

    const routes = readFileSync(new URL("../../src/factory/secrets_routes.ts", import.meta.url), "utf8");
    expect(routes).not.toContain("injectFactorySecrets");
    expect(routes).not.toContain("copyFactorySecretExternal");
    const src = readFileSync(new URL("../../src/factory/secrets.ts", import.meta.url), "utf8");
    expect(src).toContain("randomBytes");
    expect(src).toContain("function assertFactorySecretAllowed");
    expect(src).not.toMatch(/\bfetch\s*\(/);
  });

  test("the provider copy seam does not read or return a value", () => {
    const created = floor();
    generateFactorySecret({
      floorId: created.id,
      actor,
      name: "SESSION_KEY",
      environment: "test",
      kind: "session_key",
    });
    const plain = storedPlain(created.id, "test", "SESSION_KEY");
    const before = readFileSync(paths().values, "utf8");
    const copy = copyFactorySecretExternal({
      target: "eas",
      ...({ value: plain, hint: plain } as { target: string }),
    });
    expect(copy.implemented).toBe(false);
    expect(copy.copied).toBe(false);
    expect(copy.target).toBe("eas");
    expect(readFileSync(paths().values, "utf8")).toBe(before);
    assertAbsent(JSON.stringify(copy), plain);
    const github = copyFactorySecretExternal({ target: "github_actions" });
    expect(github.implemented).toBe(false);
    expect(github.target).toBe("github_actions");
  });
});

describe("factory secret routes", () => {
  test("a cookie session can generate and list metadata, and bearers cannot read values", async () => {
    const created = floor();
    const headers = await cookieHeaders();
    const posted = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/secrets/generate`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "INTERNAL_API_TOKEN",
          environment: "test",
          kind: "internal_api_token",
          actor: { type: "bot", id: "spoofed" },
        }),
      }),
    );
    expect(posted.status).toBe(200);
    const postedText = await posted.text();
    const postedBody = JSON.parse(postedText) as { ref?: { createdBy?: { id?: string } } };
    const plain = storedPlain(created.id, "test", "INTERNAL_API_TOKEN");
    assertAbsent(postedText, plain);
    assertNoForbiddenKeys(postedBody);
    expect(postedBody.ref?.createdBy?.id).toBe("owner");

    const listed = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/secrets`, { headers }),
    );
    expect(listed.status).toBe(200);
    const listedText = await listed.text();
    assertAbsent(listedText, plain);
    assertNoForbiddenKeys(JSON.parse(listedText));

    const { createBot } = await import("../../src/bots");
    const { mintRunHookSecret } = await import("../../src/internal_secrets");
    const { mintMcpToken } = await import("../../src/mcp_server");
    const bot = await createBot({ name: "factory-secret-bot", isTest: true });
    const run = mintRunHookSecret({ cwd: bot.workspacePath, botId: bot.id });
    const session = await auth.issueJwt({ kind: "session", subject: "owner" });
    const bearers = [
      `Bearer ${session.token}`,
      `Bearer ${mintMcpToken("factory-secrets").token}`,
      `Bearer ${run.secret}`,
      "Bearer bot-token",
    ];
    for (const authorization of bearers) {
      for (const path of [
        `/api/factory/floors/${created.id}/secrets`,
        `/api/factory/floors/${created.id}/secrets/generate`,
      ]) {
        const res = await app.request(
          new Request(`http://127.0.0.1${path}`, {
            method: path.endsWith("/generate") ? "POST" : "GET",
            headers: {
              authorization,
              "content-type": "application/json",
              cookie: headers.cookie,
              origin: "http://127.0.0.1",
            },
            body: path.endsWith("/generate")
              ? JSON.stringify({ name: "OTHER_TOKEN", environment: "test", kind: "internal_api_token" })
              : undefined,
          }),
        );
        expect([401, 403]).toContain(res.status);
        assertAbsent(await res.text(), plain);
      }
    }

    const open = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/secrets`),
    );
    expect(open.status).toBe(401);
    assertAbsent(await open.text(), plain);

    const inject = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/secrets/inject`, {
        method: "POST",
        headers,
        body: JSON.stringify({ environment: "test" }),
      }),
    );
    expect(inject.status).toBe(404);
    assertAbsent(await inject.text(), plain);
  });

  test("writes require cookie, CSRF, and same-origin, and the flag off is 403", async () => {
    const headers = await cookieHeaders();
    const off = floor({ on: false });
    const denied = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${off.id}/secrets`, { headers }),
    );
    expect(denied.status).toBe(403);
    expect(await denied.text()).toMatch(/phase 4 is off/);

    const created = floor();
    const noOrigin = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/secrets`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: headers.cookie,
          [CSRF_HEADER]: "csrf-factory-secrets",
        },
        body: JSON.stringify({ name: "PROVIDER_KEY", environment: "test", value: SENTINEL }),
      }),
    );
    expect(noOrigin.status).toBe(403);

    const evil = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/secrets`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: headers.cookie,
          origin: "https://evil.example",
          [CSRF_HEADER]: "csrf-factory-secrets",
        },
        body: JSON.stringify({ name: "PROVIDER_KEY", environment: "test", value: SENTINEL }),
      }),
    );
    expect(evil.status).toBe(403);
    expect(existsSync(paths().values)).toBe(false);

    const saved = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/secrets`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "PROVIDER_KEY", environment: "test", value: SENTINEL }),
      }),
    );
    expect(saved.status).toBe(200);
    const savedText = await saved.text();
    assertAbsent(savedText, SENTINEL);
    assertNoForbiddenKeys(JSON.parse(savedText));
    assertAbsent(readFileSync(paths().values, "utf8"), SENTINEL);
    assertAbsent(readFileSync(paths().metadata, "utf8"), SENTINEL);
  });
});
