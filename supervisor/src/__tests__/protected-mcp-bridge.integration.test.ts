import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createServer } from "node:http";
import { Duplex, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { expect, it } from "vitest";

import { listenProtectedMcpIpc } from "../protected-mcp-ipc";
import { runProtectedMcpBridge } from "../protected-mcp-bridge";

const facadePath = fileURLToPath(
  new URL("../../../mcp/src/main.ts", import.meta.url),
);

function completion<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let complete!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    complete = resolve;
  });

  return { promise, resolve: complete };
}

async function withFacade(
  test: (fixture: {
    client: Client;
    calls: string[];
    finished: Promise<unknown>;
    loseOwner: () => void;
    allowTools: () => void;
    waitForCall: Promise<void>;
    respond: () => void;
  }) => Promise<void>,
  options: { holdResponse?: boolean; leaseMs?: number; ipc?: boolean } = {},
): Promise<void> {
  const calls: string[] = [];
  const received = completion();
  const release = completion();
  const web = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      calls.push(
        `${request.method} ${request.url} ${request.headers.authorization}`,
      );
      received.resolve();
      if (options.holdResponse) await release.promise;
      response.setHeader("Content-Type", "application/json");
      if (request.url !== "/api/v1/ext/projects/project-a/tasks") {
        response.statusCode = 403;
        response.end(
          JSON.stringify({
            code: "FORBIDDEN",
            message: "Project owner mismatch",
          }),
        );

        return;
      }
      response.end(JSON.stringify({ tasks: [] }));
    },
  );

  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  const address = web.address();

  if (!address || typeof address === "string")
    throw new Error("Local Web fixture unavailable");

  const child = spawn(
    process.execPath,
    ["--import", "tsx", facadePath, "--stdio"],
    {
      env: {
        NODE_ENV: "production",
        MAISTER_API_BASE_URL: `http://127.0.0.1:${address.port}`,
        MAISTER_PROJECT_TOKEN: "session-fixture-token",
        MAISTER_MCP_TOOLSET: "project-run",
      },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const exited = once(child, "exit");
  const fromClient = new PassThrough();
  const toClient = new PassThrough();
  const channel = Duplex.from({ readable: fromClient, writable: toClient });
  let transport: StdioServerTransport | StdioClientTransport =
    new StdioServerTransport(toClient, fromClient);
  const client = new Client({ name: "isolated-fixture", version: "1" });
  const owner = new AbortController();
  const leaseMs = options.leaseMs ?? 10_000;
  let current = true;
  let applied = false;
  const bridge = {
    facade: {
      stdin: child.stdin,
      stdout: child.stdout,
      retire: async () => {
        child.kill("SIGTERM");
        await exited;
      },
    },
    ownerSignal: owner.signal,
    isOwnerCurrent: () => current,
    canCallTools: () => applied,
    expiresAtMs: Date.now() + leaseMs,
    leaseMs,
  };
  let directory: string | undefined;
  const finished = options.ipc
    ? (async () => {
        directory = await mkdtemp("/tmp/maister-mcp-");
        const path = join(directory, "mcp.sock");
        let peers = 0;
        const listener = await listenProtectedMcpIpc({
          ...bridge,
          path,
          provePeer: async () => ++peers === 2,
        });
        const sibling = createConnection({ path });

        await once(sibling, "close");
        transport = new StdioClientTransport({
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL("../protected-mcp-stdio.cjs", import.meta.url),
            ),
            path,
          ],
        });

        return listener;
      })()
    : Promise.resolve({
        finished: runProtectedMcpBridge({ ...bridge, peer: channel }),
      });
  const retirement = finished
    .then(({ finished: result }) => result)
    .then(
      () => undefined,
      (error: unknown) => error,
    );

  try {
    await finished;
    await client.connect(transport, { timeout: 3000 });
    await test({
      client,
      calls,
      finished: retirement,
      loseOwner: () => {
        current = false;
      },
      allowTools: () => {
        applied = true;
      },
      waitForCall: received.promise,
      respond: release.resolve,
    });
  } finally {
    owner.abort();
    release.resolve();
    await retirement;
    await client.close();
    if (directory) await rm(directory, { recursive: true, force: true });
    web.closeAllConnections();
    await new Promise<void>((resolve) => web.close(() => resolve()));
  }
}

const toolCall = { name: "task_list", arguments: { slug: "project-a" } };

it("allows discovery during setup and preserves the façade tool and Web authority", async () => {
  await withFacade(async ({ client, calls, allowTools }) => {
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain(
      "task_list",
    );
    expect(calls).toEqual([]);
    allowTools();
    const allowed = await client.callTool(toolCall);

    expect(allowed.isError).toBeUndefined();
    const denied = await client.callTool({
      name: "project_list",
      arguments: {},
    });

    expect(denied.isError).toBe(true);
    const otherOwner = await client.callTool({
      ...toolCall,
      arguments: { slug: "project-b" },
    });

    expect(otherOwner.isError).toBe(true);
    expect(calls).toEqual([
      "GET /api/v1/ext/projects/project-a/tasks Bearer session-fixture-token",
      "GET /api/v1/ext/projects/project-b/tasks Bearer session-fixture-token",
    ]);
    expect(JSON.stringify(allowed)).not.toContain("session-fixture-token");
  });
});

