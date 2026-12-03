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
  waitFor,
} from "./_fixtures/boot-host";

it("recovers a discarded WSS acceptance on reconnect and emits one completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "eh-wss-"));
  const host = await bootHost({
    runtimeRoot: root,
    fixtureArgs: ["--hang", "--hang-permission", "--lines", "1"],
  });
  const privateSocket = join(root, "workload.sock");
  const ipc = createServer((socket) => {
    host.app.server.emit("connection", socket);
  });
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const lease = {
    sessionId: randomUUID(),
    generation: "1",
    effectiveOperations: [
      "createSession",
      "startPrompt",
      "deliverInput",
      "cancelPrompt",
      "getCommandReceipt",
      "sendWorkspacePreparation",
      "getWorkspaceCommandReceipt",
      "streamRuntimeEvents",
      "acknowledgeRuntimeEvents",
    ],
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
    const url = `ws://127.0.0.1:${endpoint.port}`;
    async function connect(currentLease: typeof lease) {
      const peer = once(server, "connection");
      connector = new WebSocket(url);
      bindWorkloadControl(
        connector,
        Promise.resolve(currentLease),
        host.hostState.hostKey,
      );
      [manager] = (await peer) as [WebSocket];
      return manager;
    }
    function exchange(
      socket: WebSocket,
      currentLease: typeof lease,
      payload: unknown,
    ) {
      const pending = once(socket, "message", {
        signal: AbortSignal.timeout(3_000),
      });
      socket.send(
        JSON.stringify({
          kind: "command",
          sessionId: currentLease.sessionId,
          generation: currentLease.generation,
          correlationId: randomUUID(),
          payload,
        }),
      );
      return pending;
    }
    const original = await connect(lease);

    const preparedRunId = randomUUID();
    const prepareId = randomUUID();
    const prepare = {
      operation: "sendWorkspacePreparation",
      arguments: [
        {
          workspaceProtocol: 1,
          command: {
            id: prepareId,
            kind: "workspace.prepare",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: host.hostState.hostKey,
            runId: preparedRunId,
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          },
          payload: { mode: "emptyDirectory", inputDigest: "e".repeat(64) },
        },
      ],
    };
    const [prepareFrame] = await exchange(original, lease, prepare);
    expect(
      readWssReply(decodeControlJson(prepareFrame)).payload.result,
    ).toEqual({
      status: 202,
      body: { commandId: prepareId, state: "accepted" },
    });

    const runId = randomUUID();
    const create = {
      operation: "createSession",
      arguments: [await createEnvelope(host, { runId })],
    };
    const [createdFrame] = await exchange(original, lease, create);
    const created = readWssReply(decodeControlJson(createdFrame)).payload
      .result;
    expect(created.status).toBe(201);
    const body = created.body;
    if (
      !body ||
      typeof body !== "object" ||
      !("sessionId" in body) ||
      typeof body.sessionId !== "string"
    )
      throw new Error("Expected a newly created ACP session");
    const sessionId = body.sessionId;
    const prompt = envelope(
      "session.prompt",
      { runId, hostKey: host.hostState.hostKey },
      { stepId: "wss-prompt", prompt: "start one ACP turn" },
    );
    const start = {
      operation: "startPrompt",
      arguments: [sessionId, prompt],
    };
    const accepted = {
      status: 202,
      body: { state: "accepted", commandId: prompt.command.id },
    };
    await exchange(original, lease, start);
    const disconnected = once(original, "close");
    original.terminate();
    await disconnected;

    const nextLease = { ...lease, sessionId: randomUUID(), generation: "2" };
    const recovered = await connect(nextLease);
    const invoke = async (payload: unknown) => {
      const [message] = await exchange(recovered, nextLease, payload);
      return readWssReply(decodeControlJson(message)).payload.result;
    };
    await vi.waitFor(async () => {
      expect(
        await invoke({
          operation: "getWorkspaceCommandReceipt",
          arguments: [prepareId],
        }),
      ).toMatchObject({
        status: 200,
        body: {
          commandId: prepareId,
          phase: "completed",
          result: {
            workspace: { mode: "emptyDirectory", observedCommit: null },
          },
        },
      });
    });
    expect(await invoke(create)).toMatchObject({
      status: 201,
      body: { sessionId },
    });
    expect(
      await invoke({
        operation: "getCommandReceipt",
        arguments: [prompt.command.id],
      }),
    ).toMatchObject({
      status: 200,
      body: {
        phase: expect.stringMatching(/^(accepted|completed)$/u),
        commandId: prompt.command.id,
        runId,
      },
    });
    expect(await invoke(start)).toMatchObject(accepted);
    const pendingPermission = () =>
      host.registry
        .snapshotEvents(sessionId)
        .find((event) => event.type === "session.permission_request");
    await waitFor(() => Boolean(pendingPermission()));
    const permission = pendingPermission();
    const option = permission?.options[0];
    if (!permission || !option)
      throw new Error("Expected selectable permission from the ACP child");
    const answer = envelope(
      "session.input",
      { runId, hostKey: host.hostState.hostKey },
      {
        kind: "permission",
        action: "select",
        requestId: permission.requestId,
        optionId: option.optionId,
      },
    );
    const deliverInput = {
      operation: "deliverInput",
      arguments: [sessionId, answer],
    };
    expect(await invoke(deliverInput)).toMatchObject({
      status: 200,
      body: { ok: true, replayed: false },
    });
    expect(await invoke(deliverInput)).toMatchObject({
      status: 200,
      body: { ok: true, replayed: true },
    });
    const streamId = host.hostState.getRuntimeEventStreamId();
    const firstPage = await invoke({
      operation: "streamRuntimeEvents",
      arguments: [{ streamId, afterSequence: null }],
    });
    expect(firstPage).toMatchObject({
      status: 200,
      body: {
        streamId,
        events: expect.arrayContaining([
          expect.objectContaining({ streamId, runId }),
        ]),
      },
    });
    const throughSequence = host.hostState.runtimeEventsAfter(streamId, null)[0]
      ?.sequence;
    if (throughSequence === undefined)
      throw new Error("Expected durable runtime events");
    const acknowledge = {
      operation: "acknowledgeRuntimeEvents",
      arguments: [{ streamId, throughSequence }],
    };
    const confirmation = {
      status: 200,
      body: { streamId, acknowledgedThrough: throughSequence },
    };
    expect(await invoke(acknowledge)).toEqual(confirmation);
    expect(await invoke(acknowledge)).toEqual(confirmation);
    expect(
      await invoke({
        operation: "acknowledgeRuntimeEvents",
        arguments: [{ streamId, throughSequence: "9223372036854775807" }],
      }),
    ).toMatchObject({ body: { details: { reason: "ack_beyond_emitted" } } });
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
    expect(
      host.registry
        .snapshotEvents(sessionId)
        .filter(
          (event) =>
            event.type === "session.command" &&
            event.commandId === prompt.command.id &&
            event.phase === "accepted",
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
