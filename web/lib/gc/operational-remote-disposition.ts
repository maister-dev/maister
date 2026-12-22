import "server-only";

import type { WorkspaceDisposition } from "../../../runtime/workspace-prepare";
import type { WorkspaceIntegrityLimit } from "@/lib/agents/operational-diagnostics";
import type { ExecutionCommand, Run, Workspace } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";
import type { OperationalCleanup } from "@/lib/run-results/operational-types";

import { and, eq, gt, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import pino from "pino";

import { assertTerminalAgentCleanupExecutionQuiescent } from "@/lib/agents/execution-quiescence";
import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import {
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  hitlRequests,
  operationalWorkspaceResources,
  retainedWorkspaceCaptures,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  getAssignmentById,
  getLatestAssignment,
} from "@/lib/execution-host/assignments";
import { insertCommand } from "@/lib/execution-host/commands";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { runRemoteOperationalVerify } from "@/lib/execution-host/operational-integrity";
import { foldProtectedCreateReceipt } from "@/lib/execution-host/protected-create-receipt";
import { TERMINAL_COMMAND_STATES } from "@/lib/execution-host/types";
import {
  WorkspacePreservationSchema,
  WorkspaceRemovalSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import {
  nextRetainedWorkspaceFence,
  settleRetainedWorkspaceCommand,
} from "@/lib/execution-host/workspace-retained-operation";
import { finalizeLifecycleOperation } from "@/lib/workbench-lifecycle/service";

const log = pino({
  name: "operational-remote-disposition",
  level: process.env.LOG_LEVEL ?? "info",
});

export type RemoteOperationalDispositionContext = Readonly<{
  db: Db;
  run: Run;
  workspace: Workspace;
  attemptId: string;
  cleanup: () => OperationalCleanup;
  persist: (next: OperationalCleanup) => Promise<void>;
  renew: () => Promise<void>;
  withCleanupLease: <T>(operation: () => Promise<T>) => Promise<T>;
  recordIntegrityLimit: (limit: WorkspaceIntegrityLimit | undefined) => void;
  hosts: ExecutionHosts;
  transport?: ExecutionHostTransport;
}>;

function cleanupError(reason: string): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "operational cleanup requires diagnosis before disposal",
    { details: { reason } },
  );
}

function stripReceiptEnvelope(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== "object" || Array.isArray(result))
    return {};
  const {
    eventId: _eventId,
    outcomeSha256: _outcomeSha256,
    ...rest
  } = result as Record<string, unknown>;
  return rest;
}

function readCommandFailureReason(
  command: ExecutionCommand,
  fallback: string,
): string {
  const err = command.lastError;
  if (
    err &&
    typeof err === "object" &&
    "details" in err &&
    err.details &&
    typeof err.details === "object" &&
    "reason" in err.details &&
    typeof err.details.reason === "string"
  ) {
    return err.details.reason;
  }
  return fallback;
}

/**
 * Look up a reclaimable retained `workspace.preserve` command for a host-owned
 * operational workspace so retry after a crash/failure between `stageCPreserve`
 * and `stageCRelease` reuses the exact held `attemptId` (`claimId`).
 */
export async function findResumableOperationalPreserveClaim(
  db: Db,
  workspace: Workspace,
): Promise<
  | Readonly<{
      attemptId: string;
      preserveCommandId: string;
      assignmentId: string;
      generation: number;
    }>
  | null
> {
  if (
    workspace.ownershipKind !== "host_owned" ||
    !workspace.executionWorkspaceId ||
    !workspace.executionHostId ||
    !workspace.lifecycleOperationAttemptId ||
    workspace.lifecycleOperationName !== "retention_gc" ||
    workspace.removedAt !== null
  ) {
    return null;
  }

  // Never steal an actively leased claim from a live concurrent cleaner.
  const activelyClaimed =
    workspace.lifecycleOperationState === "claiming" &&
    workspace.lifecycleOperationLeaseExpiresAt !== null &&
    workspace.lifecycleOperationLeaseExpiresAt.getTime() > Date.now();
  if (activelyClaimed) return null;

  const [preserve] = await db
    .select({
      id: executionCommands.id,
      assignmentId: executionCommands.executionAssignmentId,
      payload: executionCommands.payload,
      state: executionCommands.state,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, workspace.runId),
        eq(executionCommands.executionHostId, workspace.executionHostId),
        eq(executionCommands.targetSessionId, workspace.executionWorkspaceId),
        eq(executionCommands.kind, "workspace.preserve"),
        ne(executionCommands.state, "failed"),
        sql`${executionCommands.payload}->>'claimId' = ${workspace.lifecycleOperationAttemptId}`,
      ),
    )
    .limit(1);

  if (!preserve) return null;
  const generation =
    typeof preserve.payload.generation === "number"
      ? preserve.payload.generation
      : -1;
  if (generation !== workspace.workspaceGeneration) return null;

  return {
    attemptId: workspace.lifecycleOperationAttemptId,
    preserveCommandId: preserve.id,
    assignmentId: preserve.assignmentId,
    generation,
  };
}

