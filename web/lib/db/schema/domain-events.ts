import type { AssignmentResultWitness } from "@/lib/specialist-assignments/delivery-types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  bigint,
  text,
  jsonb,
  timestamp,
  check,
  index,
  integer,
} from "drizzle-orm/pg-core";

import { xid8 } from "./shared";
import { users } from "./auth";
import { companies } from "./execution-hosts";
import { projects } from "./projects";
import { tasks, runs } from "./runs-core";

import { DOMAIN_EVENT_KINDS } from "@/lib/domain-events/taxonomy";

export const domainEvents = pgTable(
  "domain_events",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    kind: text("kind", { enum: DOMAIN_EVENT_KINDS }).notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "cascade",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "cascade" }),
    actorType: text("actor_type", { enum: ["user", "system", "agent"] }),
    actorId: text("actor_id"),
    assignmentResult:
      jsonb("assignment_result").$type<AssignmentResultWitness>(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    txId: xid8("tx_id")
      .notNull()
      .default(sql`pg_current_xact_id()`),
  },
  (t) => ({
    kindCheck: check(
      "domain_events_kind_check",
      sql`${t.kind} in ('knowledge.record_changed', 'specialist.assignment_changed', 'agent.activity_changed', 'agent.incident_changed', 'task.qualification_changed', 'task.launch_changed', 'task.created', 'task.comment_added', 'task.triage_requeued', 'task.clarification_requested', 'task.clarification_answered', 'task.clarification_cancelled', 'run.done', 'run.failed', 'run.crashed', 'run.abandoned', 'run.review', 'run.review_opened', 'run.needs_input', 'run.escalated', 'run.rework_claimed', 'run.rework_returned', 'gate.failed', 'run.operational_attention_acknowledged', 'run.operational_cleanup_changed', 'run.pr_merged', 'run.wait_registered', 'run.wait_delivery_recorded', 'run.wait_resolved', 'run.wait_closed', 'run.workspace_head_changed', 'run.publication_observed', 'run.ci_observed', 'run.pr_observed', 'run.autonomous_decision')`,
    ),
    ownerCheck: check(
      "domain_events_owner_check",
      sql`(${t.projectId} IS NULL) <> (${t.companyId} IS NULL)`,
    ),
    companyKindCheck: check(
      "domain_events_company_kind_check",
      sql`(${t.companyId} IS NULL OR (${t.taskId} IS NULL AND ((${t.kind} IN ('knowledge.record_changed','specialist.assignment_changed') AND ${t.runId} IS NULL) OR (${t.kind} IN ('run.done','run.failed','run.crashed','run.abandoned','run.needs_input','run.escalated','run.operational_attention_acknowledged','run.operational_cleanup_changed') AND ${t.runId} IS NOT NULL)))) IS TRUE`,
    ),
    specialistAssignmentIdx: index("domain_events_specialist_assignment_idx")
      .on(sql`(${t.payload}->>'assignmentId')`, t.id)
      .where(sql`${t.kind}='specialist.assignment_changed'`),
    companyKindIdIdx: index("domain_events_company_kind_id_idx")
      .on(t.companyId, t.kind, t.id)
      .where(sql`${t.companyId} IS NOT NULL`),
    projectSequenceIdx: index("domain_events_project_sequence_idx")
      .on(t.projectId, t.id)
      .where(sql`${t.projectId} IS NOT NULL`),
    waitCommentIdx: index("domain_events_wait_comment_idx")
      .on(t.projectId, t.taskId, t.occurredAt, t.id)
      .where(sql`${t.kind} = 'task.comment_added'`),
    waitRunSettleIdx: index("domain_events_wait_run_settle_idx")
      .on(t.projectId, t.runId, t.occurredAt, t.id)
      .where(
        sql`${t.kind} IN ('run.done','run.failed','run.review','run.review_opened','run.crashed','run.abandoned')`,
      ),
    actorTypeCheck: check(
      "domain_events_actor_type_check",
      sql`${t.actorType} in ('user', 'system', 'agent')`,
    ),
    // M43 read models resolve cut-over history by run and stale C2 claims by
    // task. Keep their JSONB predicates bounded without imposing a broad GIN
    // index on the append-only event log.
    m43CutoverRunOccurredIdx: index(
      "domain_events_m43_cutover_run_occurred_idx",
    )
      .on(t.runId, t.occurredAt)
      .where(
        sql`${t.kind} = 'run.failed' AND ${t.payload}->>'reason' = 'legacy_steps_engine_3_cutover' AND ${t.payload}->>'source' = 'upgrade_cutover'`,
      ),
    m43CutoverTaskOccurredIdx: index(
      "domain_events_m43_cutover_task_occurred_idx",
    )
      .on(t.taskId, t.occurredAt)
      .where(
        sql`${t.kind} = 'run.failed' AND ${t.payload}->>'reason' = 'legacy_steps_engine_3_cutover' AND ${t.payload}->>'source' = 'upgrade_cutover' AND ${t.taskId} IS NOT NULL`,
      ),
    // B6 (ADR-177 amendment 2026-09-26): the run page's terminal-cause read —
    // the newest terminal event of one run, kind-matched to its status.
    runTerminalIdx: index("domain_events_run_terminal_idx")
      // NULLS FIRST is plain `DESC`: the reader's ORDER BY, so the index
      // serves the ordering (drizzle's `desc()` alone emits NULLS LAST).
      .on(t.runId, t.occurredAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(
        sql`${t.kind} IN ('run.done', 'run.failed', 'run.crashed', 'run.abandoned')`,
      ),
    // IDX-06 (migration 0410): activity feed, Observatory budget summary, and
    // attention-stream scan.
    projectOccurredIdx: index("domain_events_project_occurred_idx")
      .on(
        t.projectId,
        t.occurredAt.desc().nullsFirst(),
        t.id.desc().nullsFirst(),
      )
      .where(sql`${t.projectId} IS NOT NULL`),
  }),
);

export type DomainEventRow = Omit<
  typeof domainEvents.$inferSelect,
  "companyId" | "assignmentResult"
> & {
  companyId?: string | null;
  assignmentResult?: AssignmentResultWitness | null;
};

export type ProjectDomainEventRow = Omit<
  DomainEventRow,
  "projectId" | "companyId"
> & { projectId: string; companyId?: null };

export type DomainEventInsert = typeof domainEvents.$inferInsert;

export const domainEventConsumers = pgTable("domain_event_consumers", {
  consumerId: text("consumer_id").primaryKey(),
  cursorEventId: bigint("cursor_event_id", { mode: "number" })
    .notNull()
    .default(0),
  leaseExpiresAt: timestamp("lease_expires_at", {
    withTimezone: true,
    mode: "date",
  }),
  lastDispatchedAt: timestamp("last_dispatched_at", {
    withTimezone: true,
    mode: "date",
  }),
  lastError: text("last_error"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});

export type DomainEventConsumerRow = typeof domainEventConsumers.$inferSelect;

export type DomainEventConsumerInsert =
  typeof domainEventConsumers.$inferInsert;

// M51 (ADR-169 D3): one read cursor per user, global rather than per project.
// An ABSENT row means "never looked" — deliberately not seeded with a constant
// default, which would look populated while permanently excluding every
// pre-migration user from the fallback window.
export const userActivityCursors = pgTable("user_activity_cursors", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  seenThrough: timestamp("seen_through", {
    withTimezone: true,
    mode: "date",
  }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});

export type UserActivityCursorRow = typeof userActivityCursors.$inferSelect;

export type UserActivityCursorInsert = typeof userActivityCursors.$inferInsert;
