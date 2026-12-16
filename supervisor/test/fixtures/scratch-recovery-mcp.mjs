import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "scratch-recovery", version: "1.0.0" });
server.registerTool("check_recovery", { inputSchema: {} }, async () => ({
  content: [{ type: "text", text: "available" }],
}));
await server.connect(new StdioServerTransport());
