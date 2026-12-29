import { randomUUID } from "node:crypto";
import { lstat, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { and, eq } from "drizzle-orm";
import pino from "pino";
import { expect, it, vi } from "vitest";

import { withNativeBoardHost } from "./board-host.mts";
import { NATIVE_CASE_MS, NATIVE_TRANSITION_MS } from "./native-timing.mts";
import { waitForNativeOperationalPreparation, installNativeOperationalAgent } from "./operational-agent.mts";

import { runnerExecutorInput, runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { admitAgentGenerationTurn } from "@/lib/agents/generation-turn";
import { assertAgentSessionBindingsQuiescent } from "@/lib/agents/execution-quiescence";
import { finalizeAgentRun, launchAgentRun } from "@/lib/agents/launch";
import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import { assertOperationalDispatchIntegrity } from "@/lib/agents/operational-context";
import {
  admitAgentTurnPrompt,
  admitInitialAgentPrompt,
  agentPromptOwners,
  waitForAgentPrompt,
} from "@/lib/agents/prompt-owner";
import { authorizeAgentPermissionResume } from "@/lib/agents/permission-resume";
import {
  agentTurns,
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  hitlRequests,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  runs,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import { agentPermissionResumeSchema } from "@/lib/execution-host/agent-permission-handoff";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { ensurePrimaryExecutionDataPlane } from "@/lib/execution-host/event-plane";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { recordHostPressureSample } from "@/lib/execution-host/host-pressure";
import { runRemoteOperationalVerify } from "@/lib/execution-host/operational-integrity";
import { foldProtectedCreateReceipt } from "@/lib/execution-host/protected-create-receipt";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { buildOfflineSessionIntent, readOfflineAdmission } from "@/lib/execution-host/session-isolation";
import { claimAgentIdleResumeInTransaction } from "@/lib/runs/state-transitions";
import { stopRunForUser } from "@/lib/runs/stop";
import { promoteNextPending } from "@/lib/scheduler";
import { git } from "@/test-support/git-fixture";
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

      await waitForNativeOperationalPreparation(db, runId);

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
      const primaryResource = eq(operationalWorkspaceResources.id, originalResource.id);
      const unavailable = {
        code: "PRECONDITION", details: { reason: "isolation_unavailable" },
      };

      // Even after a clean V3 observation, the live primary must match at dispatch.
      for (const drift of [
        { workspaceGeneration: originalResource.workspaceGeneration! + 1 },
        { hostStoreId: randomUUID() },
        { removedAt: new Date() },
      ]) {
        await db.update(operationalWorkspaceResources).set(drift).where(primaryResource);
        await expect(client.createOwnedSession(owner, async () => request))
          .rejects.toMatchObject(unavailable);
        await expect(readOfflineAdmission(db, assignment, { mode: "follow_up" }))
          .rejects.toMatchObject(unavailable);
        expect(await creates()).toEqual([]);
        expect(host.launches()).toBe(0);
        await db.update(operationalWorkspaceResources).set({
          workspaceGeneration: originalResource.workspaceGeneration,
          hostStoreId: originalResource.hostStoreId,
          removedAt: originalResource.removedAt,
        }).where(primaryResource);
      }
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
      }, { timeout: NATIVE_TRANSITION_MS, interval: 100 });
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
        signal: AbortSignal.timeout(NATIVE_TRANSITION_MS),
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
      }, { timeout: NATIVE_TRANSITION_MS, interval: 100 });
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
      }, { timeout: NATIVE_TRANSITION_MS, interval: 100 });
      expect(afterDispose.operationalCleanup).toMatchObject({ state: "released", errorCode: null });
      await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
}, NATIVE_CASE_MS);

