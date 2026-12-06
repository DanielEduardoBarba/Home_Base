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
  const { gateEnabled, gatedServerConfig } = await import("./connector_gate");
  const mcpServers = resolveBotMcpServers(bot.id, {
    workspacePath: bot.workspacePath,
    // 1.27: sends through connectors go through a draft card (OAuth connectors stay direct).
    ...(gateEnabled() ? { gate: (id: string, name: string) => gatedServerConfig(id, name) } : {}),
  });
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


/**
 * 1.26: a stable signature of the connector set a bot run would get ("" when
 * none). undefined for non-bot projects.
 */
export async function botConnectorSignature(projectId: string): Promise<string | undefined> {
  if (!String(projectId || "").startsWith("hb-bot-")) return undefined;
  try {
    const { findBotByProjectId } = await import("./bots");
    const bot = findBotByProjectId(projectId);
    if (!bot) return undefined;
    const servers = resolveBotMcpServers(bot.id, { workspacePath: bot.workspacePath });
    return Object.keys(servers).sort().join(",");
  } catch {
    return undefined;
  }
}

/**
 * The SDK refuses a resume that carries fewer options than the original send,
 * so when a chat that ran with connectors now has none, we start a fresh agent
 * on purpose (accepted by the operator) and tell the chat why.
 */
export function connectorSessionShouldReset(
  prevSig: string | undefined,
  nextSig: string | undefined,
  hasAgentId: boolean,
): boolean {
  return hasAgentId && !!prevSig && nextSig === "";
}

export const CONNECTOR_RESET_NOTE =
  "Session reset: this bot's connectors changed (all were removed), so it started a fresh session. Its memory and this chat history are kept.";
