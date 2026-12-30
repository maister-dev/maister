import "server-only";

import type { LibrarianSweepSummary } from "@/lib/librarian/turn-recovery";
import type { LibrarianRetentionSummary } from "@/lib/librarian/retention";
import type { EphemeralAgentGcSummary } from "@/lib/gc/ephemeral-agent-gc";
import type { ContextMountGcSummary } from "@/lib/gc/context-mount-gc";
import type { AgentMaterializationGcSummary } from "@/lib/gc/agent-materialization-gc";
import type { RevisionGcSummary } from "@/lib/gc/revision-gc";
import type { WorkspaceGcSummary } from "@/lib/gc/workspace-gc";
import type { PlainAgentDirectoryGcSummary } from "@/lib/gc/plain-agent-directory-gc";
import type { EvidenceSweepSummary } from "@/lib/evaluations/evidence/gc";
import type { WorkspaceReconciliationSummary } from "@/lib/gc/workspace-reconciler";
import type { PlatformStatus } from "@/types/platform-status";
import type { HostPausedInterruptSummary } from "@/lib/services/hitl";
import type {
  ExecutionObservabilitySummary,
  LagStreamObservation,
} from "@/lib/execution-host/events/lag-observation";

import pino from "pino";

import {
  pruneExpiredOidcLogoutRows,
  type PruneExpiredOidcLogoutResult,
} from "@/lib/auth/revocation";
import { runAgentRetryAdmissionSweep } from "@/lib/agents/retry";
import { reconcileAgentTriggerAttempts } from "@/lib/agents/trigger-attempts";
import { runEventStreamHealthSweep } from "@/lib/execution-host/events/stream-health";
import { reportStrandedAgentTurns } from "@/lib/agents/stranded-turns";
import { runBrainDecaySweep } from "@/lib/brain/decay";
import { runBrainReindexSweep } from "@/lib/brain/reindex";
import { runMemoryIndexSweep } from "@/lib/agent-memory-vault/embedding-sweep";
import { runPrivateScratchLessonSweep } from "@/lib/personal-memory/scratch-lessons";
import { runPersonalMemoryEmbeddingSweep } from "@/lib/personal-memory/embeddings";
import { runCapabilitiesCleanupSweep } from "@/lib/capabilities/cleanup";
import {
  ensureLocalExecutionDataPlane,
  executionCommandReconcilePass,
  executionHosts,
} from "@/lib/execution-host";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { collectExecutionEventLag } from "@/lib/execution-host/events/lag-read-model";
import { pinnedExecutionHostTransport } from "@/lib/execution-host/default-transport";
import { configuredAdditionalExecutionEndpoints } from "@/lib/execution-host/selected-endpoint";
import {
  recordHostPressureSample,
  type HostPressureObservation,
} from "@/lib/execution-host/host-pressure";
import { effectivePoolCap, type SchedulerPool } from "@/lib/scheduler/capacity";
import { promoteNextPending, type PromoteNextPendingOptions } from "@/lib/scheduler";
import {
  createExecutionObservability,
  createUnavailableExecutionObservability,
} from "@/lib/execution-host/events/lag-observation";
import { runEphemeralAgentGcSweep } from "@/lib/gc/ephemeral-agent-gc";
import { runContextMountGcSweep } from "@/lib/gc/context-mount-gc";
import { runAgentMaterializationCleanupSweep } from "@/lib/gc/agent-materialization-gc";
import { runRevisionGcSweep } from "@/lib/gc/revision-gc";
import { runWorkspaceGcSweep } from "@/lib/gc/workspace-gc";
import { sweepEvaluationEvidence } from "@/lib/evaluations/evidence/gc";
import { runPlainAgentDirectoryGcSweep } from "@/lib/gc/plain-agent-directory-gc";
import { runWorkspaceReconciliationSweep } from "@/lib/gc/workspace-reconciler";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { runReconcileSweep } from "@/lib/reconcile";
import { reconcileTerminalCostRollups } from "@/lib/runs/cost-reconcile-sweep";
import {
  runDecisionsDeltaBackstop,
  runDigestTrigger,
} from "@/lib/notifications/digest-trigger";
import { runSweepTick } from "@/lib/runs/keepalive-sweeper";
import { runSyncRecoverySweep } from "@/lib/runs/sync-recovery";
import { configuredEventStreamLagAgeMs } from "@/lib/instance-config";
import { durableWorkersHealth } from "@/lib/workers/health";
import { sweepOperationalDispositions } from "@/lib/gc/operational-disposition";
import { sweepTaskLaunchPreparationCleanup } from "@/lib/tasks/launch-preparation-cleanup";
import { recoverInterruptedStandOperations } from "@/lib/stand-operations/recovery-sweep";
import { sweepHostBrowserAuthorization } from "@/lib/execution-host/enrollment/browser-limits";
import { runLibrarianRetention } from "@/lib/librarian/retention";
import { sweepNotificationDeliveryRetention } from "@/lib/notifications/delivery-retention";
import { runFlowPrConflictSweep } from "@/lib/runs/flow-pr-conflict";
import {
  recoverAddressedAgentStop,
  recoverAddressedFlowStop,
  recoverAddressedScratchStop,
  stopRunForUser,
} from "@/lib/runs/stop";
import { sweepExpiredScratchInputDrafts } from "@/lib/scratch-runs/external-input-sweep";
import { reconcileAssignmentCancellations } from "@/lib/specialist-assignments/controls";
import { runWaitDeadlineSweep } from "@/lib/scheduler/handlers/wait-deadline";
import { reconcileProductArtifactPublications } from "@/lib/product-workspace/artifact-publication";

