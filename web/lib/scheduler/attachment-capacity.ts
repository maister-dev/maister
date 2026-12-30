import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { SQL } from "drizzle-orm";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { agentProjectLinks, runs, taskLaunchIntents } from "@/lib/db/schema";
import { SLOT_HOLDING_RUN_STATUSES } from "@/lib/runs/run-status-sets";

const log = pino({
  name: "attachment-capacity",
  level: process.env.LOG_LEVEL ?? "info",
});

export const ATTACHMENT_CAPACITY_WAIT_REASON =
  "launch_attachment_capacity_wait" as const;

export type AttachmentCapacityTarget = Readonly<{
  id: string;
  projectId: string;
  agentId: string;
  maxConcurrentRuns: number | null;
}>;

export type AttachmentCapacitySnapshot = Readonly<{
  linkId: string;
  projectId: string;
  agentId: string;
  limit: number | null;
  used: number;
  ownDebit: number;
  effectiveUsed: number;
  available: boolean;
}>;

export type AttachmentDebitExclusion = Readonly<{
  excludeRunId?: string | null;
  excludeIntentId?: string | null;
}>;

type CapacityQueryDb = Pick<Db, "select" | "execute">;

function slotHoldingStatusesSql(): SQL {
  return sql.join(
    SLOT_HOLDING_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
}

/**
 * Resolve the active `agent_project_links` row governing a project standalone
 * agent Run. Graph nodes (`run_kind !== 'agent'`), installation sessions
 * (`project_id IS NULL`), and company runs (`company_id IS NOT NULL`) have
 * separate owners and return `null`.
 */
export async function resolveAttachmentForRun(
  db: CapacityQueryDb,
  run: Readonly<{
    runKind: string;
    companyId: string | null;
    projectId: string | null;
    agentLinkId?: string | null;
    agentConversationId?: string | null;
    sourceAgentId?: string | null;
    agentId?: string | null;
  }>,
): Promise<AttachmentCapacityTarget | null> {
  if (
    run.runKind !== "agent" ||
    run.companyId !== null ||
    run.projectId === null
  ) {
    return null;
  }

  // A private turn cannot acquire the replacement attachment by name.
  if (
    run.agentConversationId != null &&
    (!run.agentLinkId || !run.sourceAgentId)
  )
    return null;

  if (run.agentLinkId) {
    const [byId] = await db
      .select({
        id: agentProjectLinks.id,
        projectId: agentProjectLinks.projectId,
        agentId: agentProjectLinks.agentId,
        maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
      })
      .from(agentProjectLinks)
      .where(
        and(
          eq(agentProjectLinks.id, run.agentLinkId),
          eq(agentProjectLinks.projectId, run.projectId),
          run.agentConversationId != null && run.sourceAgentId
            ? and(
                eq(agentProjectLinks.enabled, true),
                eq(agentProjectLinks.agentId, run.sourceAgentId),
              )
            : undefined,
        ),
      )
      .limit(1);

    return byId ?? null;
  }

  const qualifiedAgentId = run.sourceAgentId ?? run.agentId ?? null;

  if (!qualifiedAgentId) return null;

  const [byAgent] = await db
    .select({
      id: agentProjectLinks.id,
      projectId: agentProjectLinks.projectId,
      agentId: agentProjectLinks.agentId,
      maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
    })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, run.projectId),
        eq(agentProjectLinks.agentId, qualifiedAgentId),
      ),
    )
    .limit(1);

  return byAgent ?? null;
}

/**
 * Resolve the active `agent_project_links` row governing an agent
 * `task_launch_intents` record. Flow intents return `null`.
 */
