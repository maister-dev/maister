import "server-only";

import type { TaskActivityEventKind } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type {
  AgentTargetIdentity,
  AgentTargetWitness,
  ExecutionTarget,
} from "@/lib/tasks/execution-witness-types";

import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import pino from "pino";

import { agentProjectLinks, taskActivity } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "social-activity",
  level: process.env.LOG_LEVEL ?? "info",
});

export type SocialActor =
  | { type: "user"; id: string }
  | { type: "agent"; id: string }
  | { type: "system"; id: null };

export function actorForUserId(userId: string | null | undefined): SocialActor {
  return userId ? { type: "user", id: userId } : { type: "system", id: null };
}

export type TaskActivityInput = {
  taskId: string;
  projectId: string;
  actor: SocialActor;
  eventKind: TaskActivityEventKind;
  payload?: Record<string, unknown>;
  agentTargetWitness?: AgentTargetWitness;
};

type TargetChange = Pick<TaskActivityInput, "taskId" | "projectId" | "actor"> & {
  payload: Readonly<{
    previousTarget: ExecutionTarget;
    nextTarget: ExecutionTarget;
    previousTargetRevision: number;
    nextTargetRevision: number;
  }> & Record<string, unknown>;
};

/** Capture both live identities before detach can remove either link. */
export async function recordTaskTargetActivity(
  tx: Pick<Db, "select" | "insert">,
  input: TargetChange,
): Promise<string> {
  const { previousTarget, nextTarget, previousTargetRevision, nextTargetRevision } =
    input.payload;
  const ids = [previousTarget, nextTarget].flatMap((target) =>
    target.kind === "agent" ? [target.attachmentId] : [],
  );
  const event = { ...input, eventKind: "execution_target_changed" } as const;

  if (!ids.length) return recordTaskActivity(tx, event);

  const links = await tx
    .select({ linkId: agentProjectLinks.id, agentId: agentProjectLinks.agentId })
    .from(agentProjectLinks)
    .where(and(eq(agentProjectLinks.projectId, input.projectId), inArray(agentProjectLinks.id, ids)))
    .orderBy(agentProjectLinks.id)
    .for("share");
  const identity = (target: ExecutionTarget): AgentTargetIdentity | null => {
    if (target.kind !== "agent") return null;
    const link = links.find((row) => row.linkId === target.attachmentId);

    if (!link) {
      log.warn({ taskId: input.taskId, nextTargetRevision }, "assignment identity unavailable");
      throw new MaisterError("CONFLICT", "The task attachment changed during assignment", {
        details: { reason: "binding_changed" },
      });
    }
    return link;
  };

  const id = await recordTaskActivity(tx, {
    ...event,
    agentTargetWitness: {
      version: 1,
      previous: identity(previousTarget),
      next: identity(nextTarget),
      previousTargetRevision,
      nextTargetRevision,
    },
  });

  log.info({ taskId: input.taskId, previousTargetRevision, nextTargetRevision }, "recorded assignment identities");
  return id;
}

async function insertActivity(
  tx: Pick<Db, "insert">,
  input: TaskActivityInput,
  idempotent: boolean,
): Promise<string | null> {
  const id = randomUUID();
  const values = {
    id,
    taskId: input.taskId,
    projectId: input.projectId,
    actorType: input.actor.type,
    actorId: input.actor.id,
    eventKind: input.eventKind,
    payload: input.payload ?? {},
    agentTargetWitness: input.agentTargetWitness,
  };
  const insert = tx.insert(taskActivity).values(values);
  let inserted = true;

  if (idempotent) {
    const rows = await insert
      .onConflictDoNothing()
      .returning({ id: taskActivity.id });

    inserted = rows.length > 0;
  } else {
    await insert;
  }

  log.debug(
    {
      taskId: input.taskId,
      eventKind: input.eventKind,
      actorType: input.actor.type,
      inserted,
    },
    "task activity recorded",
  );

  return inserted ? id : null;
}

// THE ONLY task_activity writer. Domain rule (ADR-078 D7, restated by
// ADR-151): activity rows are written exclusively through this module, by
// either the originating domain transaction or a system-actored async
// consumer/job whose write is idempotent by construction. Route handlers
// never insert directly.
export async function recordTaskActivity(
  tx: Pick<Db, "insert">,
  input: TaskActivityInput,
): Promise<string> {
  return (await insertActivity(tx, input, false)) as string;
}

/**
 * The idempotent variant for a system-actored async consumer (ADR-151).
 *
 * Returns false when a unique backstop collapsed the write — for
 * `agent_summon_suppressed` that is `task_activity_agent_summon_uq`, which
 * makes at-least-once event redelivery a no-op WITHOUT a read-then-write
 * TOCTOU window.
 */
export async function recordTaskActivityOnce(
  tx: Pick<Db, "insert">,
  input: TaskActivityInput,
): Promise<boolean> {
  return (await insertTaskActivityOnce(tx, input)) !== null;
}

/** `recordTaskActivityOnce` that returns the new row id (null when collapsed). */
export async function insertTaskActivityOnce(
  tx: Pick<Db, "insert">,
  input: TaskActivityInput,
): Promise<string | null> {
  return (await insertActivity(tx, input, true)) as string | null;
}
