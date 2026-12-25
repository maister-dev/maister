import "server-only";

import type { SQL, SQLWrapper } from "drizzle-orm";
import type { ProjectDomainEventRow } from "@/lib/db/schema";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { sql } from "drizzle-orm";

import { MaisterError } from "@/lib/errors";
import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility-sql";

/** Automation has a project audience, and private-at-emission facts stay private to it. */
export function projectAutomationEventVisibleSql(
  runId: SQLWrapper,
  payload: SQLWrapper,
): SQL {
  return sql`((${payload}->>'_maisterProjectAutomationRestricted') IS DISTINCT FROM 'true'
    AND ${runIdVisibleToViewerSql(runId, null)})`;
}

type ProjectEvent = Pick<ProjectDomainEventRow, "id" | "projectId" | "runId">;

function projectAutomationSourceUnavailable(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The project event source is unavailable",
    { details: { reason: "project_automation_source_unavailable" } },
  );
}

/** Preserve source identity for queued deliveries across deletion of the event row. */
export function scratchAutomationTriggerRunId(
  triggerPayload: Record<string, unknown> | null | undefined,
): string | null {
  if (typeof triggerPayload?.scratchSourceRunId === "string")
    return triggerPayload.scratchSourceRunId;
  const payload = triggerPayload?.payload;

  if (
    payload !== null &&
    typeof payload === "object" &&
    "runKind" in payload &&
    payload.runKind === "scratch" &&
    "runId" in payload &&
    typeof payload.runId === "string"
  )
    return payload.runId;

  return null;
}

export async function projectAutomationEventIsAvailable(
  db: SqlTransaction,
  event: ProjectEvent,
): Promise<boolean> {
  if (event.runId === null) return true;
  const { rows } = await db.execute(sql`
    SELECT id FROM domain_events
    WHERE id = ${event.id} AND project_id = ${event.projectId} AND run_id = ${event.runId}
      AND EXISTS (SELECT 1 FROM runs r WHERE r.id = domain_events.run_id AND r.project_id = domain_events.project_id)
      AND ${projectAutomationEventVisibleSql(sql`domain_events.run_id`, sql`domain_events.payload`)}
  `);

  return rows.length !== 0;
}

/** Hold the source Scratch Run and every ancestor's visibility through automation admission. */
export async function lockProjectAutomationSource(
  tx: SqlTransaction,
  projectId: string,
  eventId: number,
  scratchRunId: string | null = null,
): Promise<void> {
  const { rows } = await tx.execute(sql`
    SELECT r.id FROM domain_events e
    JOIN runs r ON r.id = e.run_id AND r.run_kind = 'scratch'
    WHERE e.id = ${eventId} AND e.project_id = ${projectId}
    FOR KEY SHARE OF r
  `);
  const runId = rows[0]?.id;

  if (scratchRunId !== null && scratchRunId !== runId)
    throw projectAutomationSourceUnavailable();
  if (runId === undefined) return;
  if (typeof runId !== "string")
    throw new MaisterError(
      "CONFIG",
      "Project event source has an invalid Run identity",
    );

  const audience = await tx.execute(
    sql`SELECT lock_project_automation_scratch_audience(${runId}, ${projectId}) AS visible`,
  );

  if (audience.rows[0]?.visible !== true)
    throw projectAutomationSourceUnavailable();
  await assertProjectAutomationSourceAvailable(tx, projectId, eventId, runId);
}

/** Preserve legacy non-Scratch provenance whose original event may no longer exist. */
export async function assertProjectAutomationSourceAvailable(
  db: SqlTransaction,
  projectId: string,
  eventId: number,
  scratchRunId: string | null = null,
): Promise<void> {
  if (scratchRunId !== null) {
    if (
      !(await projectAutomationEventIsAvailable(db, {
        id: eventId,
        projectId,
        runId: scratchRunId,
      }))
    )
      throw projectAutomationSourceUnavailable();

    return;
  }
  const { rows } = await db.execute(sql`SELECT 1
    WHERE ${projectAutomationSourceUnavailableSql(projectId, eventId)}`);

  if (rows.length !== 0) throw projectAutomationSourceUnavailable();
}

export function projectAutomationSourceUnavailableSql(
  projectId: string,
  eventId: number,
): SQL {
  return sql`EXISTS (
    SELECT e.id FROM domain_events e
    JOIN runs r ON r.id = e.run_id
    WHERE e.id = ${eventId} AND e.project_id = ${projectId} AND r.run_kind = 'scratch'
      AND NOT ${projectAutomationEventVisibleSql(sql`e.run_id`, sql`e.payload`)}
  )`;
}