export async function resolveAttachmentForIntent(
  db: CapacityQueryDb,
  intent: Pick<
    typeof taskLaunchIntents.$inferSelect,
    "projectId" | "agentLinkId" | "executionWitness" | "settingsSnapshot"
  >,
): Promise<AttachmentCapacityTarget | null> {
  if (intent.settingsSnapshot.kind !== "agent") return null;

  const attributedLinkId =
    intent.agentLinkId ??
    intent.executionWitness?.attachmentId ??
    (intent.settingsSnapshot.version === 2
      ? (intent.settingsSnapshot.agentSnapshot?.linkId ?? null)
      : null);

  if (attributedLinkId) {
    const [byId] = await db
      .select({
        id: agentProjectLinks.id,
        projectId: agentProjectLinks.projectId,
        agentId: agentProjectLinks.agentId,
        maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
      })
      .from(agentProjectLinks)
      .where(
        and(
          eq(agentProjectLinks.id, attributedLinkId),
          eq(agentProjectLinks.projectId, intent.projectId),
        ),
      )
      .limit(1);

    return byId ?? null;
  }

  const qualifiedAgentId = intent.settingsSnapshot.agentId;

  if (!qualifiedAgentId) return null;

  const [byAgent] = await db
    .select({
      id: agentProjectLinks.id,
      projectId: agentProjectLinks.projectId,
      agentId: agentProjectLinks.agentId,
      maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
    })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, intent.projectId),
        eq(agentProjectLinks.agentId, qualifiedAgentId),
      ),
    )
    .limit(1);

  return byAgent ?? null;
}

/**
 * Resolve an attachment directly by `(projectId, agentId)` for pre-insert
 * taskless/trigger admission checks.
 */
export async function resolveAttachmentByProjectAgent(
  db: CapacityQueryDb,
  projectId: string,
  agentId: string,
): Promise<AttachmentCapacityTarget | null> {
  const [link] = await db
    .select({
      id: agentProjectLinks.id,
      projectId: agentProjectLinks.projectId,
      agentId: agentProjectLinks.agentId,
      maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
    })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, projectId),
        eq(agentProjectLinks.agentId, agentId),
      ),
    )
    .limit(1);

  return link ?? null;
}

/**
 * Taskless admission reserves a host before the agent becomes live. A task
 * launch has a preparation debit of its own and must never be counted here.
 * If a cap was lowered with multiple pending owners, let the oldest reserved
 * owners advance first instead of making them wait on each other.
 */
function pendingStandaloneReservations(
  link: Readonly<{ id: SQL; projectId: SQL; agentId: SQL }>,
  candidateId?: SQL,
): SQL {
  const rank = candidateId
    ? sql`NOT EXISTS (
        SELECT 1 FROM runs candidate
        JOIN execution_host_slot_reservations owned ON owned.assignment_id = candidate.execution_assignment_id
        WHERE candidate.id = ${candidateId} AND candidate.status = 'Pending'
          AND candidate.task_launch_intent_id IS NULL
          AND (owned.reserved_at, owned.assignment_id) <= (slot.reserved_at, slot.assignment_id)
      )`
    : sql`TRUE`;

  return sql`
    SELECT pending.id, ${rank} AS ahead
    FROM execution_host_slot_reservations slot
    JOIN execution_assignments assignment ON assignment.id = slot.assignment_id
    JOIN runs pending ON pending.id = assignment.run_id AND pending.execution_assignment_id = assignment.id
    WHERE assignment.state = 'active'
      AND pending.status = 'Pending' AND pending.run_kind = 'agent'
      AND pending.company_id IS NULL AND pending.task_launch_intent_id IS NULL
      AND pending.project_id = ${link.projectId}
      AND (pending.agent_link_id = ${link.id} OR (
        pending.agent_link_id IS NULL AND coalesce(pending.source_agent_id, pending.agent_id) = ${link.agentId}
      ))
  `;
}

/**
 * Single-debit attachment slot counter (DTA-10, DTA-11).
 *
 * Counts:
 *  1. Live slot-holding project standalone agent runs attributed to `link.id`
 *     plus legacy unstamped (`agent_link_id IS NULL`) runs matching
 *     `(link.projectId, link.agentId)` conservatively without relabeling.
 *  2. In-flight agent task launch preparation slots (`state = 'preparing'` or
 *     `state = 'run_bound' AND dispatch_committed_at IS NULL AND bound.status = 'Pending'`)
 *     attributed to `link.id` or conservatively to legacy unstamped intents.
 *  3. Host-reserved Pending standalone runs, ordered by reservation on transition.
 *
 * Subtracts `ownDebit` (0 or 1) when an existing run or intent is transitioning
 * (e.g., `preparing -> run_bound -> Running`, or a live-debited persistent turn)
 * so one owner is never double-debited across its own handoff.
 */
