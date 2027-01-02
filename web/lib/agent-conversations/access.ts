import "server-only";

import type { ContextManifest } from "./inputs";
import type { EvidenceAnchor } from "./source";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { conversationRefusal } from "./http-errors";

import {
  projectAgentRunPredicate,
  workRunRoleSql,
} from "@/lib/agents/work-history-sources";
import { workReportAcceptanceSql } from "@/lib/agents/work-outcome-sources";
import { isPasswordChangeEnforced, projectRolesForActions } from "@/lib/authz";
import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";
import {
  authorizeRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { resolveKnowledgeRunIdentity } from "@/lib/brain/knowledge-run-identity";
import { isMaisterError } from "@/lib/errors";

const log = pino({
  name: "private-agent-access",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ConversationActor = Pick<
  EvidenceAnchor,
  "userId" | "projectId" | "agentId"
>;

export function concealUnavailable(error: unknown): never {
  if (
    isRunKnowledgeUnavailable(error) ||
    (isMaisterError(error) &&
      [
        "UNAUTHORIZED",
        "ACCOUNT_INACTIVE",
        "PASSWORD_CHANGE_REQUIRED",
        "UNAUTHENTICATED",
      ].includes(error.code))
  ) {
    log.warn({ reason: "access_changed" }, "Concealed conversation material");
    throw conversationRefusal("conversation_resource_not_found");
  }
  throw error;
}

/** Private threads always require explicit membership, even for a platform admin. */
async function checkReader(
  db: Db,
  actor: ConversationActor,
  locks: SQL,
): Promise<void> {
  const {
    rows: [reader],
  } = await db.execute<{
    mustChangePassword: boolean;
    hasLocalPassword: boolean;
  }>(sql`SELECT u.must_change_password AS "mustChangePassword",
           u.password_hash IS NOT NULL AS "hasLocalPassword"
    FROM projects p JOIN project_members m ON m.project_id=p.id
    JOIN users u ON u.id=m.user_id
    WHERE u.id=${actor.userId} AND u.account_status='active'
      AND p.id=${actor.projectId} AND p.archived_at IS NULL
      AND m.role IN ${projectRolesForActions(["readBoard", "readRepoFiles"])}
    ${locks}`);
  if (!reader || isPasswordChangeEnforced(reader)) {
    log.warn(
      { reason: "reader_unavailable" },
      "[FIX:R02] Concealed private thread",
    );
    throw conversationRefusal("conversation_resource_not_found");
  }
}

export function requireConversationReader(
  db: Db,
  actor: ConversationActor,
): Promise<void> {
  return checkReader(db, actor, sql.empty());
}

/** Recheck after thread waits without inverting admission's project → thread locks. */
export function lockConversationReader(
  tx: ExecutionDbTransaction,
  actor: ConversationActor,
): Promise<void> {
  return checkReader(tx, actor, sql`FOR SHARE OF p,m,u NOWAIT`);
}

type Closure = {
  activityId: string;
  recordedAt: string;
  author: string | null;
  actorType: string;
  cause: string;
  resultRevision: number | null;
  resultSha256: string | null;
};

/** The historical link belongs to the launch witness, never the task's current assignment. */
export async function authorizeCompletedAttempt(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
  activityId: string | null,
) {
  await requireConversationReader(tx, anchor);
  const {
    rows: [closure],
  } = await tx.execute<Closure>(sql`
    SELECT a.id AS "activityId",to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt",
      a.actor_type AS "actorType",a.actor_id AS author,
      CASE a.payload->>'cause' WHEN 'non_code_acceptance' THEN 'non_code_acceptance'
         WHEN 'pr_merged' THEN 'pr_merged' ELSE 'completion' END AS cause,
      CASE WHEN ${workReportAcceptanceSql()} THEN (a.payload->>'resultRevision')::int END AS "resultRevision",
      CASE WHEN ${workReportAcceptanceSql()} THEN a.payload->>'resultSha256' END AS "resultSha256"
    FROM task_activity a JOIN tasks t ON t.id=a.task_id AND t.project_id=a.project_id
    JOIN runs r ON r.id=a.payload->>'runId' AND r.task_id=t.id AND r.project_id=t.project_id
    JOIN task_launch_intents i ON i.id=r.task_launch_intent_id AND i.project_id=r.project_id
       AND i.task_id=r.task_id AND i.original_run_id=r.id AND i.execution_witness=r.execution_witness
    WHERE ${projectAgentRunPredicate(anchor)} AND ${workRunRoleSql()}='primary'
      AND r.task_id=${anchor.taskId} AND r.id=${anchor.runId}
      AND r.execution_witness->>'attachmentId'=${anchor.agentLinkId} AND r.parent_run_id IS NULL
      AND a.event_kind='task_completed' AND (${activityId}::text IS NULL OR a.id=${activityId})
      AND (a.payload->>'cause' IS DISTINCT FROM 'non_code_acceptance' OR ${workReportAcceptanceSql()})
    ORDER BY a.created_at DESC, a.id DESC LIMIT 1 FOR SHARE OF a,r,i NOWAIT`);
  if (!closure) {
    log.warn(
      { reason: "anchor_unavailable" },
      "Refused historical conversation reference",
    );
    throw conversationRefusal("conversation_resource_not_found");
  }

  const restrictions = await authorizeRunKnowledgeDisclosure(
    tx,
    { kind: "user", userId: anchor.userId },
    anchor.runId,
  ).catch(concealUnavailable);
  return { closure, restrictions };
}

/** Use only inside the private Run transaction, before commit and again before provider disclosure. */
export async function requireExecutionSources(
  tx: ExecutionDbTransaction,
  actor: ConversationActor & { agentLinkId: string },
  turnRunId: string,
  manifest: ContextManifest,
): Promise<void> {
  const { identity } = await resolveKnowledgeRunIdentity(
    tx,
    turnRunId,
    null,
  ).catch(concealUnavailable);
  if (
    identity.kind !== "agent" ||
    identity.bindingId !== actor.agentLinkId ||
    identity.actor.id !== actor.agentId ||
    identity.projectId !== actor.projectId
  )
    throw conversationRefusal("conversation_resource_not_found");

  await authorizeSourceRestrictions(
    tx,
    { kind: "execution", runId: turnRunId, nodeAttemptId: null },
    manifest.restrictions,
  ).catch(concealUnavailable);
}
