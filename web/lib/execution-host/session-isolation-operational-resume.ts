import "server-only";

import type { ExecutionAssignment } from "@/lib/db/schema";
import type { OperationalHostBaselineV3 } from "@/lib/run-results/operational-types";
import type { Db } from "./db";
import type { OfflineAdmission } from "./session-isolation-intent";

import { and, desc, eq, gt, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";

import {
  agentTurns,
  executionAssignments,
  executionIsolationBindings,
  hitlRequests,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import { OWNED_TURN_VARIANTS } from "@/lib/agents/turn-variants";
import {
  assertAgentPermissionResumeSource,
  assertAgentResumeTurn,
} from "./agent-permission-handoff";
import { PromptOwnerInvariantError } from "./prompt-owner-errors";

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
    ownerTurnId?: string;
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
    ownerTurnId,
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
    )
    .orderBy(
      desc(runSessionIncarnations.assignmentEpoch),
      desc(runSessionIncarnations.createdAt),
      desc(runSessionIncarnations.id),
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
    checkpointed.executionHostId !== host.id ||
    !checkpointed.acpSessionId ||
    checkpointed.acpSessionId !== runSession.acpSessionId
  )
    return undefined;

  let expectedPriorAssignmentId = assignment.id;
  let expectedPriorEpoch = assignment.epoch;

  if (assignment.placementReason === "resume") {
    if (
      checkpointed.executionAssignmentId === null ||
      checkpointed.assignmentEpoch === null ||
      checkpointed.executionAssignmentId === assignment.id ||
      checkpointed.assignmentEpoch >= assignment.epoch
    )
      return undefined;

    const [priorAssignment] = await db
      .select({
        id: executionAssignments.id,
        runId: executionAssignments.runId,
        executionHostId: executionAssignments.executionHostId,
        executionWorkspaceId: executionAssignments.executionWorkspaceId,
        epoch: executionAssignments.epoch,
        state: executionAssignments.state,
        releasedReason: executionAssignments.releasedReason,
      })
      .from(executionAssignments)
      .where(eq(executionAssignments.id, checkpointed.executionAssignmentId))
      .limit(1);

    if (
      !priorAssignment ||
      priorAssignment.runId !== runId ||
      priorAssignment.executionHostId !== host.id ||
      priorAssignment.executionWorkspaceId !== workspace.id ||
      priorAssignment.epoch !== checkpointed.assignmentEpoch ||
      priorAssignment.state !== "released" ||
      (priorAssignment.releasedReason !== "checkpointed" &&
        priorAssignment.releasedReason !== "parked")
    )
      return undefined;

    // Successor resume assignment MUST be backed by an authorized resume turn
    // (HITL permission/question continue grant or parked completed-turn repeat)
    // or a queued user follow-up on a parked assignment.
    const [successorTurn] = await db
      .select()
      .from(agentTurns)
      .where(
        and(
          eq(agentTurns.runId, runId),
          ...(ownerTurnId ? [eq(agentTurns.id, ownerTurnId)] : []),
          eq(agentTurns.executionAssignmentId, assignment.id),
          eq(agentTurns.assignmentEpoch, assignment.epoch),
          inArray(agentTurns.variant, ["resume", "live_message"]),
          inArray(agentTurns.state, ["queued", "claimed", "dispatched"]),
        ),
      )
      .orderBy(desc(agentTurns.ordinal))
      .limit(1);

    if (!successorTurn) return undefined;

    if (successorTurn.variant === "resume") {
      try {
        await assertAgentResumeTurn(db, successorTurn, assignment);
      } catch (error) {
        if (error instanceof PromptOwnerInvariantError) return undefined;
        throw error;
      }
      const grants = await db
        .select()
        .from(hitlRequests)
        .where(
          and(
            eq(hitlRequests.runId, runId),
            sql`${hitlRequests.response}->'_agentResume'->>'turnId' = ${successorTurn.id}`,
          ),
        );

      if (grants.length > 0) {
        for (const hitl of grants) {
          let source;

          try {
            source = await assertAgentPermissionResumeSource(
              db,
              hitl,
              assignment,
            );
          } catch (error) {
            if (error instanceof PromptOwnerInvariantError) return undefined;
            throw error;
          }
          if (
            source.kind !== "continue" ||
            source.prior.id !== priorAssignment.id ||
            source.incarnation.id !== checkpointed.id ||
            source.incarnation.acpSessionId !== checkpointed.acpSessionId
          )
            return undefined;
        }
      } else if (priorAssignment.releasedReason !== "parked") {
        return undefined;
      }
    } else {
      // live_message successor turn requires a parked prior assignment with an
      // applied owned turn on that assignment.
      if (priorAssignment.releasedReason !== "parked") return undefined;
      const [appliedPriorTurn] = await db
        .select({ id: agentTurns.id })
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.runId, runId),
            eq(agentTurns.executionAssignmentId, priorAssignment.id),
            eq(agentTurns.state, "applied"),
            inArray(agentTurns.variant, [...OWNED_TURN_VARIANTS]),
          ),
        )
        .limit(1);

      if (!appliedPriorTurn) return undefined;
    }

    expectedPriorAssignmentId = priorAssignment.id;
    expectedPriorEpoch = priorAssignment.epoch;
  } else if (
    checkpointed.executionAssignmentId !== assignment.id ||
    checkpointed.assignmentEpoch !== assignment.epoch
  ) {
    return undefined;
  }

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
    priorBinding.assignmentId !== expectedPriorAssignmentId ||
    priorBinding.assignmentEpoch !== expectedPriorEpoch ||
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
