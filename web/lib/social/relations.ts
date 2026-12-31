import "server-only";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { recordTaskActivity, type SocialActor } from "@/lib/social/activity";

// FIXME(any): dual drizzle-orm peer-dep variants (matches lib/services/tasks.ts).
const { projects, taskRelations, tasks } = schemaModule as unknown as Record<
  string,
  any
>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "social-relations",
  level: process.env.LOG_LEVEL ?? "info",
});

export type TaskRelationKind =
  "blocks" | "depends_on" | "parent_of" | "requires" | "duplicate_of";

export type KeyRef = { taskId: string; key: string; number: number };

// ADR-121 §4.6: only these kinds gate execution, so only they can deadlock — a
// cycle among them is refused at write time. `parent_of`/`duplicate_of` are
// non-gating and never checked.
export const GATING_RELATION_KINDS = [
  "blocks",
  "depends_on",
  "requires",
] as const;

function isGatingKind(kind: TaskRelationKind): boolean {
  return (GATING_RELATION_KINDS as readonly string[]).includes(kind);
}

// Normalize a gating relation to a single directed PRECEDENCE edge `pred → succ`
// (pred must finish before succ). `blocks(from,to)` ⇒ from precedes to; both
// `depends_on(from,to)` and `requires(from,to)` ⇒ to precedes from. This collapses
// `blocks` and its inverse `depends_on` onto one directed graph (§4.6).
function precedenceEdge(
  kind: TaskRelationKind,
  fromTaskId: string,
  toTaskId: string,
): { pred: string; succ: string } {
  if (kind === "blocks") return { pred: fromTaskId, succ: toTaskId };

  return { pred: toTaskId, succ: fromTaskId };
}

// ONE platform-wide advisory lock for EVERY gating-kind insert (ADR-155 D1),
// not a per-project lock and not a sorted per-project pair. Pairwise locking
// only serializes cycles of length <= 3, where every edge pair shares an
// endpoint project. A 4-cycle A→B→C→D→A escapes it: edges AB and CD lock
// disjoint project sets and commit concurrently, then BC and DA lock the
// disjoint sets {B,C} and {D,A} — BC's BFS needs the uncommitted D→A and DA's
// needs the uncommitted B→C, so both pass and the cycle is permanent. Relation
// creation is human/agent paced, so platform-wide serialization of a
// sub-millisecond BFS costs nothing. Held until the top-level tx ends.
// The namespace constant keeps this lock space disjoint from the scheduler.
const RELATION_LOCK_NAMESPACE = 0x7461736b;

// The gating graph is platform-global once relations may cross projects, so the
// traversal needs a hard bound. On breach we REFUSE: a false refusal is visible
// and recoverable, a missed cycle deadlocks every gated task in it forever.
export const GATING_BFS_MAX_NODES = 5000;

