import "server-only";

import type { SQL } from "drizzle-orm";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  runHasPrivateMemorySql,
  runKnowledgeEnrolledSql,
} from "@/lib/brain/knowledge-run-disclosure";
import { contentDigest } from "@/lib/evaluations/digest";
import { truncateUtf16 } from "@/lib/utf8";

const log = pino({
  name: "knowledge-learning.decision-history",
  level: process.env.LOG_LEVEL ?? "info",
});
const packetLimit = 12;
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
function taskRunEvidence(runId: string): SQL {
  return sql`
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
      WHERE r.id=${runId} AND intent.input_snapshot->'version'=to_jsonb(2)
        AND input.entry->>'status'='answered' AND jsonb_typeof(input.entry->'id')='string'
        AND input.entry->>'answeredAt' IS NOT NULL AND input.entry->'answer' <> 'null'::jsonb
        AND NOT EXISTS(SELECT FROM task_clarifications own WHERE own.id=input.entry->>'id' AND own.origin_run_id=r.id)
        AND NOT EXISTS (
          SELECT FROM task_clarifications source
          WHERE source.id=input.entry->>'id' AND source.task_id=r.task_id AND source.origin_run_id IS NOT NULL
            AND NOT EXISTS (
              SELECT FROM runs origin WHERE origin.id=source.origin_run_id AND origin.task_id=r.task_id
                AND origin.project_id=r.project_id AND origin.run_kind NOT IN ('scratch','librarian')
                AND NOT ${runHasPrivateMemorySql(sql`origin.id`)}
                AND (NOT ${runKnowledgeEnrolledSql(sql`origin.knowledge_access`, sql`origin.result_contract`)}
                  OR (origin.knowledge_access->>'state'='complete'
                  AND origin.knowledge_access->'restrictions'='[]'::jsonb))
            )
        )
    ), anchored_comments AS (
      SELECT 'comment',c.id,c.hitl_request_id,c.created_at,
        jsonb_build_object('body',left(c.body,3500),'actor',c.author_label,'actorId',c.author_user_id,'visit',c.gate_attempt,
          'anchor',jsonb_build_object('path',coalesce(c.file_path,p.file_path),'side',coalesce(c.side,p.side),
            'line',coalesce(c.line,p.line),'lineContent',coalesce(c.line_content,p.line_content),
            'image',coalesce(c.image_anchor,p.image_anchor),'revision',h.review_tip_sha))
      FROM review_comments c JOIN hitl_requests h ON h.id=c.hitl_request_id AND h.run_id=c.run_id
      LEFT JOIN review_comments p ON p.id=c.parent_id AND p.run_id=c.run_id
      WHERE c.run_id=${runId}
    ), gate_chat_comments AS (
      SELECT 'comment',m.id,h.id,m.created_at,
        jsonb_build_object('body',left(m.body,3500),'actor',m.author_label,'actorId',m.author_user_id,'visit',m.gate_attempt,
          'turnState',coalesce(turn.state,'unknown'),'turnError',turn.error_code,
          'anchor',jsonb_build_object('hitlRequestId',h.id,'nodeId',m.node_id,'sequence',m.seq,'revision',h.review_tip_sha))
      FROM gate_chat_messages m JOIN hitl_requests h ON h.id=m.hitl_request_id AND h.run_id=m.run_id
      LEFT JOIN LATERAL (
        SELECT t.state,t.error_code FROM gate_chat_turns t
        WHERE t.run_id=m.run_id AND t.hitl_request_id=h.id AND t.user_message_id=m.id
        ORDER BY t.created_at DESC,t.id DESC LIMIT 1
      ) turn ON true
      WHERE m.run_id=${runId} AND m.role='user'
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
        SELECT a.id FROM node_attempts a WHERE a.run_id=h.run_id AND a.node_id=h.rework_target AND a.owner_user_id IS NULL
          AND a.started_at<=h.responded_at ORDER BY a.attempt DESC LIMIT 1
      ) before ON true
      LEFT JOIN LATERAL (
        SELECT a.* FROM node_attempts a WHERE a.run_id=h.run_id AND a.node_id=h.rework_target AND a.owner_user_id IS NULL
          AND a.started_at>h.responded_at ORDER BY a.attempt LIMIT 1
      ) next ON true
      WHERE h.run_id=${runId} AND h.decision='rework' AND h.responded_at IS NOT NULL
        AND (h.answer_attribution IS NOT NULL OR h.flow_answer_user_id IS NOT NULL)
    ), native_reworks AS (
      SELECT c.id AS claim_id,c.run_id,c.started_at,c.owner_user_id,c.node_id,c.decision,c.claim_head_sha,
        assignment.created_at AS claim_transaction_at,returned.id AS return_id,returned.created_at AS return_transaction_at,
        returned.payload AS delivery,before.id AS affected_attempt,follow.id AS next_attempt,
        coalesce(manual.group_id,before.id,c.id) AS group_id
      FROM node_attempts c JOIN assignments assignment ON assignment.node_attempt_id=c.id AND assignment.run_id=c.run_id
        AND assignment.action_kind='manual_takeover'
      LEFT JOIN LATERAL (
        SELECT e.id,e.created_at,e.payload FROM assignment_events e
        WHERE e.assignment_id=assignment.id AND e.run_id=c.run_id AND e.event_kind='returned'
          AND e.payload->>'nodeAttemptId'=c.id
        ORDER BY e.created_at DESC,e.id DESC LIMIT 1
      ) returned ON true
      LEFT JOIN LATERAL (
        SELECT a.id FROM node_attempts a WHERE a.run_id=c.run_id AND a.node_id=c.node_id
          AND a.attempt<c.attempt AND a.owner_user_id IS NULL ORDER BY a.attempt DESC LIMIT 1
      ) before ON true
      LEFT JOIN LATERAL (
        SELECT a.id FROM node_attempts a WHERE a.run_id=c.run_id AND a.node_id=returned.payload->>'reentryNode'
          AND a.owner_user_id IS NULL AND a.started_at>=returned.created_at
        ORDER BY a.started_at,a.id LIMIT 1
      ) follow ON true
      LEFT JOIN LATERAL (
        SELECT m.group_id FROM manual_reviews m WHERE m.details->>'affectedAttempt'=before.id
          AND m.details->>'nextAttempt'=follow.id ORDER BY m.occurred_at DESC,m.group_id LIMIT 1
      ) manual ON true
      WHERE c.run_id=${runId} AND c.owner_user_id IS NOT NULL
        AND c.decision IN ('review_rework_claim','failed_rework_claim','crashed_rework_claim')
    ), native_rework_evidence(kind,source_id,group_id,occurred_at,details) AS (
      SELECT 'attempt',n.claim_id,n.group_id,n.started_at,
        jsonb_build_object('kind','manual_rework_claim','requester',n.owner_user_id,'affectedAttempt',n.affected_attempt,
          'anchorNodeId',n.node_id,'baseRevision',n.claim_head_sha,'claimKind',n.decision,'reason',NULL,'outcome',NULL)
      FROM native_reworks n
      UNION ALL
      SELECT 'attempt',n.return_id,n.group_id,n.return_transaction_at,
        jsonb_build_object('kind','manual_rework_return','requester',n.owner_user_id,'affectedAttempt',n.affected_attempt,
          'claimAttempt',n.claim_id,'reentryNodeId',n.delivery->>'reentryNode','nextAttempt',n.next_attempt,
          'reason',NULL,'outcome',NULL,'nextChange',jsonb_build_object('baseRef',n.delivery->>'baseRef',
            'headRef',n.delivery->>'headRef','source',n.delivery->>'source','returnMode',n.delivery->>'returnMode',
            'returnedCommitCount',n.delivery->'returnedCommitCount','fastForwarded',n.delivery->'fastForwarded'))
      FROM native_reworks n WHERE n.return_id IS NOT NULL
    ), rework_domain_events AS (
      SELECT e.id,e.kind,e.occurred_at,e.actor_id,e.actor_type,e.payload,
        coalesce(n.group_id,prior.id::text,e.id::text) AS group_id,n.claim_id,n.affected_attempt,n.next_attempt,
        CASE WHEN e.kind='run.rework_claimed' THEN n.claim_id ELSE n.return_id END AS native_receipt_id
      FROM domain_events e
      LEFT JOIN LATERAL (
        SELECT n.* FROM native_reworks n WHERE e.run_id=n.run_id AND e.actor_type='user' AND e.actor_id=n.owner_user_id
          AND ((e.kind='run.rework_claimed' AND e.created_at=n.claim_transaction_at AND e.payload->>'anchorNodeId'=n.node_id)
            OR (e.kind='run.rework_returned' AND e.created_at=n.return_transaction_at
              AND e.payload->>'reentryNodeId' IS NOT DISTINCT FROM n.delivery->>'reentryNode'))
        ORDER BY n.started_at DESC,n.claim_id LIMIT 1
      ) n ON true
      LEFT JOIN LATERAL (
        SELECT claim.id FROM domain_events claim WHERE n.claim_id IS NULL AND e.kind='run.rework_returned'
          AND claim.run_id=e.run_id AND claim.kind='run.rework_claimed'
          AND claim.actor_id IS NOT DISTINCT FROM e.actor_id AND claim.id<e.id
          AND claim.payload->>'originStatus' IS NOT DISTINCT FROM e.payload->>'originStatus'
          AND (e.payload->>'returnMode'='complete_node' OR
            coalesce(claim.payload->>'reentryNodeId',claim.payload->>'anchorNodeId') IS NOT DISTINCT FROM e.payload->>'reentryNodeId')
          AND NOT EXISTS(SELECT FROM domain_events previous_return WHERE previous_return.run_id=e.run_id
            AND previous_return.kind='run.rework_returned' AND previous_return.actor_id IS NOT DISTINCT FROM e.actor_id
            AND previous_return.id>claim.id AND previous_return.id<e.id)
        ORDER BY claim.id DESC LIMIT 1
      ) prior ON true
      WHERE e.run_id=${runId} AND e.kind IN('run.rework_claimed','run.rework_returned')
    ), returned AS (
      SELECT 'attempt',e.id::text,e.group_id,e.occurred_at,
        jsonb_build_object('kind',e.kind,'actorKind',e.actor_type,'actorId',e.actor_id,'claimAttempt',e.claim_id,
          'nativeReceiptId',e.native_receipt_id,
          'affectedAttempt',e.affected_attempt,'anchorNodeId',e.payload->>'anchorNodeId','nextAttempt',e.next_attempt,
          'reason',coalesce(e.payload->>'reason',e.payload->>'summary'),'reentryNodeId',e.payload->>'reentryNodeId',
          'nextChange',CASE WHEN e.kind='run.rework_returned' THEN jsonb_build_object('source',e.payload->>'source',
            'returnMode',e.payload->>'returnMode','returnedCommitCount',e.payload->'returnedCommitCount',
            'fastForwarded',e.payload->'fastForwarded') END,'outcome',NULL)
      FROM rework_domain_events e
    ), verification(kind,source_id,node_group,occurred_at,details) AS (
      SELECT 'check',failed.id,coalesce(manual.group_id,failed.node_attempt_id),coalesce(failed.ended_at,failed.created_at),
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
        AND a.owner_user_id IS NULL
        ORDER BY a.attempt ASC LIMIT 1) after ON true
      LEFT JOIN LATERAL (SELECT g.id,g.status,g.verdict FROM gate_results g WHERE g.run_id=n.run_id AND g.node_attempt_id=after.id
        AND g.gate_id=failed.gate_id AND g.kind=failed.kind ORDER BY g.created_at DESC,g.id LIMIT 1) recheck ON true
      LEFT JOIN LATERAL (
        SELECT m.group_id FROM manual_reviews m WHERE m.details->>'affectedAttempt'=n.id AND m.details->>'nextAttempt'=after.id
        ORDER BY m.occurred_at DESC,m.group_id LIMIT 1
      ) manual ON true
      WHERE failed.run_id=${runId} AND (failed.status='failed' OR EXISTS(
        SELECT FROM domain_events e WHERE e.run_id=failed.run_id AND e.kind='gate.failed' AND e.payload->>'gateResultId'=failed.id
      ))
    ), attempt_followup_groups AS (
      SELECT node_group AS group_id,details->>'nextAttempt' AS next_attempt FROM verification
      UNION
      SELECT group_id,details->>'nextAttempt' FROM manual_reviews WHERE details->>'nextAttempt' IS NOT NULL
      UNION
      SELECT group_id,next_attempt FROM native_reworks WHERE next_attempt IS NOT NULL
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
      UNION ALL SELECT * FROM gate_chat_comments UNION ALL SELECT * FROM attributed_messages UNION ALL SELECT * FROM manual_reviews
      UNION ALL SELECT * FROM native_rework_evidence UNION ALL SELECT * FROM verification
      UNION ALL SELECT * FROM followup UNION ALL SELECT * FROM terminal_results
    )`;
}

