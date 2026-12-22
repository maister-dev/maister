import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";

import { and, eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { withNativeBoardHost } from "./board-host.mts";
import { installNativeOperationalAgent } from "./operational-agent.mts";

import { runnerExecutorInput, runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { admitAgentGenerationTurn } from "@/lib/agents/generation-turn";
import { launchAgentRun } from "@/lib/agents/launch";
import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import { assertOperationalDispatchIntegrity } from "@/lib/agents/operational-context";
import {
  executionAssignments,
  executionCommands,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  runs,
  runSessionIncarnations,
} from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { buildOfflineSessionIntent, readOfflineAdmission } from "@/lib/execution-host/session-isolation";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { promoteNextPending } from "@/lib/scheduler";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

it("T35 retains the same-host operational baseline and refuses protected checkpoint resume", async () => {
  await withNativeBoardHost(
    "native_operational_resume_boundary",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId }) => {
      const agentId = await installNativeOperationalAgent(db, root, project, "none", "");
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

      expect(await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} }))
        .toMatchObject({ promotedRunId: runId });
      const [assignment] = await db.select().from(executionAssignments)
        .where(eq(executionAssignments.runId, runId));
      const admission = await readOfflineAdmission(db, assignment);
      if (!admission?.target.workspace) throw new Error("Missing protected operational admission");
      expect(admission).toMatchObject({
        source: { kind: "agent", operational: "none" },
        target: { bootId: host.capability.bootId, storeId: host.capability.storeId },
      });
      expect(assignment.executionHostId).toBe(executionHostId);

      const [prepared] = await db.select().from(runs).where(eq(runs.id, runId));
      const baseline = prepared.operationalIntegrityBaseline;
      if (!isOperationalHostBaselineV3(baseline)) throw new Error("Missing V3 operational baseline");
      expect(baseline).toMatchObject({ version: 3, generation: 1, resourceKind: "plain_directory" });
      const [originalResource] = await db.select().from(operationalWorkspaceResources)
        .where(eq(operationalWorkspaceResources.runId, runId));
      const checkout = host.checkoutPath(admission.target.workspace.id);
      const physical = await lstat(checkout, { bigint: true });

      const client = await createExecutionHosts({ db }).forAssignment(assignment);
      const turn = await db.transaction((tx) => admitAgentGenerationTurn(tx, {
        runId, assignmentId: assignment.id, variant: "initial", prompt: "verify-repository-free",
      }));
      const owner = { variant: "agent", turnId: turn.id, promptOrdinal: turn.ordinal } as const;
      const request = {
        stepId: "agent",
        sessionName: "default",
        agentKind: "operational",
        readOnlySession: true,
        executor: runnerExecutorInput(admission.runner),
        runner: runnerSupervisorInput({ snapshot: admission.runner }),
      } as const;
      const creates = () => db.select().from(executionCommands).where(and(
        eq(executionCommands.runId, runId), eq(executionCommands.kind, "session.create"),
      ));

      await assertOperationalDispatchIntegrity(db, runId, {
        verifyPhase: "pre_create", assignmentId: assignment.id,
      });
      await expect(client.createOwnedSession(owner, async () => ({
        ...request, resumeSessionId: "unqualified-checkpoint-handle",
      }))).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable" },
      });
      expect(await creates()).toEqual([]);
      expect(host.launches()).toBe(0);

      const original = await client.createOwnedSession(owner, async () => request);
      const [create] = await creates();
      expect(create).toMatchObject({ state: "succeeded", executionAssignmentId: assignment.id });
      const persistedRequest = readCreateIntent(create, client.host.hostKey).envelope.payload;
      expect(persistedRequest.resumeSessionId).toBeUndefined();
      const replacementFactory = vi.fn(async () => ({
        ...request, resumeSessionId: original.acpSessionId,
      }));
      const replayClient = await createExecutionHosts({ db }).forAssignment(assignment);
      expect(await replayClient.createOwnedSession(owner, replacementFactory)).toEqual(original);
      expect(replacementFactory).not.toHaveBeenCalled();
      expect(host.launches()).toBe(1);

      expect(await client.checkpoint(original.sessionId)).toMatchObject({
        sessionId: original.sessionId,
        alreadyCheckpointed: false,
      });
      await vi.waitFor(async () => {
        const [incarnation] = await db.select().from(runSessionIncarnations)
          .where(eq(runSessionIncarnations.hostSessionId, original.sessionId));
        expect(incarnation).toMatchObject({
          executionAssignmentId: assignment.id,
          acpSessionId: original.acpSessionId,
          state: "checkpointed",
        });
      }, { timeout: 10_000, interval: 100 });
      if (!original.isolationApplied) throw new Error("Missing protected execution identity");
      expect(host.retirementKind(original.isolationApplied.executionId)).toBe("scope_empty");
      expect(host.processPhases(runId)).toEqual(["released"]);

      await assertOperationalDispatchIntegrity(db, runId, {
        verifyPhase: "pre_resume", assignmentId: assignment.id,
      });
      const [observation] = await db.select().from(operationalIntegrityObservations).where(and(
        eq(operationalIntegrityObservations.runId, runId),
        eq(operationalIntegrityObservations.verifyPhase, "pre_resume"),
      ));
      expect(observation).toMatchObject({
        assignmentEpoch: assignment.epoch,
        hostStoreId: host.capability.storeId,
        generation: 1,
        verdict: "clean",
      });

      const candidate = {
        ...admission,
        owner,
        commandId: randomUUID(),
        issuedAt: new Date(),
        request: { ...request, executionWorkspaceId: persistedRequest.executionWorkspaceId },
      };
      expect(buildOfflineSessionIntent(candidate).target).toEqual(admission.target);
      expect(() => buildOfflineSessionIntent({
        ...candidate,
        request: { ...candidate.request, resumeSessionId: original.acpSessionId },
      })).toThrow(expect.objectContaining({
        details: { reason: "isolation_unavailable" },
      }));
      await expect(replayClient.createOwnedSession(owner, replacementFactory)).rejects.toMatchObject({
        details: { reason: "assignment_fenced" },
      });
      expect(replacementFactory).not.toHaveBeenCalled();
      expect((await creates()).map(({ id }) => id)).toEqual([create.id]);
      expect(host.launches()).toBe(1);

      const [retained] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(retained.operationalIntegrityBaseline).toEqual(baseline);
      expect(observation.baselineDigest).toBe(baseline.baselineDigest);
      expect(retained.executionAssignmentId).toBe(assignment.id);
      const [resource] = await db.select().from(operationalWorkspaceResources)
        .where(eq(operationalWorkspaceResources.id, originalResource.id));
      expect(resource).toEqual(originalResource);
      expect(await lstat(checkout, { bigint: true })).toMatchObject({
        dev: physical.dev,
        ino: physical.ino,
        birthtimeNs: physical.birthtimeNs,
      });
    },
  );
}, 90_000);
