import { requireLocalProjectPath } from "@/lib/project-source";
import "server-only";

import type { UnsupportedAcpMessage } from "../../../runtime/unsupported-acp-message";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { AgentPreparationOwner } from "@/lib/agents/preparation-workspace";
import type { RawNodeOutputPayload } from "@/lib/flows/graph/cli-output-path";
import {
  readWorkspaceIntegrityLimit,
  type OperationalFailureDiagnostic,
} from "@/lib/agents/operational-diagnostics";
import type { DomainEventActor } from "@/lib/domain-events/outbox";
import type { Db } from "@/lib/execution-host/db";
import type { Run, Workspace, Project } from "@/lib/db/schema";
import type { RunResultContract, ResultStatus } from "@/lib/run-results/types";
import type {
  OperationalCleanup,
  OperationalTerminal,
} from "@/lib/run-results/operational-types";
import type {
  RunReviewCause,
  TerminalCause,
} from "@/lib/domain-events/taxonomy";

import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";

import { and, eq, inArray, is, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { NodePgTransaction } from "drizzle-orm/node-postgres";
import pino from "pino";

import { isAcpContextFailureReason } from "../../../runtime/acp-context-failure";
import { canonicalCommandJson } from "../../../runtime/command-json";

import {
  checkRepoReadDirt,
  loadAgentWorkspaceContext,
  quarantineAgentInTx,
  restoreAgentMaterialization,
} from "./dirty-watchdog";
import {
  agentReadOnlyWorkdirPath,
  agentWorkdirPath,
  sharedAgentWorktreePath,
} from "./workspace-paths";
import { revokeAgentRunTokensForRun } from "./tokens";
import {
  CLOSES_MESSAGE_TURNS,
  supersedeUndispatchedMessageTurns,
} from "./turns";
import {
  assertAgentExecutionQuiescent,
  assertAgentSessionBindingsQuiescent,
  assertAgentCancellationExecutionQuiescent,
  assertAgentCancellationBindingsQuiescent,
  readAgentDispatchEvidence,
  lockUndispatchedAgentAssignment,
  stopCurrentAgentExecution,
  waitForAgentCancellationExecutionQuiescent,
} from "./execution-quiescence";

import { applyAgentTerminalIncidents } from "@/lib/runs/agent-incidents";
import {
  findAgentContinuationIncident,
  hasAgentContinuationSettlement,
} from "./continuation-episode";
import { parseOperationalResult } from "@/lib/run-results/operational-schema";
import { validateOperationalEvidenceReferences } from "@/lib/run-results/operational-evidence";
import { terminalCauseReason } from "@/lib/domain-events/taxonomy";
import { closedAnswerResponse } from "@/lib/hitl-closed-answer";
import { getDb } from "@/lib/db/client";
import { staleSessionBinding } from "@/lib/execution-host/session-binding";
import { commandSignals } from "@/lib/execution-host/signals";
import {
  executionAssignments,
  executionCommands,
  agentPreparationOperations,
  agentContinuationEpisodes,
  agentTurns,
  actorIdentities,
  hitlRequests,
  projects,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { releaseRunContextMounts } from "@/lib/context-mounts/terminal";
import {
  cancelActiveAssignmentsForRun,
  systemCloseActiveAssignmentsForRun,
} from "@/lib/assignments/service";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import {
  emitDomainEvent,
  runDomainEventScope,
} from "@/lib/domain-events/outbox";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import {
  decideAgentResult,
  decideAgentResultFromOutput,
} from "@/lib/run-results/agent-result";
import { engineArtifactManifest } from "@/lib/run-results/artifact-manifest";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import { validateFindingsReferences } from "@/lib/run-results/findings-references";
import {
  publishRunResult,
  recordInvalidRunResult,
} from "@/lib/run-results/ledger";
import { gcAgeDays, worktreesRoot } from "@/lib/instance-config";
import { withAcceptedAgentCleanup } from "@/lib/agents/accepted-cleanup";
import { removeOwnedPlainAgentDirectory } from "@/lib/gc/plain-agent-directory-gc";
import { removeWorktree } from "@/lib/worktree";
import { promoteNextPending } from "@/lib/scheduler";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isMaisterErrorCode } from "@/lib/errors-core";
import { operationalTerminalDecision } from "@/lib/agents/operational-completion";
import { initialResourceCleanup } from "@/lib/agents/resource-cleanup";
import {
  inspectOperationalRun,
  operationalWorkspace,
  operationalResourceKind,
} from "@/lib/agents/operational-context";
import {
  assertAgentPreparationFailureOwner,
  preparationFenced,
} from "@/lib/agents/preparation-ownership";
import { prepareQualificationPublication } from "@/lib/tasks/qualification";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";

const log = pino({
  name: "agent-finalization",
  level: process.env.LOG_LEVEL ?? "info",
});

async function pathIsDirectory(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isDirectory();
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return false;
    throw error;
  }
}

export type AgentTerminalOutcome = "Done" | "Failed" | "Crashed" | "Abandoned";
export type AgentFinalStatus = AgentTerminalOutcome | "Review";

type AgentAssignmentClose =
  | {
      kind: "user";
      actorId: string;
      eventKind?: "cancelled" | "superseded" | "system_closed";
      reason?: string;
    }
  | {
      kind: "system";
      reason: string;
    };

export type AgentFinalizeOptions = {
  db?: Db;
  executionHosts?: ExecutionHosts;
  /** Exact server-owned budget stop; ordinary prompt completion cannot settle it. */
  budgetTerminationId?: string;
  infrastructureFailure?: OperationalFailureDiagnostic;
  /** A dispatch driver's diagnosis cannot settle another assignment generation. */
  expectedAssignmentId?: string | null;
  /** Private current physical owner; retained through the pre-dispatch terminal commit. */
  expectedPreparation?: Pick<AgentPreparationOwner, "operation" | "assertHeld">;
  /** Exact retained prompt whose validated result-resume grant may settle. */
  applicationCommandId?: string;
  reason?: string;
  // B6: the terminal cause's reason token when `reason` is prose (the
  // reconcile crash carries its observer diagnosis there).
  causeReason?: string;
  closeOpenHitl?: boolean;
  projectOperatorUserId?: string;
  undispatchedCancellation?: true;
  continuationFailure?: {
    logicalKey: string;
    claimToken: string;
    reasons: string[];
    dispatchTurnId?: string;
  };
  /** Override `execution_assignments.released_reason` (defaults to `"run_terminal"`). */
  assignmentReleaseReason?: string;
  closeAssignments?: AgentAssignmentClose;
  // ADR-165 (T5.4): the completing turn's agent text, from which the public
  // result sentinel is extracted. Absent on every non-session caller (an
  // explicit stop, a reconcile), which reads as "no result was emitted".
  finalText?: string;
  /** Verified streaming output, independent of a bounded transcript preview. */
  finalOutput?: RawNodeOutputPayload;
};

// Exported so the ADR-177 outcome test can assert that choosing `Crashed` over
// `Failed` WIDENS the admitted source statuses rather than narrowing them —
// that widening rides on a one-argument change and is otherwise invisible.
export const TERMINAL_CAS_SOURCE: Record<
  AgentTerminalOutcome,
  Run["status"][]
> = {
  Done: ["Running", "NeedsInput"],
  Failed: ["Running", "NeedsInput"],
  // Crashed also admits a checkpointed (NeedsInputIdle) or reviewing agent
  // child: the reconcile sweep crashes an orphan of a dead coordinator in ANY
  // paused/reviewing status (per-status orphan recovery), and it does so via
  // this choke point so token revocation, HITL close and the agent-pool
  // promote still run. Pending is deliberately absent — a never-started orphan
  // is abandoned, not crashed.
  Crashed: ["Running", "NeedsInput", "NeedsInputIdle", "Review"],
  Abandoned: [
    "Pending",
    "Running",
    "NeedsInput",
    "NeedsInputIdle",
    "Review",
    "Crashed",
  ],
};

