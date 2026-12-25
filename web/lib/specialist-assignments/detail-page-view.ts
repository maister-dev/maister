import "server-only";

import type { BrowserPageCursor } from "@/lib/browser-page-cursor";
import type { Owner } from "@/lib/company/types";
import type { Db } from "@/lib/execution-host/db";
import type { StandSuccessorChoice } from "@/lib/specialist-assignments/workspace-view";

import { sql } from "drizzle-orm";

import { operationalSafeReasonMessageKey } from "@/lib/agents/operational-reason-presenter";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  activeCompanyHostGrantExistsSql,
  activeProjectHostGrantExistsSql,
} from "@/lib/execution-host/grant-eligibility-sql";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";
import { getSpecialistAssignmentAdmission } from "@/lib/specialist-assignments/admission-read";
import { listSpecialistInputAttachmentSummaries } from "@/lib/specialist-assignments/attachments";
import { getSpecialistAssignmentContext } from "@/lib/specialist-assignments/context";
import { getSpecialistAssignmentDelivery } from "@/lib/specialist-assignments/delivery-read";
import { listSpecialistAssignmentWork } from "@/lib/specialist-assignments/pages";
import {
  getSpecialistAssignmentInput,
  getVisibleSpecialistAssignment,
} from "@/lib/specialist-assignments/store";
import {
  assignmentHasLiveWork,
  canChangeAssignment,
  listStandSuccessorChoices,
  listVisibleAssignmentRunIds,
  readAssignmentReview,
  readAssignmentRunSummaries,
  readAssignmentRunsIsolation,
  readAssignmentStandChoices,
  readRecoverableCompanyCoordinator,
  resolveAssignmentActorNames,
} from "@/lib/specialist-assignments/workspace-view";
import { readStandIncidentEpisodes } from "@/lib/stand-operations/incidents";
import { readStandOperationEvidence } from "@/lib/stand-operations/operation-intake";

export type AssignmentExecutionSummaryRaw = {
  hostDisplayName: string | null;
  workspaceProfile: "none" | "repo_read" | "worktree" | null;
  placementRefusalCodes: string[];
  companyGrantStatus: "active" | "missing" | "revoked" | null;
};

export async function readAssignmentExecutionSummary(
  db: Db,
  input: { runId: string; owner: Owner },
): Promise<AssignmentExecutionSummaryRaw | null> {
  const ownerCompanyId =
    input.owner.kind === "company" ? input.owner.companyId : null;
  const ownerProjectId =
    input.owner.kind === "project" ? input.owner.projectId : null;

  const companyGrantActive = activeCompanyHostGrantExistsSql({
    hostId: sql`h.id`,
    companyId: ownerCompanyId,
    ownerUserId: sql`e.owner_user_id`,
    ownerAccountStatus: sql`u.account_status`,
  });
  const projectGrantActive = activeProjectHostGrantExistsSql({
    hostId: sql`h.id`,
    projectId: ownerProjectId,
    ownerUserId: sql`e.owner_user_id`,
    ownerAccountStatus: sql`u.account_status`,
  });

  const [execRow] = (
    await db.execute<{
      host_display_name: string | null;
      agent_workspace: string | null;
      reason_codes: unknown;
      company_grant_status: "active" | "missing" | "revoked" | null;
    }>(sql`
      WITH exec_row AS (
        SELECT
          h.id AS host_id,
          h.kind AS host_kind,
          h.retired_at AS host_retired_at,
          h.display_name AS raw_host_display_name,
          (${ownerCompanyId}::text IS NOT NULL
            AND h.id IS NOT NULL
            AND h.retired_at IS NULL
            AND e.credential_revoked_at IS NULL
            AND ${companyGrantActive}) AS company_grant_active,
          (${ownerProjectId}::text IS NOT NULL
            AND h.id IS NOT NULL
            AND h.retired_at IS NULL
            AND e.credential_revoked_at IS NULL
            AND ${projectGrantActive}) AS project_grant_active,
          (${ownerCompanyId}::text IS NOT NULL
            AND h.id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM execution_host_company_grants cg
              WHERE cg.host_id = h.id AND cg.company_id = ${ownerCompanyId}
            )) AS has_any_company_grant,
          r.agent_workspace,
          r.operational_terminal->'reasonCodes' AS reason_codes
        FROM runs r
        LEFT JOIN execution_assignments ea ON ea.id = r.execution_assignment_id
        LEFT JOIN execution_hosts h ON h.id = ea.execution_host_id
        LEFT JOIN execution_host_enrollments e ON e.host_id = h.id
        LEFT JOIN users u ON u.id = e.owner_user_id
        WHERE r.id = ${input.runId}
      )
      SELECT
        CASE
          WHEN host_id IS NULL OR host_retired_at IS NOT NULL THEN NULL
          WHEN host_kind = 'local_direct' THEN raw_host_display_name
          WHEN company_grant_active OR project_grant_active THEN raw_host_display_name
          ELSE NULL
        END AS host_display_name,
        agent_workspace,
        reason_codes,
        CASE
          WHEN ${ownerCompanyId}::text IS NULL OR host_id IS NULL OR host_kind = 'local_direct' THEN NULL
          WHEN company_grant_active THEN 'active'
          WHEN has_any_company_grant THEN 'revoked'
          ELSE 'missing'
        END AS company_grant_status
      FROM exec_row
    `)
  ).rows;

  if (!execRow) return null;

  const ws =
    execRow.agent_workspace === "none" ||
    execRow.agent_workspace === "repo_read" ||
    execRow.agent_workspace === "worktree"
      ? execRow.agent_workspace
      : null;
  const reasonCodes = Array.isArray(execRow.reason_codes)
    ? execRow.reason_codes.filter(
        (code): code is string => typeof code === "string",
      )
    : [];
  const hasSafeRefusal = reasonCodes.some(
    (code) => operationalSafeReasonMessageKey(code) !== null,
  );

  if (
    !execRow.host_display_name &&
    !ws &&
    !hasSafeRefusal &&
    !execRow.company_grant_status
  ) {
    return null;
  }

  return {
    hostDisplayName: execRow.host_display_name,
    workspaceProfile: ws,
    placementRefusalCodes: reasonCodes,
    companyGrantStatus: execRow.company_grant_status,
  };
}

