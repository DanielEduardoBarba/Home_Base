#!/usr/bin/env bun
/**
 * Import a production Cursor API key into a checkout .runtime vault.
 * Prints metadata + exchange result only — never the key, its prefix, or its suffix.
 *
 * Paths come from flags or env. Nothing is hardcoded.
 *   --prod-runtime / HOMEBASE_PROD_RUNTIME
 *   --dev-runtime  / HOMEBASE_DEV_RUNTIME
 *   --owner        / HOMEBASE_DEV_OWNER   (optional chown user:group)
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from "fs";
import { join } from "path";
import { createDecipheriv, createCipheriv, randomBytes } from "crypto";
import { spawnSync } from "child_process";

function arg(flag, envName) {
  const i = process.argv.indexOf(flag);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  const fromEnv = process.env[envName];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  throw new Error(`pass ${flag} or set ${envName}`);
}

function optional(flag, envName) {
  const i = process.argv.indexOf(flag);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  const fromEnv = process.env[envName];
  return fromEnv && fromEnv.trim() ? fromEnv.trim() : "";
}

function loadKey(path) {
  const raw = readFileSync(path);
  if (raw.length !== 32) throw new Error("vault key len " + raw.length);
  return raw;
}
function decrypt(raw, blob) {
  const o = JSON.parse(blob);
  const d = createDecipheriv("aes-256-gcm", raw, Buffer.from(o.iv, "base64"));
  d.setAuthTag(Buffer.from(o.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(o.ct, "base64")), d.final()]).toString("utf8");
}
function encrypt(raw, plain) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", raw, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: c.getAuthTag().toString("base64"),
    ct: ct.toString("base64"),
  });
}
function sanitize(s) {
  return s
    .replace(/^\uFEFF/, "")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/[\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/g, "")
    .trim();
}

const prodRuntime = arg("--prod-runtime", "HOMEBASE_PROD_RUNTIME");
const devRuntime = arg("--dev-runtime", "HOMEBASE_DEV_RUNTIME");
const owner = optional("--owner", "HOMEBASE_DEV_OWNER");

const prodKey = loadKey(join(prodRuntime, "secrets_vault.key"));
const plainRaw = decrypt(prodKey, readFileSync(join(prodRuntime, "cursor_api_key.enc"), "utf8"));
const plain = sanitize(plainRaw);
if (!plain) throw new Error("empty key after sanitize");

const lead = plainRaw.length - plainRaw.trimStart().length;
const trail = plainRaw.length - plainRaw.trimEnd().length;
const res = await fetch("https://api2.cursor.sh/auth/exchange_user_api_key", {
  method: "POST",
  headers: { Authorization: "Bearer " + plain, "Content-Type": "application/json" },
  body: "{}",
});
const body = await res.text();
let msg = body.slice(0, 200);
try {
  const j = JSON.parse(body);
  msg = j.message || msg;
} catch (err) {
  if (!(err instanceof SyntaxError)) throw err;
}
const ok = res.ok && body.includes("accessToken");
console.log(
  JSON.stringify({
    rawLen: plainRaw.length,
    trimLen: plain.length,
    leadWs: lead,
    trailWs: trail,
    exchangeStatus: res.status,
    exchangeOk: ok,
    exchangeMessage: msg,
  }),
);

mkdirSync(devRuntime, { recursive: true });
const devKeyPath = join(devRuntime, "secrets_vault.key");
let devKey;
if (existsSync(devKeyPath) && readFileSync(devKeyPath).length === 32) {
  devKey = readFileSync(devKeyPath);
} else {
  devKey = randomBytes(32);
  writeFileSync(devKeyPath, devKey, { mode: 0o600 });
}
writeFileSync(join(devRuntime, "cursor_api_key.enc"), encrypt(devKey, plain), { mode: 0o600 });
const hint = plain.slice(0, 4) + "••••" + plain.slice(-4);
writeFileSync(join(devRuntime, "cursor_api_key.hint"), hint, { mode: 0o600 });
chmodSync(join(devRuntime, "cursor_api_key.enc"), 0o600);
chmodSync(join(devRuntime, "cursor_api_key.hint"), 0o600);
if (owner) spawnSync("chown", ["-R", owner, devRuntime], { stdio: "ignore" });
console.log(JSON.stringify({ copiedToDev: true }));
if (!ok) process.exit(2);
