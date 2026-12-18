import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { buildCompiledMcp } from "../../test-support/compiled-client";

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "external-client", version: "1" },
  },
};




const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const call = {
  jsonrpc: "2.0", id: 3, method: "tools/call",
  params: { name: "task_list", arguments: { slug: "demo" } },
};
const headers = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
  "mcp-protocol-version": initialize.params.protocolVersion,
};
const waiting = new Map<string, () => void>();
const started = new Set<string>();
const disconnected = new Set<string>();
const revoked = new Set<string>();
const seen: string[] = [];
const upstream = createServer((req, res) => {
  const actor = req.headers.authorization?.slice(7) ?? "unknown";
  seen.push(actor);
  const complete = () => {
    if (revoked.has(actor)) {
      res.writeHead(401).end(JSON.stringify({ code: "UNAUTHORIZED", message: "Unauthorized" }));
    } else {
      res.end(JSON.stringify({ owner: actor }));
    }
  };
  if (actor.startsWith("wait-") && !revoked.has(actor)) {
    started.add(actor);
    waiting.set(actor, complete);
    res.on("close", () => {
      if (!res.writableFinished) disconnected.add(actor);
      waiting.delete(actor);
    });
  } else complete();
});

let child: ChildProcess;
let url: string;
let stderr = "";

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP");
  return address.port;
}

function post(payload: object, actor = "public-test", signal?: AbortSignal): Promise<Response> {
  return fetch(url + "/mcp?client=desktop", {
    method: "POST", headers: { ...headers, authorization: "Bearer " + actor },
    body: JSON.stringify(payload), signal,
  });
}

function invalidPost(payload: object, authorization: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const fields: Record<string, string | string[]> = { ...headers, authorization };
    const req = request(url + "/mcp", {
      method: "POST", headers: fields,
    }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

beforeAll(async () => {
  await buildCompiledMcp();
  const reservation = createServer();
  const port = await listen(reservation);
  const apiPort = await listen(upstream);
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => error ? reject(error) : resolve()),
  );
  child = spawn(process.execPath, [
    fileURLToPath(new URL("../../dist/main.js", import.meta.url)),
  ], { env: {
    NODE_ENV: "production", MCP_PORT: String(port),
    MAISTER_API_BASE_URL: "http://127.0.0.1:" + apiPort,
    MAISTER_PROJECT_TOKEN: "never-use-env",
  } });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });
  child.stdout?.resume();
  url = "http://127.0.0.1:" + port;
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error("MCP exited before startup");
    expect((await fetch(url + "/health")).status).toBe(200);
  }, { timeout: 5000 });
}, 15000);

afterAll(async () => {
  if (child?.exitCode === null) {
    const closed = once(child, "close");
    child.kill();
    await closed;
  }
  upstream.closeAllConnections();
  upstream.close();
  expect(stderr).not.toMatch(/MaxListenersExceededWarning|Bearer |never-use-env/);
});

it("CT-EXTM-01 serves independent HTTP requests after initialization", async () => {
  const handshake = await post(initialize);
  expect(handshake.status).toBe(200);
  expect(handshake.headers.get("mcp-session-id")).toBeNull();
  expect(await handshake.text()).toContain("protocolVersion");
  const accepted = await post(ready);
  expect(accepted.status, await accepted.text()).toBe(202);
  const catalog = await post(list);
  expect(catalog.status).toBe(200);
  expect(await catalog.text()).toContain("task_list");
  const replies = await Promise.all(["alpha", "beta"].map(async (actor) => {
    const response = await post(call, actor);
    expect(response.status).toBe(200);
    return response.text();
  }));
  expect(replies[0]).toContain("alpha");
  expect(replies[0]).not.toContain("beta");
  expect(replies[1]).toContain("beta");
  expect(replies[1]).not.toContain("alpha");
});

it("CT-EDGE-EXTM-01 rejects malformed or duplicate credentials before SDK handling", async () => {
  const count = seen.length;
  for (const payload of [initialize, ready, list, call]) {
    for (const values of [[], [""], ["Bearer "], ["Basic x"], ["Bearer a,b"], ["Bearer a", "Bearer b"]]) {
      expect(await invalidPost(payload, values)).toBe(401);
    }
  }
  expect(seen).toHaveLength(count);
  for (const method of ["GET", "DELETE"]) {
    const res = await fetch(url + "/mcp", { method });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  }
});

it("CT-EDGE-EXTM-01 isolates disconnects and rechecks a revoked bearer in Web", async () => {
  const controller = new AbortController();
  const pending = post(call, "wait-cancel", controller.signal).then((res) => res.text());
  const revokedCall = post(call, "wait-revoke");
  await expect.poll(() => started.size).toBe(2);
  revoked.add("wait-revoke");
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await expect.poll(() => disconnected.has("wait-cancel")).toBe(true);
  waiting.get("wait-revoke")!();
  for (const res of [await revokedCall, await post(call, "wait-revoke")]) {
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain('"isError":true');
    expect(body).toContain("401");
    expect(body).not.toContain("wait-revoke");
  }
  expect(await (await post(call, "healthy")).text()).toContain("healthy");
  expect(seen).not.toContain("never-use-env");
});
