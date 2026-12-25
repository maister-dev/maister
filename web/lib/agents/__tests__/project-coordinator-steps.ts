import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { expect } from "vitest";

import { dispatchDomainEvents } from "@/lib/domain-events/dispatch";
import {
  getHumanTaskAssessmentDraft,
  recordHumanTaskAssessment,
} from "@/lib/tasks/human-assessment";
import { QUALIFICATION_DIMENSIONS } from "@/lib/tasks/qualification-types";
import { poll } from "@/test-support/durable-workers-ledger";

// These steps drive the real dispatcher and admission services in a single
// retained project history. The caller owns the host, workers and database.
export function projectCoordinatorSteps(
  database: StartedPostgresTestDb,
  projectId: string,
  administratorId: string,
): Readonly<{
  qualifyCoordinatorTask(taskId: string, assessorId: string): Promise<void>;
  drainProjectTriggerEvents(): Promise<void>;
  qualifyQueuedCoordinators(): Promise<void>;
  driveCoordinatorAssignment(assignmentId: string): Promise<void>;
}> {
  const { db } = database;

  const qualifyCoordinatorTask = async (
    taskId: string,
    assessorId: string,
  ): Promise<void> => {
    const qualificationScope = {
      projectId,
      taskId,
      userId: assessorId,
    };
    const qualificationDraft = await getHumanTaskAssessmentDraft(
      db,
      qualificationScope,
      { repository: true },
    );

    expect(qualificationDraft.repository).not.toBeNull();
    await recordHumanTaskAssessment(db, qualificationScope, {
      requestKey: randomUUID(),
      contextToken: qualificationDraft.contextToken,
      expectedInputRevision: qualificationDraft.expectedInputRevision,
      expectedQualificationRevision:
        qualificationDraft.expectedQualificationRevision,
      repositoryToken: qualificationDraft.repository!.token,
      requestType: "feature",
      decision: "ready",
      checks: QUALIFICATION_DIMENSIONS.map((dimension) => ({
        dimension,
        state: dimension === "bug_evidence" ? "not_applicable" : "pass",
        rationale:
          dimension === "bug_evidence"
            ? "This is a diagnostic feature request."
            : "Reviewed the retained original specialist input, source reservation and evidence-linked result requirement.",
        evidenceIndexes: [0],
      })),
      evidence: [{ kind: "file", path: "README.md" }],
      nextActions: [],
    });
  };
  const drainProjectTriggerEvents = async (): Promise<void> => {
    const watermark = (
      await database.pool.query<{ id: string }>(
        "SELECT coalesce(max(id),0)::text AS id FROM domain_events",
      )
    ).rows[0].id;

    await poll(
      async () => {
        expect(await dispatchDomainEvents({ db })).toMatchObject({
          failures: 0,
        });
        const cursor = (
          await database.pool.query<{ complete: boolean }>(
            "SELECT cursor_event_id >= $1::bigint AS complete FROM domain_event_consumers WHERE consumer_id='agent_triggers'",
            [watermark],
          )
        ).rows[0];

        return cursor?.complete ? true : null;
      },
      30000,
      `agent_triggers cursor through event ${watermark}`,
      25,
    );
  };
  const qualifyQueuedCoordinators = async (): Promise<void> => {
    await drainProjectTriggerEvents();
    const queued = (
      await database.pool.query<{ task_id: string }>(
        `SELECT head.project_task_id AS task_id FROM specialist_assignments head
     JOIN specialist_input_revisions input ON input.assignment_id=head.id AND input.revision=head.input_revision
     WHERE head.project_id=$1 AND head.status='queued' AND head.project_task_id IS NOT NULL
       AND input.standing_definition->'schemaVersion'='2'::jsonb
       AND NOT EXISTS(SELECT 1 FROM task_launch_intents intent WHERE intent.task_id=head.project_task_id)`,
        [projectId],
      )
    ).rows;

    for (const work of queued)
      await qualifyCoordinatorTask(work.task_id, administratorId);
    await drainProjectTriggerEvents();
  };
  const driveCoordinatorAssignment = async (
    assignmentId: string,
  ): Promise<void> => {
    const intents = (
      await database.pool.query<{ id: string }>(
        `SELECT intent.id FROM task_launch_intents intent JOIN specialist_assignments head
     ON head.project_task_id=intent.task_id WHERE head.id=$1`,
        [assignmentId],
      )
    ).rows;

    expect(intents).toHaveLength(1);
    const { prepareTaskLaunchIntent, dispatchTaskLaunchIntent } =
      await import("@/lib/tasks/launch-dispatch");

    await prepareTaskLaunchIntent(db, intents[0].id);
    await dispatchTaskLaunchIntent(db, intents[0].id);
  };

  return {
    qualifyCoordinatorTask,
    drainProjectTriggerEvents,
    qualifyQueuedCoordinators,
    driveCoordinatorAssignment,
  };
}
