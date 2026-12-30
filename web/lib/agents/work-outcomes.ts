import "server-only";

import type { ProjectAgentWorkDetail } from "./work-outcome-contract";
import type { WorkDetailRequest, WorkDetailScope } from "./work-outcome-pages";
import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";
import pino from "pino";

import { utcTimestamp } from "./activity-queries";
import { resolveProjectAgentWorkDetail } from "./work-history";
import { readWorkAttemptPage } from "./work-outcome-attempts";
import {
  readWorkAssignmentPage,
  readWorkClosurePage,
} from "./work-outcome-events";

import { requireProjectActionForUser } from "@/lib/authz";
import { resolveKnowledgePrincipal } from "@/lib/brain/knowledge-access";
import { MaisterError, isMaisterError } from "@/lib/errors";

export type { WorkDetailRequest } from "./work-outcome-pages";
export type { ProjectAgentWorkDetail } from "./work-outcome-contract";

const log = pino({
  name: "agent-work-detail",
  level: process.env.LOG_LEVEL ?? "info",
});

function unavailable(): MaisterError {
  return new MaisterError("PRECONDITION", "Resource unavailable", {
    details: { reason: "conversation_resource_not_found" },
  });
}

async function canLaunch(db: Db, input: WorkDetailRequest): Promise<boolean> {
  try {
    await requireProjectActionForUser(
      input.userId,
      input.projectId,
      "launchRun",
      db,
    );

    return true;
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") return false;
    throw error;
  }
}

export async function getProjectAgentWork(
  db: Db,
  input: WorkDetailRequest,
): Promise<ProjectAgentWorkDetail> {
  return db.transaction(async (tx) => {
    const detail = await resolveProjectAgentWorkDetail(tx, input);

    if (!detail || detail.task.taskId !== input.taskId || !detail.task.canInspect)
      throw unavailable();
    const { task, allowedRunIds } = detail;
    const { projectId, agentId, taskId, limit = 25 } = input;

    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new MaisterError("CONFIG", "Invalid page size", {
        details: { reason: "invalid_query" },
      });

    const {
      rows: [target],
    } = await tx.execute<{
      currentAgentId: string | null;
      enabled: boolean;
      highWater: string;
    }>(sql`
      SELECT current_link.agent_id AS "currentAgentId", ${utcTimestamp(sql`clock_timestamp()`)} AS "highWater",
        EXISTS (SELECT 1 FROM agent_project_links l JOIN agents agent ON agent.id = l.agent_id
          WHERE l.agent_id = ${agentId} AND l.project_id = t.project_id
            AND l.enabled AND agent.enabled) AS enabled
      FROM tasks t LEFT JOIN agent_project_links current_link
        ON current_link.project_id = t.project_id AND current_link.id = t.assigned_agent_link_id
      WHERE t.project_id = ${projectId} AND t.id = ${taskId}`);

    if (!target) throw unavailable();
    const identity = await resolveKnowledgePrincipal(
      tx,
      { kind: "user", userId: input.userId },
      "knowledge:read",
    );
    const scope: WorkDetailScope = {
      ...input,
      allowedRunIds,
      limit,
      identity,
      highWater: target.highWater,
    };
    const launchAllowed = target.enabled && (await canLaunch(tx, input));
    const assignments = await readWorkAssignmentPage(tx, scope);
    const attempts = await readWorkAttemptPage(tx, scope, launchAllowed);
    const closures = await readWorkClosurePage(tx, scope);

    log.debug(
      {
        assignmentPage: assignments.limitation ?? "complete",
        attemptPage: attempts.limitation ?? "complete",
        closurePage: closures.limitation ?? "complete",
        evidenceKinds: [
          ...new Set(
            attempts.items.flatMap((row) =>
              row.evidence.map(({ kind }) => kind),
            ),
          ),
        ],
      },
      "Read authorized task work evidence",
    );

    return {
      task,
      currentAgentId: target.currentAgentId,
      // The task creator and HITL assignees do not establish task-level ownership.
      humanAssigneeId: null,
      assignments,
      attempts,
      closures,
    };
  }, { isolationLevel: "repeatable read" });
}
