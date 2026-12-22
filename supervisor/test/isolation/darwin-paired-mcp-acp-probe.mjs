import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const originPort = Number(process.argv[2]);

async function assertNoDirectWebAccess() {
  assert.ok(originPort > 0 && originPort <= 65535);
  const socket = createConnection({ host: "127.0.0.1", port: originPort });
  try {
    const errorCode = await new Promise((resolve, reject) => {
      socket.once("error", (error) => resolve(error.code));
      socket.once("connect", () => reject(new Error("Workload reached Web directly")));
      socket.setTimeout(2000, () => reject(new Error("Direct Web probe timed out")));
    });
    assert.ok(errorCode === "EACCES" || errorCode === "EPERM", errorCode);
  } finally {
    socket.destroy();
  }
}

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
      if (process.argv[2]) await assertNoDirectWebAccess();
      shim = spawn(descriptor.command, descriptor.args, { stdio: ["pipe", "pipe", "inherit"] });
      replies = createInterface({ input: shim.stdout })[Symbol.asyncIterator]();
      await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "isolated-fixture", version: "1" } });
      send({ method: "notifications/initialized" });
      assert.deepEqual((await mcp("tools/list")).tools.map(({ name }) => name), ["ask_human"]);
      result = { sessionId: "paired-acp" };
    } else if (method === "session/prompt") {
      const allowed = await mcp("tools/call", {
        name: "ask_human",
        arguments: {
          requestKey: "paired-review-fixture",
          question: "May the fixture proceed?",
          schema: {
            kind: "structured_ask", version: 2,
            sections: [{
              id: "review",
              questions: [{ id: "approve", type: "boolean", label: "Approve?", required: true }],
            }],
          },
        },
      });
      const denied = await mcp("tools/call", { name: "task_list", arguments: { slug: "fixture" } });
      assert.equal(allowed.isError, undefined);
      assert.equal(denied.isError, true);
      assert.equal(denied.content[0].text, "Tool task_list not found");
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