/** The release guard needs retained physical evidence in addition to session exit. */
async function reconcileOperationalIsolationHolds(
  db: Db,
  runId: string,
  hosts: ExecutionHosts,
  transport: ExecutionHostTransport,
): Promise<void> {
  const pending = and(
    eq(executionIsolationBindings.runId, runId),
    ne(executionIsolationBindings.state, "retired"),
  );
  const bindings = await db
    .select({ command: executionCommands })
    .from(executionIsolationBindings)
    .leftJoin(
      executionCommands,
      eq(executionCommands.id, executionIsolationBindings.commandId),
    )
    .where(pending);

  for (const { command } of bindings) {
    if (!command?.createIntent?.isolationIntent || !command.executionAssignmentId)
      continue;
    const client = await hosts.forAssignment({ id: command.executionAssignmentId });
    const receipt = await transportForExecutionHost(client.host, transport)
      .getCommandReceipt(command.id);

    if (receipt?.evidenceV2?.isolationRetirement)
      await foldProtectedCreateReceipt(db, command, client.host, receipt, {
        now: new Date(),
        logger: log,
      });
  }

  const [unsettled] = await db
    .select({ id: executionIsolationBindings.id })
    .from(executionIsolationBindings)
    .where(pending)
    .limit(1);
  if (unsettled) throw cleanupError("operational_isolation_retirement_pending");
}

/**
 * Disposes a `host_owned` operational workspace strictly via supervisor-owned
 * `workspace.integrity.verify` (cleanup), `workspace.preserve` (`diagnostic_archive`
 * or verified-clean disposition), and `workspace.release` (never bare release,
 * never touching Web-local filesystem).
 */
