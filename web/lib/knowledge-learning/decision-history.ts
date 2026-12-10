import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { contentDigest } from "@/lib/evaluations/digest";
import { truncateUtf16 } from "@/lib/utf8";

const sourceSchema = z.object({
  kind: z.enum(["choice", "comment", "check", "attempt", "result", "message"]),
  source_id: z.string(),
  group_id: z.string(),
  occurred_at: z.string(),
  details: z.record(z.string(), z.unknown()),
});
const evidence = z.object({
  kind: sourceSchema.shape.kind,
  href: z.string(),
  excerpt: z.string(),
  identity: z.string(),
  digest: z.string().optional(),
});

export const decisionEpisode = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  evidence: z.array(evidence).max(12),
});
export type DecisionEpisode = z.infer<typeof decisionEpisode>;

function evidenceHref(
  runId: string,
  item: z.infer<typeof sourceSchema>,
): string {
  const root = "/work/runs/" + encodeURIComponent(runId);

  if (item.kind === "result")
    return (
      "/knowledge/results/" +
      encodeURIComponent(runId) +
      "/" +
      encodeURIComponent(item.source_id)
    );

  return (
    root + "/decisions/" + encodeURIComponent(item.kind + ":" + item.source_id)
  );
}

/** Decisions qualify through a native Run link or the Run's frozen launch input. */
export async function readTaskRunDecisionHistory(
  tx: SqlTransaction,
  runId: string,
): Promise<DecisionEpisode[]> {
  const { rows } = await tx.execute(sql`
    WITH choices AS (
      SELECT 'choice' AS kind,h.id AS source_id,h.id AS group_id,h.responded_at AS occurred_at,
        jsonb_build_object('question',h.prompt,'optionsRecorded',h.schema,'acceptedResponse',h.response,
          'answeredBy',coalesce(h.answer_attribution->>'ownerUserId',h.flow_answer_user_id),
          'rationale',h.additional_note,'conditions',jsonb_build_object(
            'step',h.step_id,'attempt',h.flow_node_attempt_id,'baseRevision',h.review_tip_sha,
            'workspacePolicy',h.workspace_policy,'reworkTarget',h.rework_target)) AS details
      FROM hitl_requests h WHERE h.run_id=${runId} AND h.responded_at IS NOT NULL AND h.response IS NOT NULL
        AND (h.answer_attribution IS NOT NULL OR h.flow_answer_user_id IS NOT NULL)
        AND h.decision IS DISTINCT FROM 'rework'
        AND h.kind IN('form','human','agent_question','decision_request')
      UNION ALL
      SELECT 'choice',c.id,coalesce(c.source_hitl_request_id,c.id),c.answered_at,
        jsonb_build_object('question',c.question,'optionsRecorded',c.question_schema,'acceptedResponse',c.answer,
          'answeredBy',c.answered_by_user_id,'rationale',c.additional_note,
          'conditions',jsonb_build_object('blocking',c.blocking,'answerFormat',c.answer_format,'requestReason',c.reason))
      FROM task_clarifications c WHERE c.origin_run_id=${runId} AND c.status='answered'
        AND c.answered_at IS NOT NULL AND c.answer IS NOT NULL
        AND NOT EXISTS(SELECT FROM hitl_requests h WHERE h.id=c.source_hitl_request_id AND h.answer_attribution IS NOT NULL)
      UNION ALL
      SELECT 'choice',input.entry->>'id',input.entry->>'id',intent.accepted_at,
        jsonb_build_object('question',input.entry->>'question','optionsRecorded',recorded.question_schema,
          'acceptedResponse',input.entry->'answer','answeredAt',input.entry->>'answeredAt',
          'answeredBy',coalesce(recorded.answer_attribution->>'ownerUserId',recorded.answered_by_user_id),
          'rationale',input.entry->>'additionalNote','originRunId',recorded.origin_run_id,
          'conditions',jsonb_build_object('source','task_launch_input','version',2,'inputRevision',intent.input_revision,
            'sequence',input.entry->'seq','blocking',recorded.blocking,'answerFormat',recorded.answer_format,
            'requestReason',recorded.reason))
      FROM runs r JOIN task_launch_intents intent ON intent.id=r.task_launch_intent_id
        AND intent.original_run_id=r.id AND intent.project_id=r.project_id AND intent.task_id=r.task_id
      CROSS JOIN LATERAL jsonb_array_elements(intent.input_snapshot->'clarifications') input(entry)
      LEFT JOIN task_clarifications recorded ON recorded.id=input.entry->>'id' AND recorded.task_id=r.task_id
        AND recorded.question=input.entry->>'question' AND recorded.answer=input.entry->'answer'
        AND to_char(recorded.answered_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=input.entry->>'answeredAt'
        AND (recorded.origin_run_id IS NULL OR EXISTS (
          SELECT FROM runs origin WHERE origin.id=recorded.origin_run_id AND origin.task_id=r.task_id
            AND origin.project_id=r.project_id AND origin.run_kind NOT IN ('scratch','librarian')
            AND (origin.knowledge_access IS NULL OR (origin.knowledge_access->>'state'='complete'
              AND origin.knowledge_access->'restrictions'='[]'::jsonb))
        ))
      WHERE r.id=${runId} AND intent.input_snapshot->'version'=to_jsonb(2)
        AND input.entry->>'status'='answered' AND jsonb_typeof(input.entry->'id')='string'
        AND input.entry->>'answeredAt' IS NOT NULL AND input.entry->'answer' <> 'null'::jsonb
        AND NOT EXISTS(SELECT FROM task_clarifications own WHERE own.id=input.entry->>'id' AND own.origin_run_id=r.id)
    ), anchored_comments AS (
      SELECT 'comment',c.id,c.hitl_request_id,c.created_at,
        jsonb_build_object('body',left(c.body,3500),'actor',c.author_label,'actorId',c.author_user_id,'visit',c.gate_attempt,
          'anchor',jsonb_build_object('path',coalesce(c.file_path,p.file_path),'side',coalesce(c.side,p.side),
            'line',coalesce(c.line,p.line),'lineContent',coalesce(c.line_content,p.line_content),
            'image',coalesce(c.image_anchor,p.image_anchor),'revision',h.review_tip_sha))
      FROM review_comments c JOIN hitl_requests h ON h.id=c.hitl_request_id AND h.run_id=c.run_id
      LEFT JOIN review_comments p ON p.id=c.parent_id AND p.run_id=c.run_id
      WHERE c.run_id=${runId}
    ), attributed_messages AS (
      SELECT 'message',m.id,'message:' || m.id,m.created_at,
        jsonb_build_object('body',left(m.content,3500),'actorId',m.sender_user_id,'attempt',m.node_attempt_id)
      FROM run_messages m WHERE m.run_id=${runId} AND m.role='user' AND m.sender_user_id IS NOT NULL
        AND NOT EXISTS(SELECT FROM product_artifact_feedback f WHERE f.message_id=m.id)
      UNION ALL
      SELECT 'comment',f.id,'artifact:' || f.revision_id || ':' || f.target_id,f.created_at,
        jsonb_build_object('body',left(m.content,3500),'actorId',f.actor_id,'messageId',f.message_id,
          'anchor',jsonb_build_object('artifactRevision',f.revision_id,'targetId',f.target_id,'targetLabel',f.target_label))
      FROM product_artifact_feedback f JOIN run_messages m ON m.id=f.message_id WHERE f.run_id=${runId}
    ), manual_reviews(kind,source_id,group_id,occurred_at,details) AS (
      SELECT 'attempt',h.id,h.id,h.responded_at,
        jsonb_build_object('requester',coalesce(h.answer_attribution->>'ownerUserId',h.flow_answer_user_id),
          'affectedAttempt',before.id,'reason',h.additional_note,'reworkTarget',h.rework_target,
          'baseRevision',h.review_tip_sha,'nextAttempt',next.id,'nextChange',next.completion_git_anchor,'outcome',
          CASE WHEN next.status='Failed' THEN 'unresolved' ELSE NULL END)
      FROM hitl_requests h
      LEFT JOIN LATERAL (
        SELECT a.id FROM node_attempts a WHERE a.run_id=h.run_id AND a.node_id=h.rework_target
          AND a.started_at<=h.responded_at ORDER BY a.attempt DESC LIMIT 1
      ) before ON true
      LEFT JOIN LATERAL (
        SELECT a.* FROM node_attempts a WHERE a.run_id=h.run_id AND a.node_id=h.rework_target
          AND a.started_at>h.responded_at ORDER BY a.attempt LIMIT 1
      ) next ON true
      WHERE h.run_id=${runId} AND h.decision='rework' AND h.responded_at IS NOT NULL
        AND (h.answer_attribution IS NOT NULL OR h.flow_answer_user_id IS NOT NULL)
    ), returned AS (
      SELECT 'attempt',e.id::text,coalesce(claim.id::text,e.id::text),e.occurred_at,
        jsonb_build_object('kind',e.kind,'actorKind',e.actor_type,'actorId',e.actor_id,
          'affectedAttempt',e.payload->>'nodeAttemptId','reason',coalesce(e.payload->>'reason',e.payload->>'summary'),
          'nextChange',e.payload->>'headSha','outcome',NULL)
      FROM domain_events e LEFT JOIN LATERAL (
        SELECT prior.id FROM domain_events prior WHERE e.kind='run.rework_returned'
          AND prior.run_id=e.run_id AND prior.kind='run.rework_claimed'
          AND prior.actor_id IS NOT DISTINCT FROM e.actor_id AND prior.occurred_at<=e.occurred_at
        ORDER BY prior.occurred_at DESC,prior.id DESC LIMIT 1
      ) claim ON true WHERE e.run_id=${runId} AND e.kind IN('run.rework_claimed','run.rework_returned')
    ), verification(kind,source_id,node_group,occurred_at,details) AS (
      SELECT 'check',failed.id,failed.node_attempt_id,coalesce(failed.ended_at,failed.created_at),
        jsonb_build_object('requester',failed.kind,'gateId',failed.gate_id,'affectedAttempt',n.id,
          'reason',failed.verdict,'nextAttempt',after.id,'nextChange',
          CASE WHEN n.completion_git_anchor->>'head' IS DISTINCT FROM after.completion_git_anchor->>'head' THEN after.completion_git_anchor END,
          'recheckId',recheck.id,'outcome',
          CASE WHEN recheck.status='passed' AND n.completion_git_anchor->>'state' IN ('captured','verified')
            AND after.completion_git_anchor->>'state' IN ('captured','verified')
            AND n.completion_git_anchor->>'head' <> after.completion_git_anchor->>'head'
            AND (recheck.verdict->>'commitSha' IS NULL OR recheck.verdict->>'commitSha'=after.completion_git_anchor->>'head') THEN 'verified'
            WHEN recheck.status='failed' THEN 'unresolved' ELSE NULL END)
      FROM gate_results failed JOIN node_attempts n ON n.id=failed.node_attempt_id AND n.run_id=failed.run_id
      LEFT JOIN LATERAL (SELECT a.* FROM node_attempts a WHERE a.run_id=n.run_id AND a.node_id=n.node_id AND a.attempt>n.attempt
        ORDER BY a.attempt ASC LIMIT 1) after ON true
      LEFT JOIN LATERAL (SELECT g.id,g.status,g.verdict FROM gate_results g WHERE g.run_id=n.run_id AND g.node_attempt_id=after.id
        AND g.gate_id=failed.gate_id AND g.kind=failed.kind ORDER BY g.created_at DESC,g.id LIMIT 1) recheck ON true
      WHERE failed.run_id=${runId} AND (failed.status='failed' OR EXISTS(
        SELECT FROM domain_events e WHERE e.run_id=failed.run_id AND e.kind='gate.failed' AND e.payload->>'gateResultId'=failed.id
      ))
    ), attempt_followup_groups AS (
      SELECT node_group AS group_id,details->>'nextAttempt' AS next_attempt FROM verification
      UNION
      SELECT group_id,details->>'nextAttempt' FROM manual_reviews WHERE details->>'nextAttempt' IS NOT NULL
    ), followup AS (
      SELECT 'attempt',a.id,v.group_id,a.started_at,jsonb_build_object('status',a.status,'change',a.completion_git_anchor,'reentryFrom',a.rework_from_node)
      FROM attempt_followup_groups v JOIN node_attempts a ON a.id=v.next_attempt
      UNION ALL
      SELECT 'check',g.id,v.node_group,coalesce(g.ended_at,g.created_at),
        jsonb_build_object('gateId',g.gate_id,'status',g.status,'verdict',g.verdict,'attempt',g.node_attempt_id)
      FROM (
        SELECT DISTINCT node_group,details->>'recheckId' AS recheck
        FROM verification
      ) v JOIN gate_results g ON g.id=v.recheck
    ), terminal_results AS (
      SELECT 'result',r.revision::text,'result:' || r.revision,r.created_at,
        jsonb_build_object('revision',r.revision,'status',r.validity,'producer',r.producer_ref,'value',left(r.value::text,7000))
      FROM run_results r WHERE r.run_id=${runId} AND r.validity='valid'
    ), evidence_set(kind,source_id,group_id,occurred_at,details) AS (
      SELECT * FROM choices UNION ALL SELECT * FROM anchored_comments UNION ALL SELECT * FROM returned
      UNION ALL SELECT * FROM attributed_messages UNION ALL SELECT * FROM manual_reviews
      UNION ALL SELECT * FROM verification UNION ALL SELECT * FROM followup UNION ALL SELECT * FROM terminal_results
    )
    SELECT kind,source_id,group_id,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,details
    FROM evidence_set ORDER BY occurred_at,source_id LIMIT 60
  `);
  const groups = new Map<string, DecisionEpisode["evidence"]>();

  for (const raw of rows) {
    const item = sourceSchema.parse(raw);
    const key = contentDigest({ runId, group: item.group_id });
    const entries = groups.get(key) ?? [];

    if (entries.length >= 12) continue;
    const details = { ...item.details };

    for (const field of [
      "reason",
      "rationale",
      "outcome",
      "nextChange",
      "optionsRecorded",
      "answeredBy",
    ]) {
      if (details[field] === null) details[field] = "unknown";
    }
    entries.push({
      kind: item.kind,
      identity: item.kind + ":" + item.source_id,
      href: evidenceHref(runId, item),
      excerpt: truncateUtf16(
        JSON.stringify({ observedAt: item.occurred_at, ...details }, null, 2),
        8000,
      ),
    });
    groups.set(key, entries);
  }

  return [...groups].map(([key, evidence]) => ({ key, evidence }));
}
