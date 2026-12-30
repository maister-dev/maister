import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type {
  OperationalCleanup,
  OperationalPreparationStage,
  OperationalRunIntegrityBaseline,
  OperationalSelectedHost,
  OperationalTerminal,
  OperationalOutcome,
} from "@/lib/run-results/operational-types";
import type { AgentContinuationEpisode, AgentWorkspace } from "@/lib/db/schema";
import type { RunResultContract } from "@/lib/run-results/types";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import {
  agentContinuationEpisodes,
  agents,
  executionAssignments,
  executionHostCompanyGrants,
  executionHostProjectGrants,
  executionHosts,
  runs,
  runResults,
  tasks,
  projects,
  workspaces,
} from "@/lib/db/schema";
import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import { continuationObservation } from "@/lib/agents/continuation-observation";
import {
  currentCleanupIntegrityLimit,
  parseWorkspaceIntegrityLimit,
} from "@/lib/agents/operational-diagnostics";
import { parseOperationalResult } from "@/lib/run-results/operational-schema";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";

const log = pino({
  name: "operational-projection",
  level: process.env.LOG_LEVEL ?? "info",
});

export type OperationalProjectionOptions = Readonly<{
  includeEvidence?: boolean;
}>;

const continuationColumns = {
  assignmentEpoch: agentContinuationEpisodes.assignmentEpoch,
  failure: agentContinuationEpisodes.failure,
  observation: continuationObservation,
};

function projectContinuationAttention(
  row: (Pick<AgentContinuationEpisode, "assignmentEpoch" | "failure"> & { observation: string }) | null,
): OperationalOutcome["continuationAttention"] {
  if (!row?.failure?.blockedReason) return undefined;
  return {
    assignmentEpoch: row.assignmentEpoch,
    reason: row.failure.reason,
    blockedReason: row.failure.blockedReason,
    observation: row.observation,
    integrityLimit: parseWorkspaceIntegrityLimit(row.failure.infrastructureFailure?.integrityLimit),
  };
}

/** Expose only recovery details for a primary delivery Run, preserving its task result contract. */
export async function loadPrimaryContinuationAttention(
  db: Db,
  runId: string,
  recipient: KnowledgeRecipient,
): Promise<OperationalOutcome["continuationAttention"]> {
  return db.transaction(async (tx) => {
    await authorizeRunsKnowledgeDisclosure(tx, recipient, [runId]);
    const [row] = await tx.select(continuationColumns)
      .from(agentContinuationEpisodes)
      .innerJoin(runs, eq(runs.id, agentContinuationEpisodes.runId))
      .where(and(
        eq(runs.id, runId),
        eq(runs.executionRole, "primary"),
        eq(runs.agentKind, "code_delivery"),
        eq(runs.status, "Running"),
        eq(agentContinuationEpisodes.state, "attention"),
      ));

    return projectContinuationAttention(row);
  });
}

/** Diagnostic plane: a failed operation never becomes an ordinary usable result. */
export async function loadOperationalOutcome(
  db: Db,
  runId: string,
  recipient?: KnowledgeRecipient,
  options?: OperationalProjectionOptions,
): Promise<OperationalOutcome | null> {
  return (
    (await loadOperationalOutcomes(db, [runId], recipient, options)).get(
      runId,
    ) ?? null
  );
}

/** One guarded read transaction for outward diagnostic pages; legacy NULL capture retains its existing caller gate. */
export async function loadOperationalOutcomes(
  db: Db,
  runIds: readonly string[],
  recipient?: KnowledgeRecipient,
  options?: OperationalProjectionOptions,
): Promise<Map<string, OperationalOutcome>> {
  if (!runIds.length) return new Map();

  return db.transaction(async (tx) => {
    await authorizeRunsKnowledgeDisclosure(tx, recipient, runIds);

    return inspectOperationalOutcomes(tx, runIds, options);
  });
}

export function derivePreparationStage(row: {
  status: string;
  workspaceOwnershipKind: string | null;
  executionWorkspaceId: string | null;
  materializationGeneration: number | null;
  baseline: OperationalRunIntegrityBaseline | null;
}): OperationalPreparationStage | null {
  if (row.status !== "Pending" || row.workspaceOwnershipKind !== "host_owned")
    return null;
  if (!row.executionWorkspaceId) return "prepare";
  const v3Gen = isOperationalHostBaselineV3(row.baseline)
    ? row.baseline.generation
    : null;
  if (v3Gen === null) return "capture";
  if (row.materializationGeneration === null) return "materialize";
  if (v3Gen < 1) return "advance";
  return "ready";
}