export async function countAttachmentSlotUsage(
  db: CapacityQueryDb,
  link: Readonly<{ id: string; projectId: string; agentId: string }>,
  exclusion: AttachmentDebitExclusion = {},
): Promise<{ used: number; ownDebit: number; effectiveUsed: number }> {
  const holding = slotHoldingStatusesSql();
  const excludeRunId = exclusion.excludeRunId ?? null;
  const excludeIntentId = exclusion.excludeIntentId ?? null;

  const { rows } = await db.execute<{
    pending_runs: number;
    own_pending: number;
    pending_ahead: number;
    stamped_runs: number;
    legacy_runs: number;
    stamped_intents: number;
    legacy_intents: number;
    own_run_debit: number;
    own_intent_debit: number;
  }>(sql`
    WITH pending_slots AS (
      ${pendingStandaloneReservations({
        id: sql`${link.id}`, projectId: sql`${link.projectId}`, agentId: sql`${link.agentId}`,
      }, excludeRunId ? sql`${excludeRunId}` : undefined)}
    )
    SELECT
      (SELECT count(*)::int FROM pending_slots) AS pending_runs,
      (SELECT count(*)::int FROM pending_slots WHERE id = ${excludeRunId}) AS own_pending,
      (SELECT count(*)::int FROM pending_slots WHERE ahead) AS pending_ahead,
      (
        SELECT count(*)::int
        FROM runs r
        WHERE r.run_kind = 'agent'
          AND r.company_id IS NULL
          AND r.agent_link_id = ${link.id}
          AND r.status IN (${holding})
      ) AS stamped_runs,
      (
        SELECT count(*)::int
        FROM runs r
        WHERE r.run_kind = 'agent'
          AND r.company_id IS NULL
          AND r.agent_link_id IS NULL
          AND r.project_id = ${link.projectId}
          AND coalesce(r.source_agent_id, r.agent_id) = ${link.agentId}
          AND r.status IN (${holding})
      ) AS legacy_runs,
      (
        SELECT count(*)::int
        FROM task_launch_intents i
        LEFT JOIN runs bound ON bound.id = i.run_id
        WHERE i.preparation_identity IS NOT NULL
          AND i.agent_link_id = ${link.id}
          AND (
            i.state = 'preparing'
            OR (
              i.state = 'run_bound'
              AND i.dispatch_committed_at IS NULL
              AND bound.status = 'Pending'
            )
          )
      ) AS stamped_intents,
      (
        SELECT count(*)::int
        FROM task_launch_intents i
        LEFT JOIN runs bound ON bound.id = i.run_id
        WHERE i.preparation_identity IS NOT NULL
          AND i.agent_link_id IS NULL
          AND i.settings_snapshot->>'kind' = 'agent'
          AND i.project_id = ${link.projectId}
          AND i.settings_snapshot->>'agentId' = ${link.agentId}
          AND (
            coalesce(
              i.execution_witness->>'attachmentId',
              i.settings_snapshot->'agentSnapshot'->>'linkId'
            ) IS NULL
            OR coalesce(
              i.execution_witness->>'attachmentId',
              i.settings_snapshot->'agentSnapshot'->>'linkId'
            ) = ${link.id}
          )
          AND (
            i.state = 'preparing'
            OR (
              i.state = 'run_bound'
              AND i.dispatch_committed_at IS NULL
              AND bound.status = 'Pending'
            )
          )
      ) AS legacy_intents,
      (
        SELECT count(*)::int
        FROM runs r
        WHERE ${excludeRunId !== null ? sql`r.id = ${excludeRunId}` : sql`false`}
          AND r.run_kind = 'agent'
          AND r.company_id IS NULL
          AND r.status IN (${holding})
          AND (
            r.agent_link_id = ${link.id}
            OR (
              r.agent_link_id IS NULL
              AND r.project_id = ${link.projectId}
              AND coalesce(r.source_agent_id, r.agent_id) = ${link.agentId}
            )
          )
      ) AS own_run_debit,
      (
        SELECT count(*)::int
        FROM task_launch_intents i
        LEFT JOIN runs bound ON bound.id = i.run_id
        WHERE (
            ${excludeIntentId !== null ? sql`i.id = ${excludeIntentId}` : sql`false`}
            OR ${excludeRunId !== null ? sql`i.run_id = ${excludeRunId}` : sql`false`}
          )
          AND i.preparation_identity IS NOT NULL
          AND (
            i.state = 'preparing'
            OR (
              i.state = 'run_bound'
              AND i.dispatch_committed_at IS NULL
              AND bound.status = 'Pending'
            )
          )
          AND (
            i.agent_link_id = ${link.id}
            OR (
              i.agent_link_id IS NULL
              AND i.settings_snapshot->>'kind' = 'agent'
              AND i.project_id = ${link.projectId}
              AND i.settings_snapshot->>'agentId' = ${link.agentId}
              AND (
                coalesce(
                  i.execution_witness->>'attachmentId',
                  i.settings_snapshot->'agentSnapshot'->>'linkId'
                ) IS NULL
                OR coalesce(
                  i.execution_witness->>'attachmentId',
                  i.settings_snapshot->'agentSnapshot'->>'linkId'
                ) = ${link.id}
              )
            )
          )
      ) AS own_intent_debit
  `);

  const row = rows[0];
  const used =
    Number(row?.pending_runs ?? 0) +
    Number(row?.stamped_runs ?? 0) +
    Number(row?.legacy_runs ?? 0) +
    Number(row?.stamped_intents ?? 0) +
    Number(row?.legacy_intents ?? 0);
  // A single logical execution can own at most one debit across its run/intent pair.
  const ownDebit = Math.min(
    1,
    Number(row?.own_pending ?? 0) + Number(row?.own_run_debit ?? 0) + Number(row?.own_intent_debit ?? 0),
  );
  const laterReservations = row?.own_pending
    ? row.pending_runs - row.pending_ahead - row.own_pending
    : 0;
  const effectiveUsed = Math.max(0, used - ownDebit - laterReservations);

  return { used, ownDebit, effectiveUsed };
}

