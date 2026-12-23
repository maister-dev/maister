import type { CommandReceiptV2 } from "../../../runtime/command-evidence";

import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";

import { and, eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { parseCommandReceiptV2 } from "../../../runtime/command-evidence";
import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { withNativeBoardHost } from "./board-host.mts";
import { installNativeOperationalAgent } from "./operational-agent.mts";

import { launchAgentRun, startAgentSession } from "@/lib/agents/launch";
import { runAgentRetryAdmissionSweep } from "@/lib/agents/retry";
import { prepareAgentRetry, retryRecipeFor } from "@/lib/agents/retry-preparation";
import {
  agentRetryIntents,
  agents,
  executionAssignments,
  executionCommands,
  executionEventConsumers,
  executionIsolationBindings,
  executionRuntimeObjects,
  operationalWorkspaceResources,
  runResults,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { CANONICAL_PROJECTION_CONSUMERS } from "@/lib/execution-host/events/projection-consumers";
import { projectCanonicalRuntimeObjects } from "@/lib/execution-host/events/runtime-object-projector";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { findRetryDisposalCommand } from "@/lib/execution-host/transports/retry-disposal-ledger";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { promoteNextPending } from "@/lib/scheduler";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

it("IT-EDGE-ISO-22 retains the original operational resource until the late native retirement receipt", async () => {
  await withNativeBoardHost(
    "native_operational_late_retirement",
    seedTaskLaunchFixture,
    async ({ db, root, project, host }) => {
      const agentId = await installNativeOperationalAgent(db, root, project, "none", "");
      const fetchOriginal = globalThis.fetch;
      let withheld: CommandReceiptV2 | undefined;
      let delivered: CommandReceiptV2 | undefined;
      let allowProof = false;
      const receiptFault = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const response = await fetchOriginal(input, init);
        const url = new URL(input instanceof Request ? input.url : input);
        if (
          url.origin !== new URL(host.url).origin ||
          !/^\/commands\/[^/]+$/u.test(url.pathname) ||
          !response.ok
        )
          return response;
        const body: unknown = await response.clone().json();
        if (!body || typeof body !== "object" ||
            !("isolationRetirement" in body) || !body.isolationRetirement)
          return response;
        const receipt = parseCommandReceiptV2(body);
        if (receipt.kind !== "session.create") return response;
        if (allowProof) {
          delivered = receipt;
          return response;
        }

        withheld = receipt;
        const { isolationRetirement: _delayed, ...originalReceipt } = receipt;
        return Response.json(originalReceipt, { status: response.status });
      });

      try {
        const launched = await launchAgentRun({
          agentId,
          projectId: project.projectId,
          userId: project.userId,
          trigger: { source: "manual" },
          db,
        });
        if (!("runId" in launched)) throw new Error("Missing operational Run ID");
        const { runId } = launched;

        await vi.waitFor(async () => {
          await recoverExecutionCommands({ db, graceMs: 0 });
          const [state] = await db.select({
            ready: workspacePreparationReadySql(sql`${runs.id}`),
          }).from(runs).where(eq(runs.id, runId));
          expect(state?.ready).toBe(true);
        }, { timeout: 15_000, interval: 150 });

        const [prepared] = await db.select().from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.runId, runId));
        if (!prepared?.executionWorkspaceId) throw new Error("Missing prepared workspace handle");
        const checkout = host.checkoutPath(prepared.executionWorkspaceId);
        const original = await lstat(checkout, { bigint: true });
        expect(original.isDirectory()).toBe(true);

        expect(await promoteNextPending({
          db, pool: "agent", startAgentRun: async () => {},
        })).toMatchObject({ promotedRunId: runId });
        await startAgentSession(runId, { db });

        const before = await vi.waitUntil(async () => {
          const [run] = await db.select().from(runs).where(eq(runs.id, runId));
          return run?.operationalCleanup?.state === "retry" ? run : false;
        }, { timeout: 10_000, interval: 100 });
        expect(before).toMatchObject({
          status: "Done",
          operationalTerminal: { integrity: "clean", validation: "valid" },
          operationalCleanup: {
            errorCode: "operational_isolation_retirement_pending",
            removedAt: null,
          },
        });
        const accepted = await db.select().from(runResults).where(eq(runResults.runId, runId));
        expect(accepted).toHaveLength(1);
        const dueAt = before.operationalCleanup?.dueAt;
        const retirement = withheld?.isolationRetirement;
        if (!dueAt || !retirement?.executionId)
          throw new Error("Missing the retry deadline or the genuine native receipt");
        expect(withheld).toMatchObject({ runId, phase: "completed" });
        expect(retirement.reason).toBe("scope_empty");
        expect(host.retirementKind(retirement.executionId)).toBe("scope_empty");
        expect(host.processPhases(runId)).toEqual(["released"]);

        const [binding] = await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.runId, runId));
        expect(binding).toMatchObject({
          commandId: withheld?.commandId,
          executionId: retirement.executionId,
          retirementDigest: null,
          physicalRetiredAt: null,
        });
        expect(binding.state).not.toBe("retired");
        const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
        const [resource] = await db.select().from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.runId, runId));
        expect(resource).toMatchObject({
          id: prepared.id,
          role: "primary",
          executionWorkspaceId: prepared.executionWorkspaceId,
          removedAt: null,
        });
        expect(workspace).toMatchObject({
          executionWorkspaceId: resource.executionWorkspaceId,
          removedAt: null,
        });
        expect(await lstat(checkout, { bigint: true })).toMatchObject({
          dev: original.dev,
          ino: original.ino,
          birthtimeNs: original.birthtimeNs,
        });
        const beforeCommands = await db.select({ kind: executionCommands.kind })
          .from(executionCommands).where(eq(executionCommands.runId, runId));
        expect(beforeCommands.map(({ kind }) => kind)).not.toContain("workspace.preserve");
        expect(beforeCommands.map(({ kind }) => kind)).not.toContain("workspace.release");

        allowProof = true;
        expect(await disposeOperationalRun(runId, { db, now: new Date(dueAt) })).toBe("released");
        expect(delivered).toEqual(withheld);

        const [after] = await db.select().from(runs).where(eq(runs.id, runId));
        expect(after.status).toBe(before.status);
        expect(after.endedAt).toEqual(before.endedAt);
        expect(after.operationalTerminal).toEqual(before.operationalTerminal);
        expect(await db.select().from(runResults).where(eq(runResults.runId, runId)))
          .toEqual(accepted);
        expect(after.operationalCleanup).toMatchObject({ state: "released", errorCode: null });
        const [retired] = await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, binding.id));
        expect(retired).toMatchObject({
          state: "retired",
          executionId: retirement.executionId,
          retirementKind: retirement.reason,
          retirementDigest: retirement.evidenceDigest,
          physicalRetiredAt: new Date(retirement.observedAt),
        });
        const [removed] = await db.select().from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.id, resource.id));
        expect(removed).toMatchObject({
          executionWorkspaceId: workspace.executionWorkspaceId,
          removedAt: expect.any(Date),
        });
        const [removedWorkspace] = await db.select().from(workspaces)
          .where(eq(workspaces.id, workspace.id));
        expect(removedWorkspace).toMatchObject({
          executionWorkspaceId: workspace.executionWorkspaceId,
          removedAt: expect.any(Date),
        });
        const commands = await db.select().from(executionCommands).where(eq(executionCommands.runId, runId));
        const preserves = commands.filter(({ kind }) => kind === "workspace.preserve");
        const releases = commands.filter(({ kind }) => kind === "workspace.release");
        expect(preserves).toHaveLength(1);
        expect(preserves[0]).toMatchObject({ state: "succeeded", targetSessionId: workspace.executionWorkspaceId });
        expect(releases).toHaveLength(1);
        expect(releases[0]).toMatchObject({
          state: "succeeded",
          targetSessionId: workspace.executionWorkspaceId,
          payload: { dispositionId: preserves[0].id },
        });
        expect(commands.filter(({ kind }) => kind === "session.create")).toHaveLength(1);
        expect(await db.select().from(executionAssignments).where(eq(executionAssignments.runId, runId)))
          .toHaveLength(1);
        await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        receiptFault.mockRestore();
      }
    },
  );
}, 90_000);

