import { createHash, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../../runtime/object-integrity";
import { executionHostWssOperations } from "../../../../runtime/execution-host-control";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../../runtime/execution-host-runner-check";

import * as schema from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";
import { deterministicRuntimeObjectId } from "@/lib/execution-host/runtime-objects";
import {
  rebindScratchQuestionMediaForEpoch,
  rebindScratchTurnUploadsForEpoch,
} from "@/lib/scratch-runs/epoch-rebind";
import {
  applicationLifecycle,
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { readyExecutionHostCapabilities } from "@/test-support/supervisor-health-fixture";

describe("outbound execution host epoch rebind", () => {
  let testDb: StartedPostgresTestDb;

  beforeAll(async () => {
    testDb = await startMainPostgresTestDb({
      databaseName: "scratch_epoch_rebind_outbound",
    });
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("rebinds prior-epoch uploads and Structured Ask media via outbound transport with busy-read retries active", async () => {
    const db = testDb.db;
    const now = new Date();
    const userId = randomUUID();
    const projectId = randomUUID();
    const hostId = randomUUID();
    const hostKey = `eh_${randomUUID().replace(/-/g, "")}`;
    const runId = randomUUID();
    const workspaceId = randomUUID();
    const assignment1Id = randomUUID();
    const assignment2Id = randomUUID();
    const uploadMsgId = randomUUID();
    const askMsgId = randomUUID();
    const hitlRequestId = randomUUID();
    const publicationId = randomUUID();
    const digest = "b".repeat(64);
    const uploadBytes = Buffer.from("outbound-turn-upload-bytes", "utf8");
    const uploadSha = createHash("sha256").update(uploadBytes).digest("hex");
    const askBytes = Buffer.from("outbound-ask-media-bytes", "utf8");
    const askSha = createHash("sha256").update(askBytes).digest("hex");
    const uploadObjId = deterministicRuntimeObjectId({
      runId,
      sourceKey: `upload-epoch-1:${randomUUID()}`,
      sha256: uploadSha,
    });
    const askObjId = deterministicRuntimeObjectId({
      runId,
      sourceKey: `ask-epoch-1:${randomUUID()}`,
      sha256: askSha,
    });

    const outboundFake = createFakeExecutionHost({ hostKey });
    const poisonedLocalDirect = {
      ...outboundFake.transport,
      openRuntimeObjectContent: vi.fn(async () => {
        throw new Error(
          "epoch-rebind must not use local-direct transport for outbound hosts",
        );
      }),
      reserveRuntimeObject: vi.fn(async () => {
        throw new Error(
          "epoch-rebind must not reserve on local-direct transport for outbound hosts",
        );
      }),
      uploadRuntimeObject: vi.fn(async () => {
        throw new Error(
          "epoch-rebind must not upload on local-direct transport for outbound hosts",
        );
      }),
    };

    const busyAttempts = new Map<string, number>();
    const openExecutionHostObject = vi.fn(
      async (
        requestedHostId: string,
        objectId: string,
        options?: Parameters<
          typeof outboundFake.transport.openRuntimeObjectContent
        >[1],
      ) => {
        expect(requestedHostId).toBe(hostId);
        const attempt = (busyAttempts.get(objectId) ?? 0) + 1;

        busyAttempts.set(objectId, attempt);
        if (attempt === 1) {
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "outbound read busy", {
            details: { reason: "execution_host_read_pressure" },
          });
        }

        return outboundFake.transport.openRuntimeObjectContent(
          objectId,
          options,
        );
      },
    );
    const outboundExecutionHostTransport = vi.fn((requestedHostId: string) => {
      expect(requestedHostId).toBe(hostId);

      return outboundFake.transport;
    });

    const previousLifecycle = applicationLifecycle();

    registerApplicationLifecycle({
      quiesce() {},
      async drain() {},
      outboundExecutionHostTransport,
      openExecutionHostObject,
    });

    try {
      await db.insert(schema.users).values({
        id: userId,
        email: `outbound-rebind-${userId.slice(0, 8)}@example.test`,
        name: "Outbound Rebind User",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      });
      await db.insert(schema.projects).values({
        id: projectId,
        slug: `outbound-rebind-${projectId.slice(0, 8)}`,
        name: "Outbound Rebind Project",
        taskKey: "OUT",
        repoPath: "/tmp/outbound-rebind-repo",
      });
      await db.insert(schema.projectMembers).values({
        projectId,
        userId,
        role: "member",
      });
      await db.transaction(async (tx) => {
        const bootId = randomUUID();
        const capabilities = [
          ...executionHostWssOperations,
          PROJECT_RUNNER_CHECK_CAPABILITY,
        ];

        await declareStageDHostRegistryWriter(tx);
        await tx.insert(schema.executionHosts).values({
          id: hostId,
          hostKey,
          kind: "outbound",
          displayName: "Outbound Test Host",
          transport: { kind: "outbound" },
          readiness: "ready",
          capabilities: readyExecutionHostCapabilities(),
          lastBootId: bootId,
          lastSeenAt: now,
        });
        await tx.insert(schema.executionHostEnrollments).values({
          hostId,
          instanceId: randomUUID(),
          storeId: randomUUID(),
        });
        await tx.insert(schema.executionHostCredentials).values({
          hostId,
          id: randomUUID(),
          generation: 1n,
          publicKey: "fixture-key",
          keyFingerprint: hostId.replaceAll("-", "").repeat(2),
          state: "active",
        });
        await tx.insert(schema.executionHostObservations).values({
          hostId,
          observationId: randomUUID(),
          observedAt: now,
          bootId,
          ownerSlots: 2,
          descriptor: {
            source: "enrolled",
            negotiatedWireVersion: 1,
            capabilities,
          },
        });
        await tx.insert(schema.executionHostDelivery).values({
          hostId,
          generation: 1n,
          credentialGeneration: 1n,
          sessionId: randomUUID(),
          bootId,
          gatewayId: `https-poll:${hostId}`,
          mode: "httpsPoll",
          attemptId: randomUUID(),
          attemptDigest: "a".repeat(64),
          successorPublicKey: "fixture-key",
          lastContactAt: now,
          expiresAt: new Date(now.getTime() + 180_000),
          effectiveOperations: capabilities,
        });
        await tx.insert(schema.runs).values({
          id: runId,
          projectId,
          runKind: "scratch",
          flowVersion: "scratch",
          status: "Running",
          createdByUserId: userId,
          startedAt: now,
        });
        await tx.insert(schema.executionAssignments).values({
          id: assignment1Id,
          runId,
          executionHostId: hostId,
          epoch: 1,
          state: "active",
          placementReason: "launch",
        });
        await tx
          .update(schema.runs)
          .set({ executionAssignmentId: assignment1Id })
          .where(eq(schema.runs.id, runId));
        await tx.insert(schema.workspaces).values({
          id: workspaceId,
          projectId,
          runId,
          branch: `maister/scratch-${runId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit: "e".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostId,
          preparationAssignmentId: assignment1Id,
          workspaceGeneration: 1,
          workspaceInputDigest: digest,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          initialPrompt: "Outbound rebind test",
          baseBranch: "main",
          baseCommit: "e".repeat(40),
          createdByUserId: userId,
          dialogStatus: "WaitingForUser",
          visibility: "private",
        });
      });

      const localHosts = createExecutionHosts({
        db,
        transport: poisonedLocalDirect,
      });
      const client1 = await localHosts.forAssignment({ id: assignment1Id });

      // Seed both epoch-1 runtime objects on the fake outbound host
      for (const item of [
        {
          id: uploadObjId,
          name: "brief.txt",
          bytes: uploadBytes,
          sha: uploadSha,
        },
        {
          id: askObjId,
          name: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
          bytes: askBytes,
          sha: askSha,
        },
      ]) {
        await client1.reserveRuntimeObject(
          {
            objectId: item.id,
            kind: "attachment",
            logicalName: item.name,
            mimeType: "text/plain",
            sizeBytes: item.bytes.byteLength,
            sha256: item.sha,
            generation: 1,
            retentionClass: "run",
          },
          { allowScratchUploadPrefix: true },
        );
        await client1.uploadRuntimeObject({
          objectId: item.id,
          generation: 1,
          sha256: item.sha,
          sizeBytes: item.bytes.byteLength,
          readWindow: async (offset, length) =>
            new Uint8Array(item.bytes.subarray(offset, offset + length)),
        });
        await db
          .update(schema.executionRuntimeObjects)
          .set({ state: "available" })
          .where(eq(schema.executionRuntimeObjects.id, item.id));
      }

      // Seed prior-epoch Scratch attachment message + Structured Ask media message
      await db.insert(schema.runMessages).values([
        {
          id: uploadMsgId,
          runId,
          sequence: 1,
          role: "user",
          senderUserId: userId,
          content: "Inspect brief.txt",
          delivery: "queued",
        },
        {
          id: askMsgId,
          runId,
          sequence: 2,
          role: "user",
          senderUserId: userId,
          content: "Submitted report.txt",
          delivery: "queued",
          viaOperationId: `scratch-ask:${hitlRequestId}`,
        },
      ]);
      await db.insert(schema.scratchAttachments).values({
        id: randomUUID(),
        runId,
        messageId: uploadMsgId,
        kind: "uploaded_file",
        label: "brief.txt",
        value: uploadObjId,
        ordinal: 0,
        runtimeObjectId: uploadObjId,
        fileName: "brief.txt",
        mimeType: "text/plain",
        byteSize: uploadBytes.byteLength,
        sha256: uploadSha,
      });
      await db.insert(schema.hitlRequests).values({
        id: hitlRequestId,
        runId,
        stepId: "scratch",
        kind: "form",
        prompt: "Provide report",
        schema: { version: 2, fields: [] },
        response: { report: { upload: true } },
        respondedAt: now,
        answerAttribution: {
          version: 1,
          answeredVia: "session",
          ownerUserId: userId,
        },
        createdAt: now,
      });
      await db.insert(schema.mediaQuestionSubjects).values({
        id: hitlRequestId,
        runId,
        hitlRequestId,
      });
      await db.insert(schema.mediaPublications).values({
        id: publicationId,
        runId,
        producerScope: "responder_upload",
        intentKey: `ask-${hitlRequestId}`,
        requestDigest: askSha,
        objectId: askObjId,
        reservedObjectId: askObjId,
        generation: 1,
        sourceKind: "responder_upload",
        sourceWitness: {
          name: "report.txt",
          requestId: hitlRequestId,
          fieldId: "report",
          responderId: userId,
        },
        verifiedMediaType: "text/plain",
        sizeBytes: BigInt(askBytes.byteLength),
        sha256: askSha,
        state: "available",
        createdAt: now,
      });
      await db.insert(schema.hitlMediaUses).values({
        requestId: hitlRequestId,
        fieldId: "report",
        role: "answer",
        ordinal: 0,
        sourceKind: "publication",
        sourceId: publicationId,
        publicationId,
      });

      // Transition run from epoch 1 to epoch 2 on the same outbound host
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(schema.executionAssignments)
          .set({
            state: "released",
            releasedReason: "crashed",
            endedAt: new Date(),
          })
          .where(eq(schema.executionAssignments.id, assignment1Id));
        await tx.insert(schema.executionAssignments).values({
          id: assignment2Id,
          runId,
          executionHostId: hostId,
          epoch: 2,
          state: "active",
          placementReason: "scratch_recover",
        });
        await tx
          .update(schema.runs)
          .set({ executionAssignmentId: assignment2Id })
          .where(eq(schema.runs.id, runId));
      });

      const client2 = await localHosts.forAssignment({ id: assignment2Id });

      // 1. Turn upload rebind on outbound host
      const reboundUpload = await rebindScratchTurnUploadsForEpoch({
        db,
        runId,
        messageId: uploadMsgId,
        client: client2,
        executionHosts: localHosts,
        expectedWorkspaceInputDigest: digest,
      });

      expect(reboundUpload.reboundObjectIds).toHaveLength(1);
      expect(reboundUpload.reboundObjectIds[0]).not.toBe(uploadObjId);
      expect(busyAttempts.get(uploadObjId)).toBe(2);

      // 2. Structured Ask media rebind on outbound host
      const reboundAsk = await rebindScratchQuestionMediaForEpoch({
        db,
        runId,
        messageId: askMsgId,
        operationId: `scratch-ask:${hitlRequestId}`,
        client: client2,
        executionHosts: localHosts,
        expectedWorkspaceInputDigest: digest,
      });

      expect(reboundAsk).not.toBeNull();
      expect(reboundAsk?.attachments).toHaveLength(1);
      expect(reboundAsk?.attachments[0]?.value).not.toBe(askObjId);
      expect(busyAttempts.get(askObjId)).toBe(2);

      // Local-direct transport was never used; outbound gateway & transport handled all reads/writes.
      expect(
        poisonedLocalDirect.openRuntimeObjectContent,
      ).not.toHaveBeenCalled();
      expect(poisonedLocalDirect.reserveRuntimeObject).not.toHaveBeenCalled();
      expect(poisonedLocalDirect.uploadRuntimeObject).not.toHaveBeenCalled();
      expect(openExecutionHostObject).toHaveBeenCalledTimes(4);
      expect(outboundExecutionHostTransport).toHaveBeenCalled();
    } finally {
      registerApplicationLifecycle(
        previousLifecycle ?? {
          quiesce() {},
          async drain() {},
        },
      );
    }
  }, 60_000);
});