it("T35 refuses protected operational resume on drifted baseline, dirty pre_resume, held scope, or mismatched host, store, or assignment", async () => {
  await withNativeBoardHost(
    "native_operational_resume_refusals",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId, freezeRunnerEvidence }) => {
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

      await waitForNativeOperationalPreparation(db, runId);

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
      }, { timeout: NATIVE_TRANSITION_MS, interval: 100 });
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

      // Place the hold after pre_resume verification and with retry backoff headroom
      // so slow native host I/O cannot let createOwnedSession recover the receipt early.
      const [savedHost] = await db.select().from(executionHosts)
        .where(eq(executionHosts.id, executionHostId));
      const [beforeHold] = await db.select().from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.commandId, create.id));
      if (!beforeHold) throw new Error("Missing isolation binding before hold");
      const holdNow = new Date(Math.max(
        Date.now(),
        Math.min(Date.now() + 60_000, beforeHold.retryDeadlineAt.getTime() - 10_000),
      ));
      expect(await foldProtectedCreateReceipt(db, create, savedHost, null, {
        logger: pino({ level: "silent" }),
        now: holdNow,
      })).toBe("held");
      const [heldBinding] = await db.select().from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.commandId, create.id));
      expect(heldBinding).toMatchObject({ state: "held", holdReason: "receipt_unavailable" });
      expect(heldBinding.nextRetryAt?.getTime()).toBeGreaterThan(Date.now());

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
      // Freeze background runner observation before capability tampering so
      // earlier preparation stays fresh without racing the 20 s refresh loop.
      await freezeRunnerEvidence();
      const [frozenHost] = await db.select().from(executionHosts)
        .where(eq(executionHosts.id, executionHostId));
      const otherHostId = randomUUID();
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(executionHosts).values({
          ...frozenHost,
          id: otherHostId,
          kind: "outbound",
          transport: { kind: "outbound" },
          hostKey: `eh_${randomUUID().replaceAll("-", "")}`,
        });
      });
      await expect(
        readOfflineAdmission(db, { ...assignment, executionHostId: otherHostId }),
      ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });

      const caps = frozenHost.capabilities as Record<string, unknown>;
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
          capabilities: frozenHost.capabilities,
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
}, NATIVE_CASE_MS);

