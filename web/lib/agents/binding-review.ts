import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { splitQualifiedAgentId } from "./effective";

import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockTaskLaunchRowsByTaskIdsForEdit } from "@/lib/tasks/launch-edit";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";

export const bindingReviewSchema = z.strictObject({
  installRevision: z.string().min(1).nullable(),
  linkId: z.string().min(1).nullable(),
  expectedRevision: z.number().int().positive().nullable(),
  schedulesRevision: z.number().int().nonnegative().nullable(),
  impactDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

export type BindingReview = z.infer<typeof bindingReviewSchema>;
export type BindingTarget = Readonly<{ projectId: string; agentId: string }>;
export type BindingImpactSummary = Readonly<{
  guard: BindingReview;
  impacts: string[];
  assignedTaskIds: string[];
  activeAssignedTaskIds: string[];
  terminalAssignedTaskIds: string[];
  armedTaskIds?: readonly string[];
}>;

export function bindingChanged(): never {
  throw new MaisterError(
    "CONFLICT",
    "Reload the agent and review the current impact",
    { details: { reason: "agent_binding_changed" } },
  );
}

export async function readBindingImpacts(
  db: SqlTransaction,
  projectId: string,
  ids: string[],
): Promise<Map<string, BindingImpactSummary>> {
  if (!ids.length) return new Map();
  const { rows } =
    await db.execute(sql`SELECT a.id AS agent_id,i.id AS install,a.enabled,a.quarantined_at,
    l.id,l.link_revision,l.schedules_revision,l.runner_override_id,l.task_participation,l.max_concurrent_runs,
    l.selected_skill_pins,l.tool_authority_override,l.native_subagent_policy,l.delivery_policy_override,
    ARRAY(SELECT s.id FROM agent_schedules s WHERE s.project_id=p.id AND s.agent_id=a.id ORDER BY s.id) AS schedules,
    ARRAY(SELECT t.id FROM agent_trigger_attempts t WHERE t.project_id=p.id AND t.source_agent_id=a.id AND t.settled_at IS NULL ORDER BY t.id) AS attempts,
    ARRAY(SELECT r.id FROM runs r WHERE r.project_id=p.id AND r.source_agent_id=a.id
      AND r.agent_conversation_id IS NULL
      AND r.status IN ('Pending','Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren','Waiting') ORDER BY r.id) AS work,
    ARRAY(SELECT b.id||':'||b.link_revision||':'||b.schedules_revision FROM agent_project_links b
      WHERE b.project_id=p.id AND b.agent_id<>a.id ORDER BY b.id) AS related,
    ARRAY(SELECT tk.id FROM tasks tk WHERE l.id IS NOT NULL AND tk.project_id=p.id AND tk.assigned_agent_link_id=l.id ORDER BY tk.id) AS assigned_tasks,
    ARRAY(SELECT tk.id FROM tasks tk
      WHERE l.id IS NOT NULL
        AND tk.project_id=p.id
        AND tk.assigned_agent_link_id=l.id
        AND (
          EXISTS (
            SELECT 1 FROM runs r
            WHERE r.task_id=tk.id
              AND r.agent_conversation_id IS NULL
              AND (r.execution_role='primary' OR (r.execution_role IS NULL AND r.run_kind='flow'))
              AND (
                r.status IN ('Pending','Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren','Waiting','Review')
                OR EXISTS (
                  SELECT 1 FROM workspaces w
                  WHERE w.run_id=r.id AND w.promotion_state='claiming'
                )
              )
          )
          OR EXISTS (
            SELECT 1 FROM task_launch_intents i2
            WHERE i2.task_id=tk.id
              AND i2.state IN ('queued','preparing','run_bound','held')
          )
          OR EXISTS (
            SELECT 1 FROM task_launch_requests req
            WHERE req.task_id=tk.id
              AND req.policy_version=2
              AND req.reservation_lane='ordinary'
              AND req.state IN ('pending_source','held')
          )
        )
      ORDER BY tk.id) AS active_assigned_tasks,
    ARRAY(SELECT tk.id FROM tasks tk
      WHERE l.id IS NOT NULL
        AND tk.project_id=p.id
        AND tk.assigned_agent_link_id=l.id
        AND tk.status='Done'
      ORDER BY tk.id) AS terminal_assigned_tasks
    FROM projects p JOIN agents a ON a.id IN (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`,`,
    )})
    LEFT JOIN project_package_attachments pin ON pin.project_id=p.id AND pin.package_name=a.package_name
    LEFT JOIN package_installs i ON i.id=pin.package_install_id
    LEFT JOIN agent_project_links l ON l.project_id=p.id AND l.agent_id=a.id
    WHERE p.id=${projectId} AND p.archived_at IS NULL`);

  return new Map(
    rows.map((row) => {
      const agentId = z.string().parse(row.agent_id);
      const assignedTaskIds = z.array(z.string()).parse(row.assigned_tasks);
      const activeAssignedTaskIds = z
        .array(z.string())
        .parse(row.active_assigned_tasks);
      const activeSet = new Set(activeAssignedTaskIds);
      const terminalAssignedTaskIds = z
        .array(z.string())
        .parse(row.terminal_assigned_tasks)
        .filter((id) => !activeSet.has(id));
      const guard = bindingReviewSchema.parse({
        installRevision: row.install,
        linkId: row.id,
        expectedRevision: row.link_revision,
        schedulesRevision: row.schedules_revision,
        impactDigest: contentDigest({ projectId, agentId, row }),
      });
      const impacts = [
        ...["schedules", "attempts", "work", "related"].map(
          (k) => k + "=" + z.array(z.string()).parse(row[k]).length,
        ),
        `assigned_tasks=${assignedTaskIds.length}`,
        `active_assigned_tasks=${activeAssignedTaskIds.length}`,
      ];

      return [
        agentId,
        {
          guard,
          impacts,
          assignedTaskIds,
          activeAssignedTaskIds,
          terminalAssignedTaskIds,
        },
      ] as const;
    }),
  );
}

export async function readBindingImpact(
  db: SqlTransaction,
  { projectId, agentId }: BindingTarget,
): Promise<BindingImpactSummary> {
  const current = (await readBindingImpacts(db, projectId, [agentId])).get(
    agentId,
  );

  if (!current) bindingChanged();

  return current;
}

/**
 * Reserve assigned tasks with advisory locks strictly AFTER `projects FOR NO KEY UPDATE`.
 * Row-level locks (`runs -> intents/requests -> tasks -> agents -> agent_project_links ->
 * agent_schedules`) follow inside `lockBindingImpact` in canonical lock order
 * (`projects -> lockTaskLaunchReservation -> runs -> intents/requests -> tasks ->
 * agents -> agent_project_links -> agent_schedules`).
 */
export async function reserveDetachTasks(
  tx: SqlTransaction,
  { projectId, agentId }: BindingTarget,
): Promise<readonly string[]> {
  const { rows } = await tx.execute(sql`
    SELECT tk.id
      FROM tasks tk
      JOIN agent_project_links l
        ON l.id = tk.assigned_agent_link_id
       AND l.project_id = tk.project_id
     WHERE l.project_id = ${projectId}
       AND l.agent_id = ${agentId}
     ORDER BY tk.id
  `);
  const taskIds = rows.map((row) => z.string().parse(row.id));

  for (const taskId of taskIds)
    await lockTaskLaunchReservation(tx as Db, taskId);

  return taskIds;
}

async function readArmedAgentTaskIds(
  tx: SqlTransaction,
  { projectId, agentId }: BindingTarget,
): Promise<readonly string[]> {
  const { rows } = await tx.execute(sql`
    SELECT tk.id
      FROM tasks tk
      JOIN agent_project_links l
        ON l.id = tk.assigned_agent_link_id
       AND l.project_id = tk.project_id
     WHERE l.project_id = ${projectId}
       AND l.agent_id = ${agentId}
       AND tk.status IN ('Backlog', 'InFlight')
       AND tk.launch_mode = 'auto'
     ORDER BY tk.id
  `);

  return rows.map((row) => z.string().parse(row.id));
}

async function reserveDisarmTasks(
  tx: SqlTransaction,
  target: BindingTarget,
): Promise<readonly string[]> {
  const taskIds = await readArmedAgentTaskIds(tx, target);

  for (const taskId of taskIds)
    await lockTaskLaunchReservation(tx as Db, taskId);

  return taskIds;
}

export async function lockBindingImpact(
  tx: SqlTransaction,
  target: BindingTarget,
  expected?: BindingReview,
  options?: Readonly<{
    lockMode?: "update" | "disarm" | "detach";
    reservedTaskIds?: readonly string[];
  }>,
): Promise<BindingImpactSummary> {
  const { projectId, agentId } = target;
  const { packageName } = splitQualifiedAgentId(agentId);
  const lockMode = options?.lockMode ?? "update";

  // Canonical lock order: acquire projects FOR NO KEY UPDATE BEFORE any task
  // reservation advisory lock or task/link row lock.
  await tx.execute(
    sql`SELECT id FROM projects WHERE id=${projectId} FOR NO KEY UPDATE`,
  );

  const preLockedTaskIds =
    lockMode === "detach"
      ? (options?.reservedTaskIds ?? (await reserveDetachTasks(tx, target)))
      : null;
  const preLockedArmedTaskIds =
    lockMode === "disarm" ? await reserveDisarmTasks(tx, target) : null;

  if (preLockedTaskIds && preLockedTaskIds.length > 0) {
    await lockTaskLaunchRowsByTaskIdsForEdit(
      tx as Db,
      preLockedTaskIds.map((id) => ({ id, projectId })),
    );
    await tx.execute(
      sql`SELECT id FROM tasks WHERE project_id = ${projectId} AND id = ANY(${sql.param([...preLockedTaskIds])}::text[]) ORDER BY id FOR UPDATE`,
    );
  } else if (preLockedArmedTaskIds && preLockedArmedTaskIds.length > 0) {
    await tx.execute(
      sql`SELECT id FROM tasks WHERE project_id = ${projectId} AND id = ANY(${sql.param([...preLockedArmedTaskIds])}::text[]) ORDER BY id FOR UPDATE`,
    );
  }
  await tx.execute(sql`SELECT id FROM agents WHERE id=${agentId} FOR SHARE`);
  await tx.execute(sql`SELECT pin.id FROM project_package_attachments pin JOIN package_installs i ON i.id=pin.package_install_id
    WHERE pin.project_id=${projectId} AND pin.package_name=${packageName} FOR SHARE OF pin,i`);
  await tx.execute(
    lockMode === "detach"
      ? sql`SELECT id FROM agent_project_links WHERE project_id=${projectId} AND agent_id=${agentId} FOR UPDATE`
      : sql`SELECT id FROM agent_project_links WHERE project_id=${projectId} AND agent_id=${agentId} FOR NO KEY UPDATE`,
  );
  await tx.execute(
    sql`SELECT id FROM agent_schedules WHERE project_id=${projectId} AND agent_id=${agentId} ORDER BY id FOR UPDATE`,
  );
  const current = await readBindingImpact(tx, target);

  if (
    preLockedTaskIds !== null &&
    (preLockedTaskIds.length !== current.assignedTaskIds.length ||
      preLockedTaskIds.some((id, idx) => id !== current.assignedTaskIds[idx]))
  ) {
    bindingChanged();
  }

  if (preLockedArmedTaskIds !== null) {
    const liveArmedTaskIds = await readArmedAgentTaskIds(tx, target);

    if (
      preLockedArmedTaskIds.length !== liveArmedTaskIds.length ||
      preLockedArmedTaskIds.some((id, idx) => id !== liveArmedTaskIds[idx])
    ) {
      bindingChanged();
    }
  }

  if (expected && contentDigest(current.guard) !== contentDigest(expected))
    bindingChanged();

  return preLockedArmedTaskIds !== null
    ? { ...current, armedTaskIds: preLockedArmedTaskIds }
    : current;
}
