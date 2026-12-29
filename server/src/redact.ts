/**
 * Central secret redaction for every log / trace / activity / notification path.
 * Key-based (callbackAuth, Authorization, token, apiKey, password, secret, …)
 * plus value-based Bearer / MCP / JWT / PEM patterns.
 * Never a substitute for not writing secrets in the first place.
 */
const SENSITIVE_KEY =
  /^(callback[_-]?auth|authorization|auth|token|api[_-]?key|apiKey|password|passwd|pwd|secret|access[_-]?token|refresh[_-]?token|private[_-]?key|bearer)$/i;

const KEY_VALUE_RE =
  /(?:password|passwd|pwd|secret|api[_-]?key|private[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|callback[_-]?auth|authorization|token)\s*[=:]\s*(?:Bearer\s+)?\S+/gi;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(String(key || ""));
}

const extraValueRedactors: Array<(s: string) => string> = [];

/**
 * 1.26: let a store of known secret *values* (bot injected secrets, factory
 * vault secrets) join the central redactor without redact.ts importing it
 * (avoids import cycles). Each call adds a scrubber. `null` clears them.
 */
export function registerExtraValueRedactor(fn: ((s: string) => string) | null): void {
  if (!fn) {
    extraValueRedactors.length = 0;
    return;
  }
  if (!extraValueRedactors.includes(fn)) extraValueRedactors.push(fn);
}

/** user:pass, token@host, and ?token= in URLs, plus Authorization-style headers. */
export function redactUrlCredentials(text: string): string {
  let s = String(text || "");
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
  s = s.replace(/([?&#](?:access_token|token|password|secret|auth|api_key)=)[^&#\s]+/gi, "$1[redacted]");
  s = s.replace(
    /\b((?:proxy-)?authorization|x-access-token)\s*[:=]\s*(?:Bearer\s+|Basic\s+)?\S+/gi,
    "$1: [redacted]",
  );
  return s;
}

/** Strip known secret *values* from a string. */
export function redactSecrets(text: string): string {
  let s = redactUrlCredentials(text);
  for (const fn of extraValueRedactors) {
    try {
      s = fn(s);
    } catch {
      /* never let redaction break logging */
    }
  }
  s = s.replace(
    /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
    "[redacted]",
  );
  s = s.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]");
  // Bearer / JWT / MCP tokens first so "callbackAuth=Bearer <token>" cannot
  // leave the token behind after a key=value match stops at the first space.
  s = s.replace(/\bBearer\s+\S+/gi, "[redacted]");
  s = s.replace(/hb_mcp_[A-Za-z0-9_\-]+/g, "[redacted]");
  s = s.replace(
    /eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/g,
    "[redacted]",
  );
  s = s.replace(KEY_VALUE_RE, "[redacted]");
  // Credential shapes that appear as bare tokens, not key=value pairs.
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]");
  s = s.replace(/\bghp_[A-Za-z0-9]{8,}\b/g, "[redacted]");
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, "[redacted]");
  s = s.replace(/"password"\s*:\s*"[^"]*"/gi, '"password":"[redacted]"');
  s = s.replace(/sudo password for [^\n]*/gi, "sudo password for [redacted]");
  s = s.replace(/\bEXPO_TOKEN\s*[=:]\s*\S+/gi, "EXPO_TOKEN=[redacted]");
  s = s.replace(/\bEXPO_PASSWORD\s*[=:]\s*\S+/gi, "EXPO_PASSWORD=[redacted]");
  s = s.replace(/\bEXPO_APPLE_APP_SPECIFIC_PASSWORD\s*[=:]\s*\S+/gi, "EXPO_APPLE_APP_SPECIFIC_PASSWORD=[redacted]");
  s = s.replace(/\bexpo_[A-Za-z0-9_-]{16,}\b/g, "[redacted]");
  s = s.replace(/\btskey-[A-Za-z0-9_-]+/g, "[redacted]");
  s = s.replace(/(--auth-key(?:=|\s+))\S+/g, "$1[redacted]");
  s = s.replace(/https:\/\/login\.tailscale\.com\/\S+/g, "[redacted]");
  s = s.replace(/\bAKIA[A-Z0-9]{15,}\b/g, "[redacted]");
  return s;
}

export function redactDeep(value: unknown, key?: string): unknown {
  if (key && isSensitiveKey(key)) return "[redacted]";
  if (value == null) return value;
  if (typeof value === "string") return redactSecrets(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v, k);
    }
    return out;
  }
  return value;
}

export function redactFields(
  fields: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!fields) return fields;
  return redactDeep(fields) as Record<string, unknown>;
}