export async function checkAttachmentCapacityForLink(
  db: CapacityQueryDb,
  link: AttachmentCapacityTarget,
  exclusion: AttachmentDebitExclusion = {},
): Promise<AttachmentCapacitySnapshot> {
  const { used, ownDebit, effectiveUsed } = await countAttachmentSlotUsage(
    db,
    link,
    exclusion,
  );
  const limit = link.maxConcurrentRuns;
  const available = limit === null || effectiveUsed < limit;

  log.debug(
    {
      linkId: link.id,
      projectId: link.projectId,
      agentId: link.agentId,
      used,
      limit,
      ownDebit,
      effectiveUsed,
      available,
    },
    "attachment capacity evaluated",
  );

  return {
    linkId: link.id,
    projectId: link.projectId,
    agentId: link.agentId,
    limit,
    used,
    ownDebit,
    effectiveUsed,
    available,
  };
}

export async function checkAttachmentCapacityForLinkId(
  db: CapacityQueryDb,
  target: Readonly<{ projectId: string; linkId: string }>,
  exclusion: AttachmentDebitExclusion = {},
): Promise<AttachmentCapacitySnapshot | null> {
  const [link] = await db
    .select({
      id: agentProjectLinks.id,
      projectId: agentProjectLinks.projectId,
      agentId: agentProjectLinks.agentId,
      maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
    })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.id, target.linkId),
        eq(agentProjectLinks.projectId, target.projectId),
      ),
    )
    .limit(1);

  if (!link) return null;

  return checkAttachmentCapacityForLink(db, link, exclusion);
}

