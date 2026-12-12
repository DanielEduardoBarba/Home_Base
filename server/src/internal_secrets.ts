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
import { RUNTIME_DIR, currentRuntimeDir, ensureRuntimeDirs } from "./config";
import { removeOwnerRunSecret, writeOwnerRunSecret, type RunSecretOwner } from "./run_secret_store";

function adminPath(): string {
  return join(currentRuntimeDir(), "hook_secret");
}
const GATE_PATH = join(RUNTIME_DIR, "gate_secret");
const RUN_DIR = join(RUNTIME_DIR, "hook_run_secrets");
/** A few hours: a hung run that skipped cleanup must not leave a usable secret overnight. */
export const RUN_TTL_MS = 4 * 60 * 60 * 1000;

export function ensureAdminSecret(): string {
  ensureRuntimeDirs();
  mkdirSync(currentRuntimeDir(), { recursive: true });
  if (existsSync(adminPath())) {
    const val = readFileSync(adminPath(), "utf8").trim();
    if (val) return val;
  }
  const val = randomBytes(24).toString("hex");
  writeFileSync(adminPath(), val, { mode: 0o600 });
  try {
    chmodSync(adminPath(), 0o600);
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
  /** Set when the raw secret file lives in the worker user's own folder (removed when the run ends). */
  owner?: RunSecretOwner;
};

function runFile(id: string): string {
  return join(RUN_DIR, `${id}.json`);
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

export function mintRunHookSecret(input: {
  cwd: string;
  botId?: string;
  now?: number;
  ttlMs?: number;
  /**
   * The user the SDK worker (and so hb-hook-approve) runs as. With it, the raw secret
   * is stored under that user's ~/.homebase/run-secrets (0700, file 0600), not in the
   * root-only .runtime. The verifying record always stays in .runtime.
   */
  owner?: RunSecretOwner;
}): RunHookAuth {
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
  const ownerFile = input.owner ? writeOwnerRunSecret(input.owner, id, secret) : "";
  const rec: RunHookAuth = {
    id,
    secret,
    file: ownerFile || join(RUN_DIR, id), // raw secret only — hb-hook-approve reads this verbatim
    ...(input.owner ? { owner: { uid: input.owner.uid, gid: input.owner.gid, name: input.owner.name, home: input.owner.home } } : {}),
    cwd: resolve(input.cwd),
    ...(input.botId ? { botId: input.botId } : {}),
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? RUN_TTL_MS),
  };
  if (!ownerFile) writeFileSync(rec.file, rec.secret, { mode: 0o600 });
  writeFileSync(runFile(id), JSON.stringify({ ...rec, file: rec.file }) + "\n", { mode: 0o600 });
  try {
    if (!ownerFile) chmodSync(rec.file, 0o600);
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

/** End of a run: drop the verifying record and the raw secret file (also the per-user one). */
export function revokeRunHookSecret(id: string): void {
  if (!/^[a-f0-9]{16,64}$/.test(id)) return;
  try {
    const rec = JSON.parse(readFileSync(runFile(id), "utf8")) as RunHookAuth;
    if (rec?.owner && rec.file) removeOwnerRunSecret(rec.owner, rec.file);
  } catch {
    /* no record */
  }
  for (const p of [runFile(id), join(RUN_DIR, id)]) {
    try {
      unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
}

/** The id inside a run secret file path (…/<id>), or "". */
export function runSecretIdFromFile(file: string): string {
  const base = String(file || "").split("/").pop() || "";
  return /^[a-f0-9]{16,64}$/.test(base) ? base : "";
}

/** Boot: drop expired records and their raw files (including per-user ones). */
/**
 * Drop run secrets that have no live run (ids in `liveIds`) or that have expired.
 * At boot there are no live runs, so pass an empty set to drop every leftover.
 */
export function sweepRunHookSecrets(now = Date.now(), liveIds: Iterable<string> = []): number {
  if (!existsSync(RUN_DIR)) return 0;
  const live = new Set(liveIds);
  let n = 0;
  const names = readdirSync(RUN_DIR);
  const ids = new Set<string>();
  for (const name of names) {
    if (name.endsWith(".json")) ids.add(name.slice(0, -5));
    else if (/^[a-f0-9]{16,64}$/.test(name)) ids.add(name);
  }
  for (const id of ids) {
    if (live.has(id)) {
      try {
        const rec = JSON.parse(readFileSync(runFile(id), "utf8")) as RunHookAuth;
        if (rec?.expiresAt && rec.expiresAt > now) continue;
      } catch {
        /* unreadable or missing record: drop */
      }
    }
    revokeRunHookSecret(id);
    n++;
  }
  return n;
}

export function revokeRunHookSecretsForCwd(cwd: string): void {
  const abs = resolve(cwd);
  if (!existsSync(RUN_DIR)) return;
  for (const name of readdirSync(RUN_DIR)) {
    if (!name.endsWith(".json")) continue;
    try {
      const rec = JSON.parse(readFileSync(join(RUN_DIR, name), "utf8")) as RunHookAuth;
      if (rec?.cwd && resolve(rec.cwd) === abs) revokeRunHookSecret(name.slice(0, -5));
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