for (const scenario of ["none", "repo_read", "worktree", "stop_on_resume"] as const) {
  it(`T35 F11 resumes protected operational agent through real claimAgentIdleResumeInTransaction successor assignment (${scenario})`, async () => {
    const workspaceMode = scenario === "stop_on_resume" ? "none" : scenario;
    const gate = Promise.withResolvers<void>();
    const registered = Promise.withResolvers<void>();
    let workers = 0;
    vi.stubEnv("MAISTER_EVENT_OUTBOX_LOW_ROWS", "4");
    vi.stubEnv("MAISTER_EVENT_OUTBOX_SOFT_ROWS", "24");
    vi.stubEnv("MAISTER_EVENT_OUTBOX_HARD_ROWS", "4000");
    await withNativeBoardHost(
      `native_operational_idle_wake_${scenario}`,
      seedTaskLaunchFixture,
      async ({ db, root, project, host, executionHostId }) => {
        if (workspaceMode === "repo_read") {
          await writeFile(
            join(project.repo, host.offlineEditPath),
            "original\n",
            { flag: "wx" },
          );
          await git(project.repo, "add", "--", host.offlineEditPath);
          await git(project.repo, "commit", "-qm", "Pinned read-only source fixture");
        }
        const expectedPrompt =
          workspaceMode === "none"
            ? "verify-repository-free"
            : workspaceMode === "repo_read"
              ? "verify-pinned-repository"
              : "verify-operational-worktree";
        const expectedResourceKind =
          workspaceMode === "none"
            ? "plain_directory"
            : workspaceMode === "repo_read"
              ? "ephemeral_checkout"
              : "worktree";
        const agentId = await installNativeOperationalAgent(
          db,
          root,
          project,
          workspaceMode,
          "",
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

        await waitForNativeOperationalPreparation(db, runId);

        expect(
          await promoteNextPending({
            db,
            pool: "agent",
            startAgentRun: async () => {},
          }),
        ).toMatchObject({ promotedRunId: runId });
        const [assignment1] = await db
          .select()
          .from(executionAssignments)
          .where(eq(executionAssignments.runId, runId));
        const initialAdmission = await readOfflineAdmission(db, assignment1);
        if (!initialAdmission?.target.workspace)
          throw new Error("Missing protected operational admission");

        const [prepared] = await db.select().from(runs).where(eq(runs.id, runId));
        const baseline = prepared.operationalIntegrityBaseline;
        if (!isOperationalHostBaselineV3(baseline))
          throw new Error("Missing V3 operational baseline");
        expect(baseline).toMatchObject({
          version: 3,
          generation: 1,
          resourceKind: expectedResourceKind,
        });
        const checkout = host.checkoutPath(initialAdmission.target.workspace.id);
        const physical = await lstat(checkout, { bigint: true });

        const hosts = createExecutionHosts({ db });
        const client1 = await hosts.forAssignment(assignment1);
        const samplePressure = async () => {
          const status = await hosts.local().platformStatus();

          if (status.kind !== "ready" || !status.health.stream || !status.health.host)
            throw new Error("Missing host outbox sample");
          return recordHostPressureSample({
            db,
            hostKey: status.health.host.hostKey,
            stream: status.health.stream,
          });
        };
        const turn1 = await db.transaction((tx) =>
          admitAgentGenerationTurn(tx, {
            runId,
            assignmentId: assignment1.id,
            variant: "initial",
            prompt: `${expectedPrompt} pressure-on-initial-prompt`,
          }),
        );
        const owner1 = {
          variant: "agent",
          turnId: turn1.id,
          promptOrdinal: turn1.ordinal,
        } as const;
        const request = {
          stepId: "agent",
          sessionName: "default",
          agentKind: "operational",
          readOnlySession: workspaceMode !== "worktree",
          executor: runnerExecutorInput(initialAdmission.runner),
          runner: runnerSupervisorInput({ snapshot: initialAdmission.runner }),
        } as const;

        await assertOperationalDispatchIntegrity(db, runId, {
          verifyPhase: "pre_create",
          assignmentId: assignment1.id,
        });
        const original = await client1.createOwnedSession(
          owner1,
          async () => request,
        );
        // Hold runtime ACKs until the real supervisor parks the producer.
        await stopRuntimeEventConsumers();
        const promptHandle1 = await client1.prompt(
          original.hostSessionId,
          { stepId: "agent", prompt: turn1.prompt },
          {
            admitOwner: (tx) =>
              admitAgentTurnPrompt(tx, client1, original.hostSessionId, turn1.id),
          },
        );
        await expect.poll(() => host.processPhases(runId), { timeout: NATIVE_TRANSITION_MS })
          .toEqual(["released"]);
        expect(await samplePressure()).toMatchObject({ transition: "entered" });
        expect(await ensurePrimaryExecutionDataPlane({
          db, refreshDirectRunners: false,
        })).toMatchObject({ status: "registered" });
        await waitForAgentPrompt(
          db,
          client1,
          promptHandle1.commandId,
          AbortSignal.timeout(NATIVE_TRANSITION_MS),
        );
        expect(await db.select().from(executionCommands)
          .where(eq(executionCommands.id, promptHandle1.commandId))).toMatchObject([{
          state: "failed",
          applicationState: "applied",
          lastError: { details: { reason: "session_checkpointed", cause: "outbox_pressure" } },
        }]);
        const [turn1After] = await db
          .select({ state: agentTurns.state })
          .from(agentTurns)
          .where(eq(agentTurns.id, turn1.id));
        expect(turn1After?.state).toBe("applied");

        await vi.waitFor(
          async () => {
            const [incarnation] = await db
              .select()
              .from(runSessionIncarnations)
              .where(eq(runSessionIncarnations.hostSessionId, original.sessionId));
            expect(incarnation).toMatchObject({
              executionAssignmentId: assignment1.id,
              acpSessionId: original.acpSessionId,
              state: "checkpointed",
            });
          },
          { timeout: NATIVE_TRANSITION_MS, interval: 100 },
        );
        expect(await recoverExecutionCommands({ db })).toMatchObject({
          folded: 1,
          redelivered: 0,
          errors: [],
        });

        const [parked] = await db.select().from(runs).where(eq(runs.id, runId));
        expect(parked).toMatchObject({
          status: "NeedsInputIdle",
          checkpointAt: expect.any(Date),
          resumeRequestedAt: expect.any(Date),
        });
        expect(await db.select().from(executionAssignments)
          .where(eq(executionAssignments.id, assignment1.id))).toMatchObject([
          { state: "released", releasedReason: "parked" },
        ]);
        await expect.poll(samplePressure, { timeout: NATIVE_TRANSITION_MS })
          .toMatchObject({ transition: "cleared" });

        const [savedHost] = await db
          .select()
          .from(executionHosts)
          .where(eq(executionHosts.id, executionHostId));

        // Real idle wake mints successor assignment (epoch 2, placementReason: "resume")
        // and admits the verified resume turn via admitCompletedAgentResume.
        const wake = await db.transaction((tx) =>
          claimAgentIdleResumeInTransaction(tx, runId, {
            placement: { host: savedHost },
          }),
        );
        expect(wake.ok).toBe(true);
        if (!wake.ok || !wake.assignment)
          throw new Error("Expected successor resume assignment");
        const assignment2 = wake.assignment;
        expect(assignment2.id).not.toBe(assignment1.id);
        expect(assignment2.epoch).toBe(assignment1.epoch + 1);
        expect(assignment2.placementReason).toBe("resume");
        expect(assignment2.executionWorkspaceId).toBe(
          assignment1.executionWorkspaceId,
        );

        const [resumeTurn] = await db
          .select()
          .from(agentTurns)
          .where(
            and(
              eq(agentTurns.runId, runId),
              eq(agentTurns.executionAssignmentId, assignment2.id),
              eq(agentTurns.variant, "resume"),
            ),
          );
        expect(resumeTurn).toMatchObject({
          assignmentEpoch: assignment2.epoch,
          prompt: turn1.prompt,
        });
        const resumeOwner = {
          variant: "agent",
          turnId: resumeTurn.id,
          promptOrdinal: resumeTurn.ordinal,
        } as const;

        // Before pre_resume verify on successor assignment, readOfflineAdmission must refuse.
        await expect(readOfflineAdmission(db, assignment2)).rejects.toMatchObject({
          details: { reason: "isolation_unavailable" },
        });

        await assertOperationalDispatchIntegrity(db, runId, {
          verifyPhase: "pre_resume",
          assignmentId: assignment2.id,
        });

        // Negative: unauthorized successor without verified resume turn must refuse.
        await db
          .transaction(async (tx) => {
            await tx
              .update(agentTurns)
              .set({ state: "superseded", completedAt: new Date() })
              .where(eq(agentTurns.id, resumeTurn.id));
            await expect(readOfflineAdmission(tx, assignment2)).rejects.toMatchObject({
              details: { reason: "isolation_unavailable" },
            });
            throw new Error("rollback_negative_check");
          })
          .catch((error: unknown) => {
            if (!(error instanceof Error) || error.message !== "rollback_negative_check")
              throw error;
          });

        const resumeAdmission = await readOfflineAdmission(db, assignment2);
        expect(resumeAdmission).toMatchObject({
          operationalResume: { acpSessionId: original.acpSessionId },
          requireResumeSessionId: true,
        });

        // Successor assignment must refuse creating a fresh session without resumeSessionId
        // or with a mismatched resumeSessionId.
        const client2 = await createExecutionHosts({ db }).forAssignment(assignment2);
        await expect(
          client2.createOwnedSession(resumeOwner, async () => request),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable" },
        });
        await expect(
          client2.createOwnedSession(resumeOwner, async () => ({
            ...request,
            resumeSessionId: "wrong-acp-handle",
          })),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable" },
        });
        expect(host.launches()).toBe(1);

        const creating = client2.createOwnedSession(
          resumeOwner,
          async () => ({
            ...request,
            resumeSessionId: original.acpSessionId,
          }),
        );
        if (scenario === "stop_on_resume") {
          const outcome = Promise.allSettled([creating]);
          try {
            await Promise.race([
              registered.promise,
              outcome.then(() => { throw new Error("The resume ended before native registration"); }),
            ]);
            const result = await stopRunForUser(project.userId, runId);
            expect(result).toMatchObject({ ok: true, runStatus: "Abandoned", supervisorStopped: true });
            expect(await outcome).toMatchObject([{ status: "rejected" }]);
            expect(await db.select().from(executionAssignments)
              .where(eq(executionAssignments.id, assignment2.id))).toMatchObject([{ state: "released" }]);
            expect(await db.select().from(executionIsolationBindings)
              .where(eq(executionIsolationBindings.assignmentId, assignment2.id)))
              .toMatchObject([{ state: "retired", appliedAt: null, physicalRetiredAt: expect.any(Date) }]);
            expect(host.processPhases(runId)).toEqual(["released", "released"]);
            expect(workers).toBe(1);
            await expect(assertAgentSessionBindingsQuiescent(db, {
              id: runId, executionAssignmentId: assignment2.id,
            })).rejects.toMatchObject({ details: { reason: "agent_execution_quiescence_unproven" } });
            await expect.poll(async () => {
              const [run] = await db.select().from(runs).where(eq(runs.id, runId));
              return run.operationalCleanup;
            }, { timeout: NATIVE_TRANSITION_MS }).toMatchObject({ state: "released", errorCode: null });
            await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
          } finally {
            gate.resolve();
            await outcome;
          }
          return;
        }
        const resumed = await creating;
        expect(resumed.acpSessionId).toBe(original.acpSessionId);
        expect(resumed.sessionId).not.toBe(original.sessionId);
        expect(resumed.isolationApplied?.executionId).toEqual(expect.any(String));
        expect(resumed.isolationApplied?.executionId).not.toBe(
          original.isolationApplied?.executionId,
        );
        expect(host.launches()).toBe(2);
        expect(await lstat(checkout, { bigint: true })).toMatchObject({
          dev: physical.dev,
          ino: physical.ino,
          birthtimeNs: physical.birthtimeNs,
        });

        const promptHandle2 = await client2.prompt(
          resumed.hostSessionId,
          { stepId: "agent", prompt: resumeTurn.prompt },
          {
            admitOwner: (tx) =>
              admitAgentTurnPrompt(
                tx,
                client2,
                resumed.hostSessionId,
                resumeTurn.id,
              ),
          },
        );
        // Owner application includes session shutdown and terminal workspace verification.
        expect(
          (
            await client2.waitForPrompt(promptHandle2, {
              signal: AbortSignal.timeout(NATIVE_TRANSITION_MS),
              owners: agentPromptOwners,
            })
          ).stopReason,
        ).toBe("end_turn");

        await vi.waitFor(
          async () => {
            const [incarnation] = await db
              .select()
              .from(runSessionIncarnations)
              .where(eq(runSessionIncarnations.hostSessionId, resumed.sessionId));
            expect(incarnation).toMatchObject({
              executionAssignmentId: assignment2.id,
              assignmentEpoch: assignment2.epoch,
              acpSessionId: original.acpSessionId,
              state: "exited",
            });
          },
          { timeout: NATIVE_TRANSITION_MS, interval: 100 },
        );
        expect(host.processPhases(runId)).toEqual(["released", "released"]);
        expect(await recoverExecutionCommands({ db })).toMatchObject({
          folded: 0,
          redelivered: 0,
          errors: [],
        });

        expect(await db.select().from(executionCommands)
          .where(eq(executionCommands.id, promptHandle2.commandId))).toMatchObject([
          { state: "succeeded", applicationState: "applied" },
        ]);
        expect(await db.select().from(agentTurns).where(eq(agentTurns.id, resumeTurn.id)))
          .toMatchObject([{ state: "applied", commandId: promptHandle2.commandId }]);
        const afterDispose = await vi.waitUntil(
          async () => {
            const [run] = await db.select().from(runs).where(eq(runs.id, runId));
            return run?.operationalCleanup?.state === "released" ? run : false;
          },
          { timeout: NATIVE_TRANSITION_MS, interval: 100 },
        );
        expect(afterDispose.status).toBe("Done");
        expect(afterDispose.operationalCleanup).toMatchObject({
          state: "released",
          errorCode: null,
        });
        await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
      },
      {
        producerPauseMaxMs: 500,
        ...(workspaceMode === "repo_read" && { repoRead: true }),
        ...(scenario === "stop_on_resume" && {
          observe: {
            async beforeAuthorize() {
              if (workers !== 1) return;
              registered.resolve();
              await gate.promise;
            },
            async workerStarted() { workers++; },
          },
        }),
      },
    );
  }, NATIVE_CASE_MS);
}

