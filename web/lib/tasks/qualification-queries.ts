import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskQualificationValue } from "@/lib/tasks/qualification-types";
import type { TaskQualificationReceipt } from "@/lib/tasks/qualification";
import type { ActivityPage } from "@/lib/agents/activity-queries";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";
import { eq, and, desc, inArray, isNotNull } from "drizzle-orm";

import { canonicalCommandJson } from "../../../runtime/command-json";
import { loadTaskQualificationMaterial } from "@/lib/tasks/launch-input";
import {
  loadTaskQualificationInput,
  taskQualificationReceipt,
} from "@/lib/tasks/qualification";
import {
  incomingWorkPredicate,
  manualBacklogAdmissionPredicate,
} from "@/lib/tasks/qualification-predicates";
import {
  hitlRequests,
  taskClarifications,
  taskQualifications,
} from "@/lib/db/schema";
import {
  encodeAgentActivityCursor,
  decodeAgentActivityCursor,
} from "@/lib/agents/activity-cursor";
import { MaisterError } from "@/lib/errors";

export type TaskQualificationSummary = {
  backlogAdmission?: "available" | "admitted";
  required: boolean;
  mode: "legacy" | "required" | "execution_child";
  inputRevision: number;
  qualificationRevision: number | null;
  qualificationId: string | null;
  decision: TaskQualificationValue["decision"] | null;
  publicationState: "candidate" | "accepted" | "rejected" | null;
  freshness: "current" | "stale" | "unassessed";
  blockedReason: string | null;
  nextActions: string[];
  candidate: TaskQualificationReceipt | null;
  sourceFailure?: {
    runId: string;
    stage: string | null;
    causeCode: string | null;
    /** Null reports a failed qualifier without making a model-start claim. */
    modelStarted: false | null;
  };
};

