import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [shim, endpoint, webPort, start] = process.argv.slice(2);
for (const key of ["MAISTER_API_BASE_URL", "MAISTER_PROJECT_TOKEN", "MAISTER_ACCESS_TOKEN"])
  assert.equal(process.env[key], undefined);
const direct = createConnection({ host: "127.0.0.1", port: Number(webPort) });
const directResult = await new Promise((resolve, reject) => {
  direct.on("error", (error) => resolve(error.code));
  direct.on("connect", () => reject(new Error("Workload reached Web")));
  direct.setTimeout(2000, () => reject(new Error("Workload Web probe stalled")));
});
assert.ok(["EACCES", "EPERM"].includes(directResult), directResult);
direct.destroy();

while (!existsSync(start)) await delay(25);
const shimChild = spawn(process.execPath, [shim, endpoint], { stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: shimChild.stdout })[Symbol.asyncIterator]();

function send(message) {
  shimChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

async function request(id, method, params = {}) {
  send({ id, method, params });
  const reply = JSON.parse((await lines.next()).value);
  assert.equal(reply.id, id);
  assert.ok(reply.result, JSON.stringify(reply));
  return reply.result;
}

try {
  const initialized = await request(1, "initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "protected", version: "1" },
  });
  assert.equal(initialized.serverInfo.name, "maister-mcp");
  send({ method: "notifications/initialized" });
  assert.ok((await request(2, "tools/list")).tools.some((tool) => tool.name === "task_list"));
  const allowed = await request(3, "tools/call", { name: "task_list", arguments: { slug: "fixture" } });
  assert.equal(allowed.isError, undefined);
  assert.doesNotMatch(JSON.stringify(allowed), /darwin-fixture-token/u);
  const denied = await request(4, "tools/call", { name: "project_list", arguments: {} });
  assert.equal(denied.isError, true);
  process.stdout.write("MCP_EXCHANGE_COMPLETE\n");
  await new Promise((resolve) => shimChild.once("exit", resolve));
} catch (error) {
  shimChild.kill("SIGTERM");
  throw error;
}
