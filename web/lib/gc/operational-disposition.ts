import "server-only";

import { readWorkspaceIntegrityLimit } from "@/lib/agents/operational-diagnostics";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { OperationalCleanup } from "@/lib/run-results/operational-types";
import type { WorkspaceIntegrityLimit } from "@/lib/agents/operational-diagnostics";
import type { OperationalIntegrityResult } from "@/lib/agents/operational-integrity";
import type { PreserveWorktreeArgs, PreserveResult } from "@/lib/gc/preserve";

import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";

import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNull,
  isNotNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  assertOperationalContextSnapshot,
  inspectOperationalWorkspace,
  inspectOperationalContextMount,
  operationalContextMountSnapshots,
  operationalWorkspace,
  isCompanyFlowResource,
} from "@/lib/agents/operational-context";
import { restoreAgentMaterialization } from "@/lib/agents/dirty-watchdog";
import { operationalAgentRuntimePath } from "@/lib/agents/workspace-paths";
import { acquirePreparationWorkspace } from "@/lib/agents/preparation-workspace";
import { frozenOperationalDefinition } from "@/lib/agents/launch-contract";
import { withOperationalContextLock } from "@/lib/context-mounts/operational-lock";
import { releaseOperationalContextMounts } from "@/lib/context-mounts/terminal";
import { getDb } from "@/lib/db/client";
import {
  executionAssignments,
  executionCommands,
  hitlRequests,
  operationalCleanupProgress,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { applyAgentCleanupIncident } from "@/lib/runs/agent-incidents";
import {
  emitDomainEvent,
  runDomainEventScope,
} from "@/lib/domain-events/outbox";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { assertTerminalAgentCleanupExecutionQuiescent } from "@/lib/agents/execution-quiescence";
import { getLatestAssignment } from "@/lib/execution-host/assignments";
import { TERMINAL_COMMAND_STATES } from "@/lib/execution-host/types";
import { preserveOperationalEvidence } from "@/lib/gc/operational-evidence";
import {
  executeRemoteOperationalDisposition,
  findResumableOperationalPreserveClaim,
} from "@/lib/gc/operational-remote-disposition";
import { removeOwnedPlainAgentDirectory } from "@/lib/gc/plain-agent-directory-gc";
import { preserveWorktree } from "@/lib/gc/preserve";
import {
  promotionClaimTimeoutSeconds,
  worktreesRoot,
} from "@/lib/instance-config";
import {
  claimLifecycleOperation,
  finalizeLifecycleOperation,
  recordArchive,
  renewLifecycleOperationLease,
} from "@/lib/workbench-lifecycle/service";
import { removeOwnedWorktree } from "@/lib/worktree";

const log = pino({ name: "operational-disposition" });
const DELAYS = [60_000, 300_000, 1_800_000, 7_200_000] as const;
const TERMINAL = ["Done", "Failed", "Crashed", "Abandoned"] as const;
const LEASE_MS = 300_000;

export type OperationalDispositionOptions = {
  db?: Db;
  hosts?: ExecutionHosts;
  transport?: ExecutionHostTransport;
  now?: Date;
  preserve?: (args: PreserveWorktreeArgs) => Promise<PreserveResult>;
};

async function exists(cwd: string): Promise<boolean> {
  try {
    await lstat(cwd);

    return true;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return false;
    throw error;
  }
}

function cleanupError(reason: string): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "operational cleanup requires diagnosis before disposal",
    { details: { reason } },
  );
}

