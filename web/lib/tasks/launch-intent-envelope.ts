import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchExecutionWitness } from "./execution-witness-types";
import type {
  PreparedTaskLaunch,
  scopedTask,
} from "./launch-intent-authority";
import type { TaskIsolationWitness } from "./launch-isolation-capture";
import type { TaskLaunchSettingsV2Snapshot } from "./launch-types";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { retryDigest } from "@/lib/agents/retry-digest";
import { taskLaunchRequests, tasks } from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { AGENT_TASK_CONTRACT_SHA256 } from "@/lib/run-results/agent-task-schema";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { needsAtomicSource } from "./launch-intent-authority";
import { pendingLaunchEnvelope } from "./launch-placement-policy";
import { isPrimaryFlowServerSourceKind } from "./launch-server-source";
import {
  buildTaskLaunchExecutionWitness,
  type resolveAssignedTaskLaunchSelection,
} from "./launch-target-assignment";

const log = pino({
  name: "task-launch-intent",
  level: process.env.LOG_LEVEL ?? "info",
});

export function buildExecutionWitnessInTx(
  launchTask: typeof tasks.$inferSelect,
  settings: TaskLaunchSettingsV2Snapshot,
  lockedTarget: Awaited<ReturnType<typeof resolveAssignedTaskLaunchSelection>>,
  prepared: PreparedTaskLaunch,
): TaskLaunchExecutionWitness | null {
  const { authority, request } = prepared;

  // The 0552 reservation and all its descendants retain one immutable
  // null witness. It can never authorize a newly assigned primary agent.
  if (prepared.verifiedSource?.reservationFormat === "legacy") {
    if (
      lockedTarget.isAssignedPrimaryAgent ||
      request.expectedTargetRevision !== undefined
    ) {
      throw launchRefusal("assignment_changed");
    }

    return null;
  }
  if (settings.kind === "agent") {
    const attachmentId =
      lockedTarget.assignedLink?.id ?? settings.agentSnapshot?.linkId ?? null;
    const attachmentDigest = settings.agentSnapshot?.attachmentDigest ?? null;

    if (!attachmentId) return null;

    return buildTaskLaunchExecutionWitness({
      role: lockedTarget.isAssignedPrimaryAgent ? "primary" : "auxiliary",
      task: launchTask,
      targetKind: "agent",
      flowId: null,
      attachmentId,
      attachmentDigest,
      resultContractSha256: lockedTarget.isAssignedPrimaryAgent
        ? AGENT_TASK_CONTRACT_SHA256
        : null,
      predecessorRunId: request.relaunchOfRunId ?? null,
      predecessorHandoff: authority.predecessorHandoff ?? null,
    });
  }

  const serverSourceKind = authority.serverSource?.snapshot.kind ?? null;

  if (authority.helperAuxiliary || serverSourceKind === "agent_trigger") {
    return buildTaskLaunchExecutionWitness({
      role: "auxiliary",
      task: launchTask,
      targetKind: "flow",
      flowId: settings.flowId,
      attachmentId: null,
      attachmentDigest: null,
      resultContractSha256: null,
      predecessorRunId: request.relaunchOfRunId ?? null,
      predecessorHandoff: authority.predecessorHandoff ?? null,
    });
  }

  const allowsPrimaryFlowStamp =
    serverSourceKind === null ||
    isPrimaryFlowServerSourceKind(serverSourceKind);

  // Manual concurrent Flows own their distinct allocated attempt too (ADR-119).
  // The lane controls reservation exclusion, not execution identity.
  if (allowsPrimaryFlowStamp) {
    return buildTaskLaunchExecutionWitness({
      role: "primary",
      task: launchTask,
      targetKind: "flow",
      flowId: settings.flowId,
      attachmentId: null,
      attachmentDigest: null,
      resultContractSha256: null,
      predecessorRunId: request.relaunchOfRunId ?? null,
      predecessorHandoff: authority.predecessorHandoff ?? null,
    });
  }

  return null;
}

