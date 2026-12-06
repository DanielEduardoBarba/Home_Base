/**
 * 1.27 Lows — checks on hook payloads before any policy runs.
 *
 *  - Unparseable / unknown payloads are denied (never guessed at).
 *  - `.cursor/` and `.claude/` hold the hook, MCP, rules and skills config the
 *    SDK project layer loads. File-tool writes there are denied (preToolUse);
 *    shell commands that mention them always need a human (never auto-allowed).
 */
export type HookDecision = { permission: "allow" | "deny"; user_message: string; agent_message: string };

export const KNOWN_HOOK_EVENTS = ["beforeShellExecution", "beforeMCPExecution", "preToolUse"] as const;

const deny = (why: string): HookDecision => ({
  permission: "deny",
  user_message: `Blocked: ${why}`,
  agent_message: `Blocked by Home Base (${why}); do not retry silently.`,
});

/** null when the request is well-formed; otherwise a deny. */
export function validateHookRequest(event: unknown, payload: unknown): HookDecision | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return deny("the hook payload could not be read");
  const ev = String(event || "");
  if (!(KNOWN_HOOK_EVENTS as readonly string[]).includes(ev)) return deny(`unknown hook event "${ev.slice(0, 60)}"`);
  const p = payload as Record<string, unknown>;
  if (ev === "beforeShellExecution") {
    if (typeof p.command !== "string" || !p.command.trim()) return deny("the shell command is missing from the hook payload");
  } else {
    const name = p.tool_name ?? p.toolName;
    if (typeof name !== "string" || !name.trim()) return deny("the tool name is missing from the hook payload");
  }
  return null;
}

/** `.cursor` or `.claude` as a path segment (not e.g. "cursor.ts" or "x.claude-notes"). */
const PROTECTED_SEGMENT = /(^|[\s'"`=:;(|&<>/\\])\.(cursor|claude)(?=$|[\s'"`;)|&<>/\\])/i;

export function touchesProtectedConfig(text: string): boolean {
  return PROTECTED_SEGMENT.test(text);
}

const READ_ONLY_TOOLS = new Set(["read", "ls", "grep", "glob", "semanticsearch", "readlints", "fetchmcpresource", "listmcpresources", "websearch", "webfetch"]);

function strings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6 || out.length > 200) return out;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1);
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out, depth + 1);
  return out;
}

/**
 * preToolUse: deny a write-capable tool whose input names a path in `.cursor/`
 * or `.claude/`. Shell and MCP are decided by their own events; everything
 * else is allowed here (this hook only adds a deny).
 */
export function decidePreToolUse(payload: Record<string, unknown>): HookDecision {
  const tool = String(payload.tool_name ?? payload.toolName ?? "");
  const t = tool.toLowerCase();
  const allow: HookDecision = { permission: "allow", user_message: "", agent_message: "" };
  if (READ_ONLY_TOOLS.has(t) || /shell|terminal|^mcp/.test(t)) return allow;
  let input: unknown = payload.tool_input ?? payload.toolInput;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      /* treat as text */
    }
  }
  if (strings(input).some((s) => touchesProtectedConfig(s))) {
    return deny(`${tool || "this tool"} may not write into .cursor/ or .claude/ (Home Base hook and config folders)`);
  }
  return allow;
}