export type GcCompatibilitySummary = {
  worktreesPreserved: number;
  worktreesRemoved: number;
  revisionsRemoved: number;
  errors: string[];
};

export type SystemSweepSummary = GcCompatibilitySummary & {
  streamHealth: Awaited<ReturnType<typeof runEventStreamHealthSweep>> | null;
  // D-M3 (ADR-182): queued agent messages that nothing will ever deliver — the
  // queue invariant's alarm. Read-only; the owners are finalization and the
  // continuation worker's arms.
  // null: the report's read failed (its error is in `errors`).
  strandedAgentTurns: number | null;
  // Service-level failures mean the scheduler bundle did not complete and must
  // consume the scheduler attempt's retry budget. Candidate failures remain in
  // `errors` only because their own durable rows carry retry/quarantine state.
  bundleErrors: string[];
  keepalive: Awaited<ReturnType<typeof runSweepTick>> | null;
  reconcile: Awaited<ReturnType<typeof runReconcileSweep>> | null;
  // ADR-141: branch-sync recovery sweep — W1/W4 orphan-operation
  // recovery + the W5 active-time duration cap. null when it threw before
  // returning a summary.
  syncRecovery: Awaited<ReturnType<typeof runSyncRecoverySweep>> | null;
  // ADR-185 (D19/D20): the librarian's turn deadlines, lost starts, queued
  // turns nothing admitted and its pool promotion.
  librarian: LibrarianSweepSummary | null;
  librarianRetention: LibrarianRetentionSummary | null;
  cost: Awaited<ReturnType<typeof reconcileTerminalCostRollups>> | null;
  // ADR-166 D5/D8: execution-command crash-window recovery (W1/W2/W4 with the
  // 60 s in-flight grace), the stale-active-assignment backstop, and the 7-day
  // terminal-row retention. null when it threw before returning a summary.
  executionHost: Awaited<
    ReturnType<typeof executionCommandReconcilePass>
  > | null;
  executionEventPlane:
    | { status: "active"; executionHostId: string }
    | { status: "refused"; executionHostId: string; reason: string }
    | { status: "unavailable"; executionHostId: string | null; reason: string }
    | null;
  // ADR-173: the digest notification trigger. Rides this bundle rather than a
  // new `scheduler_jobs.job_kind` (which would be a migration) because the
  // DIGEST WINDOW, not the tick rate, bounds how often a reader hears from it.
  digest: Awaited<ReturnType<typeof runDigestTrigger>> | null;
  workspace: WorkspaceGcSummary | null;
  workspaceReconciliation: WorkspaceReconciliationSummary | null;
  revision: RevisionGcSummary | null;
  capabilities: Awaited<ReturnType<typeof runCapabilitiesCleanupSweep>> | null;
  ephemeralAgent: EphemeralAgentGcSummary | null;
  // ADR-157 (T32): the read-only sibling-repo context-mount backstop — reaps
  // mounts whose owning run is terminal/absent (including the residual crash
  // window where the launch snapshot was never committed).
  contextMount: ContextMountGcSummary | null;
  agentMaterialization: AgentMaterializationGcSummary | null;
  // T2.3 (ADR-142): the Evaluation evidence sweep — recovers crashed captures
  // (orphan `preparing`) and finalizes unreferenced two-stage deletes.
  evaluationEvidence: EvidenceSweepSummary | null;
  plainAgentDirectory: PlainAgentDirectoryGcSummary | null;
  // ADR-122: the Project Brain decay sweep (self-throttled hourly; expires items
  // past expires_at). null when it never ran this process.
  brain: Awaited<ReturnType<typeof runBrainDecaySweep>> | null;
  // ADR-122: the Project Brain reindex worker (drains brain_index_jobs after a
  // model/dimension switch — re-embeds active items into the new generation).
  // null when it threw before returning a summary.
  brainReindex: Awaited<ReturnType<typeof runBrainReindexSweep>> | null;
  executionObservability: ExecutionObservabilitySummary | null;
  // ADR-183 D-M0/D-M4: the host-pressure record as this tick's health sample
  // left it, and how many queued units the clear admitted. null when the
  // observation was not requested or the host reported no stream.
  pressure: HostPressureSweepSummary | null;
  oidcLogoutCleanup: PruneExpiredOidcLogoutResult | null;
};

export type HostPressureSweepSummary = HostPressureObservation &
  HostPausedInterruptSummary & {
    promoted: number;
    // Each step after the sample fails on its own (ADR-183 amendment
    // 2026-09-28); the sweep reports these in its `errors`.
    errors: string[];
  };