const DOMAIN_KIND_BY_OUTCOME: Record<
  AgentTerminalOutcome,
  "run.done" | "run.failed" | "run.crashed" | "run.abandoned"
> = {
  Done: "run.done",
  Failed: "run.failed",
  Crashed: "run.crashed",
  Abandoned: "run.abandoned",
};

// B6 (ADR-177 amendment): tokens only — a free-text reason stays on the
// payload's `reason` and never reaches the cause.
function agentTerminalCause(
  outcome: AgentTerminalOutcome,
  reason: string | undefined,
  resultFailure: "result_missing" | "result_invalid" | null,
): TerminalCause {
  if (resultFailure)
    return { code: "CONFIG", reason: resultFailure, source: "agent" };
  if (isAcpContextFailureReason(reason))
    return { code: "ACP_PROTOCOL", reason, source: "agent" };
  // A code as the reason says nothing the code does not.
  const token =
    reason !== undefined && !isMaisterErrorCode(reason)
      ? terminalCauseReason(reason)
      : undefined;

  return {
    code:
      outcome === "Crashed"
        ? "CRASH"
        : reason !== undefined && isMaisterErrorCode(reason)
          ? reason
          : null,
    ...(token ? { reason: token } : {}),
    source: "agent",
  };
}

const WEBHOOK_TYPE_BY_STATUS: Record<
  AgentFinalStatus,
  "run.review" | "run.done" | "run.failed" | "run.crashed" | "run.abandoned"
> = {
  Review: "run.review",
  Done: "run.done",
  Failed: "run.failed",
  Crashed: "run.crashed",
  Abandoned: "run.abandoned",
};

function finalStatusForCleanAgentExit(
  context: FinalizationContext,
): AgentFinalStatus {
  const { run, workspaceRows } = context;
  const mode = run.agentWorkspace ?? context.workspaceContext?.workspace;
  const owner = workspaceRows.find((row) => row.ownershipKind === "host_owned");
  if (owner) {
    const expected =
      mode === "none"
        ? "emptyDirectory"
        : mode === "repo_read"
          ? "readOnlyCheckout"
          : mode === "worktree"
            ? run.workspaceMode === "shared"
              ? "sharedWorktree"
              : "ownWorktree"
            : null;
    if (
      !expected ||
      workspaceRows.length !== 1 ||
      owner.preparedMode !== expected
    )
      throw new MaisterError(
        "CONFLICT",
        "The agent workspace no longer matches its preparation receipt",
        {
          details: { reason: "agent_workspace_owner_changed", runId: run.id },
        },
      );
  }
  if (run.agentKind === "operational") return "Done";
  // Shared writers review the root's diff even without an individual checkout.
  if (mode === "worktree") return "Review";
  if (mode === "none" || mode === "repo_read") return "Done";
  return workspaceRows.length ? "Review" : "Done";
}

function shouldReleaseAgentMaterialization(
  status: AgentFinalStatus,
  workspace: "none" | "repo_read" | "worktree",
): boolean {
  if (status === "Review") return false;

  // A worktree-backed crash is resumable through the workspace/session
  // recovery flow. The other workspace modes have no recovery workspace and
  // must release before their terminal cleanup can remove their cwd.
  return status !== "Crashed" || workspace !== "worktree";
}

// The terminal choke point for agent runs (ADR-090 sequencing rule): the
// dirty-watchdog (Phase 4) and the token revoke run BEFORE/WITHIN the
// status-flip transaction; nothing writes the run row after the flip.

export type AgentFinalizationApplication =
  | Readonly<{ finalized: false }>
  | Readonly<{
      finalized: true;
      status: AgentFinalStatus;
      endedAt: Date;
      wokenPromptCommandIds?: readonly string[];
    }>;

export type PreparedAgentFinalization = Readonly<{
  /** DB-only; the caller may commit its command marker in the same transaction. */
  apply: (
    tx: Db,
    unsupportedAcpMessage?: UnsupportedAcpMessage,
  ) => Promise<AgentFinalizationApplication>;
  /** Call only after the outer commit, using the pooled preparation connection. */
  afterCommit: (result: AgentFinalizationApplication) => Promise<void>;
}>;

type FinalizationContext = Readonly<{
  run: Pick<
    Run,
    | "id"
    | "companyId"
    | "companyExecutionSnapshot"
    | "projectId"
    | "status"
    | "runKind"
    | "executionAssignmentId"
    | "workspaceMode"
    | "agentWorkspace"
    | "rootRunId"
    | "resultContract"
    | "knowledgeAccess"
    | "agentId"
    | "sourceAgentId"
    | "agentActivitySnapshot"
    | "launchedAt"
    | "taskId"
    | "parentRunId"
    | "contextMounts"
    | "agentKind"
    | "operationalIntegrityBaseline"
    | "operationalTerminal"
    | "taskQualificationSnapshot"
    | "taskLaunchIntentId"
    | "deliveryPolicySnapshot"
  >;
  workspaceRows: readonly (Pick<
    Workspace,
    "id" | "worktreePath" | "ownershipKind"
  > & {
    preparedMode: string | null;
  })[];
  workspaceContext: Awaited<ReturnType<typeof loadAgentWorkspaceContext>>;
  project: Pick<Project, "slug" | "repoPath"> | null;
}>;

function finalizationProvenance(context: FinalizationContext | null): string {
  return canonicalCommandJson(
    context === null
      ? null
      : {
          ...context,
          run: {
            ...context.run,
            // The apply lock validates source status; Running/NeedsInput may
            // change during preparation without changing execution identity.
            status: null,
            launchedAt: context.run.launchedAt?.toISOString() ?? null,
          },
        },
  );
}