it("T35 disposal failure cannot rewrite an accepted runResults result while operationalCleanup retries until positive release", async () => {
  await withNativeBoardHost(
    "native_operational_release_fault_preserves_result",
    seedTaskLaunchFixture,
    async ({ db, root, project, host }) => {
      const agentId = await installNativeOperationalAgent(db, root, project, "none", "");
      const fetchOriginal = globalThis.fetch;
      let failRelease = true;
      let releaseAttempts = 0;
      const releaseFault = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (
          url.origin === new URL(host.url).origin &&
          /^\/v1\/workspaces\/[^/]+$/u.test(url.pathname) &&
          (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() === "DELETE"
        ) {
          releaseAttempts += 1;
          if (failRelease) {
            return Response.json(
              {
                code: "PRECONDITION",
                message: "Injected workspace release fault",
                details: { reason: "operational_release_failed" },
              },
              { status: 409 },
            );
          }
        }
        return fetchOriginal(input, init);
      });

      try {
        const launched = await launchAgentRun({
          agentId,
          projectId: project.projectId,
          userId: project.userId,
          trigger: { source: "manual" },
          db,
        });
        if (!("runId" in launched)) throw new Error("Missing operational Run ID");
        const { runId } = launched;

        await vi.waitFor(async () => {
          await recoverExecutionCommands({ db, graceMs: 0 });
          const [state] = await db.select({
            ready: workspacePreparationReadySql(sql`${runs.id}`),
          }).from(runs).where(eq(runs.id, runId));
          expect(state?.ready).toBe(true);
        }, { timeout: 15_000, interval: 150 });

        const [prepared] = await db.select().from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.runId, runId));
        if (!prepared?.executionWorkspaceId) throw new Error("Missing workspace handle");
        const checkout = host.checkoutPath(prepared.executionWorkspaceId);

        expect(await promoteNextPending({
          db, pool: "agent", startAgentRun: async () => {},
        })).toMatchObject({ promotedRunId: runId });
        await startAgentSession(runId, { db });

        const deferred = await vi.waitUntil(async () => {
          const [run] = await db.select().from(runs).where(eq(runs.id, runId));
          return run?.operationalCleanup?.state === "retry" ? run : false;
        }, { timeout: 10_000, interval: 100 });

        expect(releaseAttempts).toBeGreaterThanOrEqual(1);
        expect(deferred).toMatchObject({
          status: "Done",
          operationalTerminal: { integrity: "clean", validation: "valid" },
          operationalCleanup: {
            state: "retry",
            errorCode: "operational_release_failed",
            removedAt: null,
          },
        });
        const acceptedResults = await db.select().from(runResults).where(eq(runResults.runId, runId));
        expect(acceptedResults).toHaveLength(1);
        expect((await lstat(checkout)).isDirectory()).toBe(true);
        const [wsBefore] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
        expect(wsBefore.removedAt).toBeNull();
        expect(wsBefore.lifecycleOperationState).toBe("claiming");

        failRelease = false;
        const dueAt = deferred.operationalCleanup?.dueAt;
        if (!dueAt) throw new Error("Missing retry dueAt");
        await db.update(workspaces).set({
          lifecycleOperationLeaseExpiresAt: new Date(Date.now() - 1_000),
        }).where(eq(workspaces.id, wsBefore.id));
        await recoverExecutionCommands({ db, graceMs: 0, now: () => new Date(dueAt) });
        expect(await disposeOperationalRun(runId, { db, now: new Date(dueAt) })).toBe("released");

        const [releasedRun] = await db.select().from(runs).where(eq(runs.id, runId));
        expect(releasedRun.status).toBe("Done");
        expect(releasedRun.endedAt).toEqual(deferred.endedAt);
        expect(releasedRun.operationalTerminal).toEqual(deferred.operationalTerminal);
        expect(releasedRun.operationalCleanup).toMatchObject({ state: "released", errorCode: null });
        expect(await db.select().from(runResults).where(eq(runResults.runId, runId)))
          .toEqual(acceptedResults);
        const [wsAfter] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
        expect(wsAfter.removedAt).toEqual(expect.any(Date));
        await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        releaseFault.mockRestore();
      }
    },
  );
}, 90_000);

