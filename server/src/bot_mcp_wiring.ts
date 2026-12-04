/**
 * Bot run → SDK connector wiring (1.26). Returns inline mcpServers and the
 * operator-approval sign-in handler for hb-bot-* projects; nothing for others.
 */
import { describeMcpServers, resolveBotMcpServers, type InlineMcpServer } from "./bot_connectors";
import { makeBotMcpAuthHandler, type McpAuthDecisionLike, type McpAuthRequestLike } from "./bot_connector_auth";
import { appendTrace } from "./trace";

export type BotAgentMcpOptions = {
  botId?: string;
  mcpServers?: Record<string, InlineMcpServer>;
  onMcpAuthRequest?: (req: McpAuthRequestLike) => Promise<McpAuthDecisionLike>;
};

export async function botAgentMcpOptions(
  projectId: string,
  chatId?: string,
): Promise<BotAgentMcpOptions> {
  if (!String(projectId || "").startsWith("hb-bot-")) return {};
  let bot: { id: string; name?: string; workspacePath?: string } | null = null;
  try {
    const { findBotByProjectId } = await import("./bots");
    bot = findBotByProjectId(projectId);
  } catch {
    return {};
  }
  if (!bot) return {};
  const mcpServers = resolveBotMcpServers(bot.id, { workspacePath: bot.workspacePath });
  const names = describeMcpServers(mcpServers);
  if (names) appendTrace("info", `bot ${bot.id} connectors: ${names}`, "bots");
  return {
    botId: bot.id,
    mcpServers,
    onMcpAuthRequest: makeBotMcpAuthHandler({ botId: bot.id, botName: bot.name, chatId }),
  };
}