type PromoteDispatch = Pick<
  PromoteNextPendingOptions,
  "runFlow" | "resumeRun" | "startAgentRun" | "launchRun"
>;

export type SystemSweepInput = Readonly<{
  executionObservation?: Readonly<{
    attemptId: string;
    observerId: string;
    previous: LagStreamObservation | null;
    maxSampleGapMs?: number;
  }>;
}>;

const log = pino({
  name: "scheduler-system-sweeps",
  level: process.env.LOG_LEVEL ?? "info",
});

type GcBundleResult = {
  workspace: WorkspaceGcSummary | null;
  workspaceReconciliation: WorkspaceReconciliationSummary | null;
  revision: RevisionGcSummary | null;
  capabilities: SystemSweepSummary["capabilities"];
  ephemeralAgent: EphemeralAgentGcSummary | null;
  contextMount: ContextMountGcSummary | null;
  agentMaterialization: AgentMaterializationGcSummary | null;
  evaluationEvidence: EvidenceSweepSummary | null;
  plainAgentDirectory: PlainAgentDirectoryGcSummary | null;
  errors: string[];
  bundleErrors: string[];
};

async function runGcBundle(): Promise<GcBundleResult> {
  const errors: string[] = [];
  const bundleErrors: string[] = [];
  let workspace: WorkspaceGcSummary | null = null;
  let workspaceReconciliation: WorkspaceReconciliationSummary | null = null;
  let revision: RevisionGcSummary | null = null;
  let capabilities: SystemSweepSummary["capabilities"] = null;
  let ephemeralAgent: EphemeralAgentGcSummary | null = null;
  let contextMount: ContextMountGcSummary | null = null;
  let agentMaterialization: AgentMaterializationGcSummary | null = null;
  let evaluationEvidence: EvidenceSweepSummary | null = null;
  let plainAgentDirectory: PlainAgentDirectoryGcSummary | null = null;

  try {
    await sweepTaskLaunchPreparationCleanup(getDb());
    const operational = await sweepOperationalDispositions();

    if (operational.deferred > 0)
      errors.push(
        `${operational.deferred} operational workspace cleanup(s) deferred`,
      );
    workspace = await runWorkspaceGcSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`workspace sweep failed: ${message}`);
    bundleErrors.push(`workspace sweep failed: ${message}`);
    log.error({ err: message }, "gc bundle workspace threw");
  }

  try {
    workspaceReconciliation = await runWorkspaceReconciliationSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`workspace reconciliation sweep failed: ${message}`);
    bundleErrors.push(`workspace reconciliation sweep failed: ${message}`);
    log.error({ err: message }, "gc bundle workspace reconciliation threw");
  }

  try {
    revision = await runRevisionGcSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`revision sweep failed: ${message}`);
    bundleErrors.push(`revision sweep failed: ${message}`);
    log.error({ err: message }, "gc bundle revision threw");
  }

  try {
    capabilities = await runCapabilitiesCleanupSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`capabilities sweep failed: ${message}`);
    bundleErrors.push(`capabilities sweep failed: ${message}`);
    log.error({ err: message }, "gc bundle capabilities threw");
  }

  try {
    ephemeralAgent = await runEphemeralAgentGcSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`ephemeral agent sweep failed: ${message}`);
    bundleErrors.push(`ephemeral agent sweep failed: ${message}`);
    log.error({ err: message }, "gc bundle ephemeral agent threw");
  }

  try {
    contextMount = await runContextMountGcSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`context mount sweep failed: ${message}`);
    bundleErrors.push(`context mount sweep failed: ${message}`);
    log.error({ err: message }, "gc bundle context mount threw");
  }

  try {
    agentMaterialization = await runAgentMaterializationCleanupSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`agent materialization sweep failed: ${message}`);
    bundleErrors.push(`agent materialization sweep failed: ${message}`);
    log.error({ err: message }, "gc bundle agent materialization threw");
  }

  try {
    evaluationEvidence = await sweepEvaluationEvidence();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`evaluation evidence sweep failed: ${message}`);
    bundleErrors.push(`evaluation evidence sweep failed: ${message}`);
    log.error({ err: message }, "gc bundle evaluation evidence threw");
  }

  try {
    plainAgentDirectory = await runPlainAgentDirectoryGcSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`plain agent directory sweep failed: ${message}`);
    bundleErrors.push(`plain agent directory sweep failed: ${message}`);
    log.error({ err: message }, "gc bundle plain agent directory threw");
  }

  errors.push(...gcFailureMessages(workspace, revision, capabilities));
  if (workspaceReconciliation && workspaceReconciliation.retryableFailed > 0) {
    errors.push(
      `${workspaceReconciliation.retryableFailed} workspace reconciliation candidate(s) failed (left for retry)`,
    );
  }
  if (workspaceReconciliation && workspaceReconciliation.quarantined > 0) {
    errors.push(
      `${workspaceReconciliation.quarantined} workspace reconciliation candidate(s) quarantined for operator review`,
    );
  }
  if (ephemeralAgent && ephemeralAgent.failed > 0) {
    errors.push(
      `${ephemeralAgent.failed} ephemeral -ro checkout(s) failed to remove (left for retry)`,
    );
  }
  if (contextMount && contextMount.failed > 0) {
    errors.push(
      `${contextMount.failed} context mount(s) failed to remove (bounded retry armed)`,
    );
  }
  if (contextMount && contextMount.poisoned > 0) {
    errors.push(
      `${contextMount.poisoned} context mount(s) permanently failed for operator review`,
    );
  }
  if (agentMaterialization && agentMaterialization.failed > 0) {
    errors.push(
      `${agentMaterialization.failed} agent materialization cleanup(s) failed (left for retry)`,
    );
  }
  if (plainAgentDirectory && plainAgentDirectory.failed > 0) {
    errors.push(
      `${plainAgentDirectory.failed} plain agent directory cleanup(s) failed (left for retry)`,
    );
  }

  return {
    workspace,
    workspaceReconciliation,
    revision,
    capabilities,
    ephemeralAgent,
    contextMount,
    agentMaterialization,
    evaluationEvidence,
    plainAgentDirectory,
    errors,
    bundleErrors,
  };
}

