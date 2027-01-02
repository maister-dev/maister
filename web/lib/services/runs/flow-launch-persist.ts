import { captureOptionalRunIsolation } from "@/lib/execution-isolation/optional-capture";
import "server-only";

import type { TasklessAgentFlowCarrierAdmission } from "@/lib/agents/carrier-launch-authority";
import type { AcceptedTaskLaunchExecution } from "@/lib/tasks/launch-execution";
import type { CapabilityAgent } from "@/lib/config.schema";
import type { DeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { PreAdoptFlowLaunch, ResolvedFlowPlan } from "./flow-launch-resolve";
import type {
  buildFrozenCapabilitySet,
  materializeFlowWorkspaceAndCaptureInputs,
} from "./flow-launch-workspace";
import type { LaunchRunContext, LaunchRunInput, PromotionMode, RunsDb } from "./types";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import { requireLocalProjectPath } from "@/lib/project-source";
import { sessionNameForPackageNode } from "@/lib/capabilities/package-delivery";
import {
  resolveAgentChainDepth,
  resolveProjectEventChainDepth,
} from "@/lib/agents/chain-depth";
import { prepareProjectCoordinatorAssignmentAdmission } from "@/lib/specialist-assignments/project-admission";
import { activateInitialSpecialistAssignmentRunInTransaction } from "@/lib/specialist-assignments/store";
import { localFlowId } from "@/lib/flows/package-flow-ref";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  linkInitialEventRun,
  lockAgentEventClaim,
} from "@/lib/agents/event-claims";
import {
  liveAgentScheduleId,
  loadCronLaunchEvidence,
} from "@/lib/agents/scheduled-request-store";
import { resolveLaunchBrainContext } from "@/lib/brain/ambient-config";
import {
  evaluationParticipants,
  runs,
  runSessions,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { isPrimaryFlowServerSourceKind } from "@/lib/tasks/launch-server-source";
import { launchIntentRole } from "@/lib/tasks/launch-role";
import { nativeKnowledgeCaptureAtLaunch } from "@/lib/brain/knowledge-launch-capture";
import { admitDelegatedChild } from "@/lib/orchestrator/admission";
import { flowLaunchAutoPromote } from "@/lib/runs/delivery-trigger";
import { requiresLaunchUnattended } from "@/lib/runs/execution-policy";
import { logExecPolicyAction } from "@/lib/runs/exec-policy-audit";
import {
  runExecutionBindingFromIntent,
  transitionTaskInFlightForPrimaryBind,
} from "@/lib/tasks/primary-bind";
import { mintPlacement } from "@/lib/execution-host";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { assertInteractiveProjectPlacement } from "@/lib/execution-host/project-placement";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";

export async function persistFlowLaunchInTx(args: {
  db: RunsDb;
  runId: string;
  input: LaunchRunInput;
  ctx: LaunchRunContext;
  accepted: AcceptedTaskLaunchExecution | null;
  carrier: TasklessAgentFlowCarrierAdmission | null;
  pre: PreAdoptFlowLaunch;
  plan: ResolvedFlowPlan;
  resolvedCapabilitySet: Awaited<ReturnType<typeof buildFrozenCapabilitySet>>;
  materialized: Awaited<
    ReturnType<typeof materializeFlowWorkspaceAndCaptureInputs>
  >;
  branch: string;
  base: string;
  baseCommit: string;
  target: string;
  deliveryPolicy: DeliveryPolicy;
  promotionMode: PromotionMode;
  worktreePath: string | null;
  keyedCarrier: boolean;
  newAttempt: number;
}): Promise<{ adoptedRunId: string | null }> {
  const {
    db,
    runId,
    input,
    ctx,
    accepted,
    carrier,
    pre,
    plan,
    resolvedCapabilitySet,
    materialized,
    branch,
    base,
    baseCommit,
    target,
    deliveryPolicy,
    promotionMode,
    worktreePath,
    keyedCarrier,
    newAttempt,
  } = args;
  const {
    task,
    project,
    agentId,
    agentActivity,
    taskAdmission,
    executionPolicy,
    scheduledReservation,
    cronEvidence,
    scheduledRequestSnapshot,
    inheritedEvaluationParticipation,
    evaluationHoldStudyId,
    placementPolicy,
    hostPreparesWorkspace,
  } = pre;
  const {
    flow,
    revision,
    manifest,
    compiled,
    flowPublicationGrant,
    autonomousCompletionGrant,
    resultContract,
    sessionResolutions,
    roles,
    runnerIds,
    workspaceDemand,
    interactivePlacement,
    placementHost,
    executionDataPlaneMode,
  } = plan;
  const { setupRevisionId, workspaceInputs } = materialized;
  const localRepoPath = () =>
    requireLocalProjectPath(project.repoPath, "services/runs");

  let adoptedRunId: string | null = null;

  await db.transaction(async (tx) => {
    const eventClaimId =
      (input.triggerEventId != null || input.eventIssuer) && agentId
        ? ((
            await lockAgentEventClaim(tx, {
              projectId: project.id,
              agentId,
              trigger: {
                source: input.triggerSource ?? "",
                eventId: input.triggerEventId,
                payload: input.triggerPayload,
                issuer: input.eventIssuer,
              },
            })
          )?.id ?? null)
        : null;

    if (
      carrier &&
      ((input.agentEventClaimId ?? null) !== eventClaimId ||
        task.agentEventClaimId !== eventClaimId)
    )
      throw new MaisterError("CONFLICT", "Carrier event identity changed");
    await accepted?.beginBinding(tx);
    if (interactivePlacement && placementPolicy) {
      await takeSchedulerLock(tx);
      await assertInteractiveProjectPlacement(
        tx,
        project,
        runnerIds,
        interactivePlacement,
        placementPolicy,
        workspaceDemand,
      );
    }
    if (input.specialistAssignment && !agentId)
      throw new MaisterError(
        "CONFIG",
        "Project assignment coordinator admission requires its responsible professional role",
      );
    const nativeChain = input.specialistAssignment
      ? input.specialistAssignment.source?.kind === "event"
        ? await resolveProjectEventChainDepth(
            tx,
            project.id,
            input.specialistAssignment.source.eventId,
          )
        : await resolveAgentChainDepth({
            db: tx,
            trigger: {
              source: input.triggerSource ?? "manual",
              eventId: input.triggerEventId,
            },
          })
      : null;

    if (nativeChain?.atCap)
      throw new MaisterError(
        "PRECONDITION",
        "Project coordinator event chain is exhausted",
        {
          details: {
            reason: nativeChain.reason ?? "chain_depth_exhausted",
          },
        },
      );
    const assignmentAdmission =
      input.specialistAssignment && agentId
        ? await prepareProjectCoordinatorAssignmentAdmission(
            tx,
            input.specialistAssignment,
            {
              projectId: project.id,
              runId,
              triggerSource: input.triggerSource ?? null,
              triggerEventId: input.triggerEventId ?? null,
              agentScheduleId: input.agentScheduleId ?? null,
              scheduledRequestSnapshot,
              agentChainDepth: nativeChain?.depth,
              agentId,
              taskId: task.id,
              executionPolicy,
              resultContract,
              coordinatorFlow: {
                flowId: flow.id,
                flowRefId: localFlowId({
                  id: flow.id,
                  flowRefId: flow.flowRefId,
                  manifestName: manifest.name,
                  packageName: agentActivity?.packageName ?? null,
                }),
                flowRevisionId: revision.id,
                resolvedRevision: revision.resolvedRevision,
                manifestSha256: contentDigest(revision.manifest),
              },
            },
          )
        : null;

    await ctx.assertLaunchOwnership?.(tx);
    await taskAdmission.apply(tx);
    if (keyedCarrier) {
      const [allocated] = await tx
        .update(tasks)
        .set({ attemptNumber: newAttempt })
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.attemptNumber, 0),
            eventClaimId !== null
              ? eq(tasks.agentEventClaimId, eventClaimId)
              : sql`${tasks.agentEventClaimId} IS NULL`,
          ),
        )
        .returning({ id: tasks.id });

      if (!allocated)
        throw new MaisterError("CONFLICT", "Carrier attempt changed");
    }

    if (input.parentRunId) {
      await admitDelegatedChild(tx, {
        parentRunId: input.parentRunId,
        ...(accepted ? { launchIntentId: accepted.intent.id } : {}),
      });
    }

    const agentScheduleId = agentId
      ? await liveAgentScheduleId(tx, {
          scheduleId: cronEvidence?.scheduleId ?? input.agentScheduleId ?? null,
          agentId,
          projectId: project.id,
        })
      : null;

    if (!accepted && input.agentTriggerReservation && agentId)
      await loadCronLaunchEvidence(tx, {
        agentId,
        projectId: project.id,
        reservation: input.agentTriggerReservation,
      });
    const knowledgeAccess =
      assignmentAdmission?.capture ??
      (await nativeKnowledgeCaptureAtLaunch(tx, resultContract, {
        parentRunId: input.parentRunId ?? null,
        sourceRestrictions: [{ kind: "project_context", projectId: project.id }],
      }));
    const resolvedBrainContext = await resolveLaunchBrainContext(tx, {
      projectId: project.id,
      flowOrAgentDefault: manifest.ambient_memory_enabled,
      runOverride: input.brainContext ?? null,
    });
    const persistedSessions = [
      ...(hostPreparesWorkspace ? roles : sessionResolutions),
      ...Array.from(compiled.nodes.values()).flatMap((node) => {
        const declared = node.session ?? "default";
        const name = sessionNameForPackageNode(
          resolvedCapabilitySet.delivery,
          node.id,
          declared,
        );

        if (name === declared) return [];
        const runner = sessionResolutions.find(
          (session) => session.sessionName === declared,
        );

        if (!runner)
          throw new MaisterError(
            "CONFIG",
            `Agent node ${node.id} has no runner for session ${declared}`,
          );

        return [{ ...runner, sessionName: name }];
      }),
    ];
    const optionalFlowCapture = !accepted
      ? await captureOptionalRunIsolation(tx, {
          projectId: project.id,
          slots: Array.from(
            new Map(
              persistedSessions.map((session) => [
                session.sessionName,
                session.runnerId,
              ]),
            ).entries(),
          ).map(([slotKey, runnerId]) => ({ slotKey, runnerId })),
          authoritySource: [
            "flow-run",
            project.id,
            flow.id,
            revision.id,
            task.id,
            runId,
          ],
        })
      : {};
    const runExecutionBinding = runExecutionBindingFromIntent(
      accepted?.intent ?? null,
      accepted?.claim.identity ?? null,
      accepted != null && launchIntentRole(accepted.intent) === "auxiliary",
    );
    const insertedRun = await tx
      .insert(runs)
      .values({
        id: runId,
        executionDataPlaneMode,
        taskId: task.id,
        taskAdmissionSnapshot: taskAdmission.snapshot,
        taskLaunchIntentId: accepted?.intent.id ?? null,
        executionRole: runExecutionBinding.executionRole,
        primaryAttemptNumber: runExecutionBinding.primaryAttemptNumber,
        executionWitness: runExecutionBinding.executionWitness,
        isolationCaptureVersion:
          accepted?.intent.isolationCaptureVersion ??
          optionalFlowCapture.isolationCaptureVersion ??
          null,
        ...(optionalFlowCapture.isolationDecisions
          ? { isolationDecisions: optionalFlowCapture.isolationDecisions }
          : {}),
        projectId: project.id,
        flowId: flow.id,
        resolvedCapabilitySet,
        deliveryPolicySnapshot: deliveryPolicy,
        executionPolicy,
        flowPublicationGrant,
        autonomousCompletionGrant,
        promotionHold: evaluationHoldStudyId
          ? {
              source: "evaluation_study" as const,
              reason: `launched evaluation participant (study ${evaluationHoldStudyId})`,
              createdAt: new Date().toISOString(),
            }
          : !flowLaunchAutoPromote({ agentId, autoPromote: input.autoPromote, deliveryPolicy })
            ? {
                source: "launch" as const,
                createdAt: new Date().toISOString(),
              }
            : null,
        agentId: agentId ?? null,
        sourceAgentId: agentId ?? null,
        ...(nativeChain ? { agentChainDepth: nativeChain.depth } : {}),
        launchedAt: agentActivity ? sql`CURRENT_TIMESTAMP` : null,
        activitySortAt: agentActivity ? sql`CURRENT_TIMESTAMP` : null,
        activityTimestampProvenance: agentActivity ? "launch" : null,
        agentActivitySnapshot: assignmentAdmission?.activity ?? agentActivity,
        ...(assignmentAdmission
          ? { agentConfig: assignmentAdmission.configuration }
          : {}),
        agentEventClaimId: eventClaimId,
        triggerSource: scheduledReservation
          ? "scheduled"
          : (input.triggerSource ?? null),
        triggerEventId: input.triggerEventId ?? null,
        triggerPayload: input.triggerPayload ?? null,
        scheduledRequestSnapshot,
        scheduledLaunchId: scheduledReservation?.scheduledLaunchId ?? null,
        agentScheduleId,
        evaluationBatchItemId: input.evaluationBatchItemId ?? null,
        createdByUserId: ctx.actorUserId,
        librarianOperationId: input.librarianOperationId ?? null,
        queueAdmittedAt: input.queueAdmitted ? new Date() : null,
        brainContext: resolvedBrainContext,
        parentRunId: input.parentRunId ?? null,
        rootRunId: input.rootRunId ?? null,
        launchMode: input.launchMode ?? null,
        delegationSnapshot: input.delegationSnapshot
          ? {
              ...input.delegationSnapshot,
              flowRevisionId: revision.id,
              resolvedRevision: revision.resolvedRevision,
              engineMin: revision.engineMin ?? null,
              engineMax: revision.engineMax ?? null,
              baseBranch: base,
              targetBranch: target,
            }
          : null,
        status: "Pending",
        flowVersion: revision.versionLabel,
        flowRevision: revision.resolvedRevision,
        flowRevisionId: revision.id,
        resultContract,
        knowledgeAccess,
      })
      .onConflictDoNothing()
      .returning({ id: runs.id });

    if (insertedRun.length === 0) {
      if (input.evaluationBatchItemId) {
        const [winner] = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.evaluationBatchItemId, input.evaluationBatchItemId));

        if (winner) {
          adoptedRunId = winner.id;

          return;
        }
      }

      if (scheduledReservation) {
        throw new MaisterError(
          "CONFLICT",
          "scheduled launch already has a linked Run",
        );
      }

      throw new MaisterError(
        "CONFLICT",
        `trigger event ${input.triggerEventId} already claimed for agent ${agentId}`,
      );
    }

    if (eventClaimId) await linkInitialEventRun(tx, eventClaimId, runId);

    if (inheritedEvaluationParticipation) {
      await tx.insert(evaluationParticipants).values({
        id: randomUUID(),
        studyId: inheritedEvaluationParticipation.studyId,
        runId,
        sourceType: "launched",
        recipeId: inheritedEvaluationParticipation.recipeId,
        label: inheritedEvaluationParticipation.label,
        replicateGroup: inheritedEvaluationParticipation.replicateGroup,
        replicateOrdinal: inheritedEvaluationParticipation.replicateOrdinal,
        launchReason: "manual_relaunch",
        runIdentity: {
          runId,
          taskId: task.id,
          flowRefId: flow.flowRefId,
          flowRevisionId: revision.id,
          capturedAt: new Date().toISOString(),
        },
        ...(inheritedEvaluationParticipation.sourceRemoved
          ? { removedAt: new Date() }
          : {}),
      });
    }

    await tx.insert(runSessions).values(
      persistedSessions.map((session) => ({
        id: randomUUID(),
        runId,
        sessionName: session.sessionName,
        runnerId: session.runnerId,
        runnerResolutionTier: session.runnerResolutionTier,
        capabilityAgent: session.capabilityAgent as CapabilityAgent,
        runnerSnapshot: session.runnerSnapshot,
        acpSessionId: null,
        resolutionSource: session.resolutionSource,
        resolutionWarning: session.resolutionWarning ?? null,
      })),
    );

    const placement = await mintPlacement(tx, {
      runId,
      reason: "launch",
      host: placementHost,
    });

    if (interactivePlacement) {
      const reason = await reserveRunHostCapacity(tx, runId);

      if (reason)
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "A supervisor slot is unavailable for this Flow Run",
          {
            details: { reason },
          },
        );
    }

    if (requiresLaunchUnattended(executionPolicy)) {
      logExecPolicyAction({
        runId,
        kind: "launched",
        detail: {
          preset: executionPolicy.preset,
          overrides: executionPolicy.overrides ?? {},
        },
      });
    }

    const workspaceIdentity = {
      projectId: project.id,
      branch,
      baseBranch: base,
      baseCommit,
      targetBranch: target,
      promotionMode,
    };

    if (hostPreparesWorkspace) {
      await reserveHostWorkspace(
        tx,
        { host: placementHost, assignment: placement },
        workspaceIdentity,
        {
          mode: "ownWorktree",
          repositoryId: project.id,
          commit: baseCommit,
          inputDigest:
            accepted?.intent.inputDigest ??
            contentDigest({
              runId,
              baseCommit,
              resolvedCapabilitySet,
            }),
        },
        workspaceInputs,
        {
          requirementProbeCount: manifest.requirements?.length ?? 0,
          ...(setupRevisionId ? { flowSetupRevisionId: setupRevisionId } : {}),
        },
      );
    } else {
      await tx.insert(workspaces).values({
        ...workspaceIdentity,
        id: randomUUID(),
        runId,
        worktreePath: worktreePath ?? undefined,
        parentRepoPath: localRepoPath(),
      });
    }

    const acceptedServerSourceKind =
      accepted?.intent.settingsSnapshot.version === 2
        ? (accepted.intent.settingsSnapshot.serverExecution?.kind ?? null)
        : null;
    const isAuxiliaryOrNonPrimaryFlow =
      runExecutionBinding.executionRole === "auxiliary" ||
      (runExecutionBinding.executionRole === null &&
        acceptedServerSourceKind !== null &&
        !isPrimaryFlowServerSourceKind(acceptedServerSourceKind));

    if (!isAuxiliaryOrNonPrimaryFlow) {
      await transitionTaskInFlightForPrimaryBind(tx, {
        taskId: task.id,
        projectId: project.id,
        runId,
        attemptNumber: newAttempt,
        actorUserId: ctx.actorUserId ?? null,
        acceptedTaskStatus: accepted?.settings.acceptedTaskStatus,
        isManual: accepted?.intent.basis.kind === "manual",
      });
    }

    await accepted?.bindRun(tx);
    if (input.specialistAssignment)
      await activateInitialSpecialistAssignmentRunInTransaction(
        tx,
        input.specialistAssignment.userId,
        input.specialistAssignment.assignmentId,
        {
          runId,
          inputRevision: input.specialistAssignment.inputRevision,
          expectedRevision: input.specialistAssignment.expectedRevision,
          role: "coordinator",
        },
      );
    await ctx.recordSuccessAudit?.(tx, runId);
  });

  return { adoptedRunId };
}
