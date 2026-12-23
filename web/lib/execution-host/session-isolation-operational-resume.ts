import "server-only";

import type { ExecutionAssignment } from "@/lib/db/schema";
import type { OperationalHostBaselineV3 } from "@/lib/run-results/operational-types";
import type { Db } from "./db";
import type { OfflineAdmission } from "./session-isolation-intent";

import { and, desc, eq, gt, gte, inArray, isNull, ne, or } from "drizzle-orm";

import {
  executionIsolationBindings,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";

export async function readOperationalResume(
  db: Db,
  input: Readonly<{
    runId: string;
    assignment: ExecutionAssignment;
    operational: "none" | "repo_read" | "worktree";
    baseline: OperationalHostBaselineV3;
    host: Readonly<{ id: string; hostKey: string }>;
    storeId: string;
    workspace: Readonly<{
      rowId: string;
      id: string;
      generation: number;
    }>;
    currentCommandId?: string;
  }>,
): Promise<OfflineAdmission["operationalResume"] | undefined> {
  const {
    runId,
    assignment,
    operational,
    baseline,
    host,
    storeId,
    workspace,
    currentCommandId,
  } = input;

  if (operational === "none") {
    const scopeKind = baseline.owner.scopeKind;
    const [resource] = await db
      .select({ id: operationalWorkspaceResources.id })
      .from(operationalWorkspaceResources)
      .where(
        and(
          eq(operationalWorkspaceResources.id, baseline.owner.resourceId),
          eq(operationalWorkspaceResources.runId, runId),
          eq(operationalWorkspaceResources.ownerKind, scopeKind),
          scopeKind === "company"
            ? eq(
                operationalWorkspaceResources.companyId,
                baseline.owner.scopeId,
              )
            : eq(
                operationalWorkspaceResources.projectId,
                baseline.owner.scopeId,
              ),
          eq(operationalWorkspaceResources.role, "primary"),
          eq(operationalWorkspaceResources.workspaceId, workspace.rowId),
          eq(operationalWorkspaceResources.executionHostId, host.id),
          eq(operationalWorkspaceResources.hostStoreId, storeId),
          eq(operationalWorkspaceResources.executionWorkspaceId, workspace.id),
          eq(
            operationalWorkspaceResources.workspaceGeneration,
            workspace.generation,
          ),
          eq(operationalWorkspaceResources.resourceKind, "plain_directory"),
          isNull(operationalWorkspaceResources.ownedBranchRef),
          isNull(operationalWorkspaceResources.removedAt),
        ),
      );

    if (!resource) return undefined;
  }

  const [unretiredBindings, [runSession]] = await Promise.all([
    db
      .select({
        id: executionIsolationBindings.id,
        commandId: executionIsolationBindings.commandId,
      })
      .from(executionIsolationBindings)
      .where(
        and(
          eq(executionIsolationBindings.runId, runId),
          eq(executionIsolationBindings.ownerKind, "acp_session"),
          eq(executionIsolationBindings.sessionName, "default"),
          ne(executionIsolationBindings.state, "retired"),
        ),
      ),
    db
      .select({
        id: runSessions.id,
        acpSessionId: runSessions.acpSessionId,
      })
      .from(runSessions)
      .where(
        and(
          eq(runSessions.runId, runId),
          eq(runSessions.sessionName, "default"),
        ),
      ),
  ]);

  if (
    unretiredBindings.some((row) => row.commandId !== currentCommandId) ||
    !runSession?.acpSessionId
  )
    return undefined;

  const activeOrCheckpointed = await db
    .select({
      id: runSessionIncarnations.id,
      runId: runSessionIncarnations.runId,
      executionAssignmentId: runSessionIncarnations.executionAssignmentId,
      assignmentEpoch: runSessionIncarnations.assignmentEpoch,
      executionHostId: runSessionIncarnations.executionHostId,
      acpSessionId: runSessionIncarnations.acpSessionId,
      state: runSessionIncarnations.state,
    })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.runSessionId, runSession.id),
        inArray(runSessionIncarnations.state, [
          "created",
          "active",
          "checkpointed",
        ]),
      ),
    );

  if (
    activeOrCheckpointed.some(
      (incarnation) =>
        incarnation.state === "created" || incarnation.state === "active",
    )
  )
    return undefined;

  const checkpointed = activeOrCheckpointed.find(
    (incarnation) => incarnation.state === "checkpointed",
  );

  if (
    !checkpointed ||
    checkpointed.runId !== runId ||
    checkpointed.executionAssignmentId !== assignment.id ||
    checkpointed.assignmentEpoch !== assignment.epoch ||
    checkpointed.executionHostId !== host.id ||
    !checkpointed.acpSessionId ||
    checkpointed.acpSessionId !== runSession.acpSessionId
  )
    return undefined;

  const [priorBinding] = await db
    .select({
      state: executionIsolationBindings.state,
      retirementKind: executionIsolationBindings.retirementKind,
      assignmentId: executionIsolationBindings.assignmentId,
      assignmentEpoch: executionIsolationBindings.assignmentEpoch,
      executionHostId: executionIsolationBindings.executionHostId,
      hostKey: executionIsolationBindings.hostKey,
      hostStoreId: executionIsolationBindings.hostStoreId,
      workspaceHandle: executionIsolationBindings.workspaceHandle,
      workspaceGeneration: executionIsolationBindings.workspaceGeneration,
      physicalRetiredAt: executionIsolationBindings.physicalRetiredAt,
      retirementDigest: executionIsolationBindings.retirementDigest,
    })
    .from(executionIsolationBindings)
    .where(
      and(
        eq(executionIsolationBindings.incarnationId, checkpointed.id),
        eq(executionIsolationBindings.runId, runId),
        eq(executionIsolationBindings.ownerKind, "acp_session"),
        eq(executionIsolationBindings.sessionName, "default"),
      ),
    );

  if (
    !priorBinding ||
    priorBinding.state !== "retired" ||
    priorBinding.retirementKind !== "scope_empty" ||
    priorBinding.assignmentId !== assignment.id ||
    priorBinding.assignmentEpoch !== assignment.epoch ||
    priorBinding.executionHostId !== host.id ||
    priorBinding.hostKey !== host.hostKey ||
    priorBinding.hostStoreId !== storeId ||
    priorBinding.workspaceHandle !== workspace.id ||
    priorBinding.workspaceGeneration !== workspace.generation ||
    !priorBinding.physicalRetiredAt ||
    !priorBinding.retirementDigest
  )
    return undefined;

  const [[captureObs], [preResumeObs], [latestHostVerify]] = await Promise.all([
    db
      .select({
        executionHostId: operationalIntegrityObservations.executionHostId,
        hostStoreId: operationalIntegrityObservations.hostStoreId,
        generation: operationalIntegrityObservations.generation,
        baselineDigest: operationalIntegrityObservations.baselineDigest,
      })
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, runId),
          eq(
            operationalIntegrityObservations.resourceId,
            baseline.owner.resourceId,
          ),
          inArray(operationalIntegrityObservations.stage, [
            "capture",
            "advance",
          ]),
          eq(operationalIntegrityObservations.verdict, "clean"),
          eq(operationalIntegrityObservations.generation, baseline.generation),
        ),
      )
      .limit(1),
    db
      .select({
        id: operationalIntegrityObservations.id,
        verdict: operationalIntegrityObservations.verdict,
        executionHostId: operationalIntegrityObservations.executionHostId,
        hostStoreId: operationalIntegrityObservations.hostStoreId,
        generation: operationalIntegrityObservations.generation,
        baselineDigest: operationalIntegrityObservations.baselineDigest,
        outboxSequence: operationalIntegrityObservations.outboxSequence,
        observedAt: operationalIntegrityObservations.observedAt,
      })
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, runId),
          eq(
            operationalIntegrityObservations.resourceId,
            baseline.owner.resourceId,
          ),
          eq(operationalIntegrityObservations.assignmentId, assignment.id),
          eq(
            operationalIntegrityObservations.assignmentEpoch,
            assignment.epoch,
          ),
          eq(operationalIntegrityObservations.stage, "verify"),
          eq(operationalIntegrityObservations.verifyPhase, "pre_resume"),
        ),
      )
      .orderBy(
        desc(operationalIntegrityObservations.outboxSequence),
        desc(operationalIntegrityObservations.attempt),
        desc(operationalIntegrityObservations.observedAt),
      )
      .limit(1),
    db
      .select({
        id: operationalIntegrityObservations.id,
        verdict: operationalIntegrityObservations.verdict,
      })
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, runId),
          eq(operationalIntegrityObservations.executionHostId, host.id),
          eq(operationalIntegrityObservations.hostStoreId, storeId),
          eq(operationalIntegrityObservations.stage, "verify"),
        ),
      )
      .orderBy(
        desc(operationalIntegrityObservations.outboxSequence),
        desc(operationalIntegrityObservations.attempt),
        desc(operationalIntegrityObservations.observedAt),
      )
      .limit(1),
  ]);

  if (
    !captureObs ||
    captureObs.executionHostId !== host.id ||
    captureObs.hostStoreId !== storeId ||
    captureObs.generation !== baseline.generation ||
    captureObs.baselineDigest !== baseline.baselineDigest ||
    !preResumeObs ||
    preResumeObs.verdict !== "clean" ||
    preResumeObs.executionHostId !== host.id ||
    preResumeObs.hostStoreId !== storeId ||
    preResumeObs.generation !== baseline.generation ||
    preResumeObs.baselineDigest !== baseline.baselineDigest ||
    latestHostVerify?.id !== preResumeObs.id ||
    latestHostVerify.verdict !== "clean"
  )
    return undefined;

  const [laterVerify] = await db
    .select({ id: operationalIntegrityObservations.id })
    .from(operationalIntegrityObservations)
    .where(
      and(
        eq(operationalIntegrityObservations.runId, runId),
        eq(operationalIntegrityObservations.stage, "verify"),
        ne(operationalIntegrityObservations.id, preResumeObs.id),
        or(
          and(
            eq(operationalIntegrityObservations.executionHostId, host.id),
            eq(operationalIntegrityObservations.hostStoreId, storeId),
            gt(
              operationalIntegrityObservations.outboxSequence,
              preResumeObs.outboxSequence,
            ),
          ),
          and(
            or(
              ne(operationalIntegrityObservations.executionHostId, host.id),
              ne(operationalIntegrityObservations.hostStoreId, storeId),
            ),
            gte(
              operationalIntegrityObservations.observedAt,
              preResumeObs.observedAt,
            ),
          ),
        ),
      ),
    )
    .limit(1);

  if (laterVerify) return undefined;

  return { acpSessionId: checkpointed.acpSessionId };
}