async function takeGatingRelationLock(tx: any): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${RELATION_LOCK_NAMESPACE}::int, 0::int)`,
  );
}

type GatingCycleCheck = {
  verdict: "clear" | "cycle" | "too_large";
  visited: number;
  rounds: number;
};

// Does adding the precedence edge `pred → succ` close a cycle? It does iff `succ`
// can ALREADY reach `pred` over the existing gating graph, which spans every
// project (ADR-155). The BFS runs INSIDE the insert tx after the advisory lock
// so the read sees a serialized, committed graph.
async function checkGatingCycle(
  tx: any,
  pred: string,
  succ: string,
): Promise<GatingCycleCheck> {
  const visited = new Set<string>();
  let frontier: string[] = [succ];
  let rounds = 0;

  while (frontier.length > 0) {
    // `visited` has not yet absorbed this frontier, so the counters undercount
    // by one level on the cycle path — they are diagnostics, never a decision.
    if (frontier.includes(pred))
      return { verdict: "cycle", visited: visited.size, rounds };

    const fresh = frontier.filter((n) => !visited.has(n));

    for (const n of fresh) visited.add(n);
    if (fresh.length === 0) break;

    if (visited.size > GATING_BFS_MAX_NODES)
      return { verdict: "too_large", visited: visited.size, rounds };

    rounds += 1;

    // Precedence successors: blocks(from→to) advances from→to; depends_on/requires
    // (from→to) advance to→from.
    const forward = (await tx
      .select({ succ: taskRelations.toTaskId })
      .from(taskRelations)
      .where(
        and(
          eq(taskRelations.kind, "blocks"),
          inArray(taskRelations.fromTaskId, fresh),
        ),
      )) as Array<{ succ: string }>;

    const reverse = (await tx
      .select({ succ: taskRelations.fromTaskId })
      .from(taskRelations)
      .where(
        and(
          inArray(taskRelations.kind, ["depends_on", "requires"]),
          inArray(taskRelations.toTaskId, fresh),
        ),
      )) as Array<{ succ: string }>;

    frontier = [...forward, ...reverse]
      .map((r) => r.succ)
      .filter((n) => !visited.has(n));
  }

  return { verdict: "clear", visited: visited.size, rounds };
}

type RelationEnd = {
  id: string;
  projectId: string;
  number: number;
  taskKey: string;
};

async function resolveEnds(
  db: any,
  fromTaskId: string,
  toTaskId: string,
): Promise<{ from: RelationEnd; to: RelationEnd }> {
  const rows = (await db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      number: tasks.number,
      taskKey: projects.taskKey,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(inArray(tasks.id, [fromTaskId, toTaskId]))) as RelationEnd[];

  const from = rows.find((r) => r.id === fromTaskId);
  const to = rows.find((r) => r.id === toTaskId);

  if (!from || !to) {
    throw new MaisterError(
      "PRECONDITION",
      `relation endpoint task not found: ${!from ? fromTaskId : toTaskId}`,
    );
  }

  return { from, to };
}

export async function addTaskRelation(
  input: {
    projectId: string;
    fromTaskId: string;
    kind: TaskRelationKind;
    toTaskId: string;
    actor: SocialActor;
    viaOperationId?: string;
  },
  db?: Db,
): Promise<{ created: boolean }> {
  const _db = db ?? getDb();

  if (input.fromTaskId === input.toTaskId) {
    throw new MaisterError("CONFIG", "a task cannot relate to itself");
  }

  const { from, to } = await resolveEnds(_db, input.fromTaskId, input.toTaskId);

  // ADR-155 D3: the row is owned by the FROM-task's project; the to-end may
  // live in a different project. Supersedes ADR-083 clause 4's Stage-1
  // same-project restriction (a cross-table CHECK cannot express either rule,
  // so the domain layer enforces it).
  if (from.projectId !== input.projectId) {
    throw new MaisterError(
      "CONFIG",
      "a relation must be owned by the from-task's project",
    );
  }

  const crossProject = from.projectId !== to.projectId;

  const created = await (_db as any).transaction(async (tx: any) => {
    // ADR-121 §4.6 + ADR-155 D1/D2: refuse a gating-kind edge that would close a
    // cycle, evaluated INSIDE the tx under the platform-wide advisory lock (no
    // TOCTOU, INV-6).
    if (isGatingKind(input.kind)) {
      await takeGatingRelationLock(tx);

      const { pred, succ } = precedenceEdge(
        input.kind,
        input.fromTaskId,
        input.toTaskId,
      );

      log.debug(
        {
          fromProjectId: from.projectId,
          toProjectId: to.projectId,
          crossProject,
          kind: input.kind,
        },
        "relation cycle-check starting",
      );

      const check = await checkGatingCycle(tx, pred, succ);

      if (check.verdict === "too_large") {
        log.warn(
          {
            from: input.fromTaskId,
            fromProjectId: from.projectId,
            kind: input.kind,
            to: input.toTaskId,
            toProjectId: to.projectId,
            visited: check.visited,
            cap: GATING_BFS_MAX_NODES,
          },
          "relation refused: gating graph too large to verify",
        );
        throw new MaisterError(
          "CONFLICT",
          `gating graph too large to verify (> ${GATING_BFS_MAX_NODES} nodes)`,
          { details: { reason: "dependency_graph_too_large" } },
        );
      }

      if (check.verdict === "cycle") {
        log.warn(
          {
            from: input.fromTaskId,
            fromProjectId: from.projectId,
            kind: input.kind,
            to: input.toTaskId,
            toProjectId: to.projectId,
          },
          "relation cycle refused",
        );
        throw new MaisterError(
          "CONFLICT",
          `relation would close a dependency cycle (${input.kind})`,
        );
      }

      log.debug(
        {
          from: input.fromTaskId,
          kind: input.kind,
          to: input.toTaskId,
          visited: check.visited,
          frontierRounds: check.rounds,
        },
        "relation cycle-check passed",
      );
    }

    const inserted = await tx
      .insert(taskRelations)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        fromTaskId: input.fromTaskId,
        kind: input.kind,
        toTaskId: input.toTaskId,
        actorType: input.actor.type,
        actorId: input.actor.id,
      })
      .onConflictDoNothing()
      .returning({ id: taskRelations.id });

    if (inserted.length === 0) {
      // Duplicate — idempotent no-op, existing state returned, no activity.
      return false;
    }

    await recordTaskActivity(tx, {
      taskId: input.fromTaskId,
      projectId: input.projectId,
      actor: input.actor,
      eventKind: "relation_added",
      payload: {
        kind: input.kind,
        fromTaskId: from.id,
        toTaskId: to.id,
        fromRef: `${from.taskKey}-${from.number}`,
        toRef: `${to.taskKey}-${to.number}`,
        ...(input.viaOperationId
          ? { viaOperationId: input.viaOperationId }
          : {}),
      },
    });

    return true;
  });

  log.info(
    {
      fromTaskId: input.fromTaskId,
      kind: input.kind,
      toTaskId: input.toTaskId,
      actor: input.actor.type,
      created,
    },
    "relation added",
  );

  return { created };
}

export async function removeTaskRelation(
  input: {
    projectId: string;
    fromTaskId: string;
    kind: TaskRelationKind;
    toTaskId: string;
    actor: SocialActor;
    viaOperationId?: string;
    // ADR-156: when set, the delete matches ONLY a relation this exact actor
    // authored. The cross-project reach grant is justified by "an agent may
    // remove the edge it created" — without this the same grant would let an
    // outside agent drop ANY edge in the target project, and a dropped
    // `blocks`/`requires` silently un-gates that project's launches.
    //
    // Expressed as extra AND-terms on the DELETE's own WHERE rather than a
    // preceding SELECT: a check-then-act would race a concurrent re-author,
    // and 0 rows deleted already means "no such relation" to every caller.
    onlyAuthoredBy?: { actorType: "agent"; actorId: string };
  },
  db?: Db,
): Promise<{ removed: boolean }> {
  const _db = db ?? getDb();
  const { from, to } = await resolveEnds(_db, input.fromTaskId, input.toTaskId);

  const removed = await (_db as any).transaction(async (tx: any) => {
    const deleted = await tx
      .delete(taskRelations)
      .where(
        and(
          eq(taskRelations.fromTaskId, input.fromTaskId),
          eq(taskRelations.kind, input.kind),
          eq(taskRelations.toTaskId, input.toTaskId),
          ...(input.onlyAuthoredBy
            ? [
                eq(taskRelations.actorType, input.onlyAuthoredBy.actorType),
                eq(taskRelations.actorId, input.onlyAuthoredBy.actorId),
              ]
            : []),
        ),
      )
      .returning({ id: taskRelations.id });

    if (deleted.length === 0) {
      return false;
    }

    await recordTaskActivity(tx, {
      taskId: input.fromTaskId,
      projectId: input.projectId,
      actor: input.actor,
      eventKind: "relation_removed",
      payload: {
        kind: input.kind,
        fromTaskId: from.id,
        toTaskId: to.id,
        fromRef: `${from.taskKey}-${from.number}`,
        toRef: `${to.taskKey}-${to.number}`,
        ...(input.viaOperationId
          ? { viaOperationId: input.viaOperationId }
          : {}),
      },
    });

    return true;
  });

  log.info(
    {
      fromTaskId: input.fromTaskId,
      kind: input.kind,
      toTaskId: input.toTaskId,
      actor: input.actor.type,
      removed,
    },
    "relation removed",
  );

  return { removed };
}

// Blocking predicate (ADR-078 D5): task T is relation-blocked iff there is a
// relation (X blocks T) or (T depends_on Y) whose counterpart task status is
// Backlog or InFlight — Done AND Abandoned both release. parent_of never gates.
// M37 (ADR-098): (T requires Y) is SUCCESS-GATED — Y blocks T unless Y is Done
// (Failed/Abandoned keep T blocked, unlike depends_on), so an auto-DAG only
// releases a dependent on a successful dependency.
export const openRelationBlockerEdges = sql`
  SELECT r.to_task_id AS task_id, b.id AS blocker_id, b.number, b.project_id
  FROM task_relations r JOIN tasks b ON b.id = r.from_task_id
  WHERE r.kind = 'blocks' AND b.status IN ('Backlog', 'InFlight')
  UNION ALL
  SELECT r.from_task_id AS task_id, b.id AS blocker_id, b.number, b.project_id
  FROM task_relations r JOIN tasks b ON b.id = r.to_task_id
  WHERE (r.kind = 'depends_on' AND b.status IN ('Backlog', 'InFlight'))
     OR (r.kind = 'requires' AND b.status <> 'Done')