function taskEvidenceProjection(relation: SQL): SQL {
  return sql`SELECT kind,source_id,group_id,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,details FROM ${relation}`;
}

function projectEvidence(
  runId: string,
  item: z.infer<typeof sourceSchema>,
): DecisionEpisode["evidence"][number] {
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

  return {
    kind: item.kind,
    identity: item.kind + ":" + item.source_id,
    href: evidenceHref(runId, item),
    excerpt: truncateUtf16(
      JSON.stringify({ observedAt: item.occurred_at, ...details }, null, 2),
      8000,
    ),
  };
}

export async function readTaskRunDecisionHistory(
  tx: SqlTransaction,
  runId: string,
): Promise<DecisionEpisode[]> {
  const { rows } = await tx.execute(sql`
    ${taskRunEvidence(runId)}, selected_groups AS (
      SELECT group_id FROM evidence_set GROUP BY group_id
      ORDER BY min(CASE WHEN details->>'outcome'='verified' THEN 0 WHEN kind IN ('attempt','check') THEN 1
        WHEN kind IN ('choice','result') THEN 2 ELSE 3 END),
        max(occurred_at) DESC,group_id LIMIT ${packetLimit}
    ), ranked AS (
      SELECT e.*,row_number() OVER (
        PARTITION BY e.group_id ORDER BY CASE WHEN e.details->>'outcome'='verified' THEN 0
          WHEN e.details->>'nativeReceiptId' IS NOT NULL THEN 2 WHEN e.kind='comment' THEN 3 ELSE 1 END,
          e.occurred_at,e.source_id,e.kind
      ) AS evidence_position
      FROM evidence_set e JOIN selected_groups g ON g.group_id=e.group_id
    )
    ${taskEvidenceProjection(sql`ranked`)} WHERE evidence_position<=${packetLimit} ORDER BY occurred_at,source_id,kind,group_id
  `);
  const groups = new Map<string, DecisionEpisode["evidence"]>();

  for (const raw of rows) {
    const item = sourceSchema.parse(raw);
    const key = contentDigest({ runId, group: item.group_id });
    const entries = groups.get(key) ?? [];

    entries.push(projectEvidence(runId, item));
    groups.set(key, entries);
  }

  log.debug(
    { runId, groupCount: groups.size },
    "[FIX:task-lesson-history] selected bounded decision episodes",
  );

  return [...groups].map(([key, evidence]) => ({ key, evidence }));
}

export type TaskDecisionSource = z.infer<typeof sourceSchema> & { href: string };

/** Keep the typed witness available before rendering the clipped inspector text. */
export async function readExactTaskDecisionSources(
  tx: SqlTransaction,
  runId: string,
  evidenceIds: readonly string[],
): Promise<TaskDecisionSource[]> {
  if (!evidenceIds.length) return [];
  const { rows } = await tx.execute(sql`
    ${taskRunEvidence(runId)}
    ${taskEvidenceProjection(sql`evidence_set`)}
    WHERE (kind || ':' || source_id)=ANY(${sql.param(evidenceIds)}::text[])
    ORDER BY occurred_at,source_id,kind,group_id
  `);

  return rows.map((row) => {
    const item = sourceSchema.parse(row);

    return { ...item, href: evidenceHref(runId, item) };
  });
}

export async function readExactTaskRunEvidence(
  tx: SqlTransaction,
  runId: string,
  evidenceIds: readonly string[],
): Promise<DecisionEpisode["evidence"]> {
  const rows = await readExactTaskDecisionSources(tx, runId, evidenceIds);

  return rows.map((row) => projectEvidence(runId, row));
}
