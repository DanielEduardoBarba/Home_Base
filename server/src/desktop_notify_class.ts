/**
 * Server-side allowlist for desktop notifications that stay on when the owner
 * has turned ordinary host notifications off. Caller-supplied flags such as
 * security:true or a priority never classify an event.
 */
export const SECURITY_DESKTOP_EVENTS = [
  "auth.password_failed",
  "auth.pin_failed",
  "auth.lockout",
  "mcp.token_failed",
  "mcp.token_lockout",
  "mcp.token_misuse",
  "mcp.debug_access_on",
  "mcp.debug_access_off",
  "security.breach",
  "security.intrusion",
  "security.vault_tamper",
  "security.askpass",
  "security.suspicious",
] as const;

export type SecurityDesktopEvent = (typeof SECURITY_DESKTOP_EVENTS)[number];

const ALLOWED = new Set<string>(SECURITY_DESKTOP_EVENTS);

export function isSecurityDesktopEvent(event: unknown): boolean {
  return typeof event === "string" && ALLOWED.has(event);
}