it("R2-11 / T35 resumes a checkpointed HITL permission continuation via authorizeAgentPermissionResume across successor epochs and retires cleanly", async () => {
  await withNativeBoardHost(
    "native_operational_hitl_checkpoint_resume",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId }) => {
      const agentId = await installNativeOperationalAgent(
        db,
        root,
        project,
        "none",
        "",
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

      await waitForNativeOperationalPreparation(db, runId);

      expect(
        await promoteNextPending({
          db,
          pool: "agent",
          startAgentRun: async () => {},
        }),
      ).toMatchObject({ promotedRunId: runId });

      const [assignment1] = await db
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, runId));
      const admission1 = await readOfflineAdmission(db, assignment1);
      if (!admission1?.target.workspace)
        throw new Error("Missing initial protected operational admission");

      const checkout = host.checkoutPath(admission1.target.workspace.id);
      const physical = await lstat(checkout, { bigint: true });
      const client1 = await createExecutionHosts({ db }).forAssignment(
        assignment1,
      );
      const turn1 = await db.transaction((tx) =>
        admitAgentGenerationTurn(tx, {
          runId,
          assignmentId: assignment1.id,
          variant: "initial",
          prompt: "verify-repository-free",
        }),
      );
      const owner1 = {
        variant: "agent",
        turnId: turn1.id,
        promptOrdinal: turn1.ordinal,
      } as const;
      const request = {
        stepId: "agent",
        sessionName: "default",
        agentKind: "operational" as const,
        readOnlySession: true,
        executor: runnerExecutorInput(admission1.runner),
        runner: runnerSupervisorInput({ snapshot: admission1.runner }),
      };

      await assertOperationalDispatchIntegrity(db, runId, {
        verifyPhase: "pre_create",
        assignmentId: assignment1.id,
      });
      const original = await client1.createOwnedSession(
        owner1,
        async () => request,
      );
      const promptHandle1 = await client1.prompt(
        original.hostSessionId,
        { stepId: "agent", prompt: turn1.prompt },
        {
          admitOwner: (tx) =>
            admitAgentTurnPrompt(tx, client1, original.hostSessionId, turn1.id),
        },
      );
      expect(
        (
          await client1.waitForPrompt(promptHandle1, {
            signal: AbortSignal.timeout(NATIVE_TRANSITION_MS),
          })
        ).stopReason,
      ).toBe("end_turn");

      expect(await client1.checkpoint(original.sessionId)).toMatchObject({
        sessionId: original.sessionId,
        alreadyCheckpointed: false,
      });

      let incarnation1Id = "";
      await vi.waitFor(
        async () => {
          const [incarnation] = await db
            .select()
            .from(runSessionIncarnations)
            .where(
              eq(runSessionIncarnations.hostSessionId, original.sessionId),
            );
          expect(incarnation).toMatchObject({
            executionAssignmentId: assignment1.id,
            acpSessionId: original.acpSessionId,
            state: "checkpointed",
          });
          incarnation1Id = incarnation.id;
        },
        { timeout: NATIVE_TRANSITION_MS, interval: 100 },
      );

      expect(await recoverExecutionCommands({ db })).toMatchObject({
        folded: 1,
        redelivered: 0,
        errors: [],
      });

      // Record a real checkpointed `permission` HITL request and human response,
      // release assignment1 as `checkpointed`, mint successor assignment2 (`resume`),
      // and invoke the real `authorizeAgentPermissionResume` grant producer.
      const hitlId = randomUUID();
      const [promptCmd1] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, promptHandle1.commandId));
      if (!promptCmd1) throw new Error("Expected settled prompt1 command");

      const assignment2 = await db.transaction(async (tx) => {
        await tx.insert(hitlRequests).values({
          id: hitlId,
          runId,
          stepId: "agent",
          kind: "permission",
          prompt: "Allow read-only workspace inspection",
          schema: {
            kind: "permission",
            requestId: `perm-${randomUUID().slice(0, 8)}`,
            supervisorSessionId: original.sessionId,
            options: [{ optionId: "allow_once" }],
            agentPrompt: {
              version: 1,
              commandId: promptCmd1.id,
              turnId: turn1.id,
              promptOrdinal: turn1.ordinal,
              assignmentId: assignment1.id,
              incarnationId: incarnation1Id,
            },
          },
          response: {
            optionId: "allow_once",
          },
          respondedAt: null,
        });
        await tx
          .update(agentTurns)
          .set({ state: "dispatched", completedAt: null })
          .where(eq(agentTurns.id, turn1.id));
        await tx
          .update(runs)
          .set({ status: "NeedsInput", checkpointAt: new Date() })
          .where(eq(runs.id, runId));
        await releaseAssignmentForRun(tx, runId, "checkpointed");
        const next = await mintAssignment(tx, {
          runId,
          hostId: executionHostId,
          reason: "resume",
        });
        await tx
          .update(runs)
          .set({ status: "Running", checkpointAt: null })
          .where(eq(runs.id, runId));
        const [withWorkspace] = await tx
          .update(executionAssignments)
          .set({ executionWorkspaceId: assignment1.executionWorkspaceId })
          .where(eq(executionAssignments.id, next.id))
          .returning();
        await authorizeAgentPermissionResume(tx, withWorkspace);
        return withWorkspace;
      });

      // Confirm the real grant producer wrote a strict `_agentResume` grant WITHOUT `sourceAssignmentId`.
      const [grantedHitl] = await db
        .select()
        .from(hitlRequests)
        .where(eq(hitlRequests.id, hitlId));
      const grantObj = (grantedHitl?.response as Record<string, unknown> | null)
        ?._agentResume as Record<string, unknown>;
      expect(agentPermissionResumeSchema.safeParse(grantObj).success).toBe(true);
      expect("sourceAssignmentId" in grantObj).toBe(false);

      const [resumeTurn] = await db
        .select()
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.runId, runId),
            eq(agentTurns.executionAssignmentId, assignment2.id),
            eq(agentTurns.variant, "resume"),
          ),
        );
      expect(resumeTurn).toBeTruthy();

      await assertOperationalDispatchIntegrity(db, runId, {
        verifyPhase: "pre_resume",
        assignmentId: assignment2.id,
      });

      // Negative control: forged resumeSessionId in the HITL grant MUST fail admission.
      await db
        .transaction(async (tx) => {
          await tx
            .update(hitlRequests)
            .set({
              response: {
                ...(grantedHitl!.response as Record<string, unknown>),
                _agentResume: {
                  ...grantObj,
                  resumeSessionId: "forged-acp-session",
                },
              },
            })
            .where(eq(hitlRequests.id, hitlId));
          await expect(readOfflineAdmission(tx, assignment2)).rejects.toMatchObject({
            details: { reason: "isolation_unavailable" },
          });
          throw new Error("rollback_negative_check");
        })
        .catch((error: unknown) => {
          if (
            !(error instanceof Error) ||
            error.message !== "rollback_negative_check"
          )
            throw error;
        });

      // Positive control: real checkpointed HITL grant MUST authorize successor epoch 2.
      const resumeAdmission = await readOfflineAdmission(db, assignment2);
      expect(resumeAdmission).toMatchObject({
        operationalResume: { acpSessionId: original.acpSessionId },
        requireResumeSessionId: true,
      });

      const client2 = await createExecutionHosts({ db }).forAssignment(
        assignment2,
      );
      const resumeOwner = {
        variant: "agent",
        turnId: resumeTurn.id,
        promptOrdinal: resumeTurn.ordinal,
      } as const;
      const resumed = await client2.createOwnedSession(
        resumeOwner,
        async () => ({
          ...request,
          resumeSessionId: original.acpSessionId,
        }),
      );
      expect(resumed.acpSessionId).toBe(original.acpSessionId);
      expect(resumed.sessionId).not.toBe(original.sessionId);
      expect(host.launches()).toBe(2);

      const promptHandle2 = await client2.prompt(
        resumed.hostSessionId,
        { stepId: "agent", prompt: resumeTurn.prompt },
        {
          admitOwner: (tx) =>
            admitAgentTurnPrompt(
              tx,
              client2,
              resumed.hostSessionId,
              resumeTurn.id,
            ),
        },
      );
      expect(
        (
          await client2.waitForPrompt(promptHandle2, {
            signal: AbortSignal.timeout(NATIVE_TRANSITION_MS),
          })
        ).stopReason,
      ).toBe("end_turn");

      expect(await client2.checkpoint(resumed.sessionId)).toMatchObject({
        sessionId: resumed.sessionId,
        alreadyCheckpointed: false,
      });
      await vi.waitFor(
        async () => {
          const [incarnation] = await db
            .select()
            .from(runSessionIncarnations)
            .where(eq(runSessionIncarnations.hostSessionId, resumed.sessionId));
          expect(incarnation).toMatchObject({
            executionAssignmentId: assignment2.id,
            assignmentEpoch: assignment2.epoch,
            acpSessionId: original.acpSessionId,
            state: "checkpointed",
          });
        },
        { timeout: NATIVE_TRANSITION_MS, interval: 100 },
      );
      expect(host.processPhases(runId)).toEqual(["released", "released"]);
      expect(await recoverExecutionCommands({ db })).toMatchObject({
        folded: 1,
        redelivered: 0,
        errors: [],
      });
      // Mark the resumed permission request settled before finalizing the completed Run.
      await db
        .update(hitlRequests)
        .set({ respondedAt: new Date() })
        .where(eq(hitlRequests.id, hitlId));
      expect(await lstat(checkout, { bigint: true })).toMatchObject({
        dev: physical.dev,
        ino: physical.ino,
        birthtimeNs: physical.birthtimeNs,
      });

      const final = await finalizeAgentRun(runId, "Done", {
        db,
        expectedAssignmentId: assignment2.id,
        finalText: [
          "```json maister:output",
          JSON.stringify({
            schemaVersion: 1,
            outcome: "success",
            summary: "Verified checkpointed HITL agent_question resume",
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
      const afterDispose = await vi.waitUntil(
        async () => {
          const [run] = await db.select().from(runs).where(eq(runs.id, runId));
          return run?.operationalCleanup?.state === "released" ? run : false;
        },
        { timeout: NATIVE_TRANSITION_MS, interval: 100 },
      );
      expect(afterDispose.operationalCleanup).toMatchObject({
        state: "released",
        errorCode: null,
      });
      await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
}, NATIVE_CASE_MS);
