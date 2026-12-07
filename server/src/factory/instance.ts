/**
 * Factory instance flag (§4.3 / F1-AC15).
 * On DevCon1's own Home Base every Floor is locked isDevcon1=true.
 * Elsewhere the flag defaults on at create but stays editable.
 *
 * Resolution order: test override → env → factory_instance.json → false.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";

const INSTANCE_PATH = () => join(RUNTIME_DIR, "factory_instance.json");
const ENV_KEY = "HOMEBASE_FACTORY_DEVCON1_INSTANCE";

let testOverride: boolean | null | undefined = undefined;

type InstanceFile = { isDevcon1Instance?: boolean };

function readInstanceFile(): boolean | null {
  ensureRuntimeDirs();
  const path = INSTANCE_PATH();
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as InstanceFile;
    if (raw && typeof raw.isDevcon1Instance === "boolean") {
      return raw.isDevcon1Instance;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function envFlag(): boolean | null {
  const raw = String(process.env[ENV_KEY] || "")
    .trim()
    .toLowerCase();
  if (!raw) return null;
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return null;
}

/** True when this Home Base install is DevCon1's own (Floor flag locked on). */
export function isDevcon1Instance(): boolean {
  if (testOverride !== undefined && testOverride !== null) return testOverride;
  if (testOverride === null) {
    // Explicit null = clear override and fall through (same as undefined for callers
    // that pass null to mean "use file/env").
  }
  const fromEnv = envFlag();
  if (fromEnv != null) return fromEnv;
  const fromFile = readInstanceFile();
  if (fromFile != null) return fromFile;
  return false;
}

/**
 * Test helper. Pass `true`/`false` to force; `null`/`undefined` clears the override.
 */
export function _setFactoryInstanceForTests(
  value: boolean | null | undefined,
): void {
  testOverride = value === undefined ? undefined : value;
}

/** Persist instance flag (ops / tests). Not a bot-facing write path. */
export function _writeFactoryInstanceForTests(isDevcon1: boolean): void {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const path = INSTANCE_PATH();
  const tmp = `${path}.${process.pid}.tmp`;
  const body: InstanceFile = { isDevcon1Instance: isDevcon1 };
  writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}