export async function persistLaunchRequestEnvelopeInTx(
  tx: Db,
  intentId: string,
  locked: typeof tasks.$inferSelect,
  beforeConfiguration: Awaited<ReturnType<typeof scopedTask>>,
  settings: TaskLaunchSettingsV2Snapshot,
  executionWitness: TaskLaunchExecutionWitness | null,
  prepared: PreparedTaskLaunch,
  optionalMirrorWitness: TaskIsolationWitness | null,
): Promise<void> {
  const { authority, requestKey, request, payloadDigest, projectId, baseCommit } =
    prepared;
  const expectedIsolation = prepared.verifiedSource?.isolation;

  if (prepared.verifiedSource) {
    const witness = prepared.verifiedSource;

    await declareStageDPlacementWriter(tx);
    if (needsAtomicSource(authority)) {
      const policy = witness.placement;

      if (!policy) throw launchRefusal("launch_policy_requires_v2");
      const envelope = await pendingLaunchEnvelope(tx, policy, {
        id: intentId,
        projectId,
        taskId: locked.id,
        principalKind: authority.principalKind,
        principalId: authority.principalId,
        operation: authority.operation,
        requestKey,
        payloadDigest,
        reservationLane: authority.reservationLane,
        isolationCaptureVersion: witness.isolation?.version ?? null,
        executionWitness,
        requestWitness: {
          request,
          requestedRef:
            authority.returnContext?.branchContinuation?.published.branch ??
            settings.baseBranch,
          sourceRevision: witness.sourceRevision,
          preferenceRevision:
            beforeConfiguration.project.executionHostPreferenceRevision,
          metadataToken: witness.metadataToken,
          ...(witness.isolation ? { isolation: witness.isolation } : {}),
        },
      });
      const [created] = await tx
        .insert(taskLaunchRequests)
        .values(envelope)
        .onConflictDoNothing()
        .returning({ id: taskLaunchRequests.id });

      if (!created) throw launchRefusal("launch_request_key_conflict");
      log.debug(
        {
          projectId,
          intentId,
          taskId: locked.id,
          hostId: witness.sourceHost.hostId,
        },
        "handoff source verified",
      );
    }
    const [envelope] = await tx
      .update(taskLaunchRequests)
      .set({
        state: "accepted",
        stateVersion: witness.stateVersion + 1n,
        sourceWitness: {
          commit: baseCommit,
          sourceRevision: witness.sourceRevision,
          ...witness.sourceHost,
        },
      })
      .where(
        and(
          eq(taskLaunchRequests.id, witness.requestId),
          eq(taskLaunchRequests.policyVersion, 2),
          eq(taskLaunchRequests.stateVersion, witness.stateVersion),
          eq(taskLaunchRequests.state, "pending_source"),
          eq(taskLaunchRequests.payloadDigest, payloadDigest),
          sql`${taskLaunchRequests.requestWitness}->>'metadataToken' = ${witness.metadataToken}`,
          expectedIsolation
            ? and(
                eq(
                  taskLaunchRequests.isolationCaptureVersion,
                  expectedIsolation.version,
                ),
                sql`${taskLaunchRequests.requestWitness}->'isolation' = ${JSON.stringify(expectedIsolation)}::jsonb`,
              )
            : sql`${taskLaunchRequests.isolationCaptureVersion} IS NULL AND ${taskLaunchRequests.requestWitness}->'isolation' IS NULL`,
          sql`(${taskLaunchRequests.policyKind} = 'anyEligible' OR ${taskLaunchRequests.policyHostId} = ${witness.sourceHost.hostId})`,
          sql`${taskLaunchRequests.sourceDeadline} > statement_timestamp()`,
        ),
      )
      .returning({ executionWitness: taskLaunchRequests.executionWitness });

    if (!envelope) throw launchRefusal("launch_request_state_changed");
    if (retryDigest(envelope.executionWitness) !== retryDigest(executionWitness)) {
      throw launchRefusal("launch_settings_changed");
    }
  } else if (optionalMirrorWitness) {
    await tx.insert(taskLaunchRequests).values({
      id: intentId,
      projectId: locked.projectId,
      taskId: locked.id,
      principalKind: authority.principalKind,
      principalId: authority.principalId,
      operation: authority.operation,
      requestKey,
      payloadDigest,
      state: "accepted",
      reservationLane: authority.reservationLane,
      stateVersion: 1n,
      policyVersion: 1,
      policyKind: null,
      policyHostId: null,
      requestedAt: sql`clock_timestamp()`,
      isolationCaptureVersion: optionalMirrorWitness.version,
      requestWitness: { isolation: optionalMirrorWitness },
      executionWitness,
    });
  }
}