/** Server-only index maintenance or an already source-authorized transaction; never an outward admission substitute. */
export async function inspectOperationalOutcomes(
  db: Db,
  runIds: readonly string[],
  options?: OperationalProjectionOptions,
): Promise<Map<string, OperationalOutcome>> {
  if (!runIds.length) return new Map();
  const includeEvidence = options?.includeEvidence ?? true;
  const rows = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      status: runs.status,
      agentWorkspace: runs.agentWorkspace,
      baseline: runs.operationalIntegrityBaseline,
      terminal: runs.operationalTerminal,
      cleanup: runs.operationalCleanup,
      contract: runs.resultContract,
      value: runResults.value,
      agentQuarantinedAt: agents.quarantinedAt,
      workspaceOwnershipKind: workspaces.ownershipKind,
      executionWorkspaceId: workspaces.executionWorkspaceId,
      materializationGeneration: workspaces.workspaceMaterializationGeneration,
      hostId: executionHosts.id,
      hostDisplayName: executionHosts.displayName,
      hostKind: executionHosts.kind,
      hostAuthorizedForScope: sql<boolean>`(
        ${executionHosts.id} IS NOT NULL
        AND ${executionHosts.retiredAt} IS NULL
        AND (
          ${executionHosts.kind} = 'local_direct'
          OR (${runs.projectId} IS NOT NULL AND EXISTS (
            SELECT 1 FROM ${executionHostProjectGrants} g
            JOIN execution_host_enrollments e
              ON e.host_id = g.host_id AND e.credential_revoked_at IS NULL
            LEFT JOIN users u ON u.id = e.owner_user_id
            WHERE g.host_id = ${executionHosts.id}
              AND g.project_id = ${runs.projectId}
              AND g.revoked_at IS NULL
              AND (
                e.owner_user_id IS NULL
                OR (
                  u.account_status = 'active'
                  AND g.offer_revision IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM execution_host_project_offers po
                    WHERE po.host_id = g.host_id
                      AND po.project_id = g.project_id
                      AND po.revision = g.offer_revision
                      AND po.withdrawn_at IS NULL
                  )
                )
              )
          ))
          OR (${runs.companyId} IS NOT NULL AND EXISTS (
            SELECT 1 FROM ${executionHostCompanyGrants} cg
            JOIN execution_host_enrollments e
              ON e.host_id = cg.host_id AND e.credential_revoked_at IS NULL
            LEFT JOIN users u ON u.id = e.owner_user_id
            WHERE cg.host_id = ${executionHosts.id}
              AND cg.company_id = ${runs.companyId}
              AND cg.revoked_at IS NULL
              AND (
                e.owner_user_id IS NULL
                OR (
                  u.account_status = 'active'
                  AND cg.offer_revision IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM execution_host_company_offers co
                    WHERE co.host_id = cg.host_id
                      AND co.company_id = cg.company_id
                      AND co.revision = cg.offer_revision
                      AND co.withdrawn_at IS NULL
                  )
                )
              )
          ))
        )
      )`,
      continuation: continuationColumns,
    })
    .from(runs)
    .leftJoin(
      runResults,
      and(
        eq(runResults.runId, runs.id),
        sql`${runResults.revision}::text = ${runs.operationalTerminal}->>'resultRevision'`,
      ),
    )
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .leftJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .leftJoin(
      executionHosts,
      eq(executionHosts.id, executionAssignments.executionHostId),
    )
    .leftJoin(
      agentContinuationEpisodes,
      and(
        eq(agentContinuationEpisodes.runId, runs.id),
        eq(agentContinuationEpisodes.state, "attention"),
        eq(runs.status, "Running"),
      ),
    )
    .where(
      and(inArray(runs.id, [...runIds]), eq(runs.agentKind, "operational")),
    );
  const projected = rows.map((row) => ({
    row,
    outcome: projectOperationalOutcome(
      {
        terminal: row.terminal,
        cleanup: row.cleanup,
        contract: row.contract,
        workspaceProfile: row.agentWorkspace,
        preparationStage: derivePreparationStage(row),
        selectedHost:
          row.hostAuthorizedForScope &&
          row.hostId &&
          row.hostDisplayName &&
          row.hostKind
            ? {
                id: row.hostId,
                displayName: row.hostDisplayName,
                kind: row.hostKind,
              }
            : null,
        quarantined: Boolean(row.agentQuarantinedAt),
        includeEvidence,
      },
      row.value,
    ),
  }));
  log.debug(
    {
      runCount: projected.length,
      includeEvidence,
      surface: "operational_outcome",
    },
    "serialized operational outcome projection",
  );
  const taskIds = [
    ...new Set(
      projected.flatMap(
        ({ outcome }) =>
          outcome.reportedResult?.references
            .filter((reference) => reference.kind === "task")
            .map((reference) => reference.id) ?? [],
      ),
    ),
  ];
  const projectIds = [
    ...new Set(rows.flatMap((row) => (row.projectId ? [row.projectId] : []))),
  ];
  const taskRows =
    taskIds.length && projectIds.length
      ? await db
          .select({
            id: tasks.id,
            projectId: tasks.projectId,
            number: tasks.number,
            slug: projects.slug,
          })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(
            and(
              inArray(tasks.id, taskIds),
              inArray(tasks.projectId, projectIds),
            ),
          )
      : [];
  const links = new Map(
    taskRows.map((task) => [
      `${task.projectId}:${task.id}`,
      `/projects/${encodeURIComponent(task.slug)}/tasks/${task.number}`,
    ]),
  );

  return new Map(
    projected.map(({ row, outcome }) => [
      row.id,
      {
        ...outcome,
        ...(row.continuation?.failure?.blockedReason && {
          continuationAttention: projectContinuationAttention(row.continuation),
        }),
        referenceLinks:
          outcome.reportedResult?.references.flatMap((reference) => {
            const href =
              reference.kind === "task"
                ? links.get(`${row.projectId}:${reference.id}`)
                : reference.url;

            return href
              ? [{ kind: reference.kind, id: reference.id, href }]
              : [];
          }) ?? [],
      },
    ]),
  );
}