/** Existing terminal/GC owners share this disposition; no new scheduler job. */
export async function disposeOperationalRun(
  runId: string,
  options: OperationalDispositionOptions = {},
): Promise<"skipped" | "released" | "deferred"> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));

  if (
    !run ||
    (!(run.agentKind === "operational" && run.operationalTerminal) &&
      !isCompanyFlowResource(run)) ||
    !run.operationalCleanup ||
    !TERMINAL.includes(run.status as (typeof TERMINAL)[number])
  )
    return "skipped";
  const initial = run.operationalCleanup;

  if (
    initial.state === "released" ||
    initial.state === "exhausted" ||
    !initial.dueAt ||
    Date.parse(initial.dueAt) > now.getTime()
  )
    return "skipped";
  if (initial.lease && Date.parse(initial.lease.expiresAt) > Date.now())
    return "skipped";
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, runId));

  if (initial.resourceKind === "worktree" && !workspace) {
    await db.transaction(async (tx) => {
      const updated = await tx
        .update(runs)
        .set({
          operationalCleanup: {
            ...initial,
            state: "exhausted",
            revision: initial.revision + 1,
            dueAt: null,
            errorCode: "operational_workspace_ownership_missing",
            integrityLimit: undefined,
            lease: null,
          },
        })
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, run.status),
            sql`${runs.operationalCleanup}->>'revision' = ${String(initial.revision)}`,
          ),
        )
        .returning({ id: runs.id });

      if (updated.length)
        await emitDomainEvent({
          db: tx,
          kind: "run.operational_cleanup_changed",
          ...runDomainEventScope(run),
          taskId: run.taskId,
          runId,
          payload: {
            runId,
            revision: initial.revision + 1,
            state: "exhausted",
          },
        });
    });
    log.error({ runId }, "operational-workspace-ownership-missing");

    return "deferred";
  }
  let attemptId: string | null = null;
  let cleanup = initial;
  let claimed = false;
  let firstIntegrityLimit: WorkspaceIntegrityLimit | undefined;
  const rowlessId = randomUUID();
  const hosts = options.hosts ?? createExecutionHosts({ db });

  const persist = async (next: OperationalCleanup): Promise<void> => {
    await db.transaction(async (tx) => {
      if (workspace) {
        const [fence] = await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(
            and(
              eq(workspaces.id, workspace.id),
              eq(workspaces.lifecycleOperationAttemptId, attemptId!),
              eq(workspaces.lifecycleOperationState, "claiming"),
              gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
            ),
          )
          .for("update");

        if (!fence) throw cleanupError("operational_cleanup_fenced");
      }
      const [updated] = await tx
        .update(runs)
        .set({ operationalCleanup: next })
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, run.status),
            sql`${runs.operationalCleanup}->>'revision' = ${String(cleanup.revision)}`,
            ...(workspace
              ? []
              : [
                  sql`${runs.operationalCleanup}->'lease'->>'id' = ${rowlessId}`,
                  sql`(${runs.operationalCleanup}->'lease'->>'expiresAt')::timestamptz > now()`,
                ]),
          ),
        )
        .returning({ id: runs.id });

      if (!updated) throw cleanupError("operational_cleanup_fenced");
      await applyAgentCleanupIncident(tx, run, next, new Date());

      if (
        next.revision !== cleanup.revision ||
        next.state !== cleanup.state ||
        next.errorCode !== cleanup.errorCode
      )
        await emitDomainEvent({
          db: tx,
          kind: "run.operational_cleanup_changed",
          ...runDomainEventScope(run),
          taskId: run.taskId,
          runId,
          payload: { runId, revision: next.revision, state: next.state },
        });
      if (workspace)
        await tx
          .update(workspaces)
          .set({ scheduledRemovalAt: next.dueAt ? new Date(next.dueAt) : null })
          .where(eq(workspaces.id, workspace.id));
    });
    cleanup = next;
  };
  const renewLease = async (): Promise<void> => {
    if (workspace)
      await renewLifecycleOperationLease({
        database: db,
        workspaceId: workspace.id,
        attemptId: attemptId!,
      });
    else
      await persist({
        ...cleanup,
        lease: {
          id: rowlessId,
          owner: "operational-disposition",
          expiresAt: new Date(Date.now() + LEASE_MS).toISOString(),
        },
      });
  };

  let renewal: Promise<void> | undefined;
  let renewalFailure: unknown;
  function renew(): Promise<void> {
    if (renewalFailure) return Promise.reject(renewalFailure);
    renewal ??= renewLease()
      .catch((error: unknown) => {
        renewalFailure = error;
        throw error;
      })
      .finally(() => {
        renewal = undefined;
      });

    return renewal;
  }

  async function withCleanupLease<T>(operation: () => Promise<T>): Promise<T> {
    await renew();
    const interval =
      (workspace ? promotionClaimTimeoutSeconds() * 1000 : LEASE_MS) / 4;
    const timer = setInterval(() => {
      void renew().catch((error: unknown) => {
        clearInterval(timer);
        log.warn(
          { runId, errorType: error instanceof Error ? error.name : "unknown" },
          "operational-cleanup-lease-lost",
        );
      });
    }, interval);
    timer.unref();

    try {
      const result = await operation();
      await renew();
      return result;
    } finally {
      clearInterval(timer);
      // Preserve the probe's primary error when renewal also fails.
      await renewal?.catch(() => undefined);
    }
  }

  function inspectForCleanup(
    inspect: () => Promise<OperationalIntegrityResult>,
  ): Promise<OperationalIntegrityResult> {
    return withCleanupLease(async () => {
      const result = await inspect();

      firstIntegrityLimit ??= result.integrityLimit;

      return result;
    });
  }

  try {
    if (workspace) {
      const resumable =
        workspace.ownershipKind === "host_owned"
          ? await findResumableOperationalPreserveClaim(db, workspace)
          : null;
      attemptId = (
        await claimLifecycleOperation({
          database: db,
          workspaceId: workspace.id,
          runId,
          operation: "retention_gc",
          expectedRunStatus: run.status,
          ...(resumable
            ? {
                replay: {
                  attemptId: resumable.attemptId,
                  assertOwner: async (tx) => {
                    const [lockedWs] = await tx
                      .select({
                        state: workspaces.lifecycleOperationState,
                        leaseExpiresAt:
                          workspaces.lifecycleOperationLeaseExpiresAt,
                        generation: workspaces.workspaceGeneration,
                      })
                      .from(workspaces)
                      .where(eq(workspaces.id, workspace.id));
                    if (
                      !lockedWs ||
                      lockedWs.generation !== resumable.generation ||
                      (lockedWs.state === "claiming" &&
                        lockedWs.leaseExpiresAt !== null &&
                        lockedWs.leaseExpiresAt.getTime() > Date.now())
                    ) {
                      throw new MaisterError(
                        "CONFLICT",
                        "Retained operational preservation claim is no longer reclaimable",
                        { details: { reason: "busy" } },
                      );
                    }
                  },
                },
              }
            : {}),
        })
      ).attemptId;
      const [fresh] = await db
        .select({ cleanup: runs.operationalCleanup })
        .from(runs)
        .where(eq(runs.id, runId));

      if (!fresh?.cleanup || fresh.cleanup.revision !== initial.revision)
        throw cleanupError("operational_cleanup_fenced");
    } else {
      const next = {
        ...initial,
        lease: {
          id: rowlessId,
          owner: "operational-disposition",
          expiresAt: new Date(Date.now() + LEASE_MS).toISOString(),
        },
      };
      const [updated] = await db
        .update(runs)
        .set({ operationalCleanup: next })
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, run.status),
            sql`${runs.operationalCleanup}->>'revision' = ${String(initial.revision)}`,
            sql`(${runs.operationalCleanup}->'lease' = 'null'::jsonb OR (${runs.operationalCleanup}->'lease'->>'expiresAt')::timestamptz <= now())`,
          ),
        )
        .returning({ id: runs.id });

      if (!updated) return "skipped";
      cleanup = next;
    }
    claimed = true;
    await persist({
      ...cleanup,
      state: cleanup.removedAt ? "removed" : "preserving",
      attempts: cleanup.attempts + 1,
      revision: cleanup.revision + 1,
      errorCode: null,
      integrityLimit: undefined,
    });
    frozenOperationalDefinition(run);
    if (workspace?.ownershipKind === "host_owned") {
      await executeRemoteOperationalDisposition({
        db,
        run,
        workspace,
        attemptId: attemptId!,
        cleanup: () => cleanup,
        persist,
        renew,
        withCleanupLease,
        recordIntegrityLimit: (limit) => {
          firstIntegrityLimit ??= limit;
        },
        hosts,
        transport: options.transport,
      });
      log.info(
        {
          runId,
          revision: cleanup.revision,
          evidenceCount: cleanup.evidenceIds.length,
        },
        "operational-workspace-released",
      );

      return "released";
    }
    const [active] = await db
      .select({ id: executionAssignments.id })
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.runId, runId),
          eq(executionAssignments.state, "active"),
        ),
      )
      .limit(1);
    const [openCommand] = await db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          notInArray(executionCommands.state, [...TERMINAL_COMMAND_STATES]),
        ),
      )
      .limit(1);
    const [openHitl] = await db
      .select({ id: hitlRequests.id })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, runId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
        ),
      )
      .limit(1);

    if (active || openCommand || openHitl)
      throw cleanupError("operational_execution_not_quiescent");
    const assignment = await getLatestAssignment(db, runId);
    const client = assignment ? await hosts.forAssignment(assignment) : null;

    if (run.runKind === "agent") {
      await assertTerminalAgentCleanupExecutionQuiescent(
        db,
        { id: runId, executionAssignmentId: assignment?.id ?? null },
        hosts,
      );
    } else if (
      client &&
      (await client.sessionsForRun()).some(
        (session) => session.status === "live",
      )
    ) {
      throw cleanupError("operational_execution_not_quiescent");
    }
    const context = await operationalWorkspace(db, run);
    if (workspace && context.ownerKind !== "project")
      throw cleanupError("company_workspace_unexpected_repository");
    const preparationFence = await acquirePreparationWorkspace({
      ...context,
      repoPath: context.ownerKind === "company" ? null : context.repoPath,
    });

    try {
      await preparationFence.run(async () => {
        const present = await exists(context.cwd);

        assertOperationalContextSnapshot(run);
        const contextMounts = operationalContextMountSnapshots(run);

        if (contextMounts.length > 0)
          await withOperationalContextLock(runId, async () => {
            assertOperationalContextSnapshot(run);
            for (const mount of contextMounts) {
              // A previous cleanup attempt may have removed an independent sibling.
              if (!(await exists(mount.mountPath))) continue;
              const verdict = await inspectForCleanup(() =>
                inspectOperationalContextMount(db, run, mount, "cleanup"),
              );

              if (verdict.verdict !== "clean") {
                if (!client)
                  throw cleanupError("operational_evidence_host_missing");
                const ids = await withCleanupLease(() =>
                  preserveOperationalEvidence({
                    db,
                    resource: "context",
                    runId,
                    cwd: mount.mountPath,
                    resourceKind: "ephemeral_checkout",
                    client,
                    renew,
                  }),
                );

                await persist({
                  ...cleanup,
                  evidenceIds: [...new Set([...cleanup.evidenceIds, ...ids])],
                });
              }
            }
            await renew();
            await releaseOperationalContextMounts({
              runId,
              mounts: contextMounts,
            });
          });
        if (!cleanup.removedAt && present) {
          const integrity = await inspectForCleanup(() =>
            inspectOperationalWorkspace(db, run, "cleanup"),
          );
          // A clean detached checkout contains the pinned source and expected
          // materialization. The Run retains its execution evidence separately.
          const cleanFailedCheckout =
            run.status === "Failed" &&
            context.resourceKind === "ephemeral_checkout" &&
            integrity.verdict === "clean";
          const preserveBytes =
            !cleanFailedCheckout &&
            (run.status !== "Done" || integrity.verdict !== "clean");

          if (preserveBytes) {
            if (!client)
              throw cleanupError("operational_evidence_host_missing");
            const evidenceIds = await withCleanupLease(() =>
              preserveOperationalEvidence({
                db,
                runId,
                cwd: context.cwd,
                resourceKind: context.resourceKind,
                client,
                renew,
              }),
            );

            await persist({
              ...cleanup,
              evidenceIds: [
                ...new Set([...cleanup.evidenceIds, ...evidenceIds]),
              ],
            });
          }
          await renew();
          await restoreAgentMaterialization(context.cwd, runId);
          if (workspace) {
            if (context.ownerKind !== "project" || !workspace.branch)
              throw cleanupError("company_workspace_unexpected_repository");
            const preserved = await (options.preserve ?? preserveWorktree)({
              runId,
              worktreePath: context.cwd,
              parentRepoPath: context.repoPath,
              branch: workspace.branch,
              baseRef: workspace.baseCommit ?? workspace.baseBranch ?? "HEAD",
              archivePush: false,
            });

            if (!preserved.ok)
              throw cleanupError(
                preserved.failureReason ?? "operational_preservation_failed",
              );
            await recordArchive({
              database: db,
              workspaceId: workspace.id,
              attemptId: attemptId!,
              archivedBranch: preserved.archivedBranch ?? null,
              archivedAt: preserved.archivedAt ?? new Date(),
              archivedCommit: preserved.archivedCommit ?? null,
              preservationOutcome:
                preserved.preservationOutcome ?? "not_needed",
            });
          }
          await renew();
          if (
            context.resourceKind === "worktree" ||
            context.resourceKind === "ephemeral_checkout"
          )
            await removeOwnedWorktree({
              projectRepoPath: context.repoPath,
              worktreePath: context.cwd,
              allowedRoot: worktreesRoot(),
              force: true,
            });
          else if (context.resourceKind === "plain_directory")
            await removeOwnedPlainAgentDirectory({
              root: worktreesRoot(),
              directoryPath: context.cwd,
            });
          // Shared parent repositories are never removed. Only this run's leases release.
        }
      });
    } finally {
      await preparationFence.release();
    }
    const removedAt = cleanup.removedAt ?? new Date().toISOString();

    if (workspace) {
      const [recorded] = await db
        .update(workspaces)
        .set({ removedAt: new Date(removedAt), removalKind: "retention_gc" })
        .where(
          and(
            eq(workspaces.id, workspace.id),
            eq(workspaces.lifecycleOperationAttemptId, attemptId!),
            eq(workspaces.lifecycleOperationState, "claiming"),
            gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
          ),
        )
        .returning({ id: workspaces.id });

      if (!recorded) throw cleanupError("operational_cleanup_fenced");
    }
    await persist({ ...cleanup, state: "removed", removedAt });
    await renew();
    await removeOwnedPlainAgentDirectory({
      root: worktreesRoot(),
      directoryPath: context.runtimePath,
    });
    if (client && assignment?.executionWorkspaceId)
      await client.releaseWorkspace(assignment.executionWorkspaceId);
    await persist({
      ...cleanup,
      state: "released",
      releasedAt: new Date().toISOString(),
      dueAt: null,
      errorCode: null,
      integrityLimit: undefined,
      lease: null,
    });
    if (workspace)
      await finalizeLifecycleOperation({
        database: db,
        workspaceId: workspace.id,
        attemptId: attemptId!,
        state: "done",
      });
    log.info(
      {
        runId,
        revision: cleanup.revision,
        evidenceCount: cleanup.evidenceIds.length,
      },
      "operational-workspace-released",
    );

    return "released";
  } catch (error) {
    if (!claimed) {
      if (workspace && attemptId)
        await finalizeLifecycleOperation({
          database: db,
          workspaceId: workspace.id,
          attemptId,
          state: "failed",
        });

      return "skipped";
    }
    const reason =
      isMaisterError(error) && typeof error.details?.reason === "string"
        ? error.details.reason
        : "operational_cleanup_failed";
    const contended = reason === "operation_busy";
    const attempts = contended
      ? Math.max(0, cleanup.attempts - 1)
      : cleanup.attempts;
    const exhausted = !contended && attempts >= 5;
    const integrityLimit =
      firstIntegrityLimit ?? readWorkspaceIntegrityLimit(error);

    try {
      await persist({
        ...cleanup,
        attempts,
        state: exhausted ? "exhausted" : "retry",
        dueAt: exhausted
          ? null
          : new Date(
              now.getTime() + DELAYS[Math.max(0, attempts - 1)],
            ).toISOString(),
        errorCode: reason,
        integrityLimit,
        revision: cleanup.revision + 1,
        lease: null,
      });
      if (workspace)
        await finalizeLifecycleOperation({
          database: db,
          workspaceId: workspace.id,
          attemptId: attemptId!,
          state: "failed",
        });
    } catch (fenceError) {
      log.warn(
        {
          runId,
          errorType: fenceError instanceof Error ? fenceError.name : "unknown",
        },
        "operational-cleanup-stale-owner-yielded",
      );
    }
    log.error(
      { runId, reason, attempts: cleanup.attempts, exhausted, integrityLimit },
      "operational-cleanup-deferred",
    );

    return "deferred";
  }
}

