import "server-only";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import type { Db } from "@/lib/execution-host/db";
import type {
  AgentFinalizeOptions,
  AgentTerminalOutcome,
  EphemeralCleanup,
  FinalizationContext,
  MaterializationCleanup,
  QuarantineInput,
} from "./types";

import { stat } from "node:fs/promises";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { canonicalCommandJson } from "../../../../runtime/command-json";
import { requireLocalProjectPath } from "@/lib/project-source";
import { readWorkspaceIntegrityLimit } from "@/lib/agents/operational-diagnostics";
import {
  checkRepoReadDirt,
  loadAgentWorkspaceContext,
} from "../dirty-watchdog";
import {
  agentReadOnlyWorkdirPath,
  agentWorkdirPath,
  sharedAgentWorktreePath,
} from "../workspace-paths";
import {
  assertAddressedStopExecutionQuiescent,
  assertAgentCancellationExecutionQuiescent,
  assertAgentExecutionQuiescent,
} from "../execution-quiescence";
import {
  executionAssignments,
  executionCommands,
  projects,
  runs,
  workspaces,
} from "@/lib/db/schema";
import {
  decideAgentResult,
  decideAgentResultFromOutput,
} from "@/lib/run-results/agent-result";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { operationalTerminalDecision } from "@/lib/agents/operational-completion";
import {
  inspectOperationalRun,
  operationalWorkspace,
} from "@/lib/agents/operational-context";
import { prepareQualificationPublication } from "@/lib/tasks/qualification";

import {
  finalStatusForCleanAgentExit,
  shouldReleaseAgentMaterialization,
} from "./types";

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

export function finalizationProvenance(
  context: FinalizationContext | null,
): string {
  return canonicalCommandJson(
    context === null
      ? null
      : {
          ...context,
          run: {
            ...context.run,
            status: null,
            launchedAt: context.run.launchedAt?.toISOString() ?? null,
          },
        },
  );
}

export async function loadFinalizationContext(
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
      agentConversationId: runs.agentConversationId,
      agentActivitySnapshot: runs.agentActivitySnapshot,
      launchedAt: runs.launchedAt,
      projectId: runs.projectId,
      companyId: runs.companyId,
      companyExecutionSnapshot: runs.companyExecutionSnapshot,
      taskId: runs.taskId,
      parentRunId: runs.parentRunId,
      contextMounts: runs.contextMounts,
      agentKind: runs.agentKind,
      executionRole: runs.executionRole,
      operationalIntegrityBaseline: runs.operationalIntegrityBaseline,
      operationalTerminal: runs.operationalTerminal,
      taskQualificationSnapshot: runs.taskQualificationSnapshot,
      taskLaunchIntentId: runs.taskLaunchIntentId,
      deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
    })
    .from(runs)
    .where(sharedRunById(runId));

  if (!run) return null;
  const workspaceRows = await db
    .select({
      id: workspaces.id,
      worktreePath: workspaces.worktreePath,
      ownershipKind: workspaces.ownershipKind,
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

export async function prepareFinalizationEvidence(args: {
  db: Db;
  runId: string;
  outcome: AgentTerminalOutcome;
  opts: AgentFinalizeOptions;
  original: FinalizationContext;
  failureEvidence?: { failurePhase: "before_dispatch" };
}) {
  const { db, runId, outcome, opts, original, failureEvidence } = args;
  const preparedRun = original.run;
  const workspaceRows = original.workspaceRows;
  let ephemeralCleanup: EphemeralCleanup | null = null;
  let materializationCleanup: MaterializationCleanup | null = null;
  let quarantine: QuarantineInput | null = null;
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
            blockCount: opts.finalOutputBlockCount,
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
      if (outcome === "Abandoned" && opts.reason === "operator")
        await assertAddressedStopExecutionQuiescent(db, preparedRun, opts.executionHosts);
      else if (outcome === "Abandoned" || opts.budgetTerminationId)
        await assertAgentCancellationExecutionQuiescent(
          db,
          preparedRun,
          opts.executionHosts,
        );
      else
        await assertAgentExecutionQuiescent(
          db,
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
      const [current] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(sharedRunById(runId));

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

      return { kind: "superseded" as const };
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
        : await inspectOperationalRun(db, preparedRun, "final_verification", {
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
    db,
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

  const wsCtx = original.workspaceContext;
  const project =
    original.project?.repoPath &&
    !workspaceRows.some((row) => row.ownershipKind === "host_owned")
      ? original.project
      : null;
  const ranAs = original.run.agentWorkspace ?? wsCtx?.workspace;

  if (project && ranAs === "repo_read") {
    const ephemeralPath = agentReadOnlyWorkdirPath(project.slug, runId);
    const usedEphemeral = await pathIsDirectory(ephemeralPath);
    const l3Target = usedEphemeral
      ? ephemeralPath
      : requireLocalProjectPath(project.repoPath, "agents/finalization");

    if (shouldReleaseAgentMaterialization(effectiveStatus, ranAs)) {
      materializationCleanup = { cwd: l3Target, workspace: ranAs };
    }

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
        repoPath: requireLocalProjectPath(
          project.repoPath,
          "agents/finalization",
        ),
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

  return {
    kind: "ready" as const,
    status,
    effectiveStatus,
    resultContract,
    resultDecision,
    operationalIntegrity,
    qualificationPublication,
    ephemeralCleanup,
    materializationCleanup,
    quarantine,
  };
}

export type PreparedFinalizationEvidence = Extract<
  Awaited<ReturnType<typeof prepareFinalizationEvidence>>,
  { kind: "ready" }
>;
