import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { readWssReply } from "../../../runtime/execution-host-control";
import { decodeControlJson } from "../../../runtime/execution-host-reads";
import { objectDigest } from "../../../runtime/object-integrity";
import { WORKSPACE_WORKLOAD_FILE } from "../../../runtime/workspace-prepare";
import { bindWorkloadControl } from "../connector/read-dispatch";
import { assertConnectorPreparationCapacity, saveConnectorState } from "../connector/state";

import {
  bootHost,
  cleanupRuntimeRoot,
  createEnvelope,
  envelope,
  waitFor,
} from "./_fixtures/boot-host";

const exec = promisify(execFile);

it("recovers a discarded WSS acceptance on reconnect and emits one completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "eh-wss-"));
  const repository = join(root, "fixture-repository");
  await exec("git", ["init", "-b", "main", repository]);
  await writeFile(join(repository, "tracked.txt"), "original text\n", "utf8");
  await exec("git", ["add", "tracked.txt"], { cwd: repository });
  await exec(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "fixture",
    ],
    { cwd: repository },
  );
  const commit = (
    await exec("git", ["rev-parse", "HEAD"], { cwd: repository })
  ).stdout.trim();
  vi.stubEnv(
    "MAISTER_WORKSPACE_REPOSITORIES",
    JSON.stringify({ fixture: repository }),
  );
  const host = await bootHost({
    runtimeRoot: root,
    fixtureArgs: ["--hang", "--hang-permission", "--lines", "1"],
  });
  const privateSocket = join(root, "workload.sock");
  const connectorState = join(root, "connector");
  await mkdir(connectorState, { mode: 0o700 });
  await saveConnectorState(connectorState, { version: 1, slots: 1, paused: false });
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
      "deleteSession",
      "listSessionsForRun",
      "retireCommand",
      "cancelPrompt",
      "getCommandReceipt",
      "sendWorkspacePreparation",
      "sendWorkspaceMaterialization",
      "sendWorkspaceWorkload",
      "cancelWorkspaceWorkload",
      "reserveRuntimeObject",
      "deleteRuntimeObject",
      "getWorkspaceCommandReceipt",
      "getWorkspaceStatus",
      "getWorkspaceDiff",
      "getWorkspaceLog",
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
        undefined,
        () => assertConnectorPreparationCapacity(connectorState, 1),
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
    let original = await connect(lease);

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
          payload: {
            mode: "ownWorktree",
            repositoryId: "fixture",
            commit,
            inputDigest: "e".repeat(64),
          },
        },
      ],
    };
    await saveConnectorState(connectorState, { version: 1, slots: 1, paused: true });
    const closed = once(original, "close", { signal: AbortSignal.timeout(3_000) });
    original.send(JSON.stringify({
      kind: "command", sessionId: lease.sessionId, generation: lease.generation,
      correlationId: randomUUID(), payload: prepare,
    }));
    await closed;
    expect(host.hostState.getReceipt(prepareId)).toBeNull();
    await saveConnectorState(connectorState, { version: 1, slots: 1, paused: false });
    original = await connect(lease);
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
    const readPrepared = () =>
      invoke({
        operation: "getWorkspaceCommandReceipt",
        arguments: [prepareId],
      });
    await vi.waitFor(async () => {
      expect(await readPrepared()).toMatchObject({
        status: 200,
        body: {
          commandId: prepareId,
          phase: "completed",
          result: {
            workspace: { mode: "ownWorktree", observedCommit: commit },
          },
        },
      });
    });
    const prepared = (await readPrepared()).body as {
      result: { workspace: { handle: string; generation: number } };
    };
    const { handle, generation } = prepared.result.workspace;
    const [preparation] = prepare.arguments;
    async function sealInput(
      content: string,
      kind: "capability_profile" | "capability_instructions",
      logicalName: string,
    ) {
      const objectId = randomUUID();
      const sha256 = createHash("sha256").update(content).digest("hex");
      const reserve = envelope("runtime_object.reserve", preparation.owner, {
        objectId,
        sha256,
        kind,
        logicalName,
        mimeType: "application/json",
        sizeBytes: Buffer.byteLength(content),
        generation: 1,
        retentionClass: "run",
      });
      const reserveInput = {
        operation: "reserveRuntimeObject",
        arguments: [reserve],
      };
      const reserved = await invoke(reserveInput);
      expect(reserved).toMatchObject({
        status: 201,
        body: { objectId, state: "pending" },
      });
      const upload = await fetch(
        `${host.url}/runtime-objects/${objectId}/content`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "content-digest": objectDigest(sha256),
            "x-maister-command-id": randomUUID(),
            "x-maister-command-issued-at": new Date().toISOString(),
            "x-maister-assignment-id": preparation.owner.assignmentId,
            "x-maister-assignment-epoch": "1",
            "x-maister-object-generation": "1",
            "x-maister-sha256": sha256,
          },
          body: content,
        },
      );
      expect(upload.status).toBe(200);
      await upload.body?.cancel();
      return { object: { objectId, sha256 }, reserveInput, reserved };
    }
    const declaration = await sealInput(
      JSON.stringify([
        {
          id: "bounded-workload",
          workload: "check",
          command: "sleep 15",
          timeoutMs: 20_000,
        },
      ]),
      "capability_instructions",
      WORKSPACE_WORKLOAD_FILE,
    );
    const {
      object: { objectId, sha256 },
      reserveInput,
      reserved,
    } = await sealInput(
      JSON.stringify({
        version: 1,
        workspaceInputDigest: preparation.payload.inputDigest,
        files: [{ path: WORKSPACE_WORKLOAD_FILE, ...declaration.object }],
      }),
      "capability_profile",
      "workspace-inputs.json",
    );
    expect(await invoke(reserveInput)).toEqual(reserved);
    const materializationId = randomUUID();
    const materialization = {
      operation: "sendWorkspaceMaterialization",
      arguments: [
        handle,
        {
          workspaceProtocol: 1,
          command: {
            id: materializationId,
            kind: "workspace.materialize",
            issuedAt: new Date().toISOString(),
          },
          owner: preparation.owner,
          payload: {
            generation,
            manifestDigest: sha256,
            objects: [{ objectId, sha256 }, declaration.object],
          },
        },
      ],
    };
    expect(await invoke(materialization)).toEqual({
      status: 202,
      body: { commandId: materializationId, state: "accepted" },
    });
    await vi.waitFor(async () => {
      expect(
        await invoke({
          operation: "getWorkspaceCommandReceipt",
          arguments: [materializationId],
        }),
      ).toMatchObject({
        status: 200,
        body: {
          phase: "completed",
          result: { generation, manifestDigest: sha256 },
        },
      });
    });
    const workloadId = randomUUID();
    const workload = {
      operation: "sendWorkspaceWorkload",
      arguments: [
        handle,
        {
          workspaceProtocol: 1,
          command: {
            id: workloadId,
            kind: "workspace.run",
            issuedAt: new Date().toISOString(),
          },
          owner: preparation.owner,
          payload: {
            generation,
            workload: "check",
            declarationId: "bounded-workload",
            inputGeneration: 1,
            inputDigest: sha256,
          },
        },
      ],
    };
    expect(await invoke(workload)).toMatchObject({
      status: 202,
      body: { commandId: workloadId },
    });
    await vi.waitFor(() =>
      expect(host.hostState.getReceipt(workloadId)?.body).toMatchObject({
        workspaceProcess: { group: expect.any(Number) },
      }),
    );
    const workloadCancelId = randomUUID();
    expect(
      await invoke({
        operation: "cancelWorkspaceWorkload",
        arguments: [
          handle,
          workloadId,
          {
            workspaceProtocol: 1,
            command: {
              id: workloadCancelId,
              kind: "workspace.cancel",
              issuedAt: new Date().toISOString(),
            },
            owner: preparation.owner,
            payload: { generation },
          },
        ],
      }),
    ).toMatchObject({ status: 202, body: { commandId: workloadCancelId } });
    await vi.waitFor(async () => {
      const result = await invoke({
        operation: "getWorkspaceCommandReceipt",
        arguments: [workloadCancelId],
      });
      expect(result).toMatchObject({
        status: 200,
        body: {
          phase: "completed",
          result: { targetCommandId: workloadId, quiescence: "proved" },
        },
      });
    });
    expect(
      await invoke({
        operation: "getWorkspaceStatus",
        arguments: [handle, generation],
      }),
    ).toMatchObject({
      status: 200,
      body: { workspace: { handle, generation } },
    });
    const worktree = host.hostState.getWorkspace(handle);
    if (!worktree) throw new Error("Expected the prepared Git worktree");
    await writeFile(
      join(worktree.realPath, "tracked.txt"),
      "changed text\n",
      "utf8",
    );
    const diff = await invoke({
      operation: "getWorkspaceDiff",
      arguments: [handle, { generation, base: commit }],
    });
    expect(diff).toMatchObject({
      status: 200,
      body: {
        generation,
        object: {
          objectId: expect.any(String),
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
      },
    });
    const diffObject = (diff.body as { object: { objectId: string } }).object;
    const bytes = await fetch(
      `${host.url}/runtime-objects/${diffObject.objectId}/content`,
    );
    expect(bytes.status).toBe(200);
    expect(await bytes.text()).toContain("+changed text");
    const log = await invoke({
      operation: "getWorkspaceLog",
      arguments: [handle, { generation, limit: 1 }],
    });
    expect(log).toMatchObject({
      status: 200,
      body: {
        generation,
        object: {
          objectId: expect.any(String),
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
      },
    });
    const logObject = (log.body as { object: { objectId: string } }).object;
    const history = await fetch(
      `${host.url}/runtime-objects/${logObject.objectId}/content`,
    );
    expect(await history.json()).toMatchObject({
      head: commit,
      commits: [{ commit, subject: "fixture" }],
      nextCursor: null,
    });
    const cleanup = envelope("runtime_object.delete", preparation.owner, {
      generation: 1,
    });
    const deleteObject = {
      operation: "deleteRuntimeObject",
      arguments: [objectId, cleanup],
    };
    expect(await invoke(deleteObject)).toEqual({ status: 204, body: null });
    expect(await invoke(deleteObject)).toEqual({ status: 204, body: null });
    expect(host.hostState.getRuntimeObject(objectId)).toMatchObject({
      state: "deleted",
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
    const remove = envelope("session.delete", {
      runId,
      hostKey: host.hostState.hostKey,
    });
    const deletion = {
      operation: "deleteSession",
      arguments: [sessionId, remove],
    };
    expect(await invoke(deletion)).toEqual({ status: 204, body: null });
    expect(await invoke(deletion)).toEqual({ status: 204, body: null });
    expect(
      await invoke({
        operation: "getCommandReceipt",
        arguments: [remove.command.id],
      }),
    ).toMatchObject({
      status: 200,
      body: { phase: "completed", commandId: remove.command.id, runId },
    });
    expect(
      await invoke({
        operation: "listSessionsForRun",
        arguments: [runId],
      }),
    ).toMatchObject({
      status: 200,
      body: { version: "1", records: [{ runId, sessionId, status: "exited" }] },
    });
    const terminal = host.hostState.getReceipt(remove.command.id);
    if (!terminal) throw new Error("The completed teardown has no receipt");
    const proof = {
      expectedRequestSha256: terminal.requestDigest,
      expectedPhase: "completed",
      assignmentEpoch: 1,
    };
    expect(
      await invoke({
        operation: "retireCommand",
        arguments: [remove.command.id, { ...proof, assignmentEpoch: 2 }],
      }),
    ).toMatchObject({ status: 409 });
    const retirement = {
      operation: "retireCommand",
      arguments: [remove.command.id, proof],
    };
    expect(await invoke(retirement)).toMatchObject({
      status: 200,
      body: {
        commandId: remove.command.id,
        phase: "completed",
        compacted: true,
      },
    });
    expect(await invoke(retirement)).toMatchObject({
      status: 200,
      body: {
        commandId: remove.command.id,
        phase: "completed",
        compacted: false,
      },
    });
    expect(host.hostState.getReceipt(remove.command.id)?.body).toEqual({
      retired: true,
    });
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
