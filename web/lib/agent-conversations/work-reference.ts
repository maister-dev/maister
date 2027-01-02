import "server-only";

import type { ConversationProfileActor } from "./profile";
import type { EvidenceItem } from "./source";
import type { EvidenceWitness } from "./inputs";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

import { concealUnavailable } from "./access";
import { decisionEvidence } from "./decision-evidence";
import { executionEvidence } from "./execution-evidence";
import { conversationRefusal } from "./http-errors";
import { packEvidence } from "./packet";
import { packWorkEvidence } from "./work-packet";
import { resultEvidence } from "./result-evidence";
import { memoryEvidence } from "./memory-evidence";
import { retrospectiveEvidence } from "./retrospective-evidence";

import {
  authorizeWorkRunSources,
  projectAgentParticipationSql,
} from "@/lib/agents/work-history-sources";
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
  selected?: readonly EvidenceWitness[],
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
  const witnesses = selected?.filter(
    (item) => item.taskId === taskId && item.runId === ref.runId,
  );
  const {
    rows: [run],
  } = await tx.execute<{
    status: string;
    role: string;
    recordedAt: string | null;
    attachment: string | null;
    inputRevision: number | null;
    specialistRole: string | null;
    taskResult: boolean;
  }>(sql`
   SELECT r.status,participation.role,
    (participation.specialist->>'inputRevision')::integer AS "inputRevision",
    participation.specialist->>'role' AS "specialistRole",
    r.result_contract->>'kind'='agent_task' AS "taskResult",
    COALESCE(r.execution_witness->>'attachmentId',r.agent_link_id) AS attachment,
    to_char(r.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
   FROM runs r ${projectAgentParticipationSql(actor)}
   WHERE r.id=${ref.runId} AND r.source_agent_id=${actor.agentId} AND participation.task_id=${taskId}
     AND participation.role IN ('primary','specialist','carrier','helper')
     AND (participation.role <> 'helper' OR r.execution_role='auxiliary')
   FOR SHARE OF r NOWAIT`);
  if (
    !run?.role ||
    !isTerminalRunStatus(run.status) ||
    !run.recordedAt ||
    run.attachment !== actor.agentLinkId
  )
    return hidden();
  const restrictions = await authorizeWorkRunSources(
    tx,
    actor.userId,
    ref.runId,
  ).catch(concealUnavailable);
  const items: EvidenceItem[] = [
    {
      kind: "execution_witness",
      sourceId: ref.runId,
      revision: run.inputRevision ? String(run.inputRevision) : null,
      recordedAt: run.recordedAt,
      label: "run",
      provenance: "settled_run",
      excerpt: JSON.stringify({
        role: run.role,
        status: run.status,
        specialistRole: run.specialistRole,
      }),
    },
  ];
  if (run.role === "primary") {
    items.push(...(await executionEvidence(tx, anchor)));
  }
  if (run.taskResult) {
    items.push(
      ...(await resultEvidence(tx, anchor, {
        recordedAt: run.recordedAt,
        resultRevision: null,
        resultSha256: null,
      })),
    );
  }
  items.push(
    ...(await decisionEvidence(tx, anchor, witnesses)),
    ...(await retrospectiveEvidence(tx, anchor, witnesses)),
    ...(await memoryEvidence(
      tx,
      anchor,
      witnesses?.filter((item) => item.kind === "memory"),
    )),
  );
  return packWorkEvidence(anchor, items, restrictions, witnesses);
}
