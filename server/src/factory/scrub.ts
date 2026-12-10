/**
 * Factory secret scrub (§4.4 / F1-AC16).
 * redactSecrets + looksLikeSecret + planted sk-/ghp_/Bearer shapes.
 * Evidence refs are locations only — never contents; secret-shaped refs
 * are rejected (human) or replaced with [redacted] (bot).
 */
import { looksLikeSecret } from "../bots";
import { redactDeep, redactSecrets } from "../redact";

export const REDACTED = "[redacted]";

/** Extra planted shapes the central redactor may miss (OpenAI sk-, GitHub ghp_). */
const PLANTED_SECRET_RE =
  /\b(sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9_]{20,}|ghu_[A-Za-z0-9_]{20,}|ghs_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|Bearer\s+\S+|-----BEGIN [A-Z0-9 ]+-----)/gi;

export function scrubText(text: string): string {
  let s = redactSecrets(String(text || ""));
  s = s.replace(PLANTED_SECRET_RE, REDACTED);
  if (looksLikeSecret(s)) {
    // Whole-string fallback when a secret shape survives pattern replaces.
    return REDACTED;
  }
  return s;
}

export function scrubData(data: unknown): unknown {
  if (data == null) return data;
  if (typeof data === "string") return scrubText(data);
  const deep = redactDeep(data);
  return scrubDeepValues(deep);
}

function scrubDeepValues(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === "string") return scrubText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(scrubDeepValues);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubDeepValues(v);
    }
    return out;
  }
  return value;
}

/** True when a string looks like a secret value (not a path/URL/id). */
export function isSecretShaped(text: string): boolean {
  const t = String(text || "");
  if (!t) return false;
  if (looksLikeSecret(t)) return true;
  PLANTED_SECRET_RE.lastIndex = 0;
  return PLANTED_SECRET_RE.test(t);
}

/**
 * Scrub or reject an evidence ref string.
 * Human input → throw (caller maps to 400). Bot input → [redacted].
 */
export function scrubEvidenceRef(
  ref: string,
  source: "human" | "bot" | "system" = "human",
): string {
  const t = String(ref || "");
  if (!isSecretShaped(t)) return scrubText(t);
  if (source === "human") {
    throw new Error("evidence ref looks like a secret");
  }
  return REDACTED;
}

/** Cap free-text ledger fields (ask / claim / evidenceNote) at 4 KB. */
export function capText(text: string, max = 4096): string {
  const s = String(text || "");
  return s.length <= max ? s : s.slice(0, max);
}
