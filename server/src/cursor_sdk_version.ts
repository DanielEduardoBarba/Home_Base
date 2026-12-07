/**
 * Runtime @cursor/sdk version this process actually loads, plus the gates that
 * stay inert on 1.4.2 and engage only if a later fallback pins 1.3.x.
 *
 * model-call-completed shipped in 1.4.0. onMcpAuthRequest shipped in 1.4.2.
 * 1.3.x has neither: an MCP server that needs sign-in must fail closed, and
 * token spend the SDK never reports is unknown — never a measured 0 or $0.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/** Exact pin. A caret range once floated 1.3.1 → 1.5.5 and stalled bot IPC. */
export const CURSOR_SDK_PIN = "1.4.2";
/** model-call-completed first shipped here. */
export const SDK_MODEL_USAGE_MIN = "1.4.0";
/** onMcpAuthRequest first shipped here. */
export const SDK_MCP_AUTH_MIN = "1.4.2";

export function parseSdkVersion(version: string | null | undefined): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** True when `version` is at least `min` (missing or unparseable is false). */
export function sdkVersionAtLeast(version: string | null | undefined, min: string): boolean {
  const a = parseSdkVersion(version);
  const b = parseSdkVersion(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  }
  return true;
}

export function sdkReportsModelUsage(version: string | null | undefined): boolean {
  return sdkVersionAtLeast(version, SDK_MODEL_USAGE_MIN);
}

export function sdkSupportsMcpAuth(version: string | null | undefined): boolean {
  return sdkVersionAtLeast(version, SDK_MCP_AUTH_MIN);
}

let cached: string | null | undefined;

/**
 * Version string of the @cursor/sdk package this process resolves.
 * null when the package.json cannot be read (callers must not invent 0.0.0).
 */
export function readCursorSdkVersion(): string | null {
  if (cached !== undefined) return cached;
  cached = discoverCursorSdkVersion();
  return cached;
}

export function _resetCursorSdkVersionCacheForTests(): void {
  cached = undefined;
}

function discoverCursorSdkVersion(): string | null {
  const paths: string[] = [];
  try {
    const url = import.meta.resolve("@cursor/sdk/package.json");
    if (url.startsWith("file:")) paths.push(fileURLToPath(url));
  } catch {
    /* compiled binary or unresolved specifier */
  }
  const here = typeof import.meta.dir === "string" ? import.meta.dir : "";
  if (here) {
    paths.push(join(here, "../node_modules/@cursor/sdk/package.json"));
    paths.push(join(here, "../../node_modules/@cursor/sdk/package.json"));
  }
  paths.push("/usr/share/homebased/node_modules/@cursor/sdk/package.json");
  const seen = new Set<string>();
  for (const p of paths) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    try {
      if (!existsSync(p)) continue;
      const version = JSON.parse(readFileSync(p, "utf8")).version;
      if (typeof version === "string" && parseSdkVersion(version)) return version.trim();
    } catch {
      /* next candidate */
    }
  }
  return null;
}

/** Names of inline MCP servers that carry an OAuth `auth` block (they need onMcpAuthRequest). */
export function mcpServersNeedingAuth(servers: unknown): string[] {
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  const names: string[] = [];
  for (const [name, server] of Object.entries(servers as Record<string, unknown>)) {
    if (!server || typeof server !== "object") continue;
    const auth = (server as { auth?: unknown }).auth;
    if (auth && typeof auth === "object") names.push(name);
  }
  return names;
}

/**
 * 1.3.x has no onMcpAuthRequest, so an OAuth connector would skip the operator
 * sign-in card. Refuse the run. Inert on 1.4.2+ (the callback exists) and when
 * no server needs auth. An unreadable version is treated as unsupported so a
 * missing package cannot fail open.
 */
export function mcpAuthFailClosedReason(
  servers: unknown,
  sdkVersion: string | null | undefined,
): string | null {
  if (sdkSupportsMcpAuth(sdkVersion)) return null;
  const names = mcpServersNeedingAuth(servers);
  if (!names.length) return null;
  const shown = names.map((n) => `"${n}"`).join(", ");
  const ver = sdkVersion && parseSdkVersion(sdkVersion) ? sdkVersion : "unknown";
  const noun = names.length === 1 ? "Connector" : "Connectors";
  return (
    `Sign-in is unavailable on Cursor SDK ${ver} (it has no onMcpAuthRequest). ` +
    `${noun} ${shown} need a sign-in, so this run was not started. ` +
    `Remove the connector or use SDK ${SDK_MCP_AUTH_MIN} or newer.`
  );
}

/**
 * Public token figure. When the loaded SDK cannot emit model-call-completed,
 * the figure is the string "unknown" — never 0 and never "$0".
 */
export function reportTokenSpend(
  tokens: number,
  sdkVersion: string | null | undefined,
): { tokensKnown: boolean; tokenSpend: number | "unknown" } {
  if (!sdkReportsModelUsage(sdkVersion)) return { tokensKnown: false, tokenSpend: "unknown" };
  const n = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
  return { tokensKnown: true, tokenSpend: n };
}

/** Label for UI and tests. Missing usage is "unknown", never "$0". */
export function tokenSpendLabel(tokens: number, sdkVersion: string | null | undefined): string {
  const r = reportTokenSpend(tokens, sdkVersion);
  if (!r.tokensKnown || r.tokenSpend === "unknown") return "unknown";
  return r.tokenSpend.toLocaleString("en-US");
}