/** One bounded batch supplies task_get/list and all Incoming partitions; assessment bodies remain behind a separate grant. */
export async function getTaskQualificationSummaries(
  db: Db,
  taskIds: readonly string[],
): Promise<Map<string, TaskQualificationSummary>> {
  if (!taskIds.length) return new Map();
  const result = await db.execute<{
    id: string;
    project_id: string;
    mode: TaskQualificationSummary["mode"];
    input_revision: number;
    qualification_id: string | null;
    qualification_revision: number | null;
    decision: TaskQualificationSummary["decision"];
    state: TaskQualificationSummary["publicationState"];
    assessment_input_revision: number | null;
    next_actions: string[] | null;
    candidate: TaskQualificationReceipt | null;
    previously_accepted: boolean;
    backlog_admission: NonNullable<
      TaskQualificationSummary["backlogAdmission"]
    > | null;
    source_failure: TaskQualificationSummary["sourceFailure"] | null;
    source_input_digest: string | null;
    source_input_revision: number | null;
  }>(sql`
    SELECT tasks.id,tasks.project_id,tasks.qualification_mode mode,tasks.qualification_input_revision input_revision,
      CASE WHEN ${manualBacklogAdmissionPredicate()} THEN 'admitted'
           WHEN ${incomingWorkPredicate()} THEN 'available' END backlog_admission,
      q.id qualification_id,q.revision qualification_revision,q.value->>'decision' decision,
      q.publication_state state,q.input_revision assessment_input_revision,q.value->'nextActions' next_actions,
      EXISTS(SELECT 1 FROM task_qualifications prior WHERE prior.task_id=tasks.id AND prior.project_id=tasks.project_id AND prior.publication_state='accepted') previously_accepted,
      (SELECT jsonb_build_object('qualificationId',c.id,'inputRevision',c.input_revision,
        'qualificationRevision',c.revision,'publicationState',c.publication_state,
        'decision',c.value->>'decision','publicationReason',c.publication_reason)
       FROM task_qualifications c WHERE c.task_id=tasks.id AND c.input_revision=tasks.qualification_input_revision
         AND c.author_kind='agent_run' AND c.publication_state IN ('candidate','rejected')
       ORDER BY c.revision DESC LIMIT 1) candidate,
      CASE WHEN source.status IN ('Failed','Crashed')
        AND length(source.id) BETWEEN 1 AND 256 AND source.id ~ '^[A-Za-z0-9_-]+$'
        AND (
          source.qualification_snapshot->'inputRevision'=to_jsonb(tasks.qualification_input_revision)
          OR (
            jsonb_typeof(source.qualification_snapshot->'inputRevision')='number'
            AND (source.qualification_snapshot->>'inputRevision')::integer <= tasks.qualification_input_revision
            AND EXISTS (
              SELECT 1 FROM hitl_requests h
              WHERE h.run_id=source.id AND h.task_id=tasks.id
                AND h.kind='agent_question' AND h.responded_at IS NOT NULL
            )
          )
        )
        AND jsonb_typeof(source.qualification_snapshot->'inputDigest')='string'
        AND source.qualification_snapshot->>'inputDigest' ~ '^[a-f0-9]{64}$'
      THEN CASE WHEN jsonb_typeof(source.operational_terminal->'infrastructureFailure')='object'
        AND source.operational_terminal->'infrastructureFailure'->>'stage' IN
          ('workspace_acquisition','checkout','baseline','materialize','capability_materialization','materialization_witness')
        AND NOT EXISTS(SELECT 1 FROM execution_commands command WHERE command.run_id=source.id AND command.kind IN ('session.create','session.prompt'))
        AND NOT EXISTS(SELECT 1 FROM run_sessions session WHERE session.run_id=source.id AND (session.acp_session_id IS NOT NULL OR session.host_session_id IS NOT NULL))
        AND NOT EXISTS(SELECT 1 FROM run_session_incarnations incarnation WHERE incarnation.run_id=source.id)
      THEN jsonb_build_object(
        'runId',source.id,
        'stage',source.operational_terminal->'infrastructureFailure'->>'stage',
        'causeCode',(SELECT cause->>'code' FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(source.operational_terminal->'infrastructureFailure'->'causeChain')='array'
            THEN source.operational_terminal->'infrastructureFailure'->'causeChain' ELSE '[]'::jsonb END
          ) WITH ORDINALITY AS causes(cause,ordinal)
          WHERE cause->>'code' ~ '^[A-Za-z0-9_]{1,64}$' ORDER BY ordinal LIMIT 1),
        'modelStarted',false)
      ELSE jsonb_build_object('runId',source.id,'stage',null,'causeCode',null,'modelStarted',null) END
      ELSE NULL END source_failure,
      source.qualification_snapshot->>'inputDigest' source_input_digest,
      CASE WHEN jsonb_typeof(source.qualification_snapshot->'inputRevision')='number'
        THEN (source.qualification_snapshot->>'inputRevision')::integer ELSE NULL END source_input_revision
    FROM tasks LEFT JOIN task_qualifications q ON q.id=tasks.current_qualification_id AND q.task_id=tasks.id
    LEFT JOIN LATERAL (
      SELECT r.id,r.status,r.operational_terminal,r.task_qualification_snapshot qualification_snapshot FROM runs r
      WHERE r.task_id=tasks.id AND r.project_id=tasks.project_id AND r.agent_kind='operational'
        AND r.task_qualification_snapshot->>'role'='qualifier'
      ORDER BY coalesce(r.launched_at,r.started_at) DESC,r.id DESC LIMIT 1
    ) source ON true
    WHERE tasks.id IN ${[...taskIds]}`);

  const summaries = new Map<string, TaskQualificationSummary>();

  // Pre-batch answered agent_question lookups for all source_failure candidate rows (avoids N+1 queries)
  const failureRunIds = [
    ...new Set(
      result.rows
        .filter(
          (row) =>
            !(
              row.state === "accepted" &&
              row.assessment_input_revision === row.input_revision
            ) && row.source_failure !== null,
        )
        .map((row) => row.source_failure!.runId),
    ),
  ];
  const failureQuestionsByRunTask = new Map<
    string,
    Array<{
      hitlId: string;
      reTriggerMode: string | null;
      clarificationId: string | null;
    }>
  >();
  if (failureRunIds.length > 0) {
    const allOwnQuestions = await db
      .select({
        runId: hitlRequests.runId,
        taskId: hitlRequests.taskId,
        hitlId: hitlRequests.id,
        reTriggerMode: hitlRequests.reTriggerMode,
        clarificationId: taskClarifications.id,
      })
      .from(hitlRequests)
      .leftJoin(
        taskClarifications,
        eq(taskClarifications.sourceHitlRequestId, hitlRequests.id),
      )
      .where(
        and(
          inArray(hitlRequests.runId, failureRunIds),
          eq(hitlRequests.kind, "agent_question"),
          isNotNull(hitlRequests.respondedAt),
        ),
      );
    for (const q of allOwnQuestions) {
      if (!q.taskId) continue;
      const key = `${q.runId}:${q.taskId}`;
      const bucket = failureQuestionsByRunTask.get(key) ?? [];
      bucket.push({
        hitlId: q.hitlId,
        reTriggerMode: q.reTriggerMode,
        clarificationId: q.clarificationId,
      });
      failureQuestionsByRunTask.set(key, bucket);
    }
  }

  for (const row of result.rows) {
    const current =
      row.state === "accepted" &&
      row.assessment_input_revision === row.input_revision;
    const ready = current && row.decision === "ready";
    const required = row.mode === "required";
    let sourceFailure: TaskQualificationSummary["sourceFailure"];

    if (!current && row.source_failure) {
      const currentInput = await loadTaskQualificationInput(
        db,
        row.project_id,
        row.id,
      );

      if (
        currentInput.inputRevision === row.input_revision &&
        currentInput.inputDigest === row.source_input_digest
      ) {
        sourceFailure = row.source_failure;
      } else if (
        row.source_input_revision !== null &&
        row.source_input_digest !== null &&
        currentInput.inputRevision === row.input_revision &&
        row.source_input_revision <= currentInput.inputRevision
      ) {
        // Hole 13: a resumed qualifier that fails/crashes AFTER its own ask_human
        // clarification answered (bumping qualification_input_revision and adding
        // an answered task_clarifications row) must keep sourceFailure visible as
        // long as no unrelated task input edit occurred.
        const ownQuestions =
          failureQuestionsByRunTask.get(
            `${row.source_failure.runId}:${row.id}`,
          ) ?? [];
        const ownTriageBumps = ownQuestions.filter(
          (q) => q.reTriggerMode === "triage",
        ).length;
        const ownClarificationIds = new Set(
          ownQuestions
            .map((q) => q.clarificationId)
            .filter((id): id is string => typeof id === "string"),
        );
        if (
          ownQuestions.length > 0 &&
          currentInput.inputRevision ===
            row.source_input_revision + ownTriageBumps
        ) {
          const material = await loadTaskQualificationMaterial(
            db,
            row.project_id,
            row.id,
          );
          const { number: _number, ...semanticInput } = material.snapshot;
          const withoutOwnClarifications = {
            ...semanticInput,
            clarifications: semanticInput.clarifications.filter(
              (c) => !ownClarificationIds.has(c.id),
            ),
            inputRevision: row.source_input_revision,
          };
          const baseDigest = createHash("sha256")
            .update(canonicalCommandJson(withoutOwnClarifications))
            .digest("hex");
          if (baseDigest === row.source_input_digest) {
            sourceFailure = row.source_failure;
          }
        }
      }
    }

    summaries.set(row.id, {
      ...(row.backlog_admission
        ? { backlogAdmission: row.backlog_admission }
        : {}),
      required,
      mode: row.mode,
      inputRevision: row.input_revision,
      qualificationId: row.qualification_id,
      qualificationRevision: row.qualification_revision,
      decision: current ? row.decision : null,
      publicationState: row.state ?? row.candidate?.publicationState ?? null,
      freshness:
        current || row.mode === "execution_child"
          ? "current"
          : row.qualification_id || row.previously_accepted
            ? "stale"
            : "unassessed",
      blockedReason:
        !required || ready
          ? null
          : current
            ? row.decision
            : (row.candidate?.publicationReason ?? "qualification_required"),
      nextActions: current ? (row.next_actions ?? []) : [],
      candidate: row.candidate,
      ...(sourceFailure ? { sourceFailure } : {}),
    });
  }

  return summaries;
}

