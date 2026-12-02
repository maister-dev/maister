import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { readWssReply } from "../../../runtime/execution-host-control";
import { decodeControlJson } from "../../../runtime/execution-host-reads";
import { bindWorkloadControl } from "../connector/read-dispatch";

import {
  bootHost,
  cleanupRuntimeRoot,
  createEnvelope,
  envelope,
  postJson,
} from "./_fixtures/boot-host";

it("replays WSS cancellation through the real SQLite receipt and emits one completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "eh-wss-"));
  const host = await bootHost({ runtimeRoot: root, fixtureArgs: ["--hang"] });
  const privateSocket = join(root, "workload.sock");
  const ipc = createServer((socket) => {
    host.app.server.emit("connection", socket);
  });
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const lease = {
    sessionId: randomUUID(),
    generation: "1",
    effectiveOperations: ["cancelPrompt", "getCommandReceipt"],
  };
  let manager: WebSocket | undefined;
  let connector: WebSocket | undefined;
  vi.stubEnv("MAISTER_WORKLOAD_SOCKET", privateSocket);
  try {
    ipc.listen(privateSocket);
    await once(ipc, "listening");
    if (!server.address()) await once(server, "listening");
    const endpoint = server.address();
    if (!endpoint || typeof endpoint === "string")
      throw new Error("Expected loopback WebSocket server");
    const peer = once(server, "connection");
    connector = new WebSocket(`ws://127.0.0.1:${endpoint.port}`);
    bindWorkloadControl(connector, Promise.resolve(lease));
    [manager] = (await peer) as [WebSocket];
    const socket = manager;
    const invoke = async (payload: unknown) => {
      const pending = once(socket, "message");
      socket.send(
        JSON.stringify({
          kind: "command",
          sessionId: lease.sessionId,
          generation: lease.generation,
          correlationId: randomUUID(),
          payload,
        }),
      );
      const [message] = await pending;
      return readWssReply(decodeControlJson(message)).payload.result;
    };

    const runId = randomUUID();
    const created = await postJson(
      `${host.url}/sessions`,
      await createEnvelope(host, { runId }),
    );
    expect(created.status).toBe(201);
    const sessionId: string = created.body.sessionId;
    const command = envelope("session.cancel", {
      runId,
      hostKey: host.hostState.hostKey,
    });
    const input = {
      operation: "cancelPrompt",
      arguments: [sessionId, command],
    };
    expect(await invoke(input)).toMatchObject({
      status: 200,
      body: { cancelled: true, sessionId },
    });
    expect(await invoke(input)).toMatchObject({
      status: 200,
      body: { cancelled: true, sessionId },
    });
    expect(
      await invoke({
        operation: "getCommandReceipt",
        arguments: [command.command.id],
      }),
    ).toMatchObject({
      status: 200,
      body: { phase: "completed", commandId: command.command.id, runId },
    });
    expect(
      host.registry
        .snapshotEvents(sessionId)
        .filter(
          (event) =>
            event.type === "session.command" &&
            event.commandId === command.command.id &&
            event.phase === "completed",
        ),
    ).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    manager?.terminate();
    connector?.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => ipc.close(() => resolve()));
    await host.stop();
    await cleanupRuntimeRoot(root);
  }
}, 20_000);
