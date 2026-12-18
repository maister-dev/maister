import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import type { ExecutionHostControl } from "../../../runtime/execution-host-control";
import { deliveryProofBytes } from "../../../runtime/execution-host-http-proof";
import { buildDiscoveryPreview } from "../../../runtime/execution-host-registration";
import { LOCAL_SLOT_CLAIMS_CAPABILITY, readSlotReleaseRequest } from "../../../runtime/execution-host-slot-claims";
import { executeWorkloadControl } from "../connector/read-dispatch";
import {
  createLocalSlotAdmission,
  reconcileStoppedAdmission,
} from "../connector/slot-admission";
import { readConnectorState, readLocalSlotClaims, saveConnectorState } from "../connector/state";

afterEach(() => vi.unstubAllGlobals());

it("retains the accepted assignment across connector reattachment and only reuses a positively released slot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "maister-local-slots-"));
  const hostId = randomUUID();
  const instanceId = randomUUID();
  const first = randomUUID();
  const next = randomUUID();
  const sessionId = randomUUID();
  const keys = generateKeyPairSync("ed25519");
  const signalled = new Set<string>();
  const known = new Set<string>();
  const signal = new AbortController().signal;
  const origin = "https://maister.local.test";
  try {
    await saveConnectorState(directory, { version: 1, slots: 1, paused: false, enrollment: {
      origin, instanceId, attemptId: randomUUID(), invitationDigest: "a".repeat(64),
      hostKey: "eh_test_capacity", storeId: randomUUID(), publicKey: "a".repeat(59), privateKey: "a".repeat(64),
      credential: { instanceId, hostId, credentialId: randomUUID(), credentialGeneration: "1" },
    } });
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      expect(url.origin).toBe(origin);
      expect(url.pathname).toBe("/api/execution-host/v1/slot-releases");
      const request = readSlotReleaseRequest(JSON.parse(String(init.body)));
      expect(request).not.toBeNull();
      if (!request) throw new Error("Malformed slot release request");
      const match = /^Bearer ehs1\.([^.]+)\.([^.]+)\.([^.]+)\.([^.]+)\.([^.]+)$/u.exec(
        new Headers(init.headers).get("authorization") ?? "",
      );
      if (!match) throw new Error("Missing delivery key proof");
      const [, proofSessionId, generation, nonce, timestamp, signature] = match;
      expect(verify(null, deliveryProofBytes({ sessionId: proofSessionId, generation }, "slotReleases", nonce, timestamp, request),
        keys.publicKey, Buffer.from(signature, "base64url"))).toBe(true);
      for (const claim of request.held) known.add(claim);
      return Response.json({ sessionId: request.sessionId, generation: request.generation,
        released: request.held.filter((id) => signalled.has(id)) });
    });

    const gate = (generation: string) => createLocalSlotAdmission({ directory, hostId, origin, advertisedSlots: 1,
      active: { sessionId, generation, serverTime: new Date().toISOString(), effectiveOperations: [LOCAL_SLOT_CLAIMS_CAPABILITY] },
      privateKey: keys.privateKey,
    });
    const start = (assignmentId: string): ExecutionHostControl => ({ operation: "sendWorkspacePreparation", arguments: [{
      workspaceProtocol: 1,
      owner: { kind: "assignment", hostKey: "eh_test_capacity", runId: assignmentId, assignmentId, assignmentEpoch: 1 },
      command: { id: randomUUID(), issuedAt: new Date().toISOString(), kind: "workspace.prepare" },
      payload: { mode: "emptyDirectory", inputDigest: "b".repeat(64) },
    }] });
    const enrollment = (await readConnectorState(directory)).enrollment;
    if (!enrollment) throw new Error("Missing test enrollment");
    const operation = {
      operationId: randomUUID(),
      requestDigest: "a".repeat(64),
      hostId,
      storeId: enrollment.storeId,
    };
    const project = {
      operation: "manageProjectRemotes",
      arguments: [
        {
          ...operation,
          authorityDigest: "e".repeat(64),
          deadline: new Date(Date.now() + 60_000).toISOString(),
          projectId: "a",
          grantRevision: "1",
          sourceRevision: "0",
          checkoutGeneration: 1,
          fence: 1,
          action: "fetch",
          remoteId: "origin",
          branch: "refs/heads/main",
          expectedHead: "f".repeat(40),
          targetDigest: "c".repeat(64),
          decisionId: randomUUID(),
        },
      ],
    } satisfies ExecutionHostControl;
    await gate("1")(project, signal);
    await expect(gate("2")(start(first), signal)).rejects.toThrow("durable slots are occupied");
    expect(known.size).toBe(0);
    const settle = await gate("2")(
      { operation: "getProjectOperationReceipt", arguments: [operation] },
      signal,
    );
    if (!settle) throw new Error("Missing project settlement");
    await settle({ status: 200, body: { ...operation, phase: "accepted" } });
    await expect(gate("2")(start(first), signal)).rejects.toThrow("durable slots are occupied");
    await settle({
      status: 200,
      body: {
        ...operation,
        phase: "completed",
        result: { objectId: randomUUID(), byteLength: 1, sha256: "c".repeat(64) },
      },
    });
    await gate("1")(start(first), signal);
    const successor = gate("2");
    await successor(start(first), signal);
    await expect(successor(start(next), signal)).rejects.toThrow("durable slots are occupied");
    expect(await readLocalSlotClaims(directory, hostId)).toMatchObject({ held: [first] });
    expect(known).toEqual(new Set([first]));

    signalled.add(first);
    const finish = await successor(project, signal);
    if (!finish) throw new Error("Missing project reservation after releasing the assignment");
    expect(await readLocalSlotClaims(directory, hostId)).toMatchObject({ held: [] });
    await finish({
      status: 202,
      body: {
        ...operation,
        phase: "rejected",
        error: { status: 409, code: "PRECONDITION", reason: "project_binding_required" },
      },
    });
    const projects = async () => (await readLocalSlotClaims(directory, hostId)).projects ?? [];
    const inspection = {
      operation: "inspectRegistrationSource",
      arguments: [{
        ...operation, intentId: "inspect", previewRevision: 1, step: "preview",
        actorId: "actor", consentEpoch: 1, authorityDigest: "e".repeat(64),
        locator: "https://git.example.org/team/main.git", deadline: project.arguments[0].deadline,
      }],
    } satisfies ExecutionHostControl;
    const inspect = await successor(inspection, signal);
    if (!inspect) throw new Error("Missing inspection reservation");
    await inspect({ status: 409, body: { status: 409, code: "CONFLICT", reason: "non_run_operation_conflict" } });
    await inspect({ status: 503, body: { status: 503, code: "EXECUTOR_UNAVAILABLE", reason: "effect_unconfirmed" } });
    await expect(inspect({ status: 413, body: { statusCode: 413, message: "Request too large" } })).resolves.toBeUndefined();
    expect(await projects()).toHaveLength(1);
    await inspect({ status: 503, body: { status: 503, code: "EXECUTOR_UNAVAILABLE", reason: "source_unavailable" } });
    expect(await projects()).toEqual([]);
    for (const outcome of [
      { status: 413, body: { status: 413, code: "PRECONDITION", reason: "source_limit_exceeded" } },
      { status: 422, body: { status: 422, code: "CONFIG", reason: "source_manifest_invalid" } },
      { status: 200, body: buildDiscoveryPreview("inspect", 1, "refs/heads/main", "f".repeat(40)) },
    ]) {
      const release = await successor(inspection, signal);
      if (!release) throw new Error("Missing inspection reservation");
      await release(outcome);
      expect(await projects()).toEqual([]);
    }
    for (const refusal of [
      { status: 400, code: "PRECONDITION", reason: "invalid_project_request" },
      { status: 403, code: "UNAUTHORIZED", reason: "source_access_revoked" },
      { status: 409, code: "PRECONDITION", reason: "project_binding_required" },
      { status: 409, code: "CONFLICT", reason: "non_run_operation_conflict" },
    ]) {
      const release = await successor(project, signal);
      if (!release) throw new Error("Missing project reservation");
      const result = { status: refusal.status, body: refusal };
      await release(result, async () => ({ status: 200, body: { ...operation, phase: "indeterminate" } }));
      expect(await projects()).toHaveLength(1);
      await expect(release({ status: 202, body: { ...operation, operationId: randomUUID(), phase: "retired" } })).rejects.toThrow("Mismatched");
      await release(result, async (key) => {
        expect(key).toEqual({ ...operation, ownerId: "a", purpose: "remote_mutation", authorityDigest: "e".repeat(64) });
        return { status: 200, body: { ...operation, phase: "rejected", error: {
          status: 503, code: "EXECUTOR_UNAVAILABLE", reason: "source_unavailable",
        } } };
      });
      expect(await projects()).toEqual([]);
    }
    await successor(start(next), signal);
    expect(await readLocalSlotClaims(directory, hostId)).toMatchObject({ held: [next] });
    await saveConnectorState(directory, { ...await readConnectorState(directory), paused: true });
    await expect(gate("3")(inspection, signal)).rejects.toThrow("paused new work");
    await expect(gate("3")(project, signal)).rejects.toThrow("paused new work");
    await expect(
      gate("3")(
        {
          operation: "checkProjectRunner",
          arguments: [{ projectId: "a" } as never],
        },
        signal,
      ),
    ).rejects.toThrow("paused new work");
    await expect(gate("3")({ ...project, arguments: [{ ...project.arguments[0], hostId: randomUUID() }] }, signal)).rejects.toThrow("another enrollment");
    await expect(gate("3")({ ...project, arguments: [{ ...project.arguments[0], storeId: randomUUID() }] }, signal)).rejects.toThrow("another enrollment");
    await expect(gate("3")(start(randomUUID()), signal)).rejects.toThrow("paused new work");
    await gate("3")(start(next), signal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("settles project slot when workload IPC fails and reconciles held project slots when paused", async () => {
  const directory = await mkdtemp(join(tmpdir(), "maister-project-slot-ipc-"));
  const socketPath = join(directory, "workload.sock");
  const hostId = randomUUID();
  const instanceId = randomUUID();
  const storeId = randomUUID();
  const sessionId = randomUUID();
  const keys = generateKeyPairSync("ed25519");
  const origin = "https://maister.local.test";
  const previousSocket = process.env.MAISTER_WORKLOAD_SOCKET;
  let settleCalls = 0;

  const server = createServer((req, res) => {
    if (req.url?.endsWith("/remotes")) {
      // Simulate abrupt local IPC disconnect mid-request.
      res.socket?.destroy();
      return;
    }
    if (req.url?.endsWith("/settle")) {
      settleCalls++;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          operationId: string;
          hostId: string;
          storeId: string;
          requestDigest: string;
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            operationId: body.operationId,
            hostId: body.hostId,
            storeId: body.storeId,
            requestDigest: body.requestDigest,
            phase: "rejected",
            error: {
              status: 503,
              code: "EXECUTOR_UNAVAILABLE",
              reason: "source_unavailable",
            },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    process.env.MAISTER_WORKLOAD_SOCKET = socketPath;
    await saveConnectorState(directory, {
      version: 1,
      slots: 2,
      paused: false,
      enrollment: {
        origin,
        instanceId,
        attemptId: randomUUID(),
        invitationDigest: "a".repeat(64),
        hostKey: "eh_test_capacity",
        storeId,
        publicKey: "a".repeat(59),
        privateKey: "a".repeat(64),
        credential: {
          instanceId,
          hostId,
          credentialId: randomUUID(),
          credentialGeneration: "1",
        },
      },
    });

    const input = {
      directory,
      hostId,
      origin,
      advertisedSlots: 2,
      active: {
        sessionId,
        generation: "1",
        serverTime: new Date().toISOString(),
        effectiveOperations: [LOCAL_SLOT_CLAIMS_CAPABILITY],
      },
      privateKey: keys.privateKey,
    };
    const admit = createLocalSlotAdmission(input);
    const makeProjectOp = (operationId: string) =>
      ({
        operation: "manageProjectRemotes",
        arguments: [
          {
            operationId,
            requestDigest: "a".repeat(64),
            hostId,
            storeId,
            authorityDigest: "e".repeat(64),
            deadline: new Date(Date.now() + 60_000).toISOString(),
            projectId: "proj-a",
            grantRevision: "1",
            sourceRevision: "0",
            checkoutGeneration: 1,
            fence: 1,
            action: "fetch",
            remoteId: "origin",
            branch: "refs/heads/main",
            expectedHead: "f".repeat(40),
            targetDigest: "c".repeat(64),
            decisionId: randomUUID(),
          },
        ],
      }) satisfies ExecutionHostControl;

    // 1. IPC failure triggers settlement and releases the durable project slot before rethrowing.
    const ipcOpId = randomUUID();
    await expect(
      executeWorkloadControl(
        makeProjectOp(ipcOpId),
        new AbortController().signal,
        "eh_test_capacity",
        origin,
        admit,
      ),
    ).rejects.toThrow();
    expect(settleCalls).toBe(1);
    expect((await readLocalSlotClaims(directory, hostId)).projects ?? []).toEqual([]);

    // 2. Paused reconciliation releases terminal project slots and keeps in-flight ones even when held is empty.
    const pendingOpId = randomUUID();
    const terminalOpId = randomUUID();
    await admit(makeProjectOp(pendingOpId), new AbortController().signal);
    await admit(makeProjectOp(terminalOpId), new AbortController().signal);
    expect((await readLocalSlotClaims(directory, hostId)).projects).toHaveLength(2);

    await saveConnectorState(directory, {
      ...(await readConnectorState(directory)),
      paused: true,
    });
    const probed: string[] = [];
    await reconcileStoppedAdmission(
      {
        ...input,
        settleProject: async (key) => {
          probed.push(key.operationId);
          if (key.operationId === pendingOpId) {
            return {
              status: 200,
              body: {
                operationId: key.operationId,
                hostId: key.hostId,
                storeId: key.storeId,
                requestDigest: key.requestDigest,
                phase: "accepted",
              },
            };
          }
          return {
            status: 200,
            body: {
              operationId: key.operationId,
              hostId: key.hostId,
              storeId: key.storeId,
              requestDigest: key.requestDigest,
              phase: "completed",
              result: {
                objectId: key.operationId,
                byteLength: 0,
                sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
              },
            },
          };
        },
      },
      new AbortController().signal,
    );
    expect(probed.sort()).toEqual([pendingOpId, terminalOpId].sort());
    const afterReconcile = await readLocalSlotClaims(directory, hostId);
    expect(afterReconcile.projects).toHaveLength(1);
    expect(Object.keys(afterReconcile.projectSettlements ?? {})).toEqual(
      afterReconcile.projects,
    );
  } finally {
    if (previousSocket === undefined) delete process.env.MAISTER_WORKLOAD_SOCKET;
    else process.env.MAISTER_WORKLOAD_SOCKET = previousSocket;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