export async function runSystemSweep(
  input: SystemSweepInput = {},
): Promise<SystemSweepSummary> {
  // The sweep unlinks workspaces and runtime-object bytes that the importer is
  // inventorying. It is only reachable through the fenced scheduler clock, so
  // this is the boundary's own backstop against a direct caller.
  assertUpgradeMaintenanceAllows("destructive_gc");

  const errors: string[] = [];
  const bundleErrors: string[] = [];
  let keepalive: SystemSweepSummary["keepalive"] = null;
  let reconcile: SystemSweepSummary["reconcile"] = null;
  let syncRecovery: SystemSweepSummary["syncRecovery"] = null;
  let librarian: SystemSweepSummary["librarian"] = null;
  let librarianRetention: SystemSweepSummary["librarianRetention"] = null;
  let cost: SystemSweepSummary["cost"] = null;
  let executionEventPlane: SystemSweepSummary["executionEventPlane"] = null;
  let streamHealth: SystemSweepSummary["streamHealth"] = null;
  let strandedAgentTurns: number | null = 0;
  let digest: SystemSweepSummary["digest"] = null;
  let executionObservability: ExecutionObservabilitySummary | null = null;
  let pressure: HostPressureSweepSummary | null = null;
  let oidcLogoutCleanup: PruneExpiredOidcLogoutResult | null = null;

  try {
    const authorization = await sweepHostBrowserAuthorization(getDb());

    if (Object.values(authorization).some((count) => count > 0))
      log.info(
        authorization,
        "system sweep retired browser authorization state",
      );
  } catch (error: unknown) {
    const message = "browser authorization cleanup failed";

    errors.push(message);
    bundleErrors.push(message);
    log.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      message,
    );
  }

  try {
    const waitDeadlines = await runWaitDeadlineSweep(getDb());

    if (waitDeadlines.scanned)
      log.info(waitDeadlines, "system_sweep wait deadlines");

    errors.push(
      ...waitDeadlines.errors.map(
        (id) => `condition wait deadline failed: ${id}`,
      ),
    );
  } catch (error: unknown) {
    const message = `wait deadline sweep failed: ${errorMessage(error)}`;

    errors.push(message);
    bundleErrors.push(message);
    log.error({ err: error }, "system_sweep wait deadlines threw");
  }

  try {
    await reconcileAssignmentCancellations(getDb(), stopRunForUser);
  } catch (error) {
    const message = "assignment cancellation reconciliation failed";

    errors.push(message);
    bundleErrors.push(message);
    log.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      message,
    );
  }

  try {
    const { expireExternalOperations } =
      await import("@/lib/tokens/external-operation");
    const expired = await expireExternalOperations(getDb());

    if (expired)
      log.info({ expired }, "system sweep expired external receipts");
  } catch (error) {
    const message = "external receipt cleanup failed";

    errors.push(message);
    bundleErrors.push(message);
    log.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      message,
    );
  }

  try {
    const scratchDrafts = await sweepExpiredScratchInputDrafts(getDb());

    if (scratchDrafts.expired > 0 || scratchDrafts.pruned > 0) {
      log.info(
        scratchDrafts,
        "system sweep reclaimed external scratch input drafts",
      );
    }
  } catch (error) {
    const message = "external scratch input draft cleanup failed";

    errors.push(message);
    bundleErrors.push(message);
    log.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      message,
    );
  }

  try {
    const notifications = await sweepNotificationDeliveryRetention(getDb());

    if (notifications.receiptsDeleted > 0 || notifications.reviewsDeleted > 0) {
      log.info(
        notifications,
        "system sweep pruned notification delivery retention rows",
      );
    }
  } catch (error) {
    const message = "notification delivery retention cleanup failed";

    errors.push(message);
    bundleErrors.push(message);
    log.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      message,
    );
  }

  try {
    const { sweepExpiredReleaseHolds } =
      await import("@/lib/spaces/initiative-holds");
    const count = await sweepExpiredReleaseHolds(getDb());

    if (count) log.info({ count }, "system sweep expired release observations");
  } catch (error) {
    const message = "release observation expiry failed";

    errors.push(message);
    bundleErrors.push(message);
    log.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      message,
    );
  }

  try {
    const { recoverExpiredReleaseClaims } =
      await import("@/lib/spaces/release-recovery");
    const released = await recoverExpiredReleaseClaims(getDb());

    if (released.scanned)
      log.info(released, "system_sweep release claim reconciliation");
    errors.push(
      ...released.errors.map((id) => `release claim recovery failed: ${id}`),
    );
  } catch (error) {
    const message = "release claim recovery failed";

    errors.push(message);
    bundleErrors.push(message);
    log.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      message,
    );
  }

  if (process.env.MAISTER_STAND_AUTHORITY_PORT) {
    try {
      const recovered = await recoverInterruptedStandOperations(getDb());

      if (recovered.scanned)
        log.info(recovered, "system_sweep stand receipt recovery");
    } catch (error) {
      const message = "stand receipt recovery failed";

      errors.push(message);
      bundleErrors.push(message);
      log.error(
        { errorType: error instanceof Error ? error.name : typeof error },
        message,
      );
    }
  }

  try {
    keepalive = await runSweepTick();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`keepalive sweep failed: ${message}`);
    bundleErrors.push(`keepalive sweep failed: ${message}`);
    log.error({ err: message }, "system_sweep keepalive threw");
  }

  try {
    const retries = await runAgentRetryAdmissionSweep(getDb());

    errors.push(...retries.errors);
    bundleErrors.push(...retries.errors);
    log.info(retries, "system_sweep agent retries reconciled");
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`agent retry recovery failed: ${message}`);
    bundleErrors.push(`agent retry recovery failed: ${message}`);
    log.error({ err: message }, "system_sweep agent retry recovery threw");
  }

  try {
    reconcile = await runReconcileSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`reconcile sweep failed: ${message}`);
    bundleErrors.push(`reconcile sweep failed: ${message}`);
    log.error({ err: message }, "system_sweep reconcile threw");
  }

  try {
    await reconcileProductArtifactPublications(getDb());
  } catch (error) {
    const message = "product artifact publication reconciliation failed";

    errors.push(message);
    bundleErrors.push(message);
    log.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      message,
    );
  }

  try {
    const attempts = await reconcileAgentTriggerAttempts(getDb(), new Date());

    log.info(attempts, "system_sweep agent trigger attempts reconciled");
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`agent trigger recovery failed: ${message}`);
    bundleErrors.push(`agent trigger recovery failed: ${message}`);
    log.error({ err: message }, "system_sweep agent trigger recovery threw");
  }

  try {
    syncRecovery = await runSyncRecoverySweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`sync recovery sweep failed: ${message}`);
    bundleErrors.push(`sync recovery sweep failed: ${message}`);
    log.error({ err: message }, "system_sweep sync recovery threw");
  }

  try {
    await runFlowPrConflictSweep({ db: getDb() });
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`Flow PR conflict recovery failed: ${message}`);
    bundleErrors.push(`Flow PR conflict recovery failed: ${message}`);
    log.error({ err: message }, "system_sweep Flow PR conflict recovery threw");
  }

  try {
    const { runLibrarianTurnSweep } =
      await import("@/lib/librarian/turn-recovery");

    librarian = await runLibrarianTurnSweep();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`librarian sweep failed: ${message}`);
    bundleErrors.push(`librarian sweep failed: ${message}`);
    log.error({ err: message }, "system_sweep librarian threw");
  }

  try {
    const { recoverScheduledConversations } =
      await import("@/lib/agent-conversations/recovery");
    await recoverScheduledConversations(getDb());
  } catch {
    const message = "Private agent turn sweep failed";
    errors.push(message);
    bundleErrors.push(message);
    log.error({ code: "private_turn_sweep_failed" }, message);
  }

  try {
    const { reconcileSpaceDiscussionTurns } =
      await import("@/lib/spaces/scoped-turns");
    const spaceTurns = await reconcileSpaceDiscussionTurns(getDb());

    if (spaceTurns.timedOut + spaceTurns.staleScoped > 0) {
      log.warn(spaceTurns, "system_sweep space discussion turns reconciled");
    }
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`space discussion turn sweep failed: ${message}`);
    bundleErrors.push(`space discussion turn sweep failed: ${message}`);
    log.error({ err: message }, "system_sweep space discussion turns threw");
  }

  try {
    librarianRetention = await runLibrarianRetention();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`librarian retention failed: ${message}`);
    bundleErrors.push(`librarian retention failed: ${message}`);
    log.error({ err: message }, "system_sweep librarian retention threw");
  }

  try {
    cost = await reconcileTerminalCostRollups();
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`cost reconcile sweep failed: ${message}`);
    bundleErrors.push(`cost reconcile sweep failed: ${message}`);
    log.error({ err: message }, "system_sweep cost reconcile threw");
  }

  let executionHost: SystemSweepSummary["executionHost"] = null;

  try {
    const activation = await ensureLocalExecutionDataPlane();

    executionEventPlane =
      activation.status === "registered"
        ? { status: "active", executionHostId: activation.host.id }
        : activation.status === "refused"
          ? {
              status: "refused",
              executionHostId: activation.host.id,
              reason: "host_identity_mismatch",
            }
          : {
              status: "unavailable",
              executionHostId: activation.host?.id ?? null,
              reason: activation.reason,
            };
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`execution event-plane activation failed: ${message}`);
    bundleErrors.push(`execution event-plane activation failed: ${message}`);
    log.error({ err: message }, "system_sweep event-plane activation threw");
  }

  try {
    streamHealth = await runEventStreamHealthSweep({ logger: log });
    errors.push(...streamHealth.errors);
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`event stream health pass failed: ${message}`);
    bundleErrors.push(`event stream health pass failed: ${message}`);
    log.error({ err: message }, "system_sweep event stream health threw");
  }

  // Never throws: a failed read is an `errors` entry.
  const stranded = await reportStrandedAgentTurns({ db: getDb(), logger: log });

  strandedAgentTurns = stranded.count;
  errors.push(...stranded.errors);

  try {
    executionHost = await executionCommandReconcilePass();
    errors.push(...executionHost.commands.errors);

    try {
      await recoverAddressedFlowStop(getDb());
    } catch (err) {
      errors.push("addressed flow stop recovery failed");
      bundleErrors.push("addressed flow stop recovery failed");
      log.error(
        { code: isMaisterError(err) ? err.code : "service_failure" },
        "system_sweep addressed flow stop recovery threw",
      );
    }
    try {
      await recoverAddressedAgentStop(getDb());
    } catch (err) {
      errors.push("addressed agent stop recovery failed");
      bundleErrors.push("addressed agent stop recovery failed");
      log.error(
        { code: isMaisterError(err) ? err.code : "service_failure" },
        "system_sweep addressed agent stop recovery threw",
      );
    }
    try {
      await recoverAddressedScratchStop(getDb());
    } catch (err) {
      errors.push("addressed scratch stop recovery failed");
      bundleErrors.push("addressed scratch stop recovery failed");
      log.error(
        { code: isMaisterError(err) ? err.code : "service_failure" },
        "system_sweep addressed scratch stop recovery threw",
      );
    }
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`execution-host reconcile pass failed: ${message}`);
    bundleErrors.push(`execution-host reconcile pass failed: ${message}`);
    log.error({ err: message }, "system_sweep execution-host reconcile threw");
  }

  const workerHealth = durableWorkersHealth();

  log.info({ workers: workerHealth }, "system_sweep durable worker health");

  for (const endpoint of configuredAdditionalExecutionEndpoints()) {
    const sampledAt = new Date();

    try {
      const health =
        await pinnedExecutionHostTransport(endpoint).platformStatus();

      if (
        health.kind === "ready" &&
        health.health.host?.hostKey === endpoint.hostKey &&
        health.health.stream
      ) {
        await recordHostPressureSample({
          db: getDb(),
          hostKey: endpoint.hostKey,
          stream: health.health.stream,
          sampledAt,
          logger: log,
        });
      }
    } catch (error) {
      errors.push(`peer host pressure sample failed: ${errorMessage(error)}`);
      log.warn(
        { hostKey: endpoint.hostKey, error: errorMessage(error) },
        "peer host pressure sample failed",
      );
    }
  }

  if (input.executionObservation) {
    const observationInput = input.executionObservation;
    const sampledAt = new Date();

    try {
      const health = await executionHosts.local().platformStatus();

      try {
        pressure = await applyHostPressureSample(health, {}, sampledAt);
        errors.push(...(pressure?.errors ?? []));
      } catch (err) {
        const message = errorMessage(err);

        errors.push(`host pressure sample failed: ${message}`);
        log.warn({ err: message }, "system_sweep host pressure sample threw");
      }
      const model = await collectExecutionEventLag({
        db: getDb(),
        health,
        now: sampledAt,
        logger: log,
        preferredStream: observationInput.previous?.identity ?? null,
      });

      executionObservability = createExecutionObservability({
        ...observationInput,
        model,
        workers: workerHealth,
        impasse: executionHost?.commands.impasse ?? null,
        lagAgeMs: configuredEventStreamLagAgeMs(),
      });
    } catch (err) {
      const message = errorMessage(err);

      errors.push(`execution observability unavailable: ${message}`);
      log.warn(
        {
          attemptId: observationInput.attemptId,
          observerId: observationInput.observerId,
          errorType: err instanceof Error ? err.name : "unknown",
        },
        "system_sweep execution observability unavailable",
      );
      executionObservability = createUnavailableExecutionObservability({
        ...observationInput,
        sampledAt: sampledAt.toISOString(),
        errorCode: "lag_collection_failed",
        workers: workerHealth,
        impasse: executionHost?.commands.impasse ?? null,
        lagAgeMs: configuredEventStreamLagAgeMs(),
      });
    }
  }

  // A sample that admitted work already resumed host-paused nodes and drained
  // these gates. Telemetry absence must not remove C1/C3's periodic backstop;
  // persisted pressure and capacity are still checked inside each gate.
  const admissionStartedAt = Date.now();
  const sampleDrained =
    pressure?.transition === "clear" || pressure?.transition === "cleared";
  const promoted =
    pressure && sampleDrained
      ? pressure.promoted
      : await drainQueuedWork({}, errors);

  log.info(
    { promoted, sampleDrained, durationMs: Date.now() - admissionStartedAt },
    "system-sweep-admission-complete",
  );

  let brain: SystemSweepSummary["brain"] = null;

  try {
    brain = await runBrainDecaySweep();
    errors.push(...brain.errors);
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`brain decay sweep failed: ${message}`);
    bundleErrors.push(`brain decay sweep failed: ${message}`);
    log.error({ err: message }, "system_sweep brain decay threw");
  }

  let brainReindex: SystemSweepSummary["brainReindex"] = null;

  try {
    brainReindex = await runBrainReindexSweep();
    errors.push(...brainReindex.errors);
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`brain reindex sweep failed: ${message}`);
    bundleErrors.push(`brain reindex sweep failed: ${message}`);
    log.error({ err: message }, "system_sweep brain reindex threw");
  }

  try {
    const memoryIndex = await runMemoryIndexSweep(getDb());

    log.debug(memoryIndex, "system_sweep memory index complete");
  } catch (error) {
    const code = error instanceof Error ? error.name : "UnknownError";

    errors.push("memory index sweep failed");
    bundleErrors.push("memory index sweep failed");
    log.error({ code }, "system_sweep memory index threw");
  }

  try {
    const processed = await runPrivateScratchLessonSweep(getDb());

    log.debug(
      { processed },
      "system_sweep private Scratch lesson review complete",
    );
  } catch (error) {
    const code = error instanceof Error ? error.name : "UnknownError";

    errors.push("private Scratch lesson sweep failed");
    bundleErrors.push("private Scratch lesson sweep failed");
    log.error({ code }, "system_sweep private Scratch lesson review threw");
  }

  try {
    const personalMemoryIndex = await runPersonalMemoryEmbeddingSweep(getDb());

    errors.push(
      ...personalMemoryIndex.errors.map(
        (code) => `personal memory embedding: ${code}`,
      ),
    );
    log.debug(
      personalMemoryIndex,
      "system_sweep personal memory index complete",
    );
  } catch (error) {
    const code = error instanceof Error ? error.name : "UnknownError";

    errors.push("personal memory index sweep failed");
    bundleErrors.push("personal memory index sweep failed");
    log.error({ code }, "system_sweep personal memory index threw");
  }

  const gc = await runGcBundle();

  errors.push(...gc.errors);
  bundleErrors.push(...gc.bundleErrors);

  try {
    oidcLogoutCleanup = await pruneExpiredOidcLogoutRows(500);
    if (
      oidcLogoutCleanup.revocationsRemoved > 0 ||
      oidcLogoutCleanup.jtisRemoved > 0 ||
      oidcLogoutCleanup.hintsRemoved > 0
    ) {
      log.info(
        oidcLogoutCleanup,
        "[system-sweeps.oidcLogoutCleanup] pruned expired OIDC logout rows",
      );
    } else {
      log.debug(
        oidcLogoutCleanup,
        "[system-sweeps.oidcLogoutCleanup] no expired OIDC logout rows",
      );
    }
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`oidc logout cleanup failed: ${message}`);
    bundleErrors.push(`oidc logout cleanup failed: ${message}`);
    log.error({ err: message }, "system_sweep oidc logout cleanup threw");
  }

  try {
    // Before the digest: the delta backstop is what actually makes a decision
    // notification fire, because the domain-event taxonomy has no kind for a
    // HITL opening or a top-level run reaching Review. Its per-reader failures
    // are absorbed the same way the digest's are.
    const deltas = await runDecisionsDeltaBackstop();

    errors.push(...deltas.errors);
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`decisions delta backstop failed: ${message}`);
    bundleErrors.push(`decisions delta backstop failed: ${message}`);
    log.error({ err: message }, "system_sweep decisions delta backstop threw");
  }

  try {
    digest = await runDigestTrigger();
    // Per-reader failures are already absorbed inside the trigger and reported
    // in its own `errors`; they are candidate failures, not bundle failures, so
    // they must not consume the scheduler attempt's retry budget.
    errors.push(...digest.errors);
  } catch (err) {
    const message = errorMessage(err);

    errors.push(`digest trigger failed: ${message}`);
    bundleErrors.push(`digest trigger failed: ${message}`);
    log.error({ err: message }, "system_sweep digest trigger threw");
  }

  const summary = {
    digest,
    keepalive,
    reconcile,
    syncRecovery,
    librarian,
    librarianRetention,
    cost,
    executionEventPlane,
    streamHealth,
    strandedAgentTurns,
    executionHost,
    brain,
    brainReindex,
    executionObservability,
    pressure,
    oidcLogoutCleanup,
    workspace: gc.workspace,
    workspaceReconciliation: gc.workspaceReconciliation,
    revision: gc.revision,
    capabilities: gc.capabilities,
    ephemeralAgent: gc.ephemeralAgent,
    contextMount: gc.contextMount,
    agentMaterialization: gc.agentMaterialization,
    evaluationEvidence: gc.evaluationEvidence,
    plainAgentDirectory: gc.plainAgentDirectory,
    worktreesPreserved: gc.workspace?.preserved ?? 0,
    worktreesRemoved: gc.workspace?.pruned ?? 0,
    revisionsRemoved: gc.revision?.deleted ?? 0,
    errors,
    bundleErrors,
  };

  log.info(
    {
      ...summary,
      errorCount: errors.length,
      observationState: input.executionObservation
        ? "sampled"
        : "not_requested",
      attemptId: input.executionObservation?.attemptId,
    },
    "system_sweep completed",
  );

  return summary;
}

