/**
 * MCP sign-in (onMcpAuthRequest) for bot connectors (1.26).
 *
 * The SDK default rejects every sign-in, and its handler must answer without
 * waiting on a person. So: if the operator already approved this connector,
 * answer approved; otherwise post ONE pending approval card in the bot's chat
 * and answer rejected with a reason the agent can relay. Approving the card
 * marks the connector approved; the next request (next send) is approved.
 * Nothing is ever auto-approved.
 */
import { registerOperatorApproval } from "./approvals";
import {
  listBotConnectors,
  missingConnectorSecretNames,
  setBotConnectorAuthApproved,
} from "./bot_connectors";
import { appendTrace } from "./trace";

export type McpAuthDecisionLike = { kind: "approved" } | { kind: "rejected"; reason: string };
export type McpAuthRequestLike = { serverName: string; toolCallId?: string };

/** botId:serverName -> pending approval id (one card at a time per connector). */
const inflight = new Map<string, string>();

export function pendingMcpAuthFor(botId: string, serverName: string): string | null {
  return inflight.get(`${botId}:${serverName}`) || null;
}

/** Parse `mcp_auth:linear` → `linear` (empty when not an mcp_auth tool). */
export function mcpAuthServerName(tool: string): string {
  const m = /^mcp_auth:(.+)$/i.exec(String(tool || "").trim());
  return m?.[1]?.trim() || "";
}

export function makeBotMcpAuthHandler(ctx: { botId: string; botName?: string; chatId?: string }) {
  return async (req: McpAuthRequestLike): Promise<McpAuthDecisionLike> => {
    const serverName = String(req?.serverName || "");
    const conn = listBotConnectors(ctx.botId).find((c) => c.name === serverName);
    if (!conn) {
      return { kind: "rejected", reason: `No connector named ${serverName} is configured for this bot.` };
    }
    if (conn.authApprovedAt) return { kind: "approved" };
    const key = `${ctx.botId}:${serverName}`;
    if (!inflight.has(key)) {
      const missingSecrets = missingConnectorSecretNames(ctx.botId, conn);
      const id = registerOperatorApproval(
        {
          kind: "mcp_auth",
          tool: `mcp_auth:${serverName}`,
          detail: `${ctx.botName || "This bot"} asks to sign in to the "${serverName}" connector.`,
          chatId: ctx.chatId,
          connector: {
            botId: ctx.botId,
            connectorId: conn.id,
            connectorName: conn.name,
            transport: conn.transport,
            ...(missingSecrets.length ? { missingSecrets } : {}),
          },
        },
        (allow) => {
          inflight.delete(key);
          if (allow) setBotConnectorAuthApproved(ctx.botId, serverName, true);
          appendTrace(
            "info",
            `bot connector ${serverName} sign-in ${allow ? "approved" : "denied"} by operator`,
            "bots",
          );
        },
      );
      inflight.set(key, id);
    }
    return {
      kind: "rejected",
      reason:
        `Sign-in to "${serverName}" is waiting for the operator to approve it in Home Base. ` +
        "Tell them, then try again after they approve.",
    };
  };
}

export function _resetBotMcpAuthForTests(): void {
  inflight.clear();
}