function projectOperationalOutcome(
  run: {
    terminal: OperationalTerminal | null;
    cleanup: OperationalCleanup | null;
    contract: RunResultContract | null;
    workspaceProfile?: AgentWorkspace | null;
    preparationStage?: OperationalPreparationStage | null;
    selectedHost?: OperationalSelectedHost | null;
    quarantined?: boolean;
    includeEvidence?: boolean;
  },
  value: unknown,
): OperationalOutcome {
  const receipt = run.terminal;
  const cleanupIntegrityLimit = currentCleanupIntegrityLimit(run.cleanup);
  const result =
    receipt?.validation === "valid"
      ? parseOperationalResult(
          value,
          run.contract?.kind === "agent_operational"
            ? run.contract.contractName
            : undefined,
        )
      : null;

  return {
    version: 1,
    state: receipt ? "terminal" : "pending",
    ...(run.workspaceProfile !== undefined
      ? { workspaceProfile: run.workspaceProfile }
      : {}),
    ...(run.preparationStage
      ? { preparationStage: run.preparationStage }
      : {}),
    ...(run.selectedHost ? { selectedHost: run.selectedHost } : {}),
    ...(run.quarantined !== undefined ? { quarantined: run.quarantined } : {}),
    reportedOutcome: result?.outcome ?? null,
    effectiveOutcome: receipt?.effectiveOutcome ?? null,
    successful: receipt?.successful ?? false,
    validation: receipt?.validation ?? "pending",
    ...(receipt?.validationDiagnostics
      ? { validationDiagnostics: receipt.validationDiagnostics }
      : {}),
    ...(receipt?.infrastructureFailure
      ? { infrastructureFailure: receipt.infrastructureFailure }
      : {}),
    integrity: receipt?.integrity ?? "pending",
    ...(receipt?.integrityLimit
      ? { integrityLimit: receipt.integrityLimit }
      : {}),
    ...(cleanupIntegrityLimit ? { cleanupIntegrityLimit } : {}),
    resultRevision: receipt?.resultRevision ?? null,
    reportedResult: result,
    reasonCodes: receipt?.reasonCodes ?? [],
    referenceLinks: [],
    cleanup: run.cleanup
      ? {
          state: run.cleanup.state,
          revision: run.cleanup.revision,
          attempts: run.cleanup.attempts,
          dueAt: run.cleanup.dueAt,
          errorCode: run.cleanup.errorCode,
          evidenceIds:
            run.includeEvidence === false ? [] : run.cleanup.evidenceIds,
        }
      : null,
  };
}
