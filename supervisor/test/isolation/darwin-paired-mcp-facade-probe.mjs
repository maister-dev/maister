import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === "initialize") {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture-façade", version: "1" } };
  } else if (method === "tools/list") {
    result = { tools: [{ name: "fixture_info", description: "Fixture evidence", inputSchema: { type: "object" } }] };
  } else if (method === "tools/call" && params.name === "fixture_info") {
    result = { content: [{
      type: "text", text: JSON.stringify({
        digest: createHash("sha256").update(process.env.MAISTER_PROJECT_TOKEN).digest("hex"),
        hasTrustedOrigin: process.env.MAISTER_API_BASE_URL === "https://web.example.invalid",
        unexpectedPreload: !!process.env.NODE_OPTIONS,
        toolset: process.env.MAISTER_MCP_TOOLSET,
      }),
    }] };
  } else {
    result = { isError: true, content: [{ type: "text", text: "Denied fixture tool" }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
