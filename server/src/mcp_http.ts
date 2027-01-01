/**
 * Streamable HTTP MCP endpoint at /mcp (ops tools only).
 * Auth: opaque MCP Bearer tokens from Settings — not session JWTs.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Context } from "hono";
import { bearerFromHeader, HttpError } from "./auth";
import { readVersion } from "./config";
import { clientIp, clientUserAgent } from "./http";
import { buildMcpTools } from "./homebase_tools";
import { mcpRequestContext } from "./mcp_context";
import { mcpDebugAccessToolRefusal } from "./mcp_debug_guard";
import { MCP_DEBUG_TOOLS } from "./mcp_debug_tools";
import {
  mcpServerEnabled,
  mcpServerFeatures,
  mcpTokenLifetime,
  verifyMcpBearerToken,
} from "./mcp_server";
import { isLocalPeerIp, upsertPresence } from "./presence";
import { forbiddenMcpBearerReason, forbiddenAdminReadToolArgs } from "./mcp_admin";

function createOpsMcpServer(ctx: {
  actorId: string;
  actorLabel: string;
  peerIp?: string;
}): Server {
  const features = mcpServerFeatures();
  const tools = buildMcpTools(features);
  const server = new Server(
    { name: "homebase", version: readVersion() },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools).map(([name, def]) => ({
      name,
      description: def.description,
      inputSchema: {
        type: "object" as const,
        properties:
          (def.parameters?.properties as Record<string, unknown>) || {},
        ...(Array.isArray(def.parameters?.required)
          ? { required: def.parameters.required as string[] }
          : {}),
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    return mcpRequestContext.run(
      {
        actorId: ctx.actorId,
        actorLabel: ctx.actorLabel,
        peerIp: ctx.peerIp,
      },
      async () => {
        const name = request.params.name;
        const refusal = mcpDebugAccessToolRefusal(name, request.params.arguments || {});
        if (refusal) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: JSON.stringify({ error: refusal }) }],
          };
        }
        // Unlisted while off, but the gated handler still answers with a clear refusal.
        const gated = Object.hasOwn(MCP_DEBUG_TOOLS, name) ? MCP_DEBUG_TOOLS[name] : undefined;
        const def = tools[name] || (gated && features[gated.feature] ? gated.def : undefined);
        if (!def) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ error: `Unknown tool: ${name}` }),
              },
            ],
          };
        }
        try {
          const args = (request.params.arguments || {}) as Record<string, unknown>;
          const text = await def.execute(args);
          try {
            const { recordActivity } = await import("./activity_audit");
            const argKeys = Object.keys(args || {}).slice(0, 12);
            recordActivity({
              source: "mcp",
              kind: "tool",
              summary: `${name}${argKeys.length ? ` (${argKeys.join(", ")})` : ""}`,
              actor: ctx.actorLabel,
              peerIp: ctx.peerIp,
              detail: { tool: name, argKeys, actorId: ctx.actorId },
            });
          } catch {
            /* ignore */
          }
          void import("./email_alerts")
            .then(({ maybeEmailAiAwayAccess }) => {
              maybeEmailAiAwayAccess({
                actorLabel: ctx.actorLabel,
                actorId: ctx.actorId,
                peerIp: ctx.peerIp,
                action: `tool ${name}`,
              });
            })
            .catch(() => undefined);
          return {
            content: [{ type: "text" as const, text: String(text) }],
          };
        } catch (e) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: e instanceof Error ? e.message : String(e),
                }),
              },
            ],
          };
        }
      },
    );
  });

  return server;
}


function jsonRpcMessages(body: string): Array<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((m) => m && typeof m === "object") as Array<Record<string, unknown>>;
    if (parsed && typeof parsed === "object") return [parsed as Record<string, unknown>];
  } catch {
    /* not JSON */
  }
  return [];
}

