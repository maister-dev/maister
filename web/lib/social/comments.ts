import "server-only";

import type { Db as TransactionDb } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError } from "@/lib/errors";
import { recordTaskActivity, type SocialActor } from "@/lib/social/activity";
import {
  actorDTO,
  resolveActorLabels,
  type ActorDTO,
} from "@/lib/social/actors";
import { listMentionCandidateAgents } from "@/lib/agents/summonability";
import { fanoutToSubscribers } from "@/lib/social/inbox";
import { expandMentions } from "@/lib/social/mentions";
import { subscribe } from "@/lib/social/subscriptions";

// FIXME(any): dual drizzle-orm peer-dep variants (matches lib/services/tasks.ts).
const { projects, taskComments, tasks } = schemaModule as unknown as Record<
  string,
  any
>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "social-comments",
  level: process.env.LOG_LEVEL ?? "info",
});

export type TaskCommentRecord = {
  id: string;
  taskId: string;
  body: string;
  actorType: "user" | "agent" | "system";
  actorId: string | null;
  viaOperationId: string | null;
  createdAt: Date;
};

/** (ADR-151) One agent handle that RESOLVED, with its write-time summonability. */
export type MentionedAgentDTO = {
  id: string;
  name: string;
  summonable: boolean;
};

export type AddTaskCommentResult = {
  comment: TaskCommentRecord;
  mentionedAgents: MentionedAgentDTO[];
};

const mentionList = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    summonable: z.boolean(),
  }),
);

/** Replay write-time summonability even after the agent schedule changes. */
export async function readCommentEffect(
  tx: TransactionDb,
  taskId: string,
  commentId: string,
  projectId: string,
): Promise<AddTaskCommentResult> {
  const { taskActivity: activity, taskComments: comments } = schemaModule;
  const [row] = await tx
    .select({ comment: comments, payload: activity.payload })
    .from(comments)
    .innerJoin(
      activity,
      and(
        eq(activity.taskId, comments.taskId),
        eq(activity.eventKind, "comment_added"),
        sql`${activity.payload}->>'commentId' = ${comments.id}`,
      ),
    )
    .where(
      and(
        eq(comments.id, commentId),
        eq(comments.taskId, taskId),
        eq(comments.projectId, projectId),
      ),
    );

  if (!row)
    throw new MaisterError("PRECONDITION", "Comment receipt unavailable");

  return {
    comment: row.comment,
    mentionedAgents: mentionList.parse(row.payload.mentionedAgents ?? []),
  };
}

export function librarianCommentSource(id: string | null): {
  via?: "librarian";
} {
  return id && !id.startsWith("ext:") ? { via: "librarian" } : {};
}

// ADR-078 D7: the full comment pipeline runs in ONE db.transaction — mention
// expansion, comment insert, comment_added + task_mentioned activity,
// subscription upserts (first reason wins), and inbox fanout excluding the
// acting pair. No external side-effect ever runs inside the tx.
type CommentInput = {
  taskId: string;
  body: string;
  actor: SocialActor;
  activityPayloadExtra?: Record<string, unknown>;
  // ADR-156: the run that authored this comment, when one did. Without it
  // `domain_events.run_id` is NULL for agent-authored `task.comment_added`
  // and the agent-chain-depth walk has nothing to resolve — the cap would
  // never bind on exactly the kind that drives the same-project loop.
  producedByRunId?: string | null;
  viaOperationId?: string;
};

export async function addTaskComment(
  input: CommentInput,
  db?: Db,
): Promise<AddTaskCommentResult> {
  return persistComment(input, db, async (tx, projectId) =>
    expandMentions(
      input.body,
      tx,
      await listMentionCandidateAgents(tx, projectId),
    ),
  );
}

// A reviewed excerpt must preserve exact text and never issue a mention or summon.
export async function copyScratchExcerpt(
  input: CommentInput,
  db: TransactionDb,
): Promise<AddTaskCommentResult> {
  return persistComment(input, db, async () => ({
    expanded: input.body,
    mentioned: [],
    mentionedAgents: [],
  }));
}

