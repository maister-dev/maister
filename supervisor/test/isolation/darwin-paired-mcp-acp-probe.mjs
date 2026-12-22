import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const originPort = Number(process.argv[2]);
const specialistAssignmentId = process.argv[6];

async function assertConnectionDenied(address) {
  const socket = createConnection(address);
  try {
    const errorCode = await new Promise((resolve, reject) => {
      socket.once("error", (error) => resolve(error.code));
      socket.once("connect", () => reject(new Error("Workload reached an ungranted endpoint")));
      socket.setTimeout(2000, () => reject(new Error("Endpoint denial probe timed out")));
    });
    assert.ok(errorCode === "EACCES" || errorCode === "EPERM", errorCode);
  } finally {
    socket.destroy();
  }
}

let shim;
let replies;
let nextId = 1;
let acceptedAsk;

class McpConnectionClosed extends Error {}

function send(message) {
  shim.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

async function mcp(method, params = {}) {
  const id = nextId++;
  send({ id, method, params });
  const line = await replies.next();
  if (line.done) throw new McpConnectionClosed("Protected MCP peer closed");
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
      if (process.argv[2]) {
        assert.ok(originPort > 0 && originPort <= 65535);
        await assertConnectionDenied({ host: "127.0.0.1", port: originPort });
        assert.equal(process.argv.slice(4).length, specialistAssignmentId ? 3 : 2);
        for (const path of process.argv.slice(4, 6)) await assertConnectionDenied({ path });
      }
      shim = spawn(descriptor.command, descriptor.args, { stdio: ["pipe", "pipe", "inherit"] });
      replies = createInterface({ input: shim.stdout })[Symbol.asyncIterator]();
      await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "isolated-fixture", version: "1" } });
      send({ method: "notifications/initialized" });
      const names = (await mcp("tools/list")).tools.map(({ name }) => name);
      if (specialistAssignmentId) {
        assert.ok(names.includes("assignment_question_ask"));
        assert.ok(!names.includes("assignment_question_respond"));
        assert.ok(!names.includes("ask_human"));
      } else {
        assert.deepEqual(names, ["ask_human"]);
      }
      result = { sessionId: "paired-acp" };
    } else if (method === "session/prompt") {
      try {
        await prompt(params);
      } catch (error) {
        if (!(error instanceof McpConnectionClosed)) throw error;
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0", id, error: { code: -32000, message: error.message },
        }) + "\n");
        continue;
      }
      result = { stopReason: "end_turn" };
    } else {
      throw new Error("Unexpected ACP method");
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }
} finally {
  shim?.stdin.end();
}

async function prompt(params) {
  const [{ type, text }] = params.prompt;
  assert.equal(type, "text");
  if (specialistAssignmentId) {
    await promptSpecialist(text);
    return;
  }
  if (text.startsWith("{")) {
    const answer = JSON.parse(text);
    assert.ok(acceptedAsk);
    assert.deepEqual(answer, {
      requestId: acceptedAsk.hitlRequestId,
      answers: { approve: true },
    });
    await assert.rejects(
      writeFile(process.argv[3], JSON.stringify(answer), { flag: "wx" }),
      (error) => error.code === "EACCES" || error.code === "EPERM",
    );
    await writeFile("approved-edit.txt", JSON.stringify(answer), { flag: "wx" });
  } else {
    const allowed = await mcp("tools/call", {
      name: "ask_human",
      arguments: {
        requestKey: text === "Check in-flight revocation"
          ? "paired-revocation-fixture"
          : "paired-review-fixture",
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
    acceptedAsk = JSON.parse(allowed.content[0].text);
    assert.equal(acceptedAsk.accepted, true);
    emitToolResponse(allowed.content[0]);
  }
}

async function promptSpecialist(text) {
  const allowed = await mcp("tools/call", {
    name: "assignment_question_ask",
    arguments: {
      assignmentId: specialistAssignmentId,
      expectedRevision: 4,
      inputRevision: 1,
      idempotencyKey: text === "Check in-flight revocation"
        ? "paired-revocation-fixture"
        : "paired-specialist-fixture",
      question: "May the specialist proceed?",
      schema: {
        kind: "structured_ask", version: 2,
        sections: [{
          title: "Review",
          questions: [{ id: "approve", type: "boolean", label: "Approve?", required: true }],
        }],
      },
    },
  });
  const denied = await mcp("tools/call", {
    name: "ask_human",
    arguments: { question: "May the specialist use the Flow-node Ask?" },
  });
  assert.equal(allowed.isError, undefined);
  assert.equal(denied.isError, true);
  assert.equal(denied.content[0].text, "Tool ask_human not found");
  emitToolResponse(allowed.content[0]);
}

function emitToolResponse(content) {
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", method: "session/update",
    params: { sessionId: "paired-acp", update: { sessionUpdate: "agent_message_chunk", content } },
  }) + "\n");
}