it("retires setup IPC when a tool arrives before the scope is applied", async () => {
  await withFacade(async ({ client, calls, finished }) => {
    const result = client
      .callTool(toolCall, undefined, { timeout: 1000 })
      .catch((error: unknown) => error);

    expect(await finished).toMatchObject({
      message: "Protected MCP tool authority is unavailable",
    });
    expect(await result).toBeInstanceOf(Error);
    expect(calls).toEqual([]);
  });
});

it("retires both sides when the owner changes during a dispatched request", async () => {
  await withFacade(
    async ({
      client,
      finished,
      loseOwner,
      allowTools,
      waitForCall,
      respond,
    }) => {
      allowTools();
      const result = client
        .callTool(toolCall, undefined, { timeout: 3000 })
        .catch((error: unknown) => error);

      await waitForCall;
      loseOwner();
      respond();
      expect(await finished).toMatchObject({
        message: "Protected MCP owner is no longer current",
      });
      expect(await result).toBeInstanceOf(Error);
    },
    { holdResponse: true },
  );
});

it("retires an idle façade on expiry", async () => {
  await withFacade(
    async ({ finished, calls }) => {
      expect(await finished).toMatchObject({
        message: "Protected MCP lease expired",
      });
      expect(calls).toEqual([]);
    },
    { leaseMs: 3000 },
  );
});

it("keeps the IPC available after rejecting a sibling and accepts a real stdio shim", async () => {
  await withFacade(
    async ({ client, calls, allowTools }) => {
      expect(
        (await client.listTools()).tools.map(({ name }) => name),
      ).toContain("task_list");
      allowTools();
      expect((await client.callTool(toolCall)).isError).toBeUndefined();
      expect(calls).toEqual([
        "GET /api/v1/ext/projects/project-a/tasks Bearer session-fixture-token",
      ]);
    },
    { ipc: true },
  );
});

async function withSocketBridge(
  test: (fixture: {
    client: Socket;
    accepted: Promise<Socket>;
    finished: Promise<void>;
    loseOwner: () => void;
    child: ReturnType<typeof spawn>;
  }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp("/tmp/maister-mcp-");
  const path = join(directory, "mcp.sock");
  const initialized = completion<Socket>();
  const owner = new AbortController();
  let current = true;
  let client: Socket | undefined;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`
    import { createInterface } from "node:readline";

    const reader = createInterface({ input: process.stdin });
    for await (const line of reader) {
      const { id } = JSON.parse(line);
      const result = { content: [{ type: "text", text: "a".repeat(2 * 1024 * 1024) }] };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    }
  `,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const exited = once(child, "exit");

  try {
    const listener = await listenProtectedMcpIpc({
      path,
      ownerSignal: owner.signal,
      isOwnerCurrent: () => current,
      canCallTools: () => current,
      expiresAtMs: Date.now() + 4000,
      leaseMs: 4000,
      provePeer: async (peer) => {
        initialized.resolve(peer);

        return true;
      },
      facade: {
        stdin: child.stdin,
        stdout: child.stdout,
        retire: async () => {
          child.kill("SIGTERM");
          await exited;
        },
      },
    });

    client = createConnection({ path });
    await once(client, "connect");
    await test({
      client,
      accepted: initialized.promise,
      finished: listener.finished,
      loseOwner: () => {
        current = false;
      },
      child,
    });
  } finally {
    owner.abort();
    client?.destroy();
    child.kill("SIGTERM");
    await exited;
    await rm(directory, { recursive: true, force: true });
  }
}

const toolFrame = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: toolCall,
});

it("retires the façade on owner loss while a tool response is backpressured", async () => {
  await withSocketBridge(
    async ({ client, accepted, finished, loseOwner, child }) => {
      const peer = await accepted;
      const bufferedBytes: Buffer[] = [];
      const drained = new Promise<void>((resolve, reject) => {
        client.once("end", resolve);
        client.once("error", reject);
      });

      void drained.catch(() => {});
      client.on("data", (chunk: Buffer) => bufferedBytes.push(chunk));
      client.pause();
      client.write(toolFrame + "\n");

      await expect
        .poll(() => peer.writableNeedDrain && peer.writableLength > 0, {
          interval: 10,
          timeout: 2500,
        })
        .toBe(true);
      loseOwner();
      await expect(finished).rejects.toMatchObject({
        message: "Protected MCP owner is no longer current",
      });
      expect(child.signalCode).toBe("SIGTERM");

      client.resume();
      await drained;
      const delivered = Buffer.concat(bufferedBytes);

      expect(delivered.length).toBeLessThan(2 * 1024 * 1024);
      expect(delivered.includes(10)).toBe(false);
    },
  );
});

it("rejects a truncated request at EOF and retires the façade", async () => {
  await withSocketBridge(async ({ client, accepted, finished, child }) => {
    await accepted;
    client.end(toolFrame);
    await expect(finished).rejects.toMatchObject({
      message: "Truncated protected MCP message",
    });
    expect(child.signalCode).toBe("SIGTERM");
  });
});