it("T35 reconciles late runtime object projection after release and lost retry disposal receipts", async () => {
  await withNativeBoardHost(
    "native_operational_late_projection_and_retry_disposal",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId }) => {
      // 1. Late runtime object projection after workspace.release completes
      const agentId = await installNativeOperationalAgent(
        db,
        root,
        project,
        "worktree",
        "leave-operational-edit",
      );
      const launched = await launchAgentRun({
        agentId,
        projectId: project.projectId,
        userId: project.userId,
        trigger: { source: "manual" },
        db,
      });
      if (!("runId" in launched)) throw new Error("Missing operational Run ID");
      const { runId } = launched;

      // Hold the canonical_runtime_object consumer behind a future retry deadline so
      // disposal completes and removes the workspace before runtime objects project.
      await db.insert(executionEventConsumers).values({
        consumerName: CANONICAL_PROJECTION_CONSUMERS.runtimeObject,
        runId,
        maxAvailableSequence: -1n,
        state: "retrying",
        nextRetryAt: new Date(Date.now() + 120_000),
      }).onConflictDoUpdate({
        target: [executionEventConsumers.consumerName, executionEventConsumers.runId],
        set: { state: "retrying", nextRetryAt: new Date(Date.now() + 120_000) },
      });

      await vi.waitFor(async () => {
        await recoverExecutionCommands({ db, graceMs: 0 });
        const [state] = await db.select({
          ready: workspacePreparationReadySql(sql`${runs.id}`),
        }).from(runs).where(eq(runs.id, runId));
        expect(state?.ready).toBe(true);
      }, { timeout: 15_000, interval: 150 });

      expect(await promoteNextPending({
        db, pool: "agent", startAgentRun: async () => {},
      })).toMatchObject({ promotedRunId: runId });
      await startAgentSession(runId, { db });

      const released = await vi.waitUntil(async () => {
        const [run] = await db.select().from(runs).where(eq(runs.id, runId));
        return run?.operationalCleanup?.state === "released" ? run : false;
      }, { timeout: 15_000, interval: 100 });
      const evidenceIds = released.operationalCleanup?.evidenceIds ?? [];
      expect(evidenceIds.length).toBeGreaterThanOrEqual(1);

      const [releasedWs] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
      expect(releasedWs.removedAt).toEqual(expect.any(Date));
      expect(await db.select().from(executionRuntimeObjects).where(and(
        eq(executionRuntimeObjects.runId, runId),
        eq(executionRuntimeObjects.kind, "diagnostic"),
      ))).toEqual([]);

      await db.update(executionEventConsumers).set({
        state: "ready",
        nextRetryAt: null,
        claimOwner: null,
        claimExpiresAt: null,
      }).where(and(
        eq(executionEventConsumers.consumerName, CANONICAL_PROJECTION_CONSUMERS.runtimeObject),
        eq(executionEventConsumers.runId, runId),
      ));
      const summary = await projectCanonicalRuntimeObjects({ db, runId });
      expect(summary.poisoned).toBe(false);
      expect(summary.deferred).toBe(false);
      expect(summary.projected).toBeGreaterThanOrEqual(1);

      const sealedObjects = await db.select().from(executionRuntimeObjects).where(and(
        eq(executionRuntimeObjects.runId, runId),
        eq(executionRuntimeObjects.kind, "diagnostic"),
      ));
      expect(sealedObjects.map(({ id }) => id)).toEqual(expect.arrayContaining(evidenceIds));
      for (const obj of sealedObjects) {
        expect(obj.kind).toBe("diagnostic");
        expect(obj.state).toBe("available");
      }

      // 2. Lost retry disposal receipt reconciliation via retry-disposal-ledger.ts
      const retryRunId = randomUUID();
      const retryAssignId = randomUUID();
      const prepareId = randomUUID();
      const inputDigest = createHash("sha256").update(`retry-${retryRunId}`).digest("hex");
      const prepResponse = await fetch(`${host.url}/v1/workspaces/prepare`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.capability.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: { id: prepareId, kind: "workspace.prepare", issuedAt: new Date().toISOString() },
          owner: {
            kind: "assignment",
            hostKey: host.capability.hostKey,
            runId: retryRunId,
            assignmentId: retryAssignId,
            assignmentEpoch: 1,
          },
          payload: { mode: "emptyDirectory", inputDigest },
        }),
      });
      expect(prepResponse.status).toBe(202);
      const retryHandle = await vi.waitUntil(async () => {
        const res = await fetch(`${host.url}/v1/commands/${prepareId}`, {
          headers: { [EXECUTION_HOST_KEY_HEADER]: host.capability.hostKey },
        });
        const body = await res.json() as {
          phase: string;
          result?: { workspace?: { handle?: string } };
        };
        return body.phase === "completed" ? body.result?.workspace?.handle ?? false : false;
      }, { timeout: 10_000, interval: 100 });
      const retryCheckout = host.checkoutPath(retryHandle);
      expect((await lstat(retryCheckout)).isDirectory()).toBe(true);

      const retryIntentId = randomUUID();
      const [sourceRun] = await db.select().from(runs).where(eq(runs.id, runId));
      await db.update(agents).set({ quarantinedAt: null, quarantineReason: null })
        .where(eq(agents.id, agentId));
      const prepared = await prepareAgentRetry(db, sourceRun.id, project.userId);
      const recipe = await retryRecipeFor(db, prepared, project.runnerId);
      await db.insert(agentRetryIntents).values({
        id: retryIntentId,
        projectId: project.projectId,
        sourceAgentId: recipe.agentId,
        sourceRunId: sourceRun.id,
        actorIdentity: `user:${project.userId}`,
        actorUserId: project.userId,
        requestKey: `t35-retry-disposal-${randomUUID().slice(0, 8)}`,
        requestDigest: "a".repeat(64),
        selectedRunnerId: project.runnerId,
        recipe,
        previewFingerprint: prepared.options.previewFingerprint,
        successorRunId: retryRunId,
        createdRunId: null,
        state: "refused",
        refusalReason: "retry_context_changed",
        leaseFence: 0,
        dueAt: new Date(Date.now() - 1_000),
        allocation: {
          version: 1,
          generation: 1,
          resources: [{
            kind: "worktree",
            ownershipKind: "host_owned",
            hostId: executionHostId,
            executionWorkspaceId: retryHandle,
            workspaceGeneration: 1,
            assignmentId: retryAssignId,
            assignmentEpoch: 1,
            preparedMode: "emptyDirectory",
            path: `/nonexistent/web-never-touches/${retryRunId}`,
            repositoryPath: `/nonexistent/web-never-touches-repo/${project.projectId}`,
            branch: "",
            baseCommit: "",
            provenanceDigest: "0".repeat(64),
          }],
          disposition: "armed",
          revision: 1,
          attempts: 0,
          dueAt: new Date(Date.now() - 1_000).toISOString(),
          errorCode: null,
        },
      });

      const fetchOriginal = globalThis.fetch;
      let losePreserveReceipt = true;
      const receiptLossSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (
          losePreserveReceipt &&
          url.origin === new URL(host.url).origin &&
          /^\/v1\/commands\/[^/]+$/u.test(url.pathname) &&
          (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() === "GET"
        ) {
          return Response.json(
            {
              code: "EXECUTOR_UNAVAILABLE",
              message: "Lost workspace preserve receipt",
              details: { reason: "receipt_lost" },
            },
            { status: 503 },
          );
        }
        return fetchOriginal(input, init);
      });

      try {
        const firstSweep = await runAgentRetryAdmissionSweep(db);
        expect(firstSweep.errors).toEqual([`retry cleanup ${retryIntentId} failed`]);

        const [afterLoss] = await db.select().from(agentRetryIntents)
          .where(eq(agentRetryIntents.id, retryIntentId));
        const resAfterLoss = afterLoss.allocation?.resources[0];
        if (!resAfterLoss?.preserveCommandId) throw new Error("Missing persisted preserveCommandId");
        expect(afterLoss.allocation?.disposition).toBe("armed");
        expect(resAfterLoss.preservationReceipt).toBeUndefined();

        expect(await findRetryDisposalCommand(db, executionHostId, resAfterLoss.preserveCommandId, {
          requireActiveLease: true,
        })).toBeNull();
        const reconstructedPreserve = await findRetryDisposalCommand(
          db,
          executionHostId,
          resAfterLoss.preserveCommandId,
          { requireActiveLease: false },
        );
        expect(reconstructedPreserve).toMatchObject({
          intentId: retryIntentId,
          hostKey: host.capability.hostKey,
          target: retryHandle,
          request: {
            command: { id: resAfterLoss.preserveCommandId, kind: "workspace.preserve" },
            owner: { claimId: retryIntentId, fence: resAfterLoss.preserveFence },
            payload: { disposition: "empty_verified", generation: 1 },
          },
        });

        losePreserveReceipt = false;
        await db.update(agentRetryIntents)
          .set({ dueAt: new Date(Date.now() - 1_000) })
          .where(eq(agentRetryIntents.id, retryIntentId));

        const secondSweep = await runAgentRetryAdmissionSweep(db);
        expect(secondSweep.errors).toEqual([]);

        const [releasedRetry] = await db.select().from(agentRetryIntents)
          .where(eq(agentRetryIntents.id, retryIntentId));
        expect(releasedRetry.allocation?.disposition).toBe("released");
        const releaseCmdId = releasedRetry.allocation?.resources[0]?.releaseCommandId;
        if (!releaseCmdId) throw new Error("Missing persisted releaseCommandId");
        const reconstructedRelease = await findRetryDisposalCommand(
          db,
          executionHostId,
          releaseCmdId,
          { requireActiveLease: false },
        );
        expect(reconstructedRelease).toMatchObject({
          intentId: retryIntentId,
          target: retryHandle,
          request: {
            command: { id: releaseCmdId, kind: "workspace.release" },
            owner: { claimId: retryIntentId },
            payload: { disposition: "empty_verified", generation: 1 },
          },
        });
        await expect(lstat(retryCheckout)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        receiptLossSpy.mockRestore();
      }
    },
  );
}, 120_000);
