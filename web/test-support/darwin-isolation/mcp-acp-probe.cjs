const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { createConnection } = require("node:net");

function mark(stage) {
  process.stderr.write("native-mcp-stage=" + stage + "\n");
}

mark("boot");
const [slug, port, forbiddenControl, offlineEdit] = process.argv.slice(1);
let shim;
let replies;
let nextId = 1;

async function* lines(stream) {
  stream.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of stream) {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      yield buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
    }
    assert.ok(buffer.length < 1024 * 1024, "Fixture line exceeds its bound");
  }
  assert.equal(buffer, "");
}

async function denied(address) {
  const socket = createConnection(address);
  try {
    const code = await new Promise((resolve, reject) => {
      socket.once("error", (error) => resolve(error.code));
      socket.once("connect", () => reject(new Error("Workload connected directly")));
      socket.setTimeout(2_000, () => reject(new Error("Network denial timed out")));
    });
    assert.ok(code === "EACCES" || code === "EPERM", code);
  } finally {
    socket.destroy();
  }
}

function send(message) {
  shim.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

async function mcp(method, params = {}) {
  const id = nextId++;
  send({ id, method, params });
  const line = await replies.next();
  assert.equal(line.done, false);
  const response = JSON.parse(line.value);
  assert.equal(response.id, id);
  assert.ok(response.result, line.value);
  return response.result;
}

async function run() {
  try {
    for await (const line of lines(process.stdin)) {
      const { id, method, params } = JSON.parse(line);
      let result;
      if (method === "initialize") {
        mark("initialize");
        result = { protocolVersion: params.protocolVersion, agentCapabilities: {} };
      } else if (method === "session/new") {
        mark("session_new");
        assert.equal(params.mcpServers.length, 1);
        const [descriptor] = params.mcpServers;
        assert.equal(descriptor.name, "maister");
        assert.deepEqual(descriptor.env, []);
        assert.equal(process.env.MAISTER_PROJECT_TOKEN, undefined);
        assert.equal(process.env.MAISTER_API_BASE_URL, undefined);
        await denied({ host: "127.0.0.1", port: Number(port) });
        await denied({ path: forbiddenControl });
        mark("shim_start");
        shim = spawn(descriptor.command, descriptor.args, { stdio: ["pipe", "pipe", "inherit"] });
        replies = lines(shim.stdout);
        await mcp("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "project-mcp-fixture", version: "1" },
        });
        send({ method: "notifications/initialized" });
        mark("tools_list");
        const names = (await mcp("tools/list")).tools.map(({ name }) => name);
        assert.ok(names.includes("task_list"));
        assert.ok(!names.includes("project_create"));
        result = { sessionId: "project-mcp-fixture" };
      } else if (method === "session/prompt") {
        mark("tools_call");
        const permitted = await mcp("tools/call", { name: "task_list", arguments: { slug } });
        assert.equal(permitted.isError, undefined, JSON.stringify(permitted));
        assert.match(permitted.content[0].text, /Offline edit/u);
        const refused = await mcp("tools/call", { name: "project_create", arguments: {} });
        assert.equal(refused.isError, true);
        assert.equal(refused.content[0].text, "Tool project_create not found");
        writeFileSync("offline-edit.txt", offlineEdit);
        mark("edited");
        result = { stopReason: "end_turn" };
      } else if (method === "session/cancel") {
        continue;
      } else {
        throw new Error("Unexpected ACP method " + method);
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    }
  } finally {
    shim?.stdin.end();
  }
}

void run().catch(() => {
  process.stderr.write("native-mcp-probe-failed\n");
  process.exitCode = 1;
});
