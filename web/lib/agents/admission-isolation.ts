import "server-only";

import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";
import type { Db } from "@/lib/execution-host/db";
import type {
  AdmissionPreflightContext,
  AgentAdmissionIsolation,
} from "./admission-types";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { buildAgentActivitySnapshot } from "./activity-snapshot";
import { resolveAgentContextExecutionPolicy } from "./launch-runtime";
import {
  lockOperationalIsolation,
  preflightOperationalIsolation,
} from "./operational-isolation";

import {
  requiresIsolation,
  taskIsolationCapture,
} from "@/lib/execution-host/operation-demand";
import { assertLaunchIsolationBeforePreparation } from "@/lib/execution-isolation/preflight";
import {
  captureStandaloneAgentIsolation,
  preflightStandaloneAgentIsolation,
} from "@/lib/execution-isolation/standalone-agent-admission";

export function acceptedAgentIsolation(
  acceptedExecution: AdmissionPreflightContext["acceptedExecution"],
): AgentAdmissionIsolation["acceptedIsolation"] {
  return acceptedExecution
    ? taskIsolationCapture(
        acceptedExecution.intent.isolationCaptureVersion,
        acceptedExecution.intent.settingsSnapshot,
      )
    : undefined;
}

export async function preflightAgentIsolation(
  db: Db,
  provenance: Pick<
    AdmissionPreflightContext,
    | "input"
    | "ctx"
    | "acceptedExecution"
    | "cronEvidence"
    | "scheduledRequestSnapshot"
    | "retryIntent"
    | "nativeInput"
    | "specialistAssignment"
  >,
  runner: Pick<
    AdmissionPreflightContext,
    "resolution" | "draftSource" | "workspace"
  >,
): Promise<AgentAdmissionIsolation> {
  const {
    input,
    ctx,
    acceptedExecution,
    cronEvidence,
    scheduledRequestSnapshot,
    retryIntent,
    nativeInput,
    specialistAssignment,
  } = provenance;
  const { resolution, draftSource, workspace } = runner;
  const taskLaunchIsolation = acceptedAgentIsolation(acceptedExecution);
  const runnerIds = [resolution.runnerId];
  const standaloneCron =
    !input.externalAdmission && cronEvidence
      ? (input.agentTriggerReservation ?? null)
      : null;
  const standaloneExternal =
    input.trigger.source === "manual" && !input.agentTriggerReservation
      ? (input.externalAdmission ?? null)
      : null;
  const standaloneOwner =
    (standaloneExternal || standaloneCron) &&
    !acceptedExecution &&
    !input.taskId &&
    !input.parentRunId &&
    !input.rootRunId &&
    !nativeInput &&
    !input.consensusAdmission &&
    !specialistAssignment &&
    !retryIntent &&
    !draftSource &&
    !input.persistent &&
    !input.workspaceMode &&
    input.trigger.eventId == null &&
    !input.trigger.issuer &&
    ctx.effective.parsed.mode === "session" &&
    workspace === "none"
      ? {
          projectId: input.projectId,
          runner: resolution.runnerSnapshot,
          authorityDigest: workspaceEvidenceDigest({
            agent: buildAgentActivitySnapshot(input.agentId, ctx.effective),
            projectId: input.projectId,
            attachmentId: ctx.link.id,
            invocation: standaloneCron
              ? {
                  attemptId: standaloneCron.attemptId,
                  request: scheduledRequestSnapshot,
                }
              : { configuration: standaloneExternal?.configuration ?? null },
            runner: resolution.runnerSnapshot,
            workspace,
          }),
        }
      : null;
  const operationalIsolation =
    ctx.effective.parsed.kind === "operational" &&
    ctx.effective.parsed.workspace === workspace &&
    input.trigger.source === "manual" &&
    input.trigger.eventId == null &&
    !input.trigger.issuer &&
    !input.trigger.payload &&
    input.userId &&
    !input.externalAdmission &&
    !input.agentTriggerReservation &&
    !input.taskId &&
    !acceptedExecution &&
    !input.parentRunId &&
    !input.rootRunId &&
    !nativeInput &&
    !input.delegatedWork &&
    !input.consensusAdmission &&
    !specialistAssignment &&
    !retryIntent &&
    !draftSource &&
    !input.persistent &&
    !input.workspaceMode &&
    !input.brainContext
      ? await preflightOperationalIsolation(db, {
          context: ctx,
          runner: resolution.runnerSnapshot,
          executionPolicy: resolveAgentContextExecutionPolicy(ctx),
          workspace,
        })
      : null;
  const acceptedIsolation =
    operationalIsolation?.capture ?? taskLaunchIsolation;
  const protectedLaunch = requiresIsolation(acceptedIsolation);
  const hostObservation: AgentAdmissionIsolation["hostObservation"] =
    protectedLaunch ? { refreshDirectRunners: false } : {};
  const standaloneSettings = standaloneOwner
    ? await preflightStandaloneAgentIsolation(db, standaloneOwner)
    : null;
  const standaloneCronAdmission =
    standaloneOwner && standaloneCron
      ? {
          agentId: input.agentId,
          projectId: input.projectId,
          reservation: standaloneCron,
        }
      : null;

  if (!standaloneOwner)
    await assertLaunchIsolationBeforePreparation(db, {
      projectId: input.projectId,
      runnerIds,
      capture: acceptedIsolation,
      allowOptionalCapture: !acceptedExecution,
    });

  return {
    acceptedIsolation,
    operationalIsolation,
    standaloneOwner,
    standaloneSettings,
    standaloneCronAdmission,
    protectedLaunch,
    hostObservation,
  };
}

// The external bind or cron reservation already owns admission. Capture before
// taking the schedule lock, in project settings order.
export async function lockAdmissionIsolation(
  tx: Db,
  isolation: AgentAdmissionIsolation,
): Promise<StoredIsolationCapture | null> {
  const { standaloneOwner, standaloneSettings, operationalIsolation } =
    isolation;

  if (standaloneOwner && standaloneSettings)
    return captureStandaloneAgentIsolation(
      tx,
      standaloneOwner,
      standaloneSettings,
    );

  return operationalIsolation
    ? lockOperationalIsolation(tx, operationalIsolation)
    : null;
}
