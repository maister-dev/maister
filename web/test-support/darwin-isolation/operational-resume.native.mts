import { randomUUID } from "node:crypto";
import { lstat, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import { expect, it, vi } from "vitest";

import { withNativeBoardHost } from "./board-host.mts";
import { installNativeOperationalAgent } from "./operational-agent.mts";

import { runnerExecutorInput, runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { admitAgentGenerationTurn } from "@/lib/agents/generation-turn";
import { finalizeAgentRun, launchAgentRun } from "@/lib/agents/launch";
import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import { assertOperationalDispatchIntegrity } from "@/lib/agents/operational-context";
import { admitInitialAgentPrompt } from "@/lib/agents/prompt-owner";
import {
  agentTurns,
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  runs,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { runRemoteOperationalVerify } from "@/lib/execution-host/operational-integrity";
import { foldProtectedCreateReceipt } from "@/lib/execution-host/protected-create-receipt";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { buildOfflineSessionIntent, readOfflineAdmission } from "@/lib/execution-host/session-isolation";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { promoteNextPending } from "@/lib/scheduler";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

it("T35 performs positive same-host protected operational resume and completes clean disposal", async () => {
  await withNativeBoardHost(
    "native_operational_resume_positive",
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

      // While predecessor binding is still unretired (and before pre_resume), resume is refused.
      const unretiredAdmission = await readOfflineAdmission(db, assignment);
      if (!unretiredAdmission) throw new Error("Missing admission before retirement fold");
      expect(() => buildOfflineSessionIntent({
        ...unretiredAdmission,
        owner,
        commandId: randomUUID(),
        issuedAt: new Date(),
        request: {
          ...request,
          executionWorkspaceId: persistedRequest.executionWorkspaceId,
          resumeSessionId: original.acpSessionId,
        },
      })).toThrow(expect.objectContaining({
        details: { reason: "isolation_unavailable" },
      }));

      expect(await recoverExecutionCommands({ db })).toMatchObject({
        folded: 1,
        redelivered: 0,
        errors: [],
      });

      // Retired predecessor without clean pre_resume still refuses resume.
      const missingVerifyAdmission = await readOfflineAdmission(db, assignment);
      if (!missingVerifyAdmission) throw new Error("Missing admission before pre_resume");
      expect(() => buildOfflineSessionIntent({
        ...missingVerifyAdmission,
        owner,
        commandId: randomUUID(),
        issuedAt: new Date(),
        request: {
          ...request,
          executionWorkspaceId: persistedRequest.executionWorkspaceId,
          resumeSessionId: original.acpSessionId,
        },
      })).toThrow(expect.objectContaining({
        details: { reason: "isolation_unavailable" },
      }));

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

      const resumeAdmission = await readOfflineAdmission(db, assignment);
      if (!resumeAdmission) throw new Error("Missing admission after pre_resume");
      const candidate = {
        ...resumeAdmission,
        owner,
        commandId: randomUUID(),
        issuedAt: new Date(),
        request: { ...request, executionWorkspaceId: persistedRequest.executionWorkspaceId },
      };
      expect(buildOfflineSessionIntent(candidate).target).toEqual(admission.target);
      expect(() => buildOfflineSessionIntent({
        ...candidate,
        request: { ...candidate.request, resumeSessionId: "wrong-acp-handle" },
      })).toThrow(expect.objectContaining({
        details: { reason: "isolation_unavailable" },
      }));
      expect(buildOfflineSessionIntent({
        ...candidate,
        request: { ...candidate.request, resumeSessionId: original.acpSessionId },
      }).target).toEqual(admission.target);

      await expect(replayClient.createOwnedSession(owner, replacementFactory)).rejects.toMatchObject({
        details: { reason: "assignment_fenced" },
      });
      expect(replacementFactory).not.toHaveBeenCalled();
      expect((await creates()).map(({ id }) => id)).toEqual([create.id]);
      expect(host.launches()).toBe(1);

      // Admit a second turn on the same assignment and resume using the checkpointed ACP handle.
      const [runSession] = await db.select().from(runSessions)
        .where(and(eq(runSessions.runId, runId), eq(runSessions.sessionName, "default")));
      await db.update(agentTurns).set({ state: "superseded", completedAt: new Date() }).where(eq(agentTurns.id, turn.id));
      const [resumeTurn] = await db.insert(agentTurns).values({
        id: randomUUID(),
        runId,
        ordinal: 1,
        variant: "live_message",
        logicalKey: `resume:${assignment.id}:1`,
        prompt: "verify-repository-free",
        state: "claimed",
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        runSessionId: runSession.id,
      }).returning();
      const resumeOwner = {
        variant: "agent",
        turnId: resumeTurn.id,
        promptOrdinal: resumeTurn.ordinal,
      } as const;

      await expect(client.createOwnedSession(resumeOwner, async () => ({
        ...request, resumeSessionId: "wrong-acp-handle",
      }))).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable" },
      });
      expect(host.launches()).toBe(1);

      const resumed = await client.createOwnedSession(resumeOwner, async () => ({
        ...request, resumeSessionId: original.acpSessionId,
      }));
      expect(resumed.acpSessionId).toBe(original.acpSessionId);
      expect(resumed.sessionId).not.toBe(original.sessionId);
      expect(resumed.isolationApplied?.executionId).toEqual(expect.any(String));
      expect(resumed.isolationApplied?.executionId).not.toBe(original.isolationApplied.executionId);
      expect(host.launches()).toBe(2);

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

      const promptHandle = await client.prompt(
        resumed.hostSessionId,
        { stepId: "agent", prompt: "verify-repository-free" },
        { admitOwner: (tx) => admitInitialAgentPrompt(tx, client, resumed.hostSessionId) },
      );
      const promptResult = await client.waitForPrompt(promptHandle, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(promptResult.stopReason).toBe("end_turn");

      expect(await client.checkpoint(resumed.sessionId)).toMatchObject({
        sessionId: resumed.sessionId,
        alreadyCheckpointed: false,
      });
      await vi.waitFor(async () => {
        const [incarnation] = await db.select().from(runSessionIncarnations)
          .where(eq(runSessionIncarnations.hostSessionId, resumed.sessionId));
        expect(incarnation).toMatchObject({
          executionAssignmentId: assignment.id,
          acpSessionId: original.acpSessionId,
          state: "checkpointed",
        });
      }, { timeout: 10_000, interval: 100 });
      if (!resumed.isolationApplied) throw new Error("Missing resumed protected execution identity");
      expect(host.retirementKind(resumed.isolationApplied.executionId)).toBe("scope_empty");
      expect(host.processPhases(runId)).toEqual(["released", "released"]);
      expect(await recoverExecutionCommands({ db })).toMatchObject({
        folded: 1,
        redelivered: 0,
        errors: [],
      });

      const final = await finalizeAgentRun(runId, "Done", {
        db,
        expectedAssignmentId: assignment.id,
        finalText: [
          "```json maister:output",
          JSON.stringify({
            schemaVersion: 1,
            outcome: "success",
            summary: "Verified operational resume",
            coverage: { state: "complete", remainingKnown: 0 },
            counts: {
              scanned: 1,
              attempted: 1,
              completed: 1,
              failed: 0,
              skipped: 0,
              created: 0,
            },
            references: [],
            diagnostics: [],
          }),
          "```",
        ].join("\n"),
      });
      expect(final).toMatchObject({ finalized: true, status: "Done" });
      const afterDispose = await vi.waitUntil(async () => {
        const [run] = await db.select().from(runs).where(eq(runs.id, runId));
        return run?.operationalCleanup?.state === "released" ? run : false;
      }, { timeout: 15_000, interval: 100 });
      expect(afterDispose.operationalCleanup).toMatchObject({ state: "released", errorCode: null });
      await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
}, 120_000);

it("T35 refuses protected operational resume on drifted baseline, dirty pre_resume, held scope, or mismatched host, store, or assignment", async () => {
  await withNativeBoardHost(
    "native_operational_resume_refusals",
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
      const initialAdmission = await readOfflineAdmission(db, assignment);
      if (!initialAdmission?.target.workspace) throw new Error("Missing admission");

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
        executor: runnerExecutorInput(initialAdmission.runner),
        runner: runnerSupervisorInput({ snapshot: initialAdmission.runner }),
      } as const;
      const original = await client.createOwnedSession(owner, async () => request);
      const [create] = await db.select().from(executionCommands).where(and(
        eq(executionCommands.runId, runId), eq(executionCommands.kind, "session.create"),
      ));
      const persistedRequest = readCreateIntent(create, client.host.hostKey).envelope.payload;

      await client.checkpoint(original.sessionId);
      await vi.waitFor(async () => {
        const [incarnation] = await db.select().from(runSessionIncarnations)
          .where(eq(runSessionIncarnations.hostSessionId, original.sessionId));
        expect(incarnation?.state).toBe("checkpointed");
      }, { timeout: 10_000, interval: 100 });
      const [savedHost] = await db.select().from(executionHosts)
        .where(eq(executionHosts.id, executionHostId));
      expect(await foldProtectedCreateReceipt(db, create, savedHost, null, {
        logger: pino({ level: "silent" }),
        now: new Date(),
      })).toBe("held");
      const [heldBinding] = await db.select().from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.commandId, create.id));
      expect(heldBinding).toMatchObject({ state: "held", holdReason: "receipt_unavailable" });

      await assertOperationalDispatchIntegrity(db, runId, {
        verifyPhase: "pre_resume", assignmentId: assignment.id,
      });

      const [runSession] = await db.select().from(runSessions)
        .where(and(eq(runSessions.runId, runId), eq(runSessions.sessionName, "default")));
      await db.update(agentTurns).set({ state: "superseded", completedAt: new Date() }).where(eq(agentTurns.id, turn.id));
      const [resumeTurn] = await db.insert(agentTurns).values({
        id: randomUUID(),
        runId,
        ordinal: 1,
        variant: "live_message",
        logicalKey: `resume:${assignment.id}:1`,
        prompt: "verify-repository-free",
        state: "claimed",
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        runSessionId: runSession.id,
      }).returning();
      const resumeOwner = {
        variant: "agent",
        turnId: resumeTurn.id,
        promptOrdinal: resumeTurn.ordinal,
      } as const;
      const resumePayload = {
        ...request,
        executionWorkspaceId: persistedRequest.executionWorkspaceId,
        resumeSessionId: original.acpSessionId,
      };
      const expectResumeRefused = async (targetAssignment = assignment) => {
        const adm = await readOfflineAdmission(db, targetAssignment);
        if (!adm) throw new Error("Expected OfflineAdmission");
        expect(() => buildOfflineSessionIntent({
          ...adm,
          owner: resumeOwner,
          commandId: randomUUID(),
          issuedAt: new Date(),
          request: resumePayload,
        })).toThrow(expect.objectContaining({
          details: { reason: "isolation_unavailable" },
        }));
      };

      // 1. Held prior scope refuses resume (even with clean pre_resume)
      await expectResumeRefused();
      await expect(client.createOwnedSession(resumeOwner, async () => ({
        ...request, resumeSessionId: original.acpSessionId,
      }))).rejects.toMatchObject({
        details: { reason: "session_create_pending" },
      });

      // Settle held binding to retired/scope_empty and verify resume admission becomes eligible
      expect(await recoverExecutionCommands({
        db,
        now: () => new Date(Date.now() + 120_000),
      })).toMatchObject({ folded: 1, errors: [] });
      const cleanAgain = await readOfflineAdmission(db, assignment);
      expect(cleanAgain?.operationalResume?.acpSessionId).toBe(original.acpSessionId);

      // 2. Mismatched assignment (placementReason != launch or different epoch/id) refuses
      await expect(
        readOfflineAdmission(db, { ...assignment, placementReason: "resume" }),
      ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      await expect(
        readOfflineAdmission(db, { ...assignment, id: randomUUID(), epoch: assignment.epoch + 1 }),
      ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });

      // 3. Mismatched host / store refuses
      const otherHostId = randomUUID();
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(executionHosts).values({
          ...savedHost,
          id: otherHostId,
          kind: "outbound",
          transport: { kind: "outbound" },
          hostKey: `eh_${randomUUID().replaceAll("-", "")}`,
        });
      });
      await expect(
        readOfflineAdmission(db, { ...assignment, executionHostId: otherHostId }),
      ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });

      const caps = savedHost.capabilities as Record<string, unknown>;
      const iso = caps.isolation as Record<string, unknown>;
      const capEv = caps.capabilityEvidence as Record<string, unknown>;
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.update(executionHosts).set({
          capabilities: {
            ...caps,
            isolation: { ...iso, storeId: "wrong-store-id" },
            capabilityEvidence: { ...capEv, storeId: "wrong-store-id" },
          },
        }).where(eq(executionHosts.id, executionHostId));
      });
      await expect(readOfflineAdmission(db, assignment)).rejects.toMatchObject({
        details: { reason: "isolation_unavailable" },
      });
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.update(executionHosts).set({
          capabilities: savedHost.capabilities,
        }).where(eq(executionHosts.id, executionHostId));
      });

      // 4. Drifted workspace / dirty pre_resume refuses resume
      const checkout = host.checkoutPath(initialAdmission.target.workspace.id);
      await writeFile(join(checkout, "rogue.txt"), "drift\n", "utf8");
      const dirtyVerify = await runRemoteOperationalVerify(db, {
        runId, verifyPhase: "pre_resume", assignmentId: assignment.id,
      });
      expect(dirtyVerify.verdict).toBe("changed");
      await expectResumeRefused();
      await expect(client.createOwnedSession(resumeOwner, async () => ({
        ...request, resumeSessionId: original.acpSessionId,
      }))).rejects.toMatchObject({
        details: { reason: "isolation_unavailable" },
      });
      await rm(join(checkout, "rogue.txt"), { force: true });
      expect(host.launches()).toBe(1);
    },
  );
}, 120_000);