export async function checkAttachmentCapacityForRun(
  db: CapacityQueryDb,
  run: Readonly<{
    id: string;
    runKind: string;
    companyId: string | null;
    projectId: string | null;
    agentLinkId?: string | null;
    agentConversationId?: string | null;
    sourceAgentId?: string | null;
    agentId?: string | null;
    taskLaunchIntentId?: string | null;
  }>,
): Promise<AttachmentCapacitySnapshot | null> {
  const link = await resolveAttachmentForRun(db, run);

  if (!link) return null;

  return checkAttachmentCapacityForLink(db, link, {
    excludeRunId: run.id,
    excludeIntentId: run.taskLaunchIntentId ?? null,
  });
}

export async function checkAttachmentCapacityForIntent(
  db: CapacityQueryDb,
  intent: Pick<
    typeof taskLaunchIntents.$inferSelect,
    | "id"
    | "projectId"
    | "runId"
    | "agentLinkId"
    | "executionWitness"
    | "settingsSnapshot"
  >,
): Promise<AttachmentCapacitySnapshot | null> {
  const link = await resolveAttachmentForIntent(db, intent);

  if (!link) return null;

  return checkAttachmentCapacityForLink(db, link, {
    excludeRunId: intent.runId,
    excludeIntentId: intent.id,
  });
}

/**
 * SQL count expression for a correlated `agent_project_links` alias `l`.
 * Matches the exact single-debit definition of `countAttachmentSlotUsage`.
 */
export function correlatedAttachmentUsageSql(linkAlias: string, candidateId?: SQL): SQL {
  const l = sql.raw(linkAlias);
  const holding = slotHoldingStatusesSql();

  return sql`(
    (
      SELECT count(*) FROM (${pendingStandaloneReservations({
        id: sql`${l}.id`, projectId: sql`${l}.project_id`, agentId: sql`${l}.agent_id`,
      }, candidateId)}) pending_slots WHERE pending_slots.ahead
    )
    + (
      SELECT count(*)
      FROM runs r_att
      WHERE r_att.run_kind = 'agent'
        AND r_att.company_id IS NULL
        AND r_att.agent_link_id = ${l}.id
        AND r_att.status IN (${holding})
    )
    + (
      SELECT count(*)
      FROM runs r_leg
      WHERE r_leg.run_kind = 'agent'
        AND r_leg.company_id IS NULL
        AND r_leg.agent_link_id IS NULL
        AND r_leg.project_id = ${l}.project_id
        AND coalesce(r_leg.source_agent_id, r_leg.agent_id) = ${l}.agent_id
        AND r_leg.status IN (${holding})
    )
    + (
      SELECT count(*)
      FROM task_launch_intents i_att
      LEFT JOIN runs b_att ON b_att.id = i_att.run_id
      WHERE i_att.preparation_identity IS NOT NULL
        AND i_att.agent_link_id = ${l}.id
        AND (
          i_att.state = 'preparing'
          OR (
            i_att.state = 'run_bound'
            AND i_att.dispatch_committed_at IS NULL
            AND b_att.status = 'Pending'
          )
        )
    )
    + (
      SELECT count(*)
      FROM task_launch_intents i_leg
      LEFT JOIN runs b_leg ON b_leg.id = i_leg.run_id
      WHERE i_leg.preparation_identity IS NOT NULL
        AND i_leg.agent_link_id IS NULL
        AND i_leg.settings_snapshot->>'kind' = 'agent'
        AND i_leg.project_id = ${l}.project_id
        AND i_leg.settings_snapshot->>'agentId' = ${l}.agent_id
        AND (
          coalesce(
            i_leg.execution_witness->>'attachmentId',
            i_leg.settings_snapshot->'agentSnapshot'->>'linkId'
          ) IS NULL
          OR coalesce(
            i_leg.execution_witness->>'attachmentId',
            i_leg.settings_snapshot->'agentSnapshot'->>'linkId'
          ) = ${l}.id
        )
        AND (
          i_leg.state = 'preparing'
          OR (
            i_leg.state = 'run_bound'
            AND i_leg.dispatch_committed_at IS NULL
            AND b_leg.status = 'Pending'
          )
        )
    )
  )`;
}