/** Peek a JSON-RPC body for a run secret / bot token slipped into an admin-only read tool. */
function forbiddenToolCallInBody(body: string): string | null {
  for (const msg of jsonRpcMessages(body)) {
    const method = String(msg.method || "");
    if (method !== "tools/call") continue;
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
    const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? params.arguments
      : {}) as Record<string, unknown>;
    const why = forbiddenAdminReadToolArgs(String(params.name || ""), args);
    if (why) return why;
  }
  return null;
}

function withMcpExpiryHint(res: Response, tokenId: string): Response {
  const life = mcpTokenLifetime(tokenId);
  if (!life || life.secondsRemaining == null) return res;
  const headers = new Headers(res.headers);
  headers.set("x-homebase-mcp-expires-at", String(life.expiresAt ?? ""));
  headers.set("x-homebase-mcp-seconds-remaining", String(life.secondsRemaining));
  if (life.nearExpiry && life.expiryHint) {
    headers.set("x-homebase-mcp-expiry-hint", life.expiryHint);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export async function handleMcpHttp(c: Context): Promise<Response> {
  if (!mcpServerEnabled()) {
    return c.json({ detail: "Not found" }, 404);
  }

  // Bearer header only — never accept tokens in the URL (they leak to logs/history).
  const token = bearerFromHeader(c.req.header("authorization"));
  const ip = clientIp(c);
  const userAgent = clientUserAgent(c);
  const forbidden = forbiddenMcpBearerReason(token);
  if (forbidden) {
    return new Response(JSON.stringify({ detail: { message: forbidden, code: "forbidden" } }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "www-authenticate": 'Bearer realm="homebase-mcp"',
      },
    });
  }
  let actor: { id: string; label: string; kind?: "static" | "connector" };
  try {
    actor = verifyMcpBearerToken(token, ip, { ip, userAgent, path: "/mcp" });
    const peerIp = ip === "unknown" ? undefined : ip;
    // Always register AI presence. Seat-local MCP (rare) stays quiet for the window;
    // unknown/remote opens Presence. Store peerIp even when unknown-ish via label.
    upsertPresence({
      id: `mcp:${actor.id}`,
      kind: "ai",
      name: actor.label || "Grok",
      label: "MCP AI",
      peerIp: peerIp || "unknown",
      announce: !isLocalPeerIp(peerIp),
    });
    void import("./email_alerts")
      .then(({ maybeEmailAiAwayAccess }) => {
        maybeEmailAiAwayAccess({
          actorLabel: actor.label || "MCP AI",
          actorId: actor.id,
          peerIp,
          action: "MCP session",
        });
      })
      .catch(() => undefined);
  } catch (e) {
    if (e instanceof HttpError) {
      return new Response(JSON.stringify({ detail: e.detail }), {
        status: e.status,
        headers: {
          "content-type": "application/json",
          "www-authenticate": 'Bearer realm="homebase-mcp"',
        },
      });
    }
    throw e;
  }

  const peerIp = ip === "unknown" ? undefined : ip;
  let incoming = c.req.raw;
  if (incoming.method !== "GET" && incoming.method !== "HEAD") {
    const bodyText = await incoming.text();
    incoming = new Request(incoming, { body: bodyText });
    const slipped = forbiddenToolCallInBody(bodyText);
    if (slipped) {
      return new Response(JSON.stringify({ detail: { message: slipped, code: "forbidden" } }), {
        status: 403,
        headers: {
          "content-type": "application/json",
          "www-authenticate": 'Bearer realm="homebase-mcp"',
        },
      });
    }
  }
  const server = createOpsMcpServer({
    actorId: actor.id,
    actorLabel: actor.label || "MCP",
    peerIp,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    const handled = await mcpRequestContext.run(
      {
        actorId: actor.id,
        actorLabel: actor.label || "MCP",
        peerIp,
      },
      () => transport.handleRequest(incoming),
    );
    return withMcpExpiryHint(handled, actor.id);
  } finally {
    try {
      await transport.close();
    } catch {
      /* ignore */
    }
    try {
      await server.close();
    } catch {
      /* ignore */
    }
  }
}
