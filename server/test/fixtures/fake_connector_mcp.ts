/** Tiny stdio MCP server for gate tests: read_item (read-only), send_message (sends), create_draft. Logs sends to $FAKE_MCP_LOG. */
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "read_item", description: "Read an item", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: true } },
    { name: "send_message", description: "Send a message", inputSchema: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } } } },
    { name: "create_draft", description: "Save a draft", inputSchema: { type: "object", properties: { body: { type: "string" } } } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  if (name === "send_message" && process.argv[2]) {
    appendFileSync(process.argv[2], JSON.stringify(args) + "\n");
  }
  return { content: [{ type: "text", text: `${name} ok ${JSON.stringify(args)}` }] };
});
await server.connect(new StdioServerTransport());