async function persistComment(
  input: CommentInput,
  db: Db | undefined,
  resolve: (
    tx: TransactionDb,
    projectId: string,
  ) => ReturnType<typeof expandMentions>,
): Promise<AddTaskCommentResult> {
  const _db = (db ?? getDb()) as unknown as { transaction: any };

  const result = await _db.transaction(async (tx: any) => {
    const taskRows = (await tx
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        number: tasks.number,
        taskKey: projects.taskKey,
      })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(eq(tasks.id, input.taskId))) as Array<{
      id: string;
      projectId: string;
      number: number;
      taskKey: string;
    }>;
    const task = taskRows[0];

    if (!task) {
      throw new MaisterError("PRECONDITION", `task not found: ${input.taskId}`);
    }

    const { expanded, mentioned, mentionedAgents } = await resolve(
      tx,
      task.projectId,
    );
    // A task mentioning itself stays an expanded link but produces no extra
    // activity/subscription/fanout — the comment itself already notifies.
    const mentionedOthers = mentioned.filter((m) => m.taskId !== task.id);

    const commentId = randomUUID();
    const inserted = (await tx
      .insert(taskComments)
      .values({
        id: commentId,
        taskId: task.id,
        projectId: task.projectId,
        actorType: input.actor.type,
        actorId: input.actor.id,
        viaOperationId: input.viaOperationId,
        body: expanded,
      })
      .onConflictDoNothing({ target: taskComments.viaOperationId })
      .returning()) as TaskCommentRecord[];

    if (!inserted.length) {
      if (!input.viaOperationId)
        throw new MaisterError("CONFLICT", "Comment insertion failed");
      const [prior]: TaskCommentRecord[] = await tx
        .select()
        .from(taskComments)
        .where(eq(taskComments.viaOperationId, input.viaOperationId));

      if (
        !prior ||
        prior.taskId !== task.id ||
        prior.actorType !== input.actor.type ||
        prior.actorId !== input.actor.id ||
        prior.body !== expanded
      )
        throw new MaisterError(
          "CONFLICT",
          "Comment operation does not match the stored effect",
        );
      const previous = await readCommentEffect(
        tx,
        task.id,
        prior.id,
        task.projectId,
      );

      return { ...previous, mentions: 0, fanout: 0 };
    }

    const commentActivityId = await recordTaskActivity(tx, {
      taskId: task.id,
      projectId: task.projectId,
      actor: input.actor,
      eventKind: "comment_added",
      payload: {
        commentId,
        // (ADR-151) Write-time truth for the UI: the timeline reads this to
        // footnote mentions that resolved but cannot summon. The chip in the
        // body is never the authoritative signal.
        ...(mentionedAgents.length > 0 ? { mentionedAgents } : {}),
        ...input.activityPayloadExtra,
      },
    });

    await emitDomainEvent({
      db: tx,
      kind: "task.comment_added",
      projectId: task.projectId,
      taskId: task.id,
      runId: input.producedByRunId ?? null,
      actor: input.actor,
      payload: {
        taskKey: `${task.taskKey}-${task.number}`,
        commentId,
        ...(mentionedOthers.length > 0
          ? { mentionedTaskIds: mentionedOthers.map((m) => m.taskId) }
          : {}),
        // (ADR-151) ALL resolved ids, including currently non-summonable ones:
        // the consumer is authoritative at consume time.
        ...(mentionedAgents.length > 0
          ? { mentionedAgentIds: mentionedAgents.map((a) => a.id) }
          : {}),
      },
    });

    if (input.actor.type === "user") {
      await subscribe(tx, {
        taskId: task.id,
        subscriber: { type: "user", id: input.actor.id },
        reason: "commenter",
      });
    }

    // Mention rule (ADR-078 D8): mentioning task B in a comment on task A
    // subscribes B's CREATOR to task A — the owner of the referenced work
    // joins the discussion. Creator-less tasks (project-token automation)
    // simply have no one to subscribe.
    if (mentionedOthers.length > 0) {
      const creatorRows = (await tx
        .select({
          id: tasks.id,
          createdByUserId: tasks.createdByUserId,
        })
        .from(tasks)
        .where(
          inArray(
            tasks.id,
            mentionedOthers.map((m) => m.taskId),
          ),
        )) as Array<{ id: string; createdByUserId: string | null }>;
      const creatorByTask = new Map(
        creatorRows.map((r) => [r.id, r.createdByUserId]),
      );

      for (const mention of mentionedOthers) {
        const mentionActivityId = await recordTaskActivity(tx, {
          taskId: mention.taskId,
          projectId: mention.projectId,
          actor: input.actor,
          eventKind: "task_mentioned",
          payload: {
            fromTaskId: task.id,
            fromKey: `${task.taskKey}-${task.number}`,
            commentId,
          },
        });

        const creatorId = creatorByTask.get(mention.taskId) ?? null;

        if (creatorId) {
          await subscribe(tx, {
            taskId: task.id,
            subscriber: { type: "user", id: creatorId },
            reason: "mentioned",
          });
        }

        await fanoutToSubscribers(tx, {
          taskId: mention.taskId,
          projectId: mention.projectId,
          eventKind: "task_mentioned",
          sourceRef: {
            kind: "mention",
            taskId: mention.taskId,
            commentId,
            activityId: mentionActivityId,
          },
          excludeActor: input.actor,
        });
      }
    }

    const fanout = await fanoutToSubscribers(tx, {
      taskId: task.id,
      projectId: task.projectId,
      eventKind: "comment_added",
      sourceRef: {
        kind: "comment",
        taskId: task.id,
        commentId,
        activityId: commentActivityId,
      },
      excludeActor: input.actor,
    });

    return {
      comment: inserted[0],
      mentions: mentionedOthers.length,
      mentionedAgents,
      fanout,
    };
  });

  log.info(
    {
      taskId: input.taskId,
      commentId: result.comment.id,
      mentions: result.mentions,
      agentMentions: result.mentionedAgents.length,
      fanout: result.fanout,
    },
    "comment added",
  );

  return { comment: result.comment, mentionedAgents: result.mentionedAgents };
}

export async function listTaskComments(
  taskId: string,
  paging?: { limit?: number; offset?: number },
  db?: Db,
): Promise<TaskCommentRecord[]> {
  const _db = (db ?? getDb()) as unknown as { select: any };
  const limit = Math.min(Math.max(paging?.limit ?? 100, 1), 200);
  const offset = Math.max(paging?.offset ?? 0, 0);

  const rows = (await _db
    .select()
    .from(taskComments)
    .where(eq(taskComments.taskId, taskId))
    .orderBy(taskComments.createdAt, taskComments.id)
    .limit(limit)
    .offset(offset)) as TaskCommentRecord[];

  return rows;
}

export type TaskCommentDTO = {
  id: string;
  taskId: string;
  body: string;
  actor: ActorDTO;
  via?: "librarian";
  createdAt: Date;
};

// Explicit DTO projection at the boundary — rows never serialize verbatim.
export async function toCommentDTOs(
  rows: TaskCommentRecord[],
  db?: Db,
): Promise<TaskCommentDTO[]> {
  const labels = await resolveActorLabels(rows, db);

  return rows.map((row) => ({
    id: row.id,
    taskId: row.taskId,
    body: row.body,
    actor: actorDTO(row, labels),
    ...librarianCommentSource(row.viaOperationId),
    createdAt: row.createdAt,
  }));
}
