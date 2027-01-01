import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { buildCompiledMcp, connectHttpMcp } from "../../test-support/compiled-client";
import { readyQualification } from "../../test-support/qualification";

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
const capturedCalls: Array<Readonly<{ method: string | undefined; route: string | undefined; body: unknown }>> = [];
const reviewCalls: Array<Readonly<{ route: string; authorization: string | undefined; body: unknown }>> = [];
const reviewPath = "/api/v1/ext/runs/isolated-run/hitl/review-gate";
const reviewFingerprints = {
  reviewSourceFingerprint: "sha256:" + "a".repeat(64),
  reviewFeedbackFingerprint: "sha256:" + "b".repeat(64),
  confirmationFingerprint: "c".repeat(64),
};

const upstream = createServer((req, res) => {
  const actor = req.headers.authorization?.slice(7) ?? "unknown";
  if (req.url === reviewPath + "/review-feedback-preview" || req.url === reviewPath + "/respond") {
    const route = req.url;
    let buffer = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { buffer += chunk; });
    req.on("end", () => {
      const body: unknown = JSON.parse(buffer);
      reviewCalls.push({ route, authorization: req.headers.authorization, body });
      res.setHeader("Content-Type", "application/json");
      if (route.endsWith("/review-feedback-preview")) {
        res.end(JSON.stringify(reviewFingerprints));
      } else {
        res.writeHead(409).end(JSON.stringify({
          code: "PRECONDITION",
          message: "confirmationFingerprint no longer matches the reviewed workspace",
          details: { reason: "stale_review_preview_fingerprint", privatePath: "/private/isolated-worktree" },
        }));
      }
    });
    return;
  }
  if (
    req.url === "/api/v1/ext/projects/demo/task-targets" ||
    req.url === "/api/v1/ext/projects/demo/tasks/task-1/triage" ||
    req.url === "/api/v1/ext/runs/assigned-run/hitl/assigned-ask/respond" ||
    req.url === "/api/v1/ext/projects/demo/agents/team%3Adev/binding/preview" ||
    req.url === "/api/v1/ext/projects/demo/agents/team%3Adev/binding"
  ) {
    let buffer = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { buffer += chunk; });
    req.on("end", () => {
      capturedCalls.push({
        method: req.method,
        route: req.url,
        body: buffer.length ? JSON.parse(buffer) : undefined,
      });
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/v1/ext/projects/demo/agents/team%3Adev/binding" && req.method === "PATCH") {
        res.end(JSON.stringify({
          operationId: "op-http-1",
          status: "stored",
          nativeKind: "agent_binding",
          nativeId: "link-1",
        }));
      } else if (req.url === "/api/v1/ext/projects/demo/agents/team%3Adev/binding/preview") {
        res.end(JSON.stringify({ impactDigest: "d".repeat(64), blockers: [], allowed: true }));
      } else if (req.url === "/api/v1/ext/runs/assigned-run/hitl/assigned-ask/respond") {
        res.end(JSON.stringify({ answerState: "delivered", answeredVia: "personal_token" }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
    return;
  }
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
    NODE_ENV: "production", MCP_HOST: "127.0.0.1", MCP_PORT: String(port),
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

it("exposes task_target_list and forwards structured routing and legacy triage_set payloads over Streamable HTTP", async () => {
  const catalogRes = await post(list);
  expect(catalogRes.status).toBe(200);
  const catalogText = await catalogRes.text();
  expect(catalogText).toContain("task_target_list");
  expect(catalogText).toContain("expectedTargetRevision");

  const targetsCall = await post({
    jsonrpc: "2.0",
    id: 41,
    method: "tools/call",
    params: { name: "task_target_list", arguments: { slug: "demo" } },
  });
  expect(targetsCall.status).toBe(200);
  expect(await targetsCall.text()).not.toContain('"isError":true');
  expect(capturedCalls.at(-1)).toEqual({
    method: "GET",
    route: "/api/v1/ext/projects/demo/task-targets",
    body: undefined,
  });

  const structuredArgs = {
    qualification: readyQualification,
    requestKey: "b486bbac-b29a-4e1d-a384-a07a4202ad50",
    expectedInputRevision: 1,
    expectedQualificationRevision: null,
    expectedTargetRevision: 2,
    routing: {
      targetKind: "agent",
      attachmentId: "11111111-1111-4111-8111-111111111111",
      expectedLinkRevision: 4,
      enqueue: false,
    },
  };
  const structuredCall = await post({
    jsonrpc: "2.0",
    id: 42,
    method: "tools/call",
    params: {
      name: "triage_set",
      arguments: { slug: "demo", taskId: "task-1", ...structuredArgs },
    },
  });
  expect(structuredCall.status).toBe(200);
  expect(await structuredCall.text()).not.toContain('"isError":true');
  expect(capturedCalls.at(-1)).toEqual({
    method: "POST",
    route: "/api/v1/ext/projects/demo/tasks/task-1/triage",
    body: structuredArgs,
  });

  const legacyCall = await post({
    jsonrpc: "2.0",
    id: 43,
    method: "tools/call",
    params: {
      name: "triage_set",
      arguments: { slug: "demo", taskId: "task-1", flowId: "bugfix", enqueue: false },
    },
  });
  expect(legacyCall.status).toBe(200);
  expect(await legacyCall.text()).not.toContain('"isError":true');
  expect(capturedCalls.at(-1)).toEqual({
    method: "POST",
    route: "/api/v1/ext/projects/demo/tasks/task-1/triage",
    body: { flowId: "bugfix", enqueue: false },
  });
});

it("forwards hitl_respond chosenDisposition and P6/P7 agent binding fields over Streamable HTTP while rejecting new_attempt locally", async () => {
  for (const [idx, chosenDisposition] of (["resume", "record_only"] as const).entries()) {
    const res = await post({
      jsonrpc: "2.0",
      id: 60 + idx,
      method: "tools/call",
      params: {
        name: "hitl_respond",
        arguments: {
          runId: "assigned-run",
          hitlRequestId: "assigned-ask",
          response: { answers: { next: chosenDisposition } },
          chosenDisposition,
        },
      },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('"isError":true');
    expect(capturedCalls.at(-1)).toEqual({
      method: "POST",
      route: "/api/v1/ext/runs/assigned-run/hitl/assigned-ask/respond",
      body: {
        response: { answers: { next: chosenDisposition } },
        chosenDisposition,
      },
    });
  }

  const beforeInvalid = capturedCalls.length;
  const rejected = await post({
    jsonrpc: "2.0",
    id: 62,
    method: "tools/call",
    params: {
      name: "hitl_respond",
      arguments: {
        runId: "assigned-run",
        hitlRequestId: "assigned-ask",
        response: { answers: { next: "restart" } },
        chosenDisposition: "new_attempt",
      },
    },
  });

  expect(rejected.status).toBe(200);
  expect(await rejected.text()).toContain('"isError":true');
  expect(capturedCalls).toHaveLength(beforeInvalid);

  const p6p7Fields = {
    selectedSkillPins: [
      {
        packageName: "team",
        attachmentId: "att-1",
        packageInstallId: "inst-1",
        resolvedRevision: "rev-1",
        bundleId: "bundle-1",
        slug: "review-code",
        treeDigest: "a".repeat(64),
      },
    ],
    toolAuthorityOverride: {
      allowedTools: ["Read", "Grep"],
      strictEnforcement: true,
    },
    nativeSubagentPolicy: "forbidden",
    deliveryPolicyOverride: {
      strategy: "pull_request",
      trigger: "manual",
      targetBranch: "main",
    },
  };

  // Agent binding tools are exposed on the personal-assistant Streamable HTTP profile.
  const reservation = createServer();
  const profilePort = await listen(reservation);

  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  const apiPort = (upstream.address() as { port: number }).port;
  const personalHttp = spawn(
    process.execPath,
    [fileURLToPath(new URL("../../dist/main.js", import.meta.url))],
    {
      env: {
        NODE_ENV: "production",
        MCP_HOST: "127.0.0.1",
        MCP_PORT: String(profilePort),
        MAISTER_MCP_TOOLSET: "personal-assistant",
        MAISTER_API_BASE_URL: `http://127.0.0.1:${apiPort}`,
      },
    },
  );

  personalHttp.stdout?.resume();
  personalHttp.stderr?.resume();

  try {
    await vi.waitFor(
      async () => {
        if (personalHttp.exitCode !== null)
          throw new Error("personal-assistant MCP HTTP exited early");
        expect((await fetch(`http://127.0.0.1:${profilePort}/health`)).status).toBe(
          200,
        );
      },
      { timeout: 5000 },
    );

    const postPersonal = (payload: object) =>
      fetch(`http://127.0.0.1:${profilePort}/mcp`, {
        method: "POST",
        headers: { ...headers, authorization: "Bearer personal-agent-http" },
        body: JSON.stringify(payload),
      });

    const previewRes = await postPersonal({
      jsonrpc: "2.0",
      id: 63,
      method: "tools/call",
      params: {
        name: "agent_binding_preview",
        arguments: {
          slug: "demo",
          agentId: "team:dev",
          action: "update",
          installRevision: "inst-1",
          linkId: "link-1",
          expectedRevision: 2,
          schedulesRevision: 1,
          ...p6p7Fields,
        },
      },
    });

    expect(previewRes.status).toBe(200);
    expect(await previewRes.text()).not.toContain('"isError":true');
    expect(capturedCalls.at(-1)).toMatchObject({
      method: "POST",
      route: "/api/v1/ext/projects/demo/agents/team%3Adev/binding/preview",
      body: expect.objectContaining(p6p7Fields),
    });

    const updateRes = await postPersonal({
      jsonrpc: "2.0",
      id: 64,
      method: "tools/call",
      params: {
        name: "agent_update",
        arguments: {
          slug: "demo",
          agentId: "team:dev",
          installRevision: "inst-1",
          impactDigest: "d".repeat(64),
          operationKey: "agent-update-http-p6-01",
          linkId: "link-1",
          expectedRevision: 2,
          schedulesRevision: 1,
          ...p6p7Fields,
        },
      },
    });

    expect(updateRes.status).toBe(200);
    expect(await updateRes.text()).not.toContain('"isError":true');
    expect(capturedCalls.at(-1)).toMatchObject({
      method: "PATCH",
      route: "/api/v1/ext/projects/demo/agents/team%3Adev/binding",
      body: expect.objectContaining(p6p7Fields),
    });
  } finally {
    if (personalHttp.exitCode === null) {
      const closed = once(personalHttp, "close");

      personalHttp.kill();
      await closed;
    }
  }
});

it("preserves snapshot pagination for the legacy HTTP catalog", async () => {
  const client = await connectHttpMcp(new URL("/mcp", url), "public-reader");

  try {
    const { tools } = await client.listTools();

    expect(tools.find(({ name }) => name === "task_list")?.inputSchema.properties)
      .toHaveProperty("pagination");
    const page = await client.callTool({
      name: "task_list",
      arguments: { slug: "demo", pagination: "snapshot", limit: 50 },
    });

    expect(page.isError).not.toBe(true);
    expect(seen.at(-1)).toBe("public-reader");
  } finally {
    await client.close();
  }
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

it("keeps stateless Human Gate review selection and a stale confirmation scoped to Web", async () => {
  const actor = "human-review-token";
  const target = { runId: "isolated-run", hitlRequestId: "review-gate" };
  const selection = {
    decision: "rework",
    targetNodeId: "implement",
    workspacePolicy: "fresh-attempt",
    sessionPolicy: "new_session",
  };
  const preview = await post({
    jsonrpc: "2.0", id: 31, method: "tools/call",
    params: { name: "hitl_review_preview", arguments: { ...target, response: selection } },
  }, actor);
  expect(preview.status).toBe(200);
  expect(await preview.text()).toContain(reviewFingerprints.confirmationFingerprint);

  const { confirmationFingerprint, ...observed } = reviewFingerprints;
  const response = { ...selection, confirmationFingerprint };
  const submit = await post({
    jsonrpc: "2.0", id: 32, method: "tools/call",
    params: { name: "hitl_respond", arguments: { ...target, response, ...observed } },
  }, actor);
  expect(submit.status).toBe(200);
  const refused = await submit.text();
  expect(refused).toContain('"isError":true');
  expect(refused).toContain('"httpStatus":409');
  expect(refused).toContain("stale_review_preview_fingerprint");
  expect(refused).not.toContain("private/isolated-worktree");
  expect(reviewCalls).toEqual([
    { route: reviewPath + "/review-feedback-preview", authorization: "Bearer " + actor, body: { response: selection } },
    { route: reviewPath + "/respond", authorization: "Bearer " + actor, body: { response, ...observed } },
  ]);
});

it("rejects DNS rebinding Host and Origin headers with 403 before reaching Web", async () => {
  const before = seen.length;

  const evilOrigin = await fetch(url + "/mcp", {
    method: "POST",
    headers: {
      ...headers,
      authorization: "Bearer public-test",
      origin: "https://evil.example",
    },
    body: JSON.stringify(list),
  });

  expect(evilOrigin.status).toBe(403);

  const evilHostStatus = await new Promise<number>((resolve, reject) => {
    const req = request(
      url + "/mcp",
      {
        method: "POST",
        headers: {
          ...headers,
          host: "evil.example",
          authorization: "Bearer public-test",
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );

    req.on("error", reject);
    req.end(JSON.stringify(list));
  });

  expect(evilHostStatus).toBe(403);
  expect(seen).toHaveLength(before);
});

it("rejects malformed Host headers (bad port, missing port, extra colons) with 403", async () => {
  for (const badHost of ["127.0.0.1:abc", "127.0.0.1:99999", "127.0.0.1:80:90", "localhost:"]) {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        url + "/mcp",
        {
          method: "POST",
          headers: {
            ...headers,
            host: badHost,
            authorization: "Bearer public-test",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );

      req.on("error", reject);
      req.end(JSON.stringify(list));
    });

    expect(status, badHost).toBe(403);
  }
});

it("honors MCP_ALLOWED_HOSTS, MCP_ALLOWED_ORIGINS (lists and *) and fails fast on invalid MCP_PORT", async () => {
  const mainEntry = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
  const invalidPort = spawn(process.execPath, [mainEntry], {
    env: { ...process.env, MCP_PORT: "not-a-port", MAISTER_API_BASE_URL: "http://127.0.0.1:1" },
  });
  let badErr = "";

  invalidPort.stderr?.on("data", (chunk) => { badErr += chunk; });
  const [exitCode] = (await once(invalidPort, "close")) as [number | null];

  expect(exitCode).toBe(1);
  expect(badErr).toMatch(/MCP_PORT/);

  const reservation = createServer();
  const port = await listen(reservation);

  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );

  const apiPort = (upstream.address() as { port: number }).port;
  const custom = spawn(process.execPath, [mainEntry], {
    env: {
      NODE_ENV: "production",
      MCP_HOST: "127.0.0.1",
      MCP_PORT: String(port),
      MCP_ALLOWED_HOSTS: "mcp.internal.example",
      MCP_ALLOWED_ORIGINS: "*",
      MAISTER_API_BASE_URL: "http://127.0.0.1:" + apiPort,
    },
  });

  custom.stdout?.resume();
  custom.stderr?.resume();

  try {
    await vi.waitFor(
      async () => {
        if (custom.exitCode !== null) throw new Error("custom MCP exited");
        expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      },
      { timeout: 5000 },
    );

    const allowedHostStatus = await new Promise<number>((resolve, reject) => {
      const req = request(
        `http://127.0.0.1:${port}/mcp`,
        {
          method: "POST",
          headers: {
            ...headers,
            host: "mcp.internal.example",
            origin: "https://any-origin.example",
            authorization: "Bearer public-test",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );

      req.on("error", reject);
      req.end(JSON.stringify(list));
    });

    expect(allowedHostStatus).toBe(200);
  } finally {
    if (custom.exitCode === null) {
      const closed = once(custom, "close");

      custom.kill();
      await closed;
    }
  }
});
