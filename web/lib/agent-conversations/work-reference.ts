import "server-only";

import type { ConversationProfileActor } from "./profile";
import type { EvidenceItem } from "./source";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

import { concealUnavailable } from "./access";
import { executionEvidence } from "./execution-evidence";
import { conversationRefusal } from "./http-errors";
import { packEvidence } from "./packet";
import { resultEvidence } from "./result-evidence";

import {
  authorizedWorkRunIds,
  projectAgentRunPredicate,
  workRunRoleSql,
} from "@/lib/agents/work-history-sources";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { isTerminalRunStatus } from "@/lib/runs/run-status-sets";

type Reference =
  | { kind: "task"; taskId: string }
  | { kind: "run" | "settled_run"; taskId: string; runId: string };
function hidden(): never {
  throw conversationRefusal("conversation_resource_not_found");
}

export async function readWorkReference(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  ref: Reference,
) {
  const { taskId } = ref;
  if (ref.kind === "task") {
    const {
      rows: [task],
    } = await tx.execute<{
      title: string;
      prompt: string;
      revision: string;
    }>(sql`SELECT t.title,t.prompt,t.revision::text AS revision FROM tasks t
    WHERE t.id=${taskId} AND t.project_id=${actor.projectId} FOR SHARE OF t NOWAIT`);
    if (!task) return hidden();
    return packEvidence(
      { taskId, runId: null },
      [
        {
          kind: "task",
          sourceId: taskId,
          revision: task.revision,
          recordedAt: null,
          label: "task",
          provenance: "task_revision",
          excerpt: [task.title, task.prompt].join("\n"),
          limitation: "task_context_only",
        },
      ],
      [],
    );
  }
  const anchor = { ...actor, taskId, runId: ref.runId };
  const {
    rows: [run],
  } = await tx.execute<{
    status: string;
    role: string;
    recordedAt: string | null;
    attachment: string | null;
  }>(sql`
   SELECT r.status,${workRunRoleSql()} AS role,
    COALESCE(r.execution_witness->>'attachmentId',r.agent_link_id) AS attachment,
    to_char(r.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
   FROM runs r WHERE r.id=${ref.runId} AND r.task_id=${taskId} AND ${projectAgentRunPredicate(actor)}
   FOR SHARE OF r NOWAIT`);
  if (
    !run?.role ||
    !isTerminalRunStatus(run.status) ||
    !run.recordedAt ||
    run.attachment !== actor.agentLinkId ||
    !(await authorizedWorkRunIds(tx, actor.userId, [ref.runId])).has(ref.runId)
  )
    return hidden();
  const restrictions = await authorizeRunKnowledgeDisclosure(
    tx,
    { kind: "user", userId: actor.userId },
    ref.runId,
  ).catch(concealUnavailable);
  const items: EvidenceItem[] = [
    {
      kind: "execution_witness",
      sourceId: ref.runId,
      revision: null,
      recordedAt: run.recordedAt,
      label: "run",
      provenance: "settled_run",
      excerpt: JSON.stringify({ role: run.role, status: run.status }),
    },
  ];
  if (run.role === "primary") {
    items.push(
      ...(await executionEvidence(tx, anchor)),
      ...(await resultEvidence(tx, anchor, {
        recordedAt: run.recordedAt,
        resultRevision: null,
        resultSha256: null,
      })),
    );
  }
  return packEvidence(anchor, items, restrictions);
}