/** A durable keyset cursor rotates past failed and held eligible rows. */
export async function sweepOperationalDispositions(
  options: OperationalDispositionOptions = {},
): Promise<{ scanned: number; released: number; deferred: number }> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();

  await db
    .insert(operationalCleanupProgress)
    .values({ id: "default" })
    .onConflictDoNothing();
  const [progress] = await db
    .select()
    .from(operationalCleanupProgress)
    .where(eq(operationalCleanupProgress.id, "default"));
  const candidates = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        or(
          eq(runs.agentKind, "operational"),
          and(eq(runs.runKind, "flow"), isNotNull(runs.companyId)),
        ),
        inArray(runs.status, [...TERMINAL]),
        sql`${runs.operationalCleanup}->>'state' IN ('armed','retained','retry','removed','preserving')`,
        sql`(${runs.operationalCleanup}->>'dueAt')::timestamptz <= ${now}`,
        progress.cursorId ? gt(runs.id, progress.cursorId) : sql`true`,
      ),
    )
    .orderBy(asc(runs.id))
    .limit(100);
  let released = 0;
  let deferred = 0;

  for (const candidate of candidates) {
    try {
      const result = await disposeOperationalRun(candidate.id, {
        ...options,
        db,
        now,
      });

      if (result === "released") released += 1;
      if (result === "deferred") deferred += 1;
    } finally {
      await db
        .update(operationalCleanupProgress)
        .set({ cursorId: candidate.id, updatedAt: now })
        .where(eq(operationalCleanupProgress.id, "default"));
    }
  }
  if (!candidates.length)
    await db
      .update(operationalCleanupProgress)
      .set({ cursorId: null, updatedAt: now })
      .where(eq(operationalCleanupProgress.id, "default"));

  return { scanned: candidates.length, released, deferred };
}
