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
  /**
   * 1.26: operator-marked (inject=true) secrets for THIS bot's run env only.
   * Applied to the bot's own SDK worker process; never logged.
   */
  injectedEnv?: Record<string, string>;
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
  const { botInjectedSecretEnv } = await import("./bot_secrets");
  const injectedEnv = botInjectedSecretEnv(bot.id);
  const injectedNames = Object.keys(injectedEnv);
  if (injectedNames.length) {
    appendTrace("info", `bot ${bot.id} injected env: ${injectedNames.sort().join(", ")}`, "bots");
  }
  const names = describeMcpServers(mcpServers);
  if (names) appendTrace("info", `bot ${bot.id} connectors: ${names}`, "bots");
  return {
    botId: bot.id,
    mcpServers,
    ...(injectedNames.length ? { injectedEnv } : {}),
    onMcpAuthRequest: makeBotMcpAuthHandler({ botId: bot.id, botName: bot.name, chatId }),
  };
}