`;

/** Browser projections may name a related task only while the reader can open its project. */
export function visibleRelationProject(projectId: string, viewerId?: string): SQL {
  const project = schemaModule.projects;

  if (!viewerId) return eq(project.id, projectId);

  return sql`(${project.id} = ${projectId} OR (
    ${project.archivedAt} IS NULL AND EXISTS (
      SELECT 1 FROM users u WHERE u.id = ${viewerId} AND u.account_status = 'active'
        AND (u.role = 'admin' OR EXISTS (
          SELECT 1 FROM project_members pm WHERE pm.project_id = ${project.id} AND pm.user_id = u.id
        ))
    )
  ))`;
}

/** Filter before counting or paging. Removed edges still name their original target. */
export function visibleRelationActivity(visibleProject: SQL): SQL {
  const { taskActivity } = schemaModule;

  return sql`(${taskActivity.eventKind} NOT IN ('relation_added', 'relation_removed') OR EXISTS (
    SELECT 1 FROM tasks related JOIN projects ON projects.id = related.project_id
    WHERE related.id = ${taskActivity.payload}->>'toTaskId' AND ${visibleProject}
  ))`;
}

/** Map membership gates launch. Only the array contents may be disclosed to
 * the specified viewer, so a blocked task can have an empty array. */
export async function getOpenRelationBlockers(
  taskIds: string[],
  db?: Db,
  visibleProject?: SQL,
): Promise<Map<string, KeyRef[]>> {
  const blockers = new Map<string, KeyRef[]>();

  if (taskIds.length === 0) return blockers;

  const client: Pick<ReturnType<typeof getDb>, "select"> = db ?? getDb();
  const rows = await client
    .select({
      taskId: sql<string>`edge.task_id`,
      blockerId: sql<string>`edge.blocker_id`,
      number: sql<number>`edge.number`,
      key: schemaModule.projects.taskKey,
    })
    .from(sql`(${openRelationBlockerEdges}) AS edge`)
    .leftJoin(
      schemaModule.projects,
      and(sql`${schemaModule.projects.id} = edge.project_id`, visibleProject),
    )
    .where(sql`edge.task_id = ANY(${sql.param(taskIds)}::text[])`);

  for (const row of rows) {
    const list = blockers.get(row.taskId) ?? [];

    if (row.key !== null && !list.some((b) => b.taskId === row.blockerId)) {
      list.push({ taskId: row.blockerId, key: row.key, number: row.number });
    }
    blockers.set(row.taskId, list);
  }

  if (visibleProject && blockers.size > 0) {
    log.debug({ tasksBlocked: blockers.size }, "[FIX:V12] applied viewer access to blocker references");
  }
  return blockers;
}

export type TaskRelationView = {
  id: string;
  direction: "out" | "in";
  kind: TaskRelationKind;
  other: {
    taskId: string;
    // ADR-156: the counterpart's OWNING project. A cross-project relation puts a
    // foreign task's title and status in this view, so every caller that
    // projects it onto a wire must be able to tell which rows are foreign and
    // authorize (or redact) them. Without this field that check is impossible.
    projectId: string;
    key: string;
    number: number;
    title: string;
    status: string;
  };
};

export async function getTaskRelations(
  taskId: string,
  db?: Db,
  visibleProject?: SQL,
): Promise<TaskRelationView[]> {
  const _db = (db ?? getDb()) as unknown as { select: any };

  const outgoing = (await _db
    .select({
      id: taskRelations.id,
      kind: taskRelations.kind,
      otherId: tasks.id,
      otherProjectId: tasks.projectId,
      number: tasks.number,
      key: projects.taskKey,
      title: tasks.title,
      status: tasks.status,
    })
    .from(taskRelations)
    .innerJoin(tasks, eq(taskRelations.toTaskId, tasks.id))
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(taskRelations.fromTaskId, taskId), visibleProject))) as Array<any>;

  const incoming = (await _db
    .select({
      id: taskRelations.id,
      kind: taskRelations.kind,
      otherId: tasks.id,
      otherProjectId: tasks.projectId,
      number: tasks.number,
      key: projects.taskKey,
      title: tasks.title,
      status: tasks.status,
    })
    .from(taskRelations)
    .innerJoin(tasks, eq(taskRelations.fromTaskId, tasks.id))
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(taskRelations.toTaskId, taskId), visibleProject))) as Array<any>;

  const view =
    (direction: "out" | "in") =>
    (row: any): TaskRelationView => ({
      id: row.id,
      direction,
      kind: row.kind,
      other: {
        taskId: row.otherId,
        projectId: row.otherProjectId,
        key: row.key,
        number: row.number,
        title: row.title,
        status: row.status,
      },
    });

  return [...outgoing.map(view("out")), ...incoming.map(view("in"))];
}

export async function getTaskRelationsByTaskIds(
  taskIds: string[],
  db?: Db,
): Promise<Map<string, TaskRelationView[]>> {
  const relationsByTask = new Map<string, TaskRelationView[]>();

  if (taskIds.length === 0) return relationsByTask;

  const _db = (db ?? getDb()) as unknown as { select: any };

  const outgoing = (await _db
    .select({
      taskId: taskRelations.fromTaskId,
      id: taskRelations.id,
      kind: taskRelations.kind,
      otherId: tasks.id,
      otherProjectId: tasks.projectId,
      number: tasks.number,
      key: projects.taskKey,
      title: tasks.title,
      status: tasks.status,
    })
    .from(taskRelations)
    .innerJoin(tasks, eq(taskRelations.toTaskId, tasks.id))
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(inArray(taskRelations.fromTaskId, taskIds))) as Array<any>;

  const incoming = (await _db
    .select({
      taskId: taskRelations.toTaskId,
      id: taskRelations.id,
      kind: taskRelations.kind,
      otherId: tasks.id,
      otherProjectId: tasks.projectId,
      number: tasks.number,
      key: projects.taskKey,
      title: tasks.title,
      status: tasks.status,
    })
    .from(taskRelations)
    .innerJoin(tasks, eq(taskRelations.fromTaskId, tasks.id))
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(inArray(taskRelations.toTaskId, taskIds))) as Array<any>;

  function pushRelation(
    row: any,
    direction: TaskRelationView["direction"],
  ): void {
    const list = relationsByTask.get(row.taskId) ?? [];

    list.push({
      id: row.id,
      direction,
      kind: row.kind,
      other: {
        taskId: row.otherId,
        projectId: row.otherProjectId,
        key: row.key,
        number: row.number,
        title: row.title,
        status: row.status,
      },
    });
    relationsByTask.set(row.taskId, list);
  }

  for (const row of outgoing) pushRelation(row, "out");
  for (const row of incoming) pushRelation(row, "in");

  return relationsByTask;
}
