import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

let shim;
let replies;
let nextId = 1;

function send(message) {
  shim.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

async function mcp(method, params = {}) {
  const id = nextId++;
  send({ id, method, params });
  const line = await replies.next();
  assert.equal(line.done, false);
  const reply = JSON.parse(line.value);
  assert.equal(reply.id, id);
  assert.ok(reply.result, line.value);
  return reply.result;
}

try {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    let result;
    if (method === "initialize") {
      result = { protocolVersion: params.protocolVersion, agentCapabilities: {} };
    } else if (method === "session/new") {
      assert.equal(params.mcpServers.length, 1);
      const [descriptor] = params.mcpServers;
      assert.equal(descriptor.name, "maister");
      assert.deepEqual(descriptor.env, []);
      assert.equal(descriptor.args.length, 2);
      assert.equal(process.env.MAISTER_PROJECT_TOKEN, undefined);
      assert.equal(process.env.MAISTER_API_BASE_URL, undefined);
      shim = spawn(descriptor.command, descriptor.args, { stdio: ["pipe", "pipe", "inherit"] });
      replies = createInterface({ input: shim.stdout })[Symbol.asyncIterator]();
      await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "isolated-fixture", version: "1" } });
      send({ method: "notifications/initialized" });
      assert.deepEqual((await mcp("tools/list")).tools.map(({ name }) => name), ["fixture_info"]);
      result = { sessionId: "paired-acp" };
    } else if (method === "session/prompt") {
      const allowed = await mcp("tools/call", { name: "fixture_info" });
      const denied = await mcp("tools/call", { name: "fixture_denied" });
      assert.equal(allowed.isError, undefined);
      assert.equal(denied.isError, true);
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", method: "session/update",
        params: { sessionId: "paired-acp", update: { sessionUpdate: "agent_message_chunk", content: allowed.content[0] } },
      }) + "\n");
      result = { stopReason: "end_turn" };
    } else {
      throw new Error("Unexpected ACP method");
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }
} finally {
  shim?.stdin.end();
}