/**
 * Pre-limit SQL predicate for `runs` C1/C3 candidate selection (DTA-12).
 * Filters out saturated project standalone agent attachments BEFORE `LIMIT`.
 * A host-reserved Pending owner competes with earlier reservations only.
 */
export function runAttachmentCapacityAvailableSql(): SQL<boolean> {
  return sql<boolean>`(
    ${runs.runKind} <> 'agent'
    OR ${runs.companyId} IS NOT NULL
    OR ${runs.projectId} IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM agent_project_links l_cap
      WHERE l_cap.project_id = ${runs.projectId}
        AND l_cap.max_concurrent_runs IS NOT NULL
        AND (
          (${runs.agentLinkId} IS NOT NULL AND l_cap.id = ${runs.agentLinkId})
          OR (${runs.agentLinkId} IS NULL AND l_cap.agent_id = coalesce(${runs.sourceAgentId}, ${runs.agentId}))
        )
        AND ${correlatedAttachmentUsageSql("l_cap", sql`${runs.id}`)} >= l_cap.max_concurrent_runs
    )
  )`;
}

/**
 * Pre-limit SQL predicate for `task_launch_intents` candidate selection (DTA-12).
 * Filters out queued agent intents whose attachment is at or above its
 * `max_concurrent_runs` ceiling BEFORE `LIMIT 100`.
 *
 * Already-preparing (expired lease) and uncommitted `run_bound` intents carry
 * `selfPreparation = 1` and remain selectable so the claim/dispatch step can
 * either proceed if within cap or transition them back to `queued` and release
 * their held preparation slot cleanly when the cap was lowered.
 */
export function intentAttachmentCapacityAvailableSql(): SQL<boolean> {
  const attributedLinkId = sql`coalesce(
    ${taskLaunchIntents.agentLinkId},
    ${taskLaunchIntents.executionWitness}->>'attachmentId',
    ${taskLaunchIntents.settingsSnapshot}->'agentSnapshot'->>'linkId'
  )`;

  return sql<boolean>`(
    ${taskLaunchIntents.settingsSnapshot}->>'kind' <> 'agent'
    OR (
      ${taskLaunchIntents.state} IN ('preparing', 'run_bound')
      AND ${taskLaunchIntents.preparationIdentity} IS NOT NULL
    )
    OR NOT EXISTS (
      SELECT 1 FROM agent_project_links l_cap
      WHERE l_cap.project_id = ${taskLaunchIntents.projectId}
        AND l_cap.max_concurrent_runs IS NOT NULL
        AND (
          (${attributedLinkId} IS NOT NULL AND l_cap.id = ${attributedLinkId})
          OR (${attributedLinkId} IS NULL AND l_cap.agent_id = ${taskLaunchIntents.settingsSnapshot}->>'agentId')
        )
        AND ${correlatedAttachmentUsageSql("l_cap")} >= l_cap.max_concurrent_runs
    )
  )`;
}

/**
 * Pre-limit SQL predicate for C2 fresh Backlog task selection (F17 / DTA-12).
 * Filters out automatic direct-agent tasks whose assigned attachment is already
 * at or above its `max_concurrent_runs` ceiling BEFORE `LIMIT`.
 */
export function taskAttachmentCapacityAvailableSql(
  projectIdCol: SQL | unknown,
  assignedLinkIdCol: SQL | unknown,
): SQL<boolean> {
  return sql<boolean>`(
    ${assignedLinkIdCol} IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM agent_project_links l_cap
      WHERE l_cap.id = ${assignedLinkIdCol}
        AND l_cap.project_id = ${projectIdCol}
        AND l_cap.max_concurrent_runs IS NOT NULL
        AND ${correlatedAttachmentUsageSql("l_cap")} >= l_cap.max_concurrent_runs
    )
  )`;
}
