/**
 * 1.27 (H7) — separate secrets for hook-approve, the connector gate, and
 * the admin loopback endpoints (sudo-prompt, sudo-release, deploy-progress,
 * notify).
 *
 * The historical file `.runtime/hook_secret` stays the admin key (sudo
 * askpass already points at it). Hook-approve uses a per-run secret that is
 * never that file, is never written into a bot workspace, and is rejected by
 * the admin endpoints. Gate tokens are HMAC'd with a third key.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";

const ADMIN_PATH = join(RUNTIME_DIR, "hook_secret");
const GATE_PATH = join(RUNTIME_DIR, "gate_secret");
const RUN_DIR = join(RUNTIME_DIR, "hook_run_secrets");
const RUN_TTL_MS = 24 * 60 * 60 * 1000;

export function ensureAdminSecret(): string {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  if (existsSync(ADMIN_PATH)) {
    const val = readFileSync(ADMIN_PATH, "utf8").trim();
    if (val) return val;
  }
  const val = randomBytes(24).toString("hex");
  writeFileSync(ADMIN_PATH, val, { mode: 0o600 });
  try {
    chmodSync(ADMIN_PATH, 0o600);
  } catch {
    /* best effort */
  }
  return val;
}

export function verifyAdminSecret(provided: string): boolean {
  const expected = ensureAdminSecret();
  const a = Buffer.from(String(provided || ""));
  const b = Buffer.from(expected);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export function ensureGateSecret(): string {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  if (existsSync(GATE_PATH)) {
    const val = readFileSync(GATE_PATH, "utf8").trim();
    if (val) return val;
  }
  let val = randomBytes(24).toString("hex");
  // Never reuse the admin secret (a leftover copy or a race).
  if (val === ensureAdminSecret()) val = randomBytes(24).toString("hex");
  writeFileSync(GATE_PATH, val, { mode: 0o600 });
  try {
    chmodSync(GATE_PATH, 0o600);
  } catch {
    /* best effort */
  }
  return val;
}

export type RunHookAuth = {
  id: string;
  secret: string;
  file: string;
  cwd: string;
  botId?: string;
  createdAt: number;
  expiresAt: number;
};

function runFile(id: string): string {
  return join(RUN_DIR, `${id}.json`);
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

export function mintRunHookSecret(input: { cwd: string; botId?: string; now?: number; ttlMs?: number }): RunHookAuth {
  ensureRuntimeDirs();
  mkdirSync(RUN_DIR, { recursive: true });
  try {
    chmodSync(RUN_DIR, 0o700);
  } catch {
    /* best effort */
  }
  const now = input.now ?? Date.now();
  const id = randomBytes(16).toString("hex");
  const secret = randomBytes(24).toString("hex");
  // A run secret must never equal the admin or gate keys (even by chance).
  if (secret === ensureAdminSecret() || secret === ensureGateSecret()) {
    return mintRunHookSecret(input);
  }
  const rec: RunHookAuth = {
    id,
    secret,
    file: join(RUN_DIR, id), // raw secret only — hb-hook-approve reads this verbatim
    cwd: resolve(input.cwd),
    ...(input.botId ? { botId: input.botId } : {}),
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? RUN_TTL_MS),
  };
  writeFileSync(rec.file, rec.secret, { mode: 0o600 });
  writeFileSync(runFile(id), JSON.stringify({ ...rec, file: rec.file }) + "\n", { mode: 0o600 });
  try {
    chmodSync(rec.file, 0o600);
    chmodSync(runFile(id), 0o600);
  } catch {
    /* best effort */
  }
  return rec;
}

export function verifyRunHookSecret(provided: string): RunHookAuth | null {
  const want = String(provided || "").trim();
  if (!want) return null;
  if (!existsSync(RUN_DIR)) return null;
  const now = Date.now();
  try {
    for (const name of readdirSync(RUN_DIR)) {
      if (!name.endsWith(".json")) continue;
      const p = join(RUN_DIR, name);
      try {
        const rec = JSON.parse(readFileSync(p, "utf8")) as RunHookAuth;
        if (!rec?.secret || rec.expiresAt <= now) {
          if (rec?.expiresAt && rec.expiresAt <= now) {
            try {
              unlinkSync(p);
            } catch {
              /* ignore */
            }
          }
          continue;
        }
        if (safeEqualHex(rec.secret, want)) return { ...rec, file: p };
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function revokeRunHookSecret(id: string): void {
  try {
    unlinkSync(runFile(id));
  } catch {
    /* ignore */
  }
}

export function revokeRunHookSecretsForCwd(cwd: string): void {
  const abs = resolve(cwd);
  if (!existsSync(RUN_DIR)) return;
  for (const name of readdirSync(RUN_DIR)) {
    if (!name.endsWith(".json")) continue;
    try {
      const rec = JSON.parse(readFileSync(join(RUN_DIR, name), "utf8")) as RunHookAuth;
      if (rec?.cwd && resolve(rec.cwd) === abs) unlinkSync(join(RUN_DIR, name));
    } catch {
      /* ignore */
    }
  }
}

export function isRunHookSecretFile(path: string, cwd: string): boolean {
  const file = resolve(path);
  const root = resolve(cwd);
  if (file === root || file.startsWith(`${root}/`)) return false;
  return file.startsWith(resolve(RUN_DIR) + "/") || file.startsWith(resolve(RUNTIME_DIR) + "/");
}

export function _resetRunHookSecretsForTests(): void {
  if (!existsSync(RUN_DIR)) return;
  for (const name of readdirSync(RUN_DIR)) {
    try {
      rmSync(join(RUN_DIR, name), { force: true });
    } catch {
      /* ignore */
    }
  }
}
