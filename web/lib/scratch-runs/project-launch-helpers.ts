import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { CapabilityAgent } from "@/lib/config.schema";
import type { ScratchLaunchInput } from "@/lib/scratch-runs/types";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { and, eq, inArray, sql } from "drizzle-orm";

import { PROJECT_DEFAULT_RUNNER_READINESS } from "../../../runtime/execution-host-project-binding";

import { markScratchCrashed } from "./crash-and-retry";
import { log, type ScratchResolvedRunner } from "./service-types";

import {
  resolveRunner,
  type PlatformRunnerProvider,
  type RunnerCatalogEntry,
} from "@/lib/acp-runners/resolve";
import {
  executionCommands,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  scratchRuns,
  scratchTurnInputCaptures,
  tasks,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { abandonScratchTurnInputCapture } from "@/lib/scratch-runs/input-publication";
import { deriveScratchBranchName } from "@/lib/scratch-runs/launch";
import { PRIVATE_SCRATCH_BRANCH_PREFIX } from "@/lib/scratch-runs/project-git-visibility";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";

export const scratchPlacementRefusals = new Set<string>([
  "launch_execution_host_capacity",
  "launch_execution_host_unavailable",
  "launch_execution_host_draining",
  "host_pressured",
  "launch_runner_readiness_required",
  "project_binding_required",
  ...PROJECT_DEFAULT_RUNNER_READINESS.filter((reason) => reason !== "ready"),
]);

export const DEFINITIVE_LOCAL_PRE_CREATE_REASONS = new Set<string>([
  "run_unavailable",
  "knowledge_reference_unavailable",
  "workspace_preparation_changed",
  "workspace_preparation_refused",
  "workspace_input_changed",
  "workspace_input_unavailable",
  "workspace_protocol_unsupported",
  "runtime_object_missing",
  "runtime_object_integrity_mismatch",
  "invalid_file_reference",
  "file_limit_exceeded",
  "host_ineligible",
  "unsafe_to_retry",
  "project_git_source_unavailable",
]);

export const SCRATCH_LAUNCH_REQUEST_LOCK_SEED = 297312;

export async function loadProject(db: ExecutionDb, projectId: string) {
  const rows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));
  const project = rows[0];

  if (!project || project.archivedAt) {
    throw new MaisterError("PRECONDITION", `project not found: ${projectId}`);
  }

  return project;
}

export function runnerProviderKind(provider: unknown): string {
  if (
    provider &&
    typeof provider === "object" &&
    "kind" in provider &&
    typeof provider.kind === "string"
  ) {
    return provider.kind;
  }

  throw new MaisterError(
    "CONFIG",
    `platform ACP runner has invalid provider payload: ${JSON.stringify(provider)}`,
  );
}

export function runnerCatalogEntry(
  row: typeof platformAcpRunners.$inferSelect,
): RunnerCatalogEntry {
  return {
    id: row.id,
    adapter: row.adapter,
    capabilityAgent: row.capabilityAgent,
    model: row.model,
    env: row.env,
    provider: row.provider as PlatformRunnerProvider,
    providerKind: runnerProviderKind(row.provider),
    permissionPolicy: row.permissionPolicy,
    enabled: row.enabled,
    ready: row.readinessStatus === "Ready",
  };
}

export async function resolveScratchRunner(
  db: ExecutionDb,
  body: ScratchLaunchInput,
  project: typeof projects.$inferSelect,
  runners: readonly RunnerCatalogEntry[],
): Promise<ScratchResolvedRunner> {
  const runtimeRows = await db
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const platformRuntime = runtimeRows[0];

  if (!platformRuntime) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "platform default ACP runner is not configured",
    );
  }

  const resolution = resolveRunner({
    launchOverrideRunnerId: body.runnerId,
    step: { runnerId: null },
    projectFlow: { defaultRunnerId: null },
    platformFlow: { defaultRunnerId: null },
    project: { defaultRunnerId: project.defaultRunnerId },
    platform: { defaultRunnerId: platformRuntime.defaultRunnerId ?? "" },
    runners,
  });

  return {
    resolution,
    executor: {
      id: resolution.runnerId,
      agent: resolution.capabilityAgent as CapabilityAgent,
      model: resolution.runnerSnapshot.model,
      executorRefId: resolution.runnerId,
      env: null,
    },
  };
}

export async function validateLinkedTask(
  db: ExecutionDb,
  linkedTaskId: string | undefined,
  projectId: string,
): Promise<void> {
  if (!linkedTaskId) return;

  const rows = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, linkedTaskId), eq(tasks.projectId, projectId)));

  if (rows.length === 0) {
    throw new MaisterError(
      "PRECONDITION",
      `linked task ${linkedTaskId} is not in project ${projectId}`,
    );
  }
}

export function resolveScratchBranch(args: {
  body: ScratchLaunchInput;
  project: Readonly<{ branchPrefix: string; slug: string }>;
  runId: string;
  visibility: ScratchVisibility;
}): string {
  const requested = args.body.branchName?.trim() ?? "";

  if (args.visibility === "private") {
    if (requested) {
      throw new MaisterError(
        "PRECONDITION",
        "Private Scratch uses a managed branch",
        { details: { reason: "private_scratch_managed_branch" } },
      );
    }

    return `${PRIVATE_SCRATCH_BRANCH_PREFIX}${args.runId}`;
  }
  if (requested.length > 0) return requested;

  return deriveScratchBranchName({
    branchPrefix: args.project.branchPrefix,
    projectSlug: args.project.slug,
    requestedName: args.body.name,
    runId: args.runId,
  });
}