function gcFailureMessages(
  workspace: WorkspaceGcSummary | null,
  revision: RevisionGcSummary | null,
  capabilities: SystemSweepSummary["capabilities"],
): string[] {
  const errors: string[] = [];

  if (workspace && workspace.skippedUnpreserved > 0) {
    errors.push(
      `${workspace.skippedUnpreserved} workspace(s) skipped: preserve failed (left for retry)`,
    );
  }
  if (workspace && workspace.failed > 0) {
    errors.push(`${workspace.failed} workspace(s) errored during GC`);
  }
  if (revision && revision.failed > 0) {
    errors.push(
      `${revision.failed} revision cache dir(s) failed to remove (row deleted, dir orphaned on disk)`,
    );
  }
  if (capabilities && capabilities.failed > 0) {
    errors.push(
      `${capabilities.failed} capability dir(s) failed to remove (left for retry)`,
    );
  }

  return errors;
}

// ADR-183 D-M0: the host is the authority on whether it admits new work —
// its sample sets and clears the record, clearing only a record set before
// `sampledAt`, when the health request began. Every sample on which the host
// admits new work resumes the host-paused nodes and drains the queue, not only
// the one that cleared the record: a sweep that died or threw between the
// delete and the drain, or a re-registered host, would otherwise strand the
// queue with no owner (amendment 2026-09-28). Each step fails on its own.
export async function applyHostPressureSample(
  health: PlatformStatus,
  dispatch: PromoteDispatch = {},
  sampledAt?: Date,
): Promise<HostPressureSweepSummary | null> {
  if (health.kind !== "ready") return null;
  const hostKey = health.health.host?.hostKey;
  const stream = health.health.stream;

  if (!hostKey || !stream) return null;
  const observed = await recordHostPressureSample({
    db: getDb(),
    hostKey,
    stream,
    sampledAt,
    logger: log,
  });

  if (!observed) return null;
  const admits =
    observed.transition === "clear" || observed.transition === "cleared";
  const errors: string[] = [];
  let interrupts: HostPausedInterruptSummary = {
    resumed: 0,
    redriven: 0,
    resumeFailures: [],
  };

  // ADR-183 D-M2: host-paused nodes resume first (the host's admission is
  // their signal), then the queued launches take whatever slots remain.
  try {
    const { resumeHostPausedInterrupts } = await import("@/lib/services/hitl");

    interrupts = await resumeHostPausedInterrupts(getDb(), {
      autoResume: admits,
    });
  } catch (err) {
    errors.push(`host-paused interrupt resume failed: ${errorMessage(err)}`);
    log.warn(
      { err: errorMessage(err) },
      "system_sweep host-paused interrupt resume threw",
    );
  }

  return {
    ...observed,
    ...interrupts,
    promoted: admits ? await drainQueuedWork(dispatch, errors) : 0,
    errors,
  };
}

async function drainQueuedWork(
  dispatch: PromoteDispatch,
  errors: string[],
): Promise<number> {
  let promoted = 0;

  for (const pool of [
    "flow",
    "agent",
    "librarian",
  ] as const satisfies SchedulerPool[]) {
    try {
      const { cap } = await effectivePoolCap(getDb(), pool);
      const maxNonRunSteps = 25;
      let admitted = 0;
      let nonRunSteps = 0;

      while (admitted < cap && nonRunSteps < maxNonRunSteps) {
        const outcome = await promoteNextPending({
          ...dispatch,
          pool,
        });

        if (outcome.promotedRunId !== null) {
          admitted += 1;
          promoted += 1;
        } else if (outcome.taskLaunchProgress === true) {
          nonRunSteps += 1;
        } else {
          break;
        }
      }
    } catch (err) {
      errors.push(`${pool} queue drain failed: ${errorMessage(err)}`);
      log.warn({ pool, err: errorMessage(err) }, "system_sweep drain threw");
    }
  }
  if (promoted > 0)
    log.info({ promoted }, "host admits new work → queued work promoted");

  return promoted;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