export async function loadSpecialistAssignmentDetailView(
  userId: string,
  assignmentId: string,
  workCursor: BrowserPageCursor,
  db: Db = getDb(),
) {
  const assignment = await getVisibleSpecialistAssignment(
    db,
    userId,
    assignmentId,
  );
  const recovery =
    assignment.status === "cancelled" || assignment.status === "failed";
  const [
    context,
    input,
    runs,
    stand,
    review,
    live,
    canChange,
    admission,
    inputAttachments,
  ] = await Promise.all([
    getSpecialistAssignmentContext(db, userId, assignmentId),
    getSpecialistAssignmentInput(
      db,
      userId,
      assignmentId,
      assignment.inputRevision,
    ),
    listVisibleAssignmentRunIds(userId, assignment.runIds).then((ids) =>
      readAssignmentRunSummaries(db, ids),
    ),
    readAssignmentStandChoices(db, userId, assignment),
    readAssignmentReview(db, userId, assignmentId),
    assignmentHasLiveWork(db, assignmentId),
    recovery || assignment.status === "completed"
      ? false
      : canChangeAssignment(db, userId, assignment, "assignments:cancel"),
    assignment.owner.kind === "project"
      ? getSpecialistAssignmentAdmission(db, userId, assignmentId)
      : null,
    listSpecialistInputAttachmentSummaries(
      db,
      assignment.id,
      assignment.inputRevision,
    ),
  ]);

  const latestRun = runs.at(0);
  const [
    coordinatorRecovery,
    operations,
    incidents,
    work,
    canDecide,
    canReplay,
    actorNames,
    successorChoices,
    executionSummaryRaw,
  ] = await Promise.all([
    readRecoverableCompanyCoordinator(db, userId, assignment),
    Promise.all(
      stand.operationIds.map((id) =>
        readStandOperationEvidence(db, userId, id).catch((error: unknown) => {
          if (
            isMaisterError(error) &&
            ["UNAUTHORIZED", "PRECONDITION"].includes(error.code)
          ) {
            return null;
          }
          throw error;
        }),
      ),
    ),
    stand.operationIds.length
      ? readStandIncidentEpisodes(db, userId, assignmentId)
      : [],
    readBrowserCursorPage(workCursor, () =>
      listSpecialistAssignmentWork(db, userId, assignmentId, {
        limit: 50,
        cursor: workCursor.value,
      }),
    ),
    canChangeAssignment(db, userId, assignment, "assignments:accept"),
    canChangeAssignment(db, userId, assignment, "assignments:recover"),
    resolveAssignmentActorNames(db, [
      input.snapshot.authoritySnapshot.actor,
      ...context.entries.map(({ actor }) => actor),
    ]),
    stand.canRecover && stand.canRestart
      ? listStandSuccessorChoices(db, userId, stand.operationIds)
      : ({} as Record<string, StandSuccessorChoice[]>),
    latestRun
      ? readAssignmentExecutionSummary(db, {
          runId: latestRun.id,
          owner: assignment.owner,
        })
      : null,
  ]);

  const runIsolationById = await readAssignmentRunsIsolation(
    db,
    userId,
    assignment,
    runs.map((run) => run.id),
    canReplay,
  );
  let delivery = null;

  for (const run of runs) {
    delivery = await getSpecialistAssignmentDelivery(db, userId, assignmentId, {
      runId: run.id,
    }).catch((error: unknown) => {
      if (
        isMaisterError(error) &&
        ["UNAUTHORIZED", "PRECONDITION"].includes(error.code)
      ) {
        return null;
      }
      throw error;
    });
    if (delivery) break;
  }

  return {
    assignment,
    recovery,
    coordinatorRecovery,
    context,
    input,
    inputAttachments,
    runs,
    runIsolationById,
    stand,
    review,
    live,
    canChange,
    admission,
    operations,
    incidents,
    work,
    canDecide,
    delivery,
    canReplay,
    actorNames,
    successorChoices,
    executionSummaryRaw,
  };
}