export type TaskQualificationHistoryItem = TaskQualificationReceipt & {
  assessedAt: string;
  authorKind: "user" | "project_token" | "agent_run";
  runId: string | null;
  evidenceTarget: string;
  evidenceSha: string | null;
  qualification: TaskQualificationValue;
};

export async function getTaskQualificationHistory(
  db: Db,
  input: { projectId: string; taskId: string; cursor?: string; limit?: number },
): Promise<ActivityPage<TaskQualificationHistoryItem>> {
  const limit = input.limit ?? 25;

  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new MaisterError(
      "CONFIG",
      "Qualification history limit must be 1–100",
    );
  const scope = JSON.stringify([
    "task-qualifications",
    input.projectId,
    input.taskId,
  ]);
  const cursor = input.cursor
    ? decodeAgentActivityCursor(scope, input.cursor)
    : null;
  const now = cursor
    ? null
    : await db.execute<{ at: string }>(
        sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') at`,
      );
  const asOf = cursor?.upper ?? now!.rows[0].at;
  const rows = await db
    .select({
      assessment: taskQualifications,
      at: sql<string>`to_char(${taskQualifications.createdAt} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(taskQualifications)
    .where(
      and(
        eq(taskQualifications.taskId, input.taskId),
        eq(taskQualifications.projectId, input.projectId),
        sql`${taskQualifications.createdAt}<=${asOf}::timestamptz`,
        ...(cursor
          ? [
              sql`(${taskQualifications.createdAt},${taskQualifications.id})<(${cursor.at}::timestamptz,${cursor.id})`,
            ]
          : []),
      ),
    )
    .orderBy(desc(taskQualifications.createdAt), desc(taskQualifications.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map(({ assessment: row, at }) => ({
    ...taskQualificationReceipt(row),
    assessedAt: at,
    authorKind: row.authorKind,
    runId: row.authorRunId,
    evidenceTarget: row.evidenceTarget,
    evidenceSha: row.evidenceSha,
    qualification: row.value,
  }));
  const last = rows[Math.min(rows.length, limit) - 1];

  return {
    items,
    asOf,
    nextCursor:
      rows.length > limit && last
        ? encodeAgentActivityCursor(scope, {
            upper: asOf,
            at: last.at,
            id: last.assessment.id,
          })
        : null,
  };
}

export type TaskQualificationExecutionContextSummary = Readonly<{
  hostDisplayName: string | null;
  observedTarget: string | null;
  observedSha: string | null;
  driftDetected: boolean;
}>;

/**
 * UI-only authorized execution context for the task qualification panel.
 * Only exposes a remote host's display name when that host currently has an
 * active grant for this project (or is the local direct host), preventing
 * cross-project / revoked host name leaks.
 */
export async function readTaskQualificationExecutionContext(
  db: Db,
  projectId: string,
  taskId: string,
  summary: TaskQualificationSummary,
): Promise<TaskQualificationExecutionContextSummary | null> {
  const row = (
    await db.execute<{
      host_display_name: string | null;
      evidence_target: string | null;
      evidence_sha: string | null;
    }>(sql`
      SELECT
        CASE
          WHEN h.id IS NULL OR h.retired_at IS NOT NULL THEN NULL
          WHEN h.kind = 'local_direct' THEN h.display_name
          WHEN e.credential_revoked_at IS NULL AND EXISTS (
            SELECT 1 FROM execution_host_project_grants g
            WHERE g.host_id = h.id
              AND g.project_id = ${projectId}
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
          ) THEN h.display_name
          ELSE NULL
        END AS host_display_name,
        q.evidence_target,
        q.evidence_sha
      FROM (SELECT 1) AS anchor
      LEFT JOIN LATERAL (
        SELECT r.execution_assignment_id
        FROM runs r
        WHERE r.task_id = ${taskId}
          AND r.project_id = ${projectId}
          AND r.agent_kind = 'operational'
          AND r.task_qualification_snapshot->>'role' = 'qualifier'
        ORDER BY coalesce(r.launched_at, r.started_at) DESC, r.id DESC
        LIMIT 1
      ) lr ON true
      LEFT JOIN execution_assignments ea ON ea.id = lr.execution_assignment_id
      LEFT JOIN execution_hosts h ON h.id = ea.execution_host_id
      LEFT JOIN execution_host_enrollments e ON e.host_id = h.id
      LEFT JOIN users u ON u.id = e.owner_user_id
      LEFT JOIN LATERAL (
        SELECT tq.evidence_target, tq.evidence_sha
        FROM task_qualifications tq
        WHERE tq.task_id = ${taskId} AND tq.project_id = ${projectId}
        ORDER BY tq.revision DESC
        LIMIT 1
      ) q ON true
    `)
  ).rows[0];

  if (!row) return null;
  const driftDetected = summary.freshness === "stale";
  if (
    !row.host_display_name &&
    !row.evidence_target &&
    !row.evidence_sha &&
    !driftDetected
  ) {
    return null;
  }

  return {
    hostDisplayName: row.host_display_name,
    observedTarget: row.evidence_target,
    observedSha: row.evidence_sha,
    driftDetected,
  };
}