export function isDefinitiveLocalPreCreateError(err: unknown): boolean {
  if (!isMaisterError(err)) return false;
  if (
    err.code === "CONFIG" ||
    err.code === "UNAUTHORIZED" ||
    err.code === "ACCOUNT_INACTIVE" ||
    err.code === "PASSWORD_CHANGE_REQUIRED"
  ) {
    return true;
  }
  const reason =
    typeof err.details?.reason === "string" ? err.details.reason : null;

  if (err.code === "CONFLICT") {
    return reason !== "transfer_interrupted" && reason !== "pending_recovery";
  }

  return (
    err.code === "PRECONDITION" &&
    reason !== null &&
    DEFINITIVE_LOCAL_PRE_CREATE_REASONS.has(reason)
  );
}

export type LocalLaunchPreCreateReleaseOutcome =
  "retained" | "terminated" | "create_issued" | "unowned";

export async function releaseLocalLaunchPreCreate(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  runId: string;
  assignmentId: string | null;
  captureId: string | null;
  captureLeaseToken: string | null;
  localLeaseToken: string;
  createLeaseToken: string | null;
  err: unknown;
}): Promise<LocalLaunchPreCreateReleaseOutcome> {
  const { db, runId, err } = args;

  if (isDefinitiveLocalPreCreateError(err)) {
    const reason =
      isMaisterError(err) && typeof err.details?.reason === "string"
        ? err.details.reason
        : "unsafe_to_retry";

    if (args.captureId && args.captureLeaseToken) {
      await abandonScratchTurnInputCapture(
        db,
        args.captureId,
        "blocked",
        reason,
        {
          executionHosts: args.hosts,
          expectedLeaseToken: args.captureLeaseToken,
        },
      ).catch((cleanupErr: unknown) => {
        log.warn(
          {
            runId,
            captureId: args.captureId,
            code: isMaisterError(cleanupErr) ? cleanupErr.code : "CRASH",
          },
          "local scratch launch capture block cleanup failed",
        );
      });
    }
    const activeToken = args.createLeaseToken ?? args.localLeaseToken;
    const [cur] = await db
      .select({
        stage: scratchRuns.preCreateStage,
        token: scratchRuns.preCreateLeaseToken,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));

    if (cur?.stage === "create_issued") {
      return "create_issued";
    }
    if (
      cur?.token === activeToken &&
      (cur.stage === "pending_inputs" ||
        cur.stage === "ready_for_create" ||
        cur.stage === "claimed_for_create")
    ) {
      await markScratchCrashed({
        db,
        runId,
        expectedAssignmentId: args.assignmentId ?? undefined,
        executionHosts: args.hosts,
        terminal: "failed",
        preCreateFence: { mode: cur.stage, leaseToken: activeToken },
        err,
      });

      return "terminated";
    }

    return "unowned";
  }

  const releaseOutcome = await db.transaction(async (tx) => {
    await lockScratchRunRows(tx, runId);
    const [currentStage] = await tx
      .select({ stage: scratchRuns.preCreateStage })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));

    if (currentStage?.stage === "create_issued") {
      return "create_issued" as const;
    }

    const now = new Date();
    let changed = false;

    if (args.captureId && args.captureLeaseToken) {
      const [cap] = await tx
        .update(scratchTurnInputCaptures)
        .set({
          state: "staged",
          leaseToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: sql`clock_timestamp()`,
          lastErrorCode: isMaisterError(err)
            ? err.code
            : "EXECUTOR_UNAVAILABLE",
          updatedAt: now,
        })
        .where(
          and(
            eq(scratchTurnInputCaptures.id, args.captureId),
            eq(scratchTurnInputCaptures.state, "publishing"),
            eq(scratchTurnInputCaptures.leaseToken, args.captureLeaseToken),
          ),
        )
        .returning({ id: scratchTurnInputCaptures.id });

      if (cap) changed = true;
    }
    const [row] = args.createLeaseToken
      ? await tx
          .update(scratchRuns)
          .set({
            preCreateStage: "ready_for_create",
            preCreateLeaseToken: null,
            preCreateLeaseExpiresAt: null,
            preCreateNextAttemptAt: sql`clock_timestamp()`,
            updatedAt: now,
          })
          .where(
            and(
              eq(scratchRuns.runId, runId),
              eq(scratchRuns.preCreateStage, "claimed_for_create"),
              eq(scratchRuns.preCreateLeaseToken, args.createLeaseToken),
              sql`NOT EXISTS (SELECT 1 FROM ${executionCommands} c WHERE c.run_id = ${runId} AND c.kind = 'session.create')`,
            ),
          )
          .returning({ runId: scratchRuns.runId })
      : await tx
          .update(scratchRuns)
          .set({
            preCreateLeaseToken: null,
            preCreateLeaseExpiresAt: null,
            preCreateNextAttemptAt: sql`clock_timestamp()`,
            updatedAt: now,
          })
          .where(
            and(
              eq(scratchRuns.runId, runId),
              inArray(scratchRuns.preCreateStage, [
                "pending_inputs",
                "ready_for_create",
              ]),
              eq(scratchRuns.preCreateLeaseToken, args.localLeaseToken),
            ),
          )
          .returning({ runId: scratchRuns.runId });

    return changed || Boolean(row)
      ? ("retained" as const)
      : ("unowned" as const);
  });

  if (releaseOutcome === "retained") runEventWakeBus.wakeProjection();

  return releaseOutcome;
}