export async function executeRemoteOperationalDisposition(
  ctx: RemoteOperationalDispositionContext,
): Promise<void> {
  const {
    db,
    run,
    workspace,
    attemptId,
    cleanup,
    persist,
    renew,
    withCleanupLease,
    recordIntegrityLimit,
    hosts,
    transport,
  } = ctx;

  // 1. If a prior attempt already verified & recorded removal in `workspaces`,
  // finish updating operational_workspace_resources and operational_cleanup.
  if (workspace.removedAt !== null) {
    const removedAtIso = workspace.removedAt.toISOString();
    await db
      .update(operationalWorkspaceResources)
      .set({ removedAt: workspace.removedAt, updatedAt: new Date() })
      .where(
        and(
          eq(operationalWorkspaceResources.runId, run.id),
          isNull(operationalWorkspaceResources.removedAt),
        ),
      );
    if (!cleanup().removedAt) {
      await persist({
        ...cleanup(),
        state: "removed",
        removedAt: removedAtIso,
      });
    }
    await persist({
      ...cleanup(),
      state: "released",
      releasedAt: new Date().toISOString(),
      dueAt: null,
      errorCode: null,
      integrityLimit: undefined,
      lease: null,
    });
    await finalizeLifecycleOperation({
      database: db,
      workspaceId: workspace.id,
      attemptId,
      state: "done",
    });
    log.info(
      { runId: run.id, workspaceId: workspace.id },
      "host-owned operational workspace already removed; finalized released state",
    );
    return;
  }

  // 2. Positive quiescence: no active assignment, no open HITL, no competing
  // open commands (excluding this cleanup attempt's own retained commands).
  const [activeAssignment] = await db
    .select({ id: executionAssignments.id })
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.runId, run.id),
        eq(executionAssignments.state, "active"),
      ),
    )
    .limit(1);
  const [competingCommand] = await db
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, run.id),
        notInArray(executionCommands.state, [...TERMINAL_COMMAND_STATES]),
        sql`NOT (
          (${executionCommands.kind} = 'workspace.integrity.verify'
            AND ${executionCommands.payload}->'owner'->>'claimId' = ${attemptId})
          OR (${executionCommands.kind} IN ('workspace.preserve', 'workspace.release')
            AND ${executionCommands.payload}->>'claimId' = ${attemptId})
        )`,
      ),
    )
    .limit(1);
  const [openHitl] = await db
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, run.id),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
      ),
    )
    .limit(1);

  if (activeAssignment || competingCommand || openHitl) {
    throw cleanupError("operational_execution_not_quiescent");
  }

  const latestAssignment = await getLatestAssignment(db, run.id);
  const client = latestAssignment
    ? await hosts.forAssignment(latestAssignment)
    : null;
  if (run.runKind === "agent") {
    await withCleanupLease(() =>
      assertTerminalAgentCleanupExecutionQuiescent(
        db,
        { id: run.id, executionAssignmentId: latestAssignment?.id ?? null },
        hosts,
      ),
    );
  } else if (
    client &&
    (await withCleanupLease(() => client.sessionsForRun())).some(
      (session) => session.status === "live",
    )
  ) {
    throw cleanupError("operational_execution_not_quiescent");
  }

  await withCleanupLease(() =>
    reconcileOperationalIsolationHolds(db, run.id, hosts, transport ?? hosts.transport),
  );

  // 3. Narrow handle-less branch (OD / Hole 6): failed stageCPrepare never
  // bound an execution_workspace_id on the supervisor.
  if (workspace.executionWorkspaceId === null) {
    const prepCommands = workspace.preparationAssignmentId
      ? await db
          .select({ state: executionCommands.state })
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, run.id),
              eq(executionCommands.executionHostId, workspace.executionHostId!),
              eq(
                executionCommands.executionAssignmentId,
                workspace.preparationAssignmentId,
              ),
              eq(executionCommands.targetSessionId, workspace.id),
              eq(executionCommands.kind, "workspace.prepare"),
            ),
          )
      : [];
    const hasFailedPrep = prepCommands.some((c) => c.state === "failed");
    const hasSucceededPrep = prepCommands.some((c) => c.state === "succeeded");

    if (!hasFailedPrep || hasSucceededPrep) {
      throw cleanupError("operational_workspace_handle_missing");
    }

    const removedAt = new Date();
    await db.transaction(async (tx) => {
      const [recorded] = await tx
        .update(workspaces)
        .set({
          removedAt,
          removalKind: "retention_gc",
          preservationOutcome: "not_needed",
          archivedCommit: null,
        })
        .where(
          and(
            eq(workspaces.id, workspace.id),
            eq(workspaces.lifecycleOperationAttemptId, attemptId),
            eq(workspaces.lifecycleOperationState, "claiming"),
            gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
          ),
        )
        .returning({ id: workspaces.id });
      if (!recorded) throw cleanupError("operational_cleanup_fenced");

      await tx
        .update(operationalWorkspaceResources)
        .set({ removedAt, updatedAt: removedAt })
        .where(
          and(
            eq(operationalWorkspaceResources.runId, run.id),
            isNull(operationalWorkspaceResources.removedAt),
          ),
        );
    });

    await persist({
      ...cleanup(),
      state: "removed",
      removedAt: removedAt.toISOString(),
    });
    await persist({
      ...cleanup(),
      state: "released",
      releasedAt: new Date().toISOString(),
      dueAt: null,
      errorCode: null,
      integrityLimit: undefined,
      lease: null,
    });
    await finalizeLifecycleOperation({
      database: db,
      workspaceId: workspace.id,
      attemptId,
      state: "done",
    });
    log.info(
      { runId: run.id, workspaceId: workspace.id },
      "handle-less failed-prepare host-owned operational workspace reconciled and released",
    );
    return;
  }

  // 4. Verify released assignment, host key, prepared mode, and absence of
  // pending retained capture.
  const hostId = workspace.executionHostId;
  const handle = workspace.executionWorkspaceId;
  const generation = workspace.workspaceGeneration;

  if (!hostId) throw cleanupError("operational_workspace_host_missing");
  const assignment = run.executionAssignmentId
    ? await getAssignmentById(db, run.executionAssignmentId)
    : null;
  if (
    !assignment ||
    assignment.state !== "released" ||
    assignment.executionHostId !== hostId ||
    assignment.executionWorkspaceId !== handle
  ) {
    throw cleanupError("operational_execution_not_quiescent");
  }

  const [pendingCapture] = await db
    .select({ id: retainedWorkspaceCaptures.commandId })
    .from(retainedWorkspaceCaptures)
    .where(
      and(
        eq(retainedWorkspaceCaptures.executionHostId, hostId),
        eq(retainedWorkspaceCaptures.workspaceHandle, handle),
        isNull(retainedWorkspaceCaptures.settledAt),
      ),
    )
    .limit(1);
  if (pendingCapture) throw cleanupError("retained_workspace_capture_pending");

  const [host] = await db
    .select({ hostKey: executionHosts.hostKey })
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  if (!host) throw cleanupError("operational_workspace_host_missing");

  const [prepCommand] = workspace.preparationAssignmentId
    ? await db
        .select({ payload: executionCommands.payload })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, run.id),
            eq(executionCommands.executionHostId, hostId),
            eq(
              executionCommands.executionAssignmentId,
              workspace.preparationAssignmentId,
            ),
            eq(executionCommands.targetSessionId, workspace.id),
            eq(executionCommands.kind, "workspace.prepare"),
            eq(executionCommands.state, "succeeded"),
          ),
        )
        .limit(1)
    : [];
  const preparedMode = prepCommand?.payload.mode;
  if (
    preparedMode !== "emptyDirectory" &&
    preparedMode !== "readOnlyCheckout" &&
    preparedMode !== "ownWorktree"
  ) {
    throw cleanupError("operational_workspace_ownership_missing");
  }

  // 5. Reuse an existing non-failed workspace.preserve for this attemptId,
  // or run cleanup integrity verification and enqueue workspace.preserve.
  const [existingPreserve] = await db
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, run.id),
        eq(executionCommands.executionHostId, hostId),
        eq(executionCommands.targetSessionId, handle),
        eq(executionCommands.kind, "workspace.preserve"),
        ne(executionCommands.state, "failed"),
        sql`${executionCommands.payload}->>'claimId' = ${attemptId}`,
      ),
    )
    .limit(1);

  let preserveCommand: ExecutionCommand;
  if (existingPreserve) {
    preserveCommand = existingPreserve;
  } else {
    let verifyVerdict: "clean" | "changed" | "indeterminate";
    if (
      isOperationalHostBaselineV3(run.operationalIntegrityBaseline) &&
      run.operationalIntegrityBaseline.generation >= 1
    ) {
      const verifyFence = await db.transaction(async (tx) => {
        const [lockedWs] = await tx
          .select({
            id: workspaces.id,
            retainedFence: workspaces.retainedFence,
          })
          .from(workspaces)
          .where(
            and(
              eq(workspaces.id, workspace.id),
              eq(workspaces.lifecycleOperationAttemptId, attemptId),
              eq(workspaces.lifecycleOperationState, "claiming"),
              gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
              isNull(workspaces.removedAt),
            ),
          )
          .for("update");
        if (!lockedWs) throw cleanupError("operational_cleanup_fenced");
        if (lockedWs.retainedFence >= 1) return lockedWs.retainedFence;
        await tx
          .update(workspaces)
          .set({ retainedFence: 1 })
          .where(eq(workspaces.id, workspace.id));
        return 1;
      });

      const resolvedGeneration = generation ?? 1;
      const verification = await withCleanupLease(() =>
        runRemoteOperationalVerify(db, {
          runId: run.id,
          verifyPhase: "cleanup",
          assignmentId: assignment.id,
          retainedOwner: {
            kind: "retained",
            hostKey: host.hostKey,
            runId: run.id,
            workspaceHandle: handle,
            workspaceGeneration: resolvedGeneration,
            claimId: attemptId,
            fence: verifyFence,
            releasedAssignmentId: assignment.id,
            releasedEpoch: assignment.epoch,
          },
          transport,
        }),
      );
      recordIntegrityLimit(verification.integrityLimit);
      if (
        verification.verdict === "indeterminate" &&
        verification.reasonCodes.includes("operational_execution_not_quiescent")
      ) {
        throw cleanupError("operational_execution_not_quiescent");
      }
      verifyVerdict = verification.verdict;
    } else {
      verifyVerdict =
        run.operationalTerminal?.integrity === "clean"
          ? "clean"
          : "indeterminate";
    }

    const cleanFailedCheckout =
      run.status === "Failed" &&
      cleanup().resourceKind === "ephemeral_checkout" &&
      verifyVerdict === "clean";
    const preserveDiagnostic =
      !cleanFailedCheckout &&
      (run.status !== "Done" || verifyVerdict !== "clean");

    const disposition: WorkspaceDisposition = preserveDiagnostic
      ? "diagnostic_archive"
      : preparedMode === "ownWorktree"
        ? "archive"
        : preparedMode === "readOnlyCheckout"
          ? "clean_verified"
          : "empty_verified";

    preserveCommand = await db.transaction(async (tx) => {
      const [fenceRow] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.id, workspace.id),
            eq(workspaces.lifecycleOperationAttemptId, attemptId),
            eq(workspaces.lifecycleOperationState, "claiming"),
            gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
            isNull(workspaces.removedAt),
          ),
        )
        .for("update");
      if (!fenceRow) throw cleanupError("operational_cleanup_fenced");

      const fence = await nextRetainedWorkspaceFence(tx, hostId, handle);
      return insertCommand(tx, {
        runId: run.id,
        hostId,
        targetSessionId: handle,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "workspace.preserve",
        maxAttempts: 3,
        driverless: true,
        payload: {
          generation,
          claimId: attemptId,
          fence,
          disposition,
          quiescenceId: attemptId,
        },
      });
    });
  }

  // 6. Settle workspace.preserve, validate receipt, and persist evidenceIds BEFORE release.
  const settledPreserve = await withCleanupLease(() =>
    settleRetainedWorkspaceCommand(db, preserveCommand, transport),
  );
  if (settledPreserve.state === "failed") {
    throw cleanupError(
      readCommandFailureReason(
        settledPreserve,
        "operational_preservation_failed",
      ),
    );
  }

  const parsedPreserve = WorkspacePreservationSchema.safeParse(
    stripReceiptEnvelope(settledPreserve.result),
  );
  if (
    !parsedPreserve.success ||
    parsedPreserve.data.dispositionId !== settledPreserve.id ||
    parsedPreserve.data.handle !== handle ||
    parsedPreserve.data.claimId !== attemptId ||
    parsedPreserve.data.disposition !== settledPreserve.payload.disposition ||
    parsedPreserve.data.fence !== settledPreserve.payload.fence ||
    parsedPreserve.data.quiescenceId !== settledPreserve.payload.quiescenceId ||
    parsedPreserve.data.generation !== generation ||
    (parsedPreserve.data.disposition === "clean_verified" &&
      parsedPreserve.data.baseline !== workspace.baseCommit)
  ) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The addressed operational preservation receipt is inconsistent",
      { details: { reason: "operational_preservation_receipt_invalid" } },
    );
  }

  const preservation = parsedPreserve.data;
  if (preservation.disposition === "diagnostic_archive") {
    const mergedEvidenceIds = [
      ...new Set([
        ...cleanup().evidenceIds,
        ...preservation.evidenceObjectIds,
      ]),
    ];
    await persist({
      ...cleanup(),
      evidenceIds: mergedEvidenceIds,
    });
  }

  // 7. Insert or resume workspace.release and settle via verified proof.
  const [existingRelease] = await db
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, run.id),
        eq(executionCommands.executionHostId, hostId),
        eq(executionCommands.targetSessionId, handle),
        eq(executionCommands.kind, "workspace.release"),
        ne(executionCommands.state, "failed"),
        sql`${executionCommands.payload}->>'dispositionId' = ${preservation.dispositionId}`,
      ),
    )
    .limit(1);

  const releaseCommand =
    existingRelease ??
    (await db.transaction(async (tx) => {
      const [fenceRow] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.id, workspace.id),
            eq(workspaces.lifecycleOperationAttemptId, attemptId),
            eq(workspaces.lifecycleOperationState, "claiming"),
            gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
            isNull(workspaces.removedAt),
          ),
        )
        .for("update");
      if (!fenceRow) throw cleanupError("operational_cleanup_fenced");

      return insertCommand(tx, {
        runId: run.id,
        hostId,
        targetSessionId: handle,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "workspace.release",
        maxAttempts: 3,
        driverless: true,
        payload: {
          generation,
          claimId: attemptId,
          fence: preservation.fence,
          dispositionId: preservation.dispositionId,
          disposition: preservation.disposition,
          proof: preservation.proof,
          quiescenceId: preservation.quiescenceId,
        },
      });
    }));

  const settledRelease = await withCleanupLease(() =>
    settleRetainedWorkspaceCommand(db, releaseCommand, transport),
  );
  if (settledRelease.state === "failed") {
    throw cleanupError(
      readCommandFailureReason(settledRelease, "operational_release_failed"),
    );
  }

  const parsedRelease = WorkspaceRemovalSchema.safeParse(
    stripReceiptEnvelope(settledRelease.result),
  );
  if (
    !parsedRelease.success ||
    !parsedRelease.data.removed ||
    parsedRelease.data.handle !== handle ||
    parsedRelease.data.generation !== generation ||
    parsedRelease.data.claimId !== attemptId ||
    parsedRelease.data.fence !== preservation.fence ||
    parsedRelease.data.dispositionId !== preservation.dispositionId ||
    parsedRelease.data.disposition !== preservation.disposition ||
    parsedRelease.data.proof !== preservation.proof ||
    parsedRelease.data.quiescenceId !== preservation.quiescenceId
  ) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The addressed operational release receipt is inconsistent",
      { details: { reason: "operational_release_receipt_invalid" } },
    );
  }

  // 8. Record verified removal on workspaces + operational_workspace_resources
  // and transition runs.operational_cleanup to removed -> released.
  const removedAt = new Date();
  const preservationOutcome =
    preservation.disposition === "diagnostic_archive"
      ? ("diagnostic_archived" as const)
      : preservation.disposition === "archive"
        ? ("snapshot_created" as const)
        : ("not_needed" as const);
  const archivedCommit =
    preservation.disposition === "archive"
      ? preservation.retainedCommit
      : preservation.disposition === "diagnostic_archive"
        ? (preservation.retainedCommit ?? null)
        : null;
  const archivedBranch =
    preservation.disposition === "archive"
      ? preservation.retainedRef
      : preservation.disposition === "diagnostic_archive"
        ? (preservation.retainedRef ?? null)
        : null;
  const archivedAt =
    preservation.disposition === "archive" ||
    preservation.disposition === "diagnostic_archive"
      ? removedAt
      : null;

  await renew();
  await db.transaction(async (tx) => {
    const [recorded] = await tx
      .update(workspaces)
      .set({
        removedAt,
        removalKind: "retention_gc",
        preservationOutcome,
        archivedCommit,
        archivedBranch,
        archivedAt,
      })
      .where(
        and(
          eq(workspaces.id, workspace.id),
          eq(workspaces.lifecycleOperationAttemptId, attemptId),
          eq(workspaces.lifecycleOperationState, "claiming"),
          gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
        ),
      )
      .returning({ id: workspaces.id });
    if (!recorded) throw cleanupError("operational_cleanup_fenced");

    await tx
      .update(operationalWorkspaceResources)
      .set({ removedAt, updatedAt: removedAt })
      .where(
        and(
          eq(operationalWorkspaceResources.runId, run.id),
          isNull(operationalWorkspaceResources.removedAt),
        ),
      );
  });

  await persist({
    ...cleanup(),
    state: "removed",
    removedAt: removedAt.toISOString(),
  });
  await persist({
    ...cleanup(),
    state: "released",
    releasedAt: new Date().toISOString(),
    dueAt: null,
    errorCode: null,
    integrityLimit: undefined,
    lease: null,
  });
  await finalizeLifecycleOperation({
    database: db,
    workspaceId: workspace.id,
    attemptId,
    state: "done",
  });

  log.info(
    {
      runId: run.id,
      workspaceId: workspace.id,
      disposition: preservation.disposition,
      preservationOutcome,
      evidenceCount: cleanup().evidenceIds.length,
    },
    "host-owned operational workspace preserved and released",
  );
}
