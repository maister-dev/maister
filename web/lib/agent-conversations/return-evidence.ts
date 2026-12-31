import "server-only";

import type { ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { EvidenceAnchor, EvidenceItem } from "./source";

import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { conversationRefusal } from "./http-errors";
import { utcTimestamp } from "@/lib/agents/activity-queries";
import { workReturnPredicate } from "@/lib/agents/work-outcome-sources";
import { hitlRequests, reviewComments, taskComments } from "@/lib/db/schema";
import { parseAgentTaskResult } from "@/lib/run-results/agent-task-schema";
import { loadRetainedResultForUser } from "@/lib/run-results/retained-result";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import {
  reviewCommentFeedbackDigest,
  taskCommentFeedbackDigest,
} from "@/lib/tasks/return-feedback";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const context = z.object({
  version: z.literal(1),
  predecessorRunId: z.string().min(1).max(256),
  seedKind: z.enum([
    "retained_result",
    "delivered_base",
    "verified_head",
    "preserved_snapshot",
  ]),
  priorResultRevision: z.number().int().positive().nullable(),
  priorResultSha256: digest.nullable(),
  instructions: z.string(),
  feedbackReferences: z
    .array(
      z.object({
        kind: z.enum(["review_comment", "task_comment"]),
        id: z.string().min(1).max(128),
        updatedAt: z.iso.datetime(),
        contentSha256: digest,
      }),
    )
    .max(50),
});
type ReturnInput = z.infer<typeof context>;

/** An edited comment is a gap. The prior serialized packet is never a substitute. */
async function feedbackEvidence(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
  retained: ReturnInput,
): Promise<EvidenceItem[]> {
  const refs = retained.feedbackReferences.slice(0, 4);
  if (!refs.length) return [];
  const ids = refs.map((ref) => ref.id);
  const taskRows = await tx
    .select()
    .from(taskComments)
    .where(
      and(
        inArray(taskComments.id, ids),
        eq(taskComments.taskId, anchor.taskId),
        eq(taskComments.projectId, anchor.projectId),
      ),
    );
  const reviewRows = await tx
    .select({ comment: reviewComments })
    .from(reviewComments)
    .innerJoin(
      hitlRequests,
      and(
        eq(hitlRequests.id, reviewComments.hitlRequestId),
        eq(hitlRequests.runId, reviewComments.runId),
      ),
    )
    .where(
      and(
        inArray(reviewComments.id, ids),
        eq(reviewComments.runId, retained.predecessorRunId),
      ),
    );
  return refs.map((ref, index) => {
    const task =
      ref.kind === "task_comment"
        ? taskRows.find((r) => r.id === ref.id)
        : undefined;
    const review =
      ref.kind === "review_comment"
        ? reviewRows.find((r) => r.comment.id === ref.id)?.comment
        : undefined;
    const proof = task
      ? taskCommentFeedbackDigest(task)
      : review
        ? reviewCommentFeedbackDigest(review)
        : null;
    const current =
      proof?.contentSha256 === ref.contentSha256 &&
      proof.updatedAt === ref.updatedAt;
    return {
      kind: "review",
      sourceId: "feedback:" + ref.id,
      label: "review_feedback",
      provenance: "return_feedback",
      revision: ref.contentSha256,
      recordedAt: ref.updatedAt,
      excerpt: current ? (task?.body ?? review?.body ?? null) : null,
      author: current ? (task?.actorId ?? review?.authorUserId ?? null) : null,
      truncated:
        index === refs.length - 1 &&
        retained.feedbackReferences.length > refs.length,
      limitation: current ? null : "feedback_unavailable",
    };
  });
}

/** The caller has already authorized the complete, cycle-checked predecessor lineage. */
export async function returnEvidence(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
): Promise<EvidenceItem[]> {
  const {
    rows: [row],
  } = await tx.execute<{
    id: string;
    predecessorRunId: string;
    input: unknown;
    author: string | null;
    at: string;
  }>(sql`
    SELECT i.id,r.id AS "predecessorRunId",i.settings_snapshot->'returnContext' AS input,i.actor_user_id AS author,${utcTimestamp(sql`i.accepted_at`)} AS at
    FROM task_launch_intents i JOIN runs r ON r.id=i.execution_witness->>'predecessorRunId'
    WHERE i.run_id=${anchor.runId} AND r.project_id=${anchor.projectId} AND r.task_id=${anchor.taskId}
      AND r.agent_conversation_id IS NULL AND ${workReturnPredicate()}`);
  if (!row) return [];
  const parsed = context.safeParse(row.input);
  if (!parsed.success || parsed.data.predecessorRunId !== row.predecessorRunId)
    throw conversationRefusal("conversation_resource_not_found");
  const prior = parsed.data;
  const result =
    prior.priorResultRevision && prior.priorResultSha256
      ? await loadRetainedResultForUser(tx, anchor.userId, {
          runId: prior.predecessorRunId,
          revision: prior.priorResultRevision,
        })
      : null;
  const verified =
    result && computeRetainedResultDigest(result) === prior.priorResultSha256
      ? parseAgentTaskResult(result.value)
      : null;
  return [
    {
      kind: "correction",
      sourceId: row.id,
      label: "rework",
      provenance: "return_for_corrections",
      author: row.author,
      recordedAt: row.at,
      revision: prior.priorResultSha256,
      excerpt: JSON.stringify({
        seed: prior.seedKind,
        revision: prior.priorResultRevision,
        priorSummary: verified?.summary,
        priorValidity: verified ? result?.validity : undefined,
        instructions: prior.instructions,
      }),
      limitation:
        !verified && prior.priorResultRevision
          ? "prior_result_unavailable"
          : null,
      href: `/runs/${encodeURIComponent(prior.predecessorRunId)}`,
    },
    ...(await feedbackEvidence(tx, anchor, prior)),
  ];
}