async function loadFinalizationContext(
  db: Db,
  runId: string,
): Promise<FinalizationContext | null> {
  const [run] = await db
    .select({
      id: runs.id,
      status: runs.status,
      runKind: runs.runKind,
      executionAssignmentId: runs.executionAssignmentId,
      workspaceMode: runs.workspaceMode,
      agentWorkspace: runs.agentWorkspace,
      rootRunId: runs.rootRunId,
      resultContract: runs.resultContract,
      knowledgeAccess: runs.knowledgeAccess,
      agentId: runs.agentId,
      sourceAgentId: runs.sourceAgentId,
      agentActivitySnapshot: runs.agentActivitySnapshot,
      launchedAt: runs.launchedAt,
      projectId: runs.projectId,
      companyId: runs.companyId,
      companyExecutionSnapshot: runs.companyExecutionSnapshot,
      taskId: runs.taskId,
      parentRunId: runs.parentRunId,
      contextMounts: runs.contextMounts,
      agentKind: runs.agentKind,
      operationalIntegrityBaseline: runs.operationalIntegrityBaseline,
      operationalTerminal: runs.operationalTerminal,
      taskQualificationSnapshot: runs.taskQualificationSnapshot,
      taskLaunchIntentId: runs.taskLaunchIntentId,
      deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  if (!run) return null;
  const workspaceRows = await db
    .select({
      id: workspaces.id,
      worktreePath: workspaces.worktreePath,
      ownershipKind: workspaces.ownershipKind,
      // Re-entry changes the assignment. Bind its handle to the original receipt.
      // A shared child's handle belongs to the assignment, not the root row.
      preparedMode: sql<
        string | null
      >`${executionCommands.result}->'workspace'->>'mode'`,
    })
    .from(workspaces)
    .leftJoin(
      executionAssignments,
      and(
        sql`${executionAssignments.id} = ${run.executionAssignmentId}`,
        eq(executionAssignments.runId, workspaces.runId),
        eq(executionAssignments.executionHostId, workspaces.executionHostId),
      ),
    )
    .leftJoin(
      executionCommands,
      and(
        eq(executionCommands.kind, "workspace.prepare"),
        eq(executionCommands.state, "succeeded"),
        eq(
          executionCommands.executionAssignmentId,
          workspaces.preparationAssignmentId,
        ),
        eq(executionCommands.targetSessionId, workspaces.id),
        eq(executionCommands.runId, workspaces.runId),
        eq(executionCommands.executionHostId, workspaces.executionHostId),
        isNull(workspaces.removedAt),
        sql`${workspaces.workspaceMaterializationGeneration} IS NOT NULL
        AND ${executionAssignments.executionWorkspaceId} = ${executionCommands.result}->'workspace'->>'handle'
        AND (${workspaces.rootWorkspaceId} IS NOT NULL OR
             ${workspaces.executionWorkspaceId} = ${executionAssignments.executionWorkspaceId})
        AND ${executionCommands.result}->'workspace'->>'generation' = ${workspaces.workspaceGeneration}::text`,
      ),
    )
    .where(eq(workspaces.runId, runId))
    .orderBy(workspaces.id);
  if (run.companyId !== null) {
    const hasHostOwned = workspaceRows.some(
      (row) => row.ownershipKind === "host_owned",
    );
    if (!hasHostOwned) {
      await operationalWorkspace(db, run);
    }

    return {
      run,
      workspaceRows: hasHostOwned ? workspaceRows : [],
      workspaceContext: null,
      project: null,
    };
  }
  if (!run.projectId)
    throw new MaisterError(
      "PRECONDITION",
      "agent finalization requires its project provenance",
      {
        details: { reason: "agent_finalization_project_missing", runId },
      },
    );
  const workspaceContext =
    run.agentId &&
    !workspaceRows.some((row) => row.ownershipKind === "host_owned")
      ? await loadAgentWorkspaceContext(db, run.agentId, run.projectId)
      : null;
  const [project] = await db
    .select({ slug: projects.slug, repoPath: projects.repoPath })
    .from(projects)
    .where(eq(projects.id, run.projectId));

  return {
    run: { ...run, projectId: run.projectId },
    workspaceRows,
    workspaceContext,
    project: project ?? null,
  };
}

/** Prepare external reads before entering the atomic terminal application. */
export async function prepareAgentRunFinalization(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: AgentFinalizeOptions = {},
): Promise<PreparedAgentFinalization> {
  return prepareAgentFinalization(
    runId,
    outcome,
    opts,
    TERMINAL_CAS_SOURCE[outcome],
  );
}

/** Settle a checkpointed NeedsInputIdle agent run as Failed when resume authority is permanently revoked. */
export async function finalizeRevokedIdleAgentRun(
  runId: string,
  opts: AgentFinalizeOptions = {},
): Promise<{ finalized: boolean; status?: AgentFinalStatus }> {
  const db = opts.db ?? getDb();
  const prepared = await prepareAgentFinalization(
    runId,
    "Failed",
    { ...opts, db },
    ["NeedsInputIdle"],
    { failurePhase: "before_dispatch" },
  );
  const result = await db.transaction((tx) => prepared.apply(tx));
  await prepared.afterCommit(result);

  return result;
}

/** A launch preparation failed before any session or prompt was dispatched. */
export async function prepareUndispatchedAgentFailure(
  runId: string,
  opts: AgentFinalizeOptions,
): Promise<PreparedAgentFinalization> {
  const prepared = await prepareAgentFinalization(
    runId,
    "Failed",
    opts,
    ["Pending", "Running"],
    { failurePhase: "before_dispatch" },
  );

  return {
    afterCommit: prepared.afterCommit,
    apply: async (tx) => {
      const [run] = await tx
        .select({
          status: runs.status,
          assignmentId: runs.executionAssignmentId,
        })
        .from(runs)
        .where(eq(runs.id, runId))
        .for("update");

      if (!run || (run.status !== "Pending" && run.status !== "Running"))
        return { finalized: false };
      if (opts.expectedPreparation) {
        if (
          opts.expectedPreparation.operation.runId !== runId ||
          opts.expectedPreparation.operation.assignmentId !== run.assignmentId
        )
          throw preparationFenced(runId);
        opts.expectedPreparation.assertHeld();
      } else if (run.assignmentId) {
        const [preparation] = await tx
          .select({ id: agentPreparationOperations.id })
          .from(agentPreparationOperations)
          .where(
            and(
              eq(agentPreparationOperations.runId, runId),
              eq(agentPreparationOperations.assignmentId, run.assignmentId),
              inArray(agentPreparationOperations.phase, [
                "claimed",
                "checkout_ready",
                "baseline_ready",
                "materialized",
                "failed",
                "handed_off",
              ]),
            ),
          )
          .limit(1);

        if (preparation) throw preparationFenced(runId);
      }
      const evidence = await readAgentDispatchEvidence(tx, runId);

      if (evidence.hasOwnedCommand || evidence.hasBoundSession) {
        log.warn(
          {
            runId,
            hasOwnedCommand: evidence.hasOwnedCommand,
            hasLiveSession: evidence.hasBoundSession,
          },
          "agent-undispatched-failure-retained-for-owner",
        );

        return { finalized: false };
      }

      return prepared.apply(tx);
    },
  };
}

/** A proven checkpointed input rejection has no live slot to reclaim. */
export async function prepareCheckpointedAgentFailure(
  runId: string,
  opts: AgentFinalizeOptions,
): Promise<PreparedAgentFinalization> {
  return prepareAgentFinalization(runId, "Failed", opts, ["NeedsInputIdle"]);
}

async function prepareAgentFinalization(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: AgentFinalizeOptions,
  sourceStatuses: Run["status"][],
  failureEvidence?: { failurePhase: "before_dispatch" },
): Promise<PreparedAgentFinalization> {
  const _db = opts.db ?? getDb();

  if (is(_db, NodePgTransaction))
    throw new MaisterError(
      "PRECONDITION",
      "prepare agent finalization on a pooled connection before opening its application transaction",
      { details: { reason: "agent_finalization_requires_pooled_db", runId } },
    );
  const original = await loadFinalizationContext(_db, runId);

  if (!original)
    return {
      apply: async () => ({ finalized: false }),
      afterCommit: async () => {},
    };
  if (!sourceStatuses.includes(original.run.status))
    return {
      apply: async () => ({ finalized: false }),
      afterCommit: async () => {},
    };
  const provenance = finalizationProvenance(original);
  const preparedRun = original.run;
  const workspaceRows = original.workspaceRows;
  let ephemeralCleanup: { repoPath: string; worktreePath: string } | null =
    null;
  let materializationCleanup: {
    cwd: string;
    workspace: "none" | "repo_read" | "worktree";
  } | null = null;
  let quarantine: Omit<Parameters<typeof quarantineAgentInTx>[0], "tx"> | null =
    null;
  const status =
    outcome === "Done" ? finalStatusForCleanAgentExit(original) : outcome;

  if (outcome === "Done") {
    log.debug(
      {
        runId,
        workspaceMode: preparedRun.workspaceMode,
        agentWorkspace: preparedRun.agentWorkspace,
        preparedMode: workspaceRows[0]?.preparedMode ?? null,
        status,
      },
      "agent clean-exit final status",
    );
  }

  // ADR-165 (T5.4 / D10): the public-result decision, taken BEFORE the CAS so
  // a result failure can turn a clean exit into `Failed`. `Failed` / `Crashed`
  // / `Abandoned` outcomes never publish — the run did not finish, so whatever
  // text it produced is not an answer.
  const resultContract = preparedRun.resultContract;
  const resultDecision =
    (outcome === "Done" ||
      (preparedRun.agentKind === "operational" &&
        (opts.finalText !== undefined || opts.finalOutput !== undefined))) &&
    resultContract
      ? opts.finalOutput
        ? decideAgentResultFromOutput({
            contract: resultContract,
            output: opts.finalOutput,
          })
        : decideAgentResult({
            contract: resultContract,
            finalText: opts.finalText,
          })
      : { kind: "none" as const };

  if (
    preparedRun.agentKind === "operational" &&
    preparedRun.executionAssignmentId &&
    !failureEvidence &&
    !opts.undispatchedCancellation &&
    (!opts.continuationFailure ||
      opts.continuationFailure.dispatchTurnId !== undefined)
  ) {
    try {
      if (outcome === "Abandoned" || opts.budgetTerminationId)
        await assertAgentCancellationExecutionQuiescent(
          _db,
          preparedRun,
          opts.executionHosts,
        );
      else
        await assertAgentExecutionQuiescent(
          _db,
          preparedRun,
          opts.applicationCommandId,
          opts.executionHosts,
        );
    } catch (error) {
      if (
        !isMaisterError(error) ||
        error.code !== "EXECUTOR_UNAVAILABLE" ||
        error.details?.reason !== "agent_execution_quiescence_unproven"
      )
        throw error;
      const [current] = await _db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      // A competing cancellation may already have released this generation.
      // Only that exact retained outcome makes this cancellation a no-op;
      // an interrupted or otherwise unconfirmed generation still refuses.
      if (outcome !== "Abandoned" || current?.status !== "Abandoned")
        throw error;
      log.info(
        {
          runId,
          preparedStatus: preparedRun.status,
          currentStatus: current?.status ?? null,
        },
        "agent finalization preparation superseded by a terminal transition",
      );

      return {
        apply: async () => ({ finalized: false }),
        afterCommit: async () => {},
      };
    }
  }
  const hasHostOwnedWorkspace = workspaceRows.some(
    (row) => row.ownershipKind === "host_owned",
  );
  const skipParkedRemoteTerminalVerify =
    hasHostOwnedWorkspace &&
    preparedRun.status === "NeedsInputIdle" &&
    outcome !== "Done";
  const operationalIntegrity =
    preparedRun.agentKind === "operational"
      ? opts.undispatchedCancellation || skipParkedRemoteTerminalVerify
        ? { verdict: "unchecked" as const, reasonCodes: [], changedPaths: [] }
        : await inspectOperationalRun(_db, preparedRun, "final_verification", {
            verifyPhase: "terminal",
            assignmentId: preparedRun.executionAssignmentId ?? undefined,
            transport: opts.executionHosts?.transport,
            hasHostOwnedWorkspace,
          }).catch((error: unknown) => {
            const reason =
              isMaisterError(error) && typeof error.details?.reason === "string"
                ? error.details.reason
                : "operational_integrity_probe_failed";
            const integrityLimit = readWorkspaceIntegrityLimit(error);
            log.warn(
              {
                runId,
                reason,
                integrityLimit,
                errorType: error instanceof Error ? error.name : "unknown",
              },
              "operational-final-integrity-unavailable",
            );

            return {
              verdict: "indeterminate" as const,
              reasonCodes: [reason],
              changedPaths: [],
              ...(integrityLimit ? { integrityLimit } : {}),
            };
          })
      : null;
  const operationalDecision = operationalIntegrity
    ? operationalTerminalDecision({
        requested: outcome,
        result: resultDecision,
        integrity: operationalIntegrity,
      })
    : null;
  const qualificationPublication = await prepareQualificationPublication(
    _db,
    preparedRun,
    { transport: opts.executionHosts?.transport },
  );
  const effectiveStatus =
    operationalDecision?.status ??
    (resultDecision.kind === "invalid" ? "Failed" : status);

  if (operationalIntegrity?.verdict === "changed" && preparedRun.agentId)
    quarantine = {
      agentId: preparedRun.agentId,
      runId,
      projectId: preparedRun.projectId,
      taskId: preparedRun.taskId,
      reason: "operational_source_contract_violation",
    };

  // Cleanup cwd derives from immutable run/workspace/project provenance, not
  // the mutable catalog agent row. Agent deletion is ON DELETE SET NULL and
  // runner-backed consensus drafts intentionally have no agent id; both still
  // own L2/package materialization that must release after the terminal flip.
  const wsCtx = original.workspaceContext;
  // Host-owned checkouts, including stopped agents, can only be inspected
  // and disposed of by their retained supervisor.
  const project =
    original.project?.repoPath && !workspaceRows.some((row) => row.ownershipKind === "host_owned")
      ? original.project
      : null;
  // Persisted agent_workspace is authoritative. The live agent definition is
  // only a compatibility fallback for historical rows that predate the run
  // snapshot and still have an agent row.
  const ranAs = original.run.agentWorkspace ?? wsCtx?.workspace;

  if (project && ranAs === "repo_read") {
    // workspace_ref runs leave a deterministic `-ro` checkout: when it
    // exists, the L3 target IS that ephemeral dir (the parent checkout was
    // never the session cwd).
    const ephemeralPath = agentReadOnlyWorkdirPath(project.slug, runId);
    const usedEphemeral = await pathIsDirectory(ephemeralPath);
    const l3Target = usedEphemeral ? ephemeralPath : requireLocalProjectPath(project.repoPath, "agents/finalization");

    if (shouldReleaseAgentMaterialization(effectiveStatus, ranAs)) {
      materializationCleanup = { cwd: l3Target, workspace: ranAs };
    }

    // ADR-090 L3 is agent-specific: only a live catalog agent can be
    // quarantined. Inspect before applying the terminal transaction; the
    // quarantine write itself remains part of that transaction.
    if (
      preparedRun.agentKind !== "operational" &&
      wsCtx &&
      original.run.agentId
    ) {
      const verdict = await checkRepoReadDirt(l3Target, runId);

      if (verdict.kind !== "clean") {
        const violation =
          verdict.kind === "dirty"
            ? verdict.porcelain.slice(0, 512)
            : `watchdog indeterminate: ${verdict.error.slice(0, 512)}`;

        quarantine = {
          agentId: original.run.agentId,
          runId,
          projectId: original.run.projectId,
          taskId: original.run.taskId,
          reason: `repo_read workspace contract failed for ${l3Target}: ${violation}`,
        };
      }
    }

    if (usedEphemeral) {
      ephemeralCleanup = {
        repoPath: requireLocalProjectPath(project.repoPath, "agents/finalization"),
        worktreePath: ephemeralPath,
      };
    }
  } else if (project && ranAs === "none") {
    if (shouldReleaseAgentMaterialization(status, ranAs)) {
      materializationCleanup = {
        cwd: agentWorkdirPath(project.slug, runId),
        workspace: ranAs,
      };
    }
  } else if (project && ranAs === "worktree") {
    const worktreePath =
      workspaceRows[0]?.worktreePath ??
      (preparedRun.workspaceMode === "shared" && preparedRun.rootRunId
        ? sharedAgentWorktreePath(project.slug, preparedRun.rootRunId)
        : agentWorkdirPath(project.slug, runId));

    if (shouldReleaseAgentMaterialization(status, ranAs)) {
      materializationCleanup = { cwd: worktreePath, workspace: ranAs };
    }
  }

  const apply = async (
    tx: Db,
    unsupportedAcpMessage?: UnsupportedAcpMessage,
  ): Promise<AgentFinalizationApplication> => {
    const [locked] = await tx
      .select({
        id: runs.id,
        status: runs.status,
        assignmentId: runs.executionAssignmentId,
        companyCancellationIntent: runs.companyCancellationIntent,
        budgetState: runs.budgetState,
        executionAssignmentId: runs.executionAssignmentId,
        currentStepId: runs.currentStepId,
        flowDriverToken: runs.flowDriverToken,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    const budgetTermination = locked
      ? await currentBudgetTermination(tx, locked)
      : null;

    if (budgetTermination && budgetTermination.id !== opts.budgetTerminationId)
      return { finalized: false };
    if (
      opts.budgetTerminationId &&
      budgetTermination?.id !== opts.budgetTerminationId
    )
      return { finalized: false };
    if (
      locked?.companyCancellationIntent &&
      (outcome !== "Abandoned" || opts.closeAssignments?.kind !== "user")
    )
      return { finalized: false };
    if (!locked || !sourceStatuses.includes(locked.status))
      return { finalized: false };
    if (opts.expectedAssignmentId !== undefined) {
      if (locked.assignmentId !== opts.expectedAssignmentId)
        throw new MaisterError(
          "CONFLICT",
          "The dispatch failure belongs to a superseded assignment",
          {
            details: {
              reason: "assignment_fenced",
              runId,
              assignmentId: opts.expectedAssignmentId,
            },
          },
        );
      if (opts.expectedAssignmentId !== null) {
        const [assignment] = await tx
          .select({ state: executionAssignments.state })
          .from(executionAssignments)
          .where(
            and(
              eq(executionAssignments.id, opts.expectedAssignmentId),
              eq(executionAssignments.runId, runId),
            ),
          )
          .for("update");

        if (!assignment || assignment.state !== "active")
          throw new MaisterError(
            "CONFLICT",
            "The dispatch failure belongs to a released assignment",
            {
              details: {
                reason: "assignment_fenced",
                runId,
                assignmentId: opts.expectedAssignmentId,
              },
            },
          );
      }
    }
    if (
      outcome !== "Abandoned" &&
      !opts.continuationFailure &&
      preparedRun.agentKind === "operational" &&
      preparedRun.projectId &&
      (await hasAgentContinuationSettlement(tx, runId))
    )
      return { finalized: false };
    if (opts.continuationFailure) {
      const [episode] = await tx
        .select()
        .from(agentContinuationEpisodes)
        .where(
          and(
            eq(agentContinuationEpisodes.runId, runId),
            eq(
              agentContinuationEpisodes.logicalKey,
              opts.continuationFailure.logicalKey,
            ),
            eq(
              agentContinuationEpisodes.claimToken,
              opts.continuationFailure.claimToken,
            ),
            eq(agentContinuationEpisodes.state, "settlement"),
            sql`${agentContinuationEpisodes.claimExpiresAt} > clock_timestamp()`,
          ),
        )
        .for("update");
      if (!episode || episode.assignmentId !== locked.assignmentId)
        return { finalized: false };
      const dispatch = episode.failure?.dispatch;
      if (
        (dispatch?.assignmentId === locked.assignmentId
          ? dispatch?.turnId
          : undefined) !== opts.continuationFailure.dispatchTurnId
      )
        return { finalized: false };
      if (episode.preparationId) {
        const [receipt] = await tx
          .select()
          .from(agentPreparationOperations)
          .where(
            and(
              eq(agentPreparationOperations.id, episode.preparationId),
              eq(agentPreparationOperations.phase, "failed"),
            ),
          );
        if (!receipt) return { finalized: false };
        await assertAgentPreparationFailureOwner(tx, receipt);
      }
      if (
        !opts.continuationFailure.dispatchTurnId &&
        !(await lockUndispatchedAgentAssignment(tx, preparedRun))
      )
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Continuation settlement requires an undispatched assignment",
          {
            details: { reason: "agent_execution_quiescence_unproven", runId },
          },
        );
    }
    if (opts.expectedPreparation) {
      if (
        opts.expectedPreparation.operation.runId !== runId ||
        opts.expectedPreparation.operation.assignmentId !== locked.assignmentId
      )
        throw preparationFenced(runId);
      opts.expectedPreparation.assertHeld();
      await assertAgentPreparationFailureOwner(
        tx,
        opts.expectedPreparation.operation,
      );
    }
    if (
      preparedRun.agentKind === "operational" &&
      preparedRun.operationalTerminal
    )
      throw new MaisterError(
        "PRECONDITION",
        "Operational terminal evidence is inconsistent with the active Run status; diagnose the original application",
        { details: { reason: "agent_terminal_status_inconsistent", runId } },
      );
    if (preparedRun.agentKind === "operational" && !failureEvidence) {
      if (opts.undispatchedCancellation) {
        if (
          outcome !== "Abandoned" ||
          !(await lockUndispatchedAgentAssignment(tx, preparedRun))
        )
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "The current assignment admitted execution before cancellation",
            {
              details: { reason: "agent_execution_quiescence_unproven", runId },
            },
          );
      } else if (outcome === "Abandoned" || opts.budgetTerminationId)
        await assertAgentCancellationBindingsQuiescent(tx, preparedRun);
      else
        await assertAgentSessionBindingsQuiescent(
          tx,
          preparedRun,
          opts.applicationCommandId,
        );
    }
    const current = await loadFinalizationContext(tx, runId);

    if (finalizationProvenance(current) !== provenance)
      throw new MaisterError(
        "CONFLICT",
        "agent finalization provenance changed after preparation",
        {
          details: { reason: "agent_finalization_provenance_changed", runId },
        },
      );
    const pendingHumanAskRows = await tx
      .select({ id: hitlRequests.id })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, runId),
          eq(hitlRequests.kind, "agent_question"),
          eq(hitlRequests.activationState, "pending_termination"),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
        ),
      )
      .limit(1);

    if (pendingHumanAskRows[0]) {
      log.info(
        {
          runId,
          outcome,
          hitlRequestId: pendingHumanAskRows[0].id,
        },
        "agent finalization deferred to pending human-ask activation",
      );

      return { finalized: false };
    }

    const evidenceDecision = await validateOperationalEvidenceReferences(
      tx,
      runId,
      resultContract,
      resultDecision,
    );
    const referenceDecision = usesStructuredKnowledgeContext({
      resultContract,
      knowledgeAccess: current?.run.knowledgeAccess,
    })
      ? await validateFindingsReferences(
          tx,
          runId,
          resultContract,
          evidenceDecision,
        )
      : evidenceDecision;
    const operationalContract =
      resultContract?.kind === "agent_operational"
        ? resultContract.contractName
        : undefined;
    const publicationDecision = operationalIntegrity
      ? operationalTerminalDecision({
          requested: outcome,
          result: referenceDecision,
          integrity: operationalIntegrity,
          contract: operationalContract,
        })
      : null;
    const publication = await qualificationPublication(
      tx,
      publicationDecision?.successful ?? false,
      referenceDecision.kind === "valid" && operationalContract
        ? (parseOperationalResult(referenceDecision.value, operationalContract)
            ?.references ?? [])
        : [],
    );
    const terminalDecision =
      publication.reason && publicationDecision?.successful
        ? {
            ...publicationDecision,
            status: "Failed" as const,
            successful: false,
            effectiveOutcome: "blocked" as const,
            cause: publication.reason,
            reasonCodes: [
              ...publicationDecision.reasonCodes,
              publication.reason,
            ],
          }
        : publicationDecision;
    const terminalStatus =
      terminalDecision?.status ??
      (referenceDecision.kind === "invalid" ? "Failed" : effectiveStatus);
    const endedAt = new Date();
    const terminalTransitionId = randomUUID();

    // ADR-165 (D9/W3): the result row commits in THIS transaction — the same one
    // that flips the status and emits the wake — so a woken parent's
    // `run_collect` can never observe a settle without its result.
    let resultStatus: ResultStatus | null = null;
    let resultRevision: number | null = null;

    if (referenceDecision.kind === "valid") {
      const published = await publishRunResult(tx, {
        runId,
        value: referenceDecision.value,
        valueBytes: referenceDecision.valueBytes,
        contract: resultContract as RunResultContract,
        producerKind: "agent_session",
        producerRef: "session:default",
        artifactManifest: await engineArtifactManifest(tx, runId),
      });

      resultRevision = published.revision;
      resultStatus =
        terminalDecision && !terminalDecision.successful
          ? "unavailable"
          : "valid";
    } else if (referenceDecision.kind === "invalid") {
      const invalid = await recordInvalidRunResult(tx, {
        runId,
        contract: resultContract as RunResultContract,
        reason: referenceDecision.reason,
        producerKind: "agent_session",
        producerRef: "session:default",
      });

      resultRevision = invalid.revision;
      resultStatus = "unavailable";
      log.warn(
        {
          runId,
          outcome,
          resultStatus,
          reasonClass: referenceDecision.reason,
        },
        "[run-result.agent] public result rejected — finalizing Failed",
      );
    } else if (referenceDecision.kind === "absent") {
      resultStatus = "absent";
    }

    const operationalTerminal: OperationalTerminal | null = terminalDecision
      ? {
          ...terminalDecision,
          reasonCodes: [
            ...new Set([
              ...terminalDecision.reasonCodes,
              ...(opts.causeReason ? [opts.causeReason] : []),
              ...(opts.continuationFailure?.reasons ?? []),
            ]),
          ],
          resultRevision,
          baselineGeneration:
            preparedRun.operationalIntegrityBaseline?.generation ?? null,
          evidenceIds: [],
          ...(operationalIntegrity &&
          "integrityLimit" in operationalIntegrity &&
          operationalIntegrity.integrityLimit
            ? { integrityLimit: operationalIntegrity.integrityLimit }
            : {}),
          ...(opts.infrastructureFailure
            ? { infrastructureFailure: opts.infrastructureFailure }
            : {}),
        }
      : null;
    const cleanupDue = new Date(
      endedAt.getTime() +
        (terminalStatus === "Crashed" ? gcAgeDays() * 86_400_000 : 0),
    );
    const operationalCleanup: OperationalCleanup | null = terminalDecision
      ? initialResourceCleanup({
          resourceKind: operationalResourceKind(preparedRun),
          workspace: preparedRun.agentWorkspace as NonNullable<
            Run["agentWorkspace"]
          >,
          state: terminalStatus === "Crashed" ? "retained" : "armed",
          armedAt: endedAt.toISOString(),
          dueAt: cleanupDue.toISOString(),
        })
      : null;

    // M42 (ADR-114): the agent run's session resume handle lives on its
    // `run_sessions` row (sole source of truth) — a delegated child reaching
    // Review keeps it for run_rework session/resume; a terminal run is never
    // resumed (status-gated), so no run-level marker reset is needed here.
    const rows = await tx
      .update(runs)
      .set({
        status: terminalStatus,
        ...(operationalTerminal
          ? { operationalTerminal, operationalCleanup }
          : {}),
        endedAt,
        currentStepId: null,
      })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.runKind, "agent"),
          inArray(runs.status, sourceStatuses),
        ),
      )
      .returning({
        projectId: runs.projectId,
        taskId: runs.taskId,
        agentId: runs.agentId,
        sourceAgentId: runs.sourceAgentId,
        agentActivitySnapshot: runs.agentActivitySnapshot,
        launchedAt: runs.launchedAt,
        agentWorkspace: runs.agentWorkspace,
        parentRunId: runs.parentRunId,
      });

    if (!rows[0]) {
      if (resultRevision !== null)
        throw new MaisterError(
          "CONFLICT",
          "agent terminal CAS lost after result publication; roll back the result",
          { details: { reason: "agent_terminal_cas_lost" } },
        );

      return { finalized: false };
    }
    await publication.publish();
    const row = original.run;

    // ADR-166 D7: the terminal status ends the run's driver generation (a
    // Review child re-enters through a NEW generation on rework/re-message).
    if (
      (opts.undispatchedCancellation || opts.continuationFailure) &&
      locked.assignmentId
    ) {
      await tx
        .update(agentTurns)
        .set({ state: "superseded", completedAt: endedAt, updatedAt: endedAt })
        .where(
          and(
            eq(agentTurns.runId, runId),
            eq(agentTurns.executionAssignmentId, locked.assignmentId),
            opts.continuationFailure?.dispatchTurnId
              ? eq(agentTurns.id, opts.continuationFailure.dispatchTurnId)
              : undefined,
            eq(agentTurns.state, "claimed"),
            isNull(agentTurns.commandId),
          ),
        );
    }
    if (preparedRun.agentKind === "operational" && preparedRun.projectId)
      await tx
        .update(agentContinuationEpisodes)
        .set({
          state: "closed",
          claimToken: null,
          claimExpiresAt: null,
          dueAt: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(agentContinuationEpisodes.runId, runId),
            ne(agentContinuationEpisodes.state, "closed"),
          ),
        );
    await releaseAssignmentForRun(
      tx,
      runId,
      opts.assignmentReleaseReason ?? "run_terminal",
    );

    // D-M1 (ADR-182): a message behind the ending turn can never be
    // dispatched now. Superseded in THIS transaction, so a same-key retry
    // answers `superseded` rather than finding it queued forever.
    if (CLOSES_MESSAGE_TURNS[terminalStatus]) {
      const superseded = await supersedeUndispatchedMessageTurns(
        tx,
        [runId],
        endedAt,
      );

      if (superseded.length > 0)
        log.info(
          { runId, status: terminalStatus, count: superseded.length },
          "agent-queued-turns-superseded",
        );
    }

    if (operationalCleanup) {
      await tx
        .update(workspaces)
        .set({ scheduledRemovalAt: cleanupDue })
        .where(eq(workspaces.runId, runId));
    } else if (terminalStatus === "Abandoned") {
      const scheduledRemovalAt = new Date(
        endedAt.getTime() + gcAgeDays() * 86_400_000,
      );

      await tx
        .update(workspaces)
        .set({ scheduledRemovalAt })
        .where(eq(workspaces.runId, runId));
    }

    if (quarantine) await quarantineAgentInTx({ ...quarantine, tx });

    await revokeAgentRunTokensForRun(runId, tx);

    if (opts.closeOpenHitl) {
      await tx
        .update(hitlRequests)
        .set({
          respondedAt: endedAt,
          response: closedAnswerResponse("session_ended", endedAt),
        })
        .where(
          and(eq(hitlRequests.runId, runId), isNull(hitlRequests.respondedAt)),
        );
    }

    if (opts.closeAssignments?.kind === "user") {
      await cancelActiveAssignmentsForRun({
        db: tx,
        runId,
        actorId: opts.closeAssignments.actorId,
        eventKind: opts.closeAssignments.eventKind,
        reason: opts.closeAssignments.reason,
      });
    } else if (opts.closeAssignments?.kind === "system") {
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId,
        reason: opts.closeAssignments.reason,
      });
    }

    const retainedIncidentId =
      opts.continuationFailure && opts.causeReason
        ? await findAgentContinuationIncident(
            tx,
            runId,
            opts.continuationFailure.logicalKey,
            opts.causeReason,
          )
        : undefined;
    const incidentEpisodeIds = retainedIncidentId
      ? [retainedIncidentId]
      : await applyAgentTerminalIncidents(tx, {
          run: original.run,
          status: terminalStatus,
          endedAt,
          transitionId: terminalTransitionId,
          reason: opts.continuationFailure
            ? opts.reason
            : (opts.causeReason ?? opts.reason),
          continuationFailureReason: opts.continuationFailure
            ? opts.causeReason
            : undefined,
          terminal: operationalTerminal,
          reported:
            referenceDecision.kind === "valid" && operationalContract
              ? parseOperationalResult(
                  referenceDecision.value,
                  operationalContract,
                )
              : null,
        });

    if (row.projectId !== null)
      await emitWebhookEvent({
        db: tx,
        type: WEBHOOK_TYPE_BY_STATUS[terminalStatus],
        projectId: row.projectId,
        runId,
        data: {
          kind: "agent",
          agentId: row.agentId,
          ...(terminalStatus === "Review" ? { source: "agent" } : {}),
          ...(opts.reason && terminalStatus !== "Review"
            ? { reason: opts.reason }
            : {}),
        },
      });

    // Delegated reviews wake the coordinator; project-level reviews wake
    // project readers and related-run waits through the complementary event.
    if (terminalStatus === "Review") {
      if (row.parentRunId || row.projectId) {
        await emitDomainEvent({
          db: tx,
          ...(row.parentRunId
            ? { kind: "run.review" as const, parentRunId: row.parentRunId }
            : { kind: "run.review_opened" as const }),
          ...runDomainEventScope(row),
          taskId: row.taskId,
          runId,
          actor: { type: "agent", id: row.agentId },
          payload: {
            runKind: "agent",
            agentId: row.agentId,
            status: terminalStatus,
            cause: "agent_exit" satisfies RunReviewCause,
            ...(resultStatus ? { resultStatus } : {}),
          },
        });
      }
    } else {
      // ADR-165: a result-caused failure emits `run.failed`, not the clean
      // exit's `run.done` — the outcome the coordinator must react to is the
      // FAILURE, and a `run.done` here would wake it into believing the child
      // succeeded.
      const kind = terminalDecision
        ? DOMAIN_KIND_BY_OUTCOME[terminalDecision.status]
        : referenceDecision.kind === "invalid"
          ? "run.failed"
          : DOMAIN_KIND_BY_OUTCOME[outcome];
      let actor: DomainEventActor = { type: "agent", id: row.agentId };

      if (
        row.projectId &&
        outcome === "Abandoned" &&
        opts.projectOperatorUserId
      )
        actor = { type: "user", id: opts.projectOperatorUserId };
      if (row.companyId && opts.closeAssignments?.kind === "user") {
        const [human] = await tx
          .select()
          .from(actorIdentities)
          .where(eq(actorIdentities.id, opts.closeAssignments.actorId))
          .for("share");

        if (
          human?.kind !== "user" ||
          human.companyId !== row.companyId ||
          human.projectId !== null ||
          human.userId === null ||
          human.disabledAt !== null ||
          (locked.companyCancellationIntent != null &&
            locked.companyCancellationIntent.userId !== human.userId)
        )
          throw new MaisterError(
            "PRECONDITION",
            "Company cancellation requires its retained current human actor",
            {
              details: { reason: "company_cancellation_actor_unavailable" },
            },
          );
        actor = { type: "user", id: human.userId };
      }
      const event = {
        db: tx,
        ...runDomainEventScope(row),
        taskId: row.taskId,
        runId,
        actor,
        parentRunId: row.parentRunId,
        payload: {
          runKind: "agent",
          agentId: row.agentId,
          terminalTransitionId,
          incidentEpisodeIds,
          status: terminalStatus,
          ...(operationalTerminal
            ? {
                agentKind: "operational",
                effectiveOutcome: operationalTerminal.effectiveOutcome,
                resultRevision: operationalTerminal.resultRevision,
                successful: operationalTerminal.successful,
              }
            : {}),
          ...(opts.reason ? { reason: opts.reason } : {}),
          ...failureEvidence,
          ...(referenceDecision.kind === "invalid"
            ? {
                reason:
                  referenceDecision.reason === "result_missing"
                    ? "result_missing"
                    : "result_invalid",
              }
            : {}),
          ...(resultStatus ? { resultStatus } : {}),
        },
      };

      if (kind === "run.done") await emitDomainEvent({ ...event, kind });
      else {
        const integrityLimit =
          opts.infrastructureFailure?.integrityLimit ??
          operationalTerminal?.integrityLimit;
        const executionCause =
          terminalDecision?.cause === "operational_execution_failed"
            ? agentTerminalCause(
                "Failed",
                opts.causeReason ?? opts.reason,
                null,
              )
            : null;
        const cause =
          executionCause?.code || executionCause?.reason
            ? executionCause
            : agentTerminalCause(
                terminalDecision?.status ?? outcome,
                terminalDecision?.cause ?? opts.causeReason ?? opts.reason,
                referenceDecision.kind === "invalid"
                  ? referenceDecision.reason === "result_missing"
                    ? "result_missing"
                    : "result_invalid"
                  : null,
              );

        await emitDomainEvent({
          ...event,
          kind,
          cause: {
            ...cause,
            ...(unsupportedAcpMessage
              ? { ...unsupportedAcpMessage, code: "ACP_PROTOCOL" as const }
              : {}),
            ...(integrityLimit ? { integrityLimit } : {}),
          },
        });
      }
    }

    let wokenPromptCommandIds: string[] = [];

    if (!opts.applicationCommandId) {
      const woken = await tx
        .update(executionCommands)
        .set({
          applicationNextRetryAt: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.kind, "session.prompt"),
            inArray(executionCommands.state, ["succeeded", "failed", "fenced"]),
            eq(executionCommands.applicationState, "pending"),
            isNotNull(executionCommands.applicationNextRetryAt),
          ),
        )
        .returning({ id: executionCommands.id });

      wokenPromptCommandIds = woken.map((row) => row.id);
    }

    return {
      finalized: true,
      status: terminalStatus,
      endedAt,
      ...(wokenPromptCommandIds.length > 0 ? { wokenPromptCommandIds } : {}),
    };
  };

  const afterCommit = async (
    result: AgentFinalizationApplication,
  ): Promise<void> => {
    if (!result.finalized) return;
    if (result.wokenPromptCommandIds) {
      for (const commandId of result.wokenPromptCommandIds) {
        commandSignals.wake(commandId);
      }
    }
    const [committed] = await _db
      .select({
        status: runs.status,
        endedAt: runs.endedAt,
        assignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(eq(runs.id, runId));

    if (
      committed?.status !== result.status ||
      committed.endedAt?.getTime() !== result.endedAt.getTime() ||
      committed.assignmentId !== original.run.executionAssignmentId
    )
      throw new MaisterError(
        "PRECONDITION",
        "agent cleanup requires its committed terminal generation",
        {
          details: { reason: "agent_finalization_commit_unconfirmed", runId },
        },
      );

    if (original.run.agentKind === "operational") {
      // Qualification publication and terminalization are committed before a
      // delivery intent reads their current pointers or resolves repository state.
      if (original.run.taskId) {
        const { enqueueQualifiedAutomaticTaskLaunch } =
          await import("@/lib/tasks/launch-automatic-enqueue");

        try {
          const intent = await enqueueQualifiedAutomaticTaskLaunch(
            _db,
            original.run.taskId,
          );

          if (intent?.basis === "automatic")
            await promoteNextPending({ db: _db, pool: "flow" });
        } catch (error) {
          log.error(
            {
              runId,
              taskId: original.run.taskId,
              errorType: error instanceof Error ? error.name : "unknown",
            },
            "qualified-delivery-enqueue-deferred",
          );
        }
      }
      log.info(
        {
          runId,
          status: result.status,
          executionReason: terminalCauseReason(opts.causeReason ?? opts.reason),
        },
        "operational-terminal-cleanup-armed",
      );
      const { disposeOperationalRun } =
        await import("@/lib/gc/operational-disposition");

      if (!opts.undispatchedCancellation)
        await disposeOperationalRun(runId, {
          db: _db,
          hosts: opts.executionHosts,
        }).catch((error: unknown) =>
          log.error(
            {
              runId,
              errorType: error instanceof Error ? error.name : "unknown",
            },
            "operational-cleanup-dispatch-deferred",
          ),
        );
      await promoteNextPending({ db: _db, pool: "agent" }).catch(
        (error: unknown) =>
          log.error(
            {
              runId,
              errorType: error instanceof Error ? error.name : "unknown",
            },
            "operational-slot-promotion-failed",
          ),
      );

      return;
    }

    const cleanupAcceptedResources = async (): Promise<void> => {
      let materializationReleaseFailedFor: string | null = null;

      if (materializationCleanup) {
        const cleanup = materializationCleanup as {
          cwd: string;
          workspace: "none" | "repo_read" | "worktree";
        };

        await restoreAgentMaterialization(cleanup.cwd, runId).catch(
          (err: unknown) => {
            materializationReleaseFailedFor = cleanup.cwd;
            log.error(
              {
                runId,
                workspace: cleanup.workspace,
                errorType: err instanceof Error ? err.name : "unknown",
              },
              "post-commit agent materialization release failed",
            );
          },
        );
      }

      log.info(
        {
          runId,
          outcome,
          status: result.status,
          hasReason: Boolean(opts.reason),
        },
        "agent run finalized",
      );

      if (ephemeralCleanup) {
        const cleanup = ephemeralCleanup as {
          repoPath: string;
          worktreePath: string;
        };

        if (materializationReleaseFailedFor === cleanup.worktreePath) {
          log.warn(
            { runId, workspace: "repo_read" },
            "ephemeral checkout retained because materialization release must be retried",
          );
        } else {
          await removeWorktree({
            projectRepoPath: cleanup.repoPath,
            worktreePath: cleanup.worktreePath,
            force: true,
          }).catch((err: unknown) => {
            log.warn(
              {
                runId,
                errorType: err instanceof Error ? err.name : "unknown",
              },
              "ephemeral checkout removal failed — next spawn recreates it",
            );
          });
        }
      }

      const plainAgentCleanup = materializationCleanup as {
        cwd: string;
        workspace: "none" | "repo_read" | "worktree";
      } | null;

      if (
        plainAgentCleanup?.workspace === "none" &&
        materializationReleaseFailedFor !== plainAgentCleanup.cwd
      ) {
        await removeOwnedPlainAgentDirectory({
          root: worktreesRoot(),
          directoryPath: plainAgentCleanup.cwd,
        }).catch((err: unknown) => {
          log.warn(
            {
              runId,
              errorType: err instanceof Error ? err.name : "unknown",
            },
            "plain agent directory removal failed and will retry during GC",
          );
        });
      }
    };

    if (original.run.taskLaunchIntentId) {
      try {
        await withAcceptedAgentCleanup(_db, runId, cleanupAcceptedResources);
      } catch (error) {
        log.warn(
          {
            runId,
            status: result.status,
            reason: "launch_cleanup_deferred",
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "accepted agent cleanup deferred to its durable terminal-run GC candidate",
        );
      }
    } else await cleanupAcceptedResources();

    // ADR-157 (T32): release this run's read-only sibling mounts from the SAME
    // post-commit choke that releases the ephemeral `-ro` checkout. Reads the
    // launch snapshot off `runs.context_mounts` and is status-gated inside, so a
    // clean-exit `Review` (shared writable tree) keeps its mounts for the rework.
    await releaseRunContextMounts({ runId, db: _db }).catch((err: unknown) => {
      log.warn(
        { runId, errorType: err instanceof Error ? err.name : "unknown" },
        "context mount release failed — left to the GC backstop",
      );
    });

    if (
      result.status === "Review" &&
      original.run.deliveryPolicySnapshot?.strategy === "publish_branch"
    ) {
      const { deliverRunIfAutoReady } =
        await import("@/lib/runs/auto-delivery");

      await deliverRunIfAutoReady(runId, _db);
    }

    await promoteNextPending({ db: _db, pool: "agent" }).catch(
      (err: unknown) => {
        log.error(
          { runId, errorType: err instanceof Error ? err.name : "unknown" },
          "agent slot promote failed",
        );
      },
    );
  };

  return { apply, afterCommit };
}

/** Terminal entrypoint for callers that own the complete transaction. */
export async function finalizeAgentRun(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: AgentFinalizeOptions = {},
): Promise<{
  finalized: boolean;
  status?: AgentFinalStatus;
  supervisorStopped?: boolean;
}> {
  const db = opts.db ?? getDb();
  const [run] = await db
    .select({
      id: runs.id,
      agentKind: runs.agentKind,
      projectId: runs.projectId,
      executionAssignmentId: runs.executionAssignmentId,
      status: runs.status,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  let supervisorStopped: boolean | undefined;
  let undispatchedCancellation: boolean | undefined =
    opts.undispatchedCancellation;
  let expectedAssignmentId = opts.expectedAssignmentId;
  let executionHosts = opts.executionHosts;
  const assignmentActive = run?.executionAssignmentId
    ? (
        await db
          .select({ state: executionAssignments.state })
          .from(executionAssignments)
          .where(
            and(
              eq(executionAssignments.id, run.executionAssignmentId),
              eq(executionAssignments.runId, runId),
            ),
          )
          .limit(1)
      )[0]?.state === "active"
    : false;
  if (
    run?.agentKind === "operational" &&
    run.executionAssignmentId &&
    assignmentActive &&
    TERMINAL_CAS_SOURCE[outcome].includes(run.status)
  ) {
    if (
      expectedAssignmentId !== undefined &&
      run.executionAssignmentId !== expectedAssignmentId
    )
      throw staleSessionBinding(
        runId,
        expectedAssignmentId ?? run.executionAssignmentId,
      );
    expectedAssignmentId = run.executionAssignmentId;

    const projectCancellation = outcome === "Abandoned" && !!run.projectId;
    if (
      projectCancellation &&
      (opts.projectOperatorUserId || opts.reason === "operator") &&
      !undispatchedCancellation
    )
      undispatchedCancellation = await db.transaction((tx) =>
        lockUndispatchedAgentAssignment(tx, run),
      );
    if (undispatchedCancellation) {
      supervisorStopped = false;
    } else {
      if (
        outcome !== "Abandoned" &&
        run.projectId &&
        (await hasAgentContinuationSettlement(db, runId))
      )
        return { finalized: false };
      const { createExecutionHosts } =
        await import("@/lib/execution-host/client");
      try {
        executionHosts ??= createExecutionHosts({ db });
        const stopped = await stopCurrentAgentExecution(
          db,
          run,
          executionHosts,
        );
        if (projectCancellation) {
          supervisorStopped = stopped;
          await waitForAgentCancellationExecutionQuiescent(
            db,
            run,
            performance.now() + 5_000,
            executionHosts,
          );
        }
      } catch (error) {
        log.error(
          { runId, errorType: error instanceof Error ? error.name : "unknown" },
          "operational-terminal-teardown-unconfirmed",
        );
        throw error;
      }
    }
  }
  const prepared = await prepareAgentRunFinalization(runId, outcome, {
    ...opts,
    db,
    executionHosts,
    expectedAssignmentId,
    ...(undispatchedCancellation ? { undispatchedCancellation: true } : {}),
  });
  const result = await db.transaction(prepared.apply);

  await prepared.afterCommit(result);
  if (result.finalized && undispatchedCancellation)
    log.info(
      { runId, assignmentId: expectedAssignmentId },
      "agent-stop-undispatched",
    );

  return result.finalized
    ? {
        finalized: true,
        status: result.status,
        ...(supervisorStopped === undefined ? {} : { supervisorStopped }),
      }
    : { finalized: false };
}
