import type { StoredIsolationIntent } from "../isolation-storage-types";
import type { RunnerResolutionWarning } from "@/lib/acp-runners/resolve";
import type { ParkedWritableWorktreeSnapshot } from "@/lib/agents/writable-resume-snapshot";
import type { CommandReceipt } from "@/lib/execution-host/contracts";
import type { SessionCreateIntent } from "@/lib/execution-host/create-intent";
import type { CoordinatorChildLaunchContext } from "@/lib/orchestrator/child-launch-context";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  jsonb,
  type AnyPgColumn,
  timestamp,
  boolean,
  index,
  uniqueIndex,
  check,
  unique,
  bigint,
  primaryKey,
  foreignKey,
  uuid,
} from "drizzle-orm/pg-core";

import { inLiteralList } from "./shared";
import { users } from "./auth";
import { executionHosts } from "./execution-hosts";
import { platformAcpRunners, type RunnerSnapshot } from "./platform";
import { projectHostOperations } from "./projects";
import { runs, executionAssignments } from "./runs-core";
import { nodeAttempts } from "./run-attempts-outcomes";

import { ADAPTER_IDS } from "@/lib/acp-runners/adapter-support";
import { ADDITIONAL_CREATE_OWNER_SHAPES } from "@/lib/execution-host/create-owner-contract";
import {
  type PromptOwnerReference,
  PROMPT_OWNER_SHAPES,
} from "@/lib/execution-host/prompt-owner-contract";
import {
  COMMAND_KINDS,
  PROMPT_SETTLEMENT_FEEDS,
  HOST_SPAN_VERDICTS,
  COMMAND_TRANSPORT_STATES,
  COMMAND_APPLICATION_STATES,
  type CommandApplicationError,
  COMMAND_STATES,
  OPEN_COMMAND_STATES,
  TERMINAL_COMMAND_STATES,
  RUNTIME_OBJECT_KINDS,
  RUNTIME_OBJECT_RETENTION_CLASSES,
  RUNTIME_OBJECT_STATES,
  type RuntimeObjectRetentionHold,
} from "@/lib/execution-host/types";

export const executionCommands = pgTable(
  "execution_commands",
  {
    // The wire `command.id` — the host's receipt dedup key.
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    executionAssignmentId: text("execution_assignment_id")
      .notNull()
      .references(() => executionAssignments.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    kind: text("kind", { enum: COMMAND_KINDS }).notNull(),
    targetSessionId: text("target_session_id"),
    // A per-kind ALLOW-list projection written at insert (`redactPayload`):
    // ids, names, adapter/model, counts — never a prompt body, a path, an env
    // value, or an argv/URL secret (E-EH-12).
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    // Private pre-prompt replay source, independent of prompt-owner fields.
    createIntent: jsonb("create_intent").$type<SessionCreateIntent>(),
    // ADR-167 prompt continuation identity. The digest is over canonical
    // unredacted request bytes; payload remains the existing redacted view.
    ownerKind: text("owner_kind", {
      enum: [
        "flow_node_attempt",
        "scratch_message",
        "gate_chat",
        "agent_turn",
        "sync_resolution",
        "librarian_turn",
        "space_discussion_turn",
      ],
    }),
    ownerRef: jsonb("owner_ref").$type<PromptOwnerReference>(),
    logicalOperationKey: text("logical_operation_key"),
    requestSchema: text("request_schema"),
    requestSha256: text("request_sha256"),
    // Private immutable replay source. Never select into browser DTOs or logs.
    requestCanonicalJson: text("request_canonical_json"),
    coordinatorChildLaunchContext: jsonb(
      "coordinator_child_launch_context",
    ).$type<CoordinatorChildLaunchContext>(),
    receiptEvidence: jsonb("receipt_evidence").$type<CommandReceipt>(),
    terminalEventId: text("terminal_event_id").references(
      (): AnyPgColumn => executionEvents.id,
      { onDelete: "restrict" },
    ),
    terminalEvidenceSha256: text("terminal_evidence_sha256"),
    // Written once, by the reducer, in the UPDATE that first sets the digest.
    settledFrom: text("settled_from", { enum: PROMPT_SETTLEMENT_FEEDS }),
    hostSpanVerdict: text("host_span_verdict", { enum: HOST_SPAN_VERDICTS }),
    transportState: text("transport_state", { enum: COMMAND_TRANSPORT_STATES })
      .notNull()
      .default("not_sent"),
    applicationState: text("application_state", {
      enum: COMMAND_APPLICATION_STATES,
    })
      .notNull()
      .default("pending"),
    applicationClaimOwner: text("application_claim_owner"),
    applicationClaimExpiresAt: timestamp("application_claim_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    applicationAttempts: integer("application_attempts").notNull().default(0),
    applicationNextRetryAt: timestamp("application_next_retry_at", {
      withTimezone: true,
      mode: "date",
    }),
    applicationError:
      jsonb("application_error").$type<CommandApplicationError>(),
    completionAppliedAt: timestamp("completion_applied_at", {
      withTimezone: true,
      mode: "date",
    }),
    // D6 tombstone marker. Set only after the host durably acknowledged the
    // same retirement, so a NULL here always means the row is still protected
    // evidence — including for the run-deletion guard.
    retiredAt: timestamp("retired_at", { withTimezone: true, mode: "date" }),
    state: text("state", { enum: COMMAND_STATES }).notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    deliveringSince: timestamp("delivering_since", {
      withTimezone: true,
      mode: "date",
    }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
    result: jsonb("result").$type<Record<string, unknown>>(),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    // Startup recovery re-delivers ONLY driverless rows (delete, release).
    driverless: boolean("driverless").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    isolationOwner: unique("isolation_command_owner_uq").on(t.id, t.runId, t.executionAssignmentId, t.executionHostId, t.assignmentEpoch),
    // The recovery pass + deliverer due scan; `loadOpenCommands` mirrors it.
    idxOpen: index("execution_commands_open_idx")
      .on(t.state, t.nextAttemptAt)
      .where(inLiteralList(t.state, OPEN_COMMAND_STATES)),
    idxRunCreated: index("execution_commands_run_created_idx").on(
      t.runId,
      t.createdAt,
    ),
    // The D6 retirement scan's keyset order. Partial on the un-retired
    // terminal rows so a growing tombstone table never slows the scan.
    idxRetirement: index("execution_commands_retirement_idx")
      .on(t.completedAt, t.id)
      .where(
        sql`${t.retiredAt} IS NULL AND ${inLiteralList(t.state, TERMINAL_COMMAND_STATES)}`,
      ),
    // Per-host host-span settlement counts on /admin/execution-host.
    idxHostSpanSettled: index("execution_commands_host_span_settled_idx")
      .on(t.executionHostId, t.completedAt)
      .where(sql`${t.settledFrom} = 'host_span'`),
    uniqCreateOperation: uniqueIndex("execution_commands_create_operation_uq")
      .on(
        t.runId,
        t.executionAssignmentId,
        sql`(${t.createIntent}->>'operationKey')`,
        sql`(${t.createIntent}->>'generation')`,
      )
      .where(sql`${t.createIntent} IS NOT NULL`),
    createIntentCheck: check(
      "execution_commands_create_intent_check",
      sql`${t.createIntent} IS NULL OR (${t.kind} = 'session.create'
        AND jsonb_typeof(${t.createIntent}) = 'object' AND ${t.createIntent}->'version' = '1'::jsonb
        AND jsonb_typeof(${t.createIntent}->'owner') = 'object'
        AND ${t.createIntent}->'owner'->>'variant' IN ('node', 'gate_ai', 'gate_skill', 'agent', 'librarian', 'consensus_verifier', 'consensus_synthesis', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion', 'project_agent_conversation')
        AND (${t.createIntent} - ARRAY['version','owner','operationKey','generation','supersedesCommandId','sessionFallback','requestCanonicalJson','requestSha256','continuation','isolationIntent']) = '{}'::jsonb
        AND jsonb_typeof(${t.createIntent}->'sessionFallback') = 'boolean'
        AND CASE WHEN ${t.createIntent}->'owner'->>'variant' IN ('consensus_verifier', 'consensus_synthesis', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion', 'project_agent_conversation') THEN
          (${sql.join(
            ADDITIONAL_CREATE_OWNER_SHAPES.map(
              ({ variant, keys, operation }) => {
                const owner = sql`(${t.createIntent}->'owner')`;
                const allowed = sql.raw(
                  `ARRAY[${keys.map((key) => `'${key}'`).join(",")}]::text[]`,
                );
                const fields = keys.map((key) => {
                  const name = sql.raw(`'${key}'`);

                  if (variant === "project_agent_conversation") {
                    if (key === "turnRunId")
                      return sql`jsonb_typeof(${owner}->${name}) = 'string' AND length(${owner}->>${name}) BETWEEN 1 AND 128 AND ${owner}->>${name} = ${t.runId}`;
                    if (key === "promptOrdinal")
                      return sql`jsonb_typeof(${owner}->${name}) = 'number' AND ${owner}->>${name} = '0'`;
                  }
                  return ["round", "promptOrdinal"].includes(key)
                    ? sql`CASE WHEN jsonb_typeof(${owner}->${name}) = 'number' THEN (${owner}->>${name})::numeric BETWEEN 0 AND 9007199254740991 AND (${owner}->>${name}) ~ '^[0-9]+$' ELSE false END`
                    : sql`jsonb_typeof(${owner}->${name}) = 'string' AND length(${owner}->>${name}) BETWEEN 1 AND 128`;
                });
                const operationParts = operation.fields.map(
                  (field) => sql`(${owner}->>${sql.raw(`'${field}'`)})`,
                );
                const expectedKey = sql`${sql.raw(`'${operation.prefix}'`)} || ${sql.join(operationParts, sql` || ':' || `)}`;

                return sql`(${owner}->>'variant' = ${sql.raw(`'${variant}'`)} AND ${owner} ?& ${allowed} AND ${owner} - ${allowed} = '{}'::jsonb AND ${sql.join(fields, sql` AND `)} AND ${t.createIntent}->>'operationKey' = ${expectedKey})`;
              },
            ),
            sql` OR `,
          )})
        WHEN ${t.createIntent}->'owner'->>'variant' = 'agent' THEN
          ((${t.createIntent}->'owner') - ARRAY['variant','turnId','promptOrdinal']) = '{}'::jsonb
          AND jsonb_typeof(${t.createIntent}->'owner'->'turnId') = 'string'
          AND length(${t.createIntent}->'owner'->>'turnId') BETWEEN 1 AND 128
          AND (${t.createIntent}->'owner'->>'promptOrdinal') ~ '^(0|[1-9][0-9]*)$'
          AND ${t.createIntent}->>'operationKey' = 'agent-create:' || (${t.createIntent}->'owner'->>'turnId') || ':' || (${t.createIntent}->'owner'->>'promptOrdinal')
        WHEN ${t.createIntent}->'owner'->>'variant' = 'librarian' THEN
          ((${t.createIntent}->'owner') - ARRAY['variant','turnId','promptOrdinal']) = '{}'::jsonb
          AND jsonb_typeof(${t.createIntent}->'owner'->'turnId') = 'string'
          AND length(${t.createIntent}->'owner'->>'turnId') BETWEEN 1 AND 128
          AND (${t.createIntent}->'owner'->>'promptOrdinal') ~ '^(0|[1-9][0-9]*)$'
          AND ${t.createIntent}->>'operationKey' = 'librarian-create:' || (${t.createIntent}->'owner'->>'turnId') || ':' || (${t.createIntent}->'owner'->>'promptOrdinal')
        ELSE jsonb_typeof(${t.createIntent}->'owner'->'nodeAttemptId') = 'string'
        AND CASE WHEN ${t.createIntent}->'owner'->>'variant' = 'node' THEN
          ((${t.createIntent}->'owner') - ARRAY['variant','nodeAttemptId','promptOrdinal']) = '{}'::jsonb
          AND (${t.createIntent}->'owner'->>'promptOrdinal') ~ '^(0|[1-9][0-9]*)$'
          AND ${t.createIntent}->>'operationKey' = 'flow-create:node:' || (${t.createIntent}->'owner'->>'nodeAttemptId') || ':' || (${t.createIntent}->'owner'->>'promptOrdinal')
        ELSE ((${t.createIntent}->'owner') - ARRAY['variant','nodeAttemptId','gateId','evaluationId']) = '{}'::jsonb
          AND jsonb_typeof(${t.createIntent}->'owner'->'gateId') = 'string'
          AND jsonb_typeof(${t.createIntent}->'owner'->'evaluationId') = 'string'
          AND ${t.createIntent}->>'operationKey' = 'flow-create:' || (${t.createIntent}->'owner'->>'variant') || ':' || (${t.createIntent}->'owner'->>'evaluationId') END END
        AND CASE WHEN ${t.createIntent}->'owner'->>'variant' IN ('scratch', 'package_scratch') THEN
          jsonb_typeof(${t.createIntent}->'continuation') = 'object'
          AND ${t.createIntent}->'continuation' ?& ARRAY['version','kind','sourceMessageId','payload']
          AND ((${t.createIntent}->'continuation') - ARRAY['version','kind','sourceMessageId','payload','recoveryState']) = '{}'::jsonb
          AND ${t.createIntent}->'continuation'->'version' = '1'::jsonb
          AND CASE WHEN ${t.createIntent}->'owner'->>'variant' = 'scratch' THEN ${t.createIntent}->'continuation'->>'kind' IN ('initial','recovery') ELSE ${t.createIntent}->'continuation'->>'kind' IN ('package_initial','package_recovery') END
          AND CASE WHEN ${t.createIntent}->'continuation'->>'kind' IN ('recovery','package_recovery') THEN
            jsonb_typeof(${t.createIntent}->'continuation'->'recoveryState') = 'object'
            AND ${t.createIntent}->'continuation'->'recoveryState' ?& ARRAY['status','currentStepId','resumeRequestedAt']
            AND ((${t.createIntent}->'continuation'->'recoveryState') - ARRAY['status','currentStepId','resumeRequestedAt']) = '{}'::jsonb
            AND ${t.createIntent}->'continuation'->'recoveryState'->>'status' IN ('Crashed','NeedsInputIdle')
            AND (${t.createIntent}->'continuation'->'recoveryState'->'currentStepId' = 'null'::jsonb OR jsonb_typeof(${t.createIntent}->'continuation'->'recoveryState'->'currentStepId') = 'string')
            AND (${t.createIntent}->'continuation'->'recoveryState'->'resumeRequestedAt' = 'null'::jsonb OR jsonb_typeof(${t.createIntent}->'continuation'->'recoveryState'->'resumeRequestedAt') = 'string')
          ELSE NOT (${t.createIntent}->'continuation' ? 'recoveryState') END
          AND (${t.createIntent}->'continuation'->'sourceMessageId' = 'null'::jsonb OR jsonb_typeof(${t.createIntent}->'continuation'->'sourceMessageId') = 'string' AND length(${t.createIntent}->'continuation'->>'sourceMessageId') BETWEEN 1 AND 128)
          AND (${t.createIntent}->'continuation'->'payload' = 'null'::jsonb OR jsonb_typeof(${t.createIntent}->'continuation'->'payload') = 'object'
            AND ${t.createIntent}->'continuation'->'payload' ?& ARRAY['stepId','prompt']
            AND ((${t.createIntent}->'continuation'->'payload') - ARRAY['stepId','prompt','contentBlocks','readOnlyTurn','nodeAttemptId']) = '{}'::jsonb
            AND jsonb_typeof(${t.createIntent}->'continuation'->'payload'->'stepId') = 'string'
            AND jsonb_typeof(${t.createIntent}->'continuation'->'payload'->'prompt') = 'string'
            AND length(${t.createIntent}->'continuation'->'payload'->>'prompt') <= 1000000)
        WHEN ${t.createIntent}->'owner'->>'variant' = 'sync_resolver' THEN
          jsonb_typeof(${t.createIntent}->'continuation') = 'object'
          AND ${t.createIntent}->'continuation' ?& ARRAY['version','kind','prompt','runnerTier']
          AND ((${t.createIntent}->'continuation') - ARRAY['version','kind','prompt','runnerTier']) = '{}'::jsonb
          AND ${t.createIntent}->'continuation'->'version' = '1'::jsonb
          AND ${t.createIntent}->'continuation'->>'kind' = 'sync_resolver'
          AND jsonb_typeof(${t.createIntent}->'continuation'->'runnerTier') = 'string'
          AND length(${t.createIntent}->'continuation'->>'runnerTier') BETWEEN 1 AND 128
          AND jsonb_typeof(${t.createIntent}->'continuation'->'prompt') = 'object'
          AND ${t.createIntent}->'continuation'->'prompt' ?& ARRAY['stepId','prompt']
          AND ((${t.createIntent}->'continuation'->'prompt') - ARRAY['stepId','prompt']) = '{}'::jsonb
          AND ${t.createIntent}->'continuation'->'prompt'->>'stepId' = 'sync'
          AND jsonb_typeof(${t.createIntent}->'continuation'->'prompt'->'prompt') = 'string'
          AND length(${t.createIntent}->'continuation'->'prompt'->>'prompt') <= 1000000
        ELSE NOT (${t.createIntent} ? 'continuation') END
        AND length(${t.createIntent}->>'operationKey') BETWEEN 1 AND 256
        AND (${t.createIntent}->>'generation') ~ '^(0|[1-9][0-9]*)$'
        AND (${t.createIntent}->>'generation')::numeric <= 2147483647
        AND ((${t.createIntent}->'generation' = '0'::jsonb AND ${t.createIntent}->'supersedesCommandId' = 'null'::jsonb)
          OR (${t.createIntent}->>'generation')::numeric > 0 AND jsonb_typeof(${t.createIntent}->'supersedesCommandId') = 'string')
        AND ${t.createIntent}->>'requestSha256' = encode(sha256(convert_to(${t.createIntent}->>'requestCanonicalJson', 'UTF8')), 'hex')
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'command'->>'id' = ${t.id}
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'command'->>'kind' = ${t.kind}
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'fence'->>'runId' = ${t.runId}
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'fence'->>'assignmentId' = ${t.executionAssignmentId}
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'fence'->'assignmentEpoch' = to_jsonb(${t.assignmentEpoch})
        AND CASE WHEN ${t.createIntent}->'owner'->>'variant' IN ('agent', 'librarian', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion', 'project_agent_conversation') THEN
          NOT ((${t.createIntent}->>'requestCanonicalJson')::jsonb->'payload' ? 'nodeAttemptId')
        ELSE (${t.createIntent}->>'requestCanonicalJson')::jsonb->'payload'->>'nodeAttemptId' = ${t.createIntent}->'owner'->>'nodeAttemptId' END
      ) IS TRUE`,
    ),
    terminalEvidenceCheck: check(
      "execution_commands_terminal_evidence_check",
      sql`${t.terminalEvidenceSha256} IS NULL OR (${t.terminalEvidenceSha256} ~ '^[a-f0-9]{64}$' AND (${t.terminalEventId} IS NOT NULL OR ${t.settledFrom} IS NOT DISTINCT FROM 'host_span') AND (${t.receiptEvidence} IS NOT NULL OR ${t.retiredAt} IS NOT NULL))`,
    ),
    settledFromCheck: check(
      "execution_commands_settled_from_check",
      sql`${t.settledFrom} IS NULL OR (${inLiteralList(t.settledFrom, PROMPT_SETTLEMENT_FEEDS)} AND ${t.terminalEvidenceSha256} IS NOT NULL)`,
    ),
    hostSpanVerdictCheck: check(
      "execution_commands_host_span_verdict_check",
      sql`${t.hostSpanVerdict} IS NULL OR ${inLiteralList(t.hostSpanVerdict, HOST_SPAN_VERDICTS)}`,
    ),
    receiptEvidenceCheck: check(
      "execution_commands_receipt_evidence_check",
      sql`${t.receiptEvidence} IS NULL OR (jsonb_typeof(${t.receiptEvidence}) = 'object' AND ${t.receiptEvidence}->>'commandId' = ${t.id} AND ${t.receiptEvidence}->>'runId' = ${t.runId} AND ${t.receiptEvidence}->>'kind' = ${t.kind} AND ${t.receiptEvidence}->>'assignmentEpoch' = ${t.assignmentEpoch}::text AND ${t.receiptEvidence}->>'phase' IN ('completed', 'rejected')) IS TRUE`,
    ),
    idxTerminalEvent: index("execution_commands_terminal_event_idx")
      .on(t.terminalEventId)
      .where(sql`${t.terminalEventId} IS NOT NULL`),
    idxAssignment: index("execution_commands_assignment_idx").on(
      t.executionAssignmentId,
    ),
    uniqWorkspaceMaterialization: uniqueIndex(
      "execution_commands_workspace_materialize_uq",
    )
      .on(t.executionAssignmentId)
      .where(sql`${t.kind} = 'workspace.materialize'`),
    idxReconciliation: index("execution_commands_reconciliation_idx")
      .on(t.transportState, t.nextAttemptAt, t.id)
      .where(
        sql`${t.requestSchema} = 'maister.command.request.v2' AND ${t.transportState} IN ('unknown', 'reconciliation_required')`,
      ),
    idxApplication: index("execution_commands_application_idx")
      .on(
        t.applicationState,
        t.applicationNextRetryAt,
        t.applicationClaimExpiresAt,
        t.id,
      )
      .where(
        sql`${t.requestSchema} = 'maister.command.request.v2' AND ${t.kind} = 'session.prompt' AND ${t.applicationState} IN ('pending', 'applying')`,
      ),
    uniqPromptLogicalOperation: uniqueIndex(
      "execution_commands_prompt_logical_operation_uq",
    )
      .on(t.runId, t.logicalOperationKey)
      .where(
        sql`${t.kind} = 'session.prompt' AND ${t.logicalOperationKey} IS NOT NULL`,
      ),
    kindCheck: check(
      "execution_commands_kind_check",
      inLiteralList(t.kind, COMMAND_KINDS),
    ),
    stateCheck: check(
      "execution_commands_state_check",
      inLiteralList(t.state, COMMAND_STATES),
    ),
    terminalShapeCheck: check(
      "execution_commands_terminal_shape_check",
      sql`(${inLiteralList(t.state, TERMINAL_COMMAND_STATES)}) = (${t.completedAt} IS NOT NULL)`,
    ),
    // S2.12 activation. NOT VALID in the migration: it binds every NEW prompt
    // row and every update (the old-writer rejection) while leaving pre-v2
    // history exactly as written, which is what "preserve, never reconstruct"
    // requires.
    promptOwnerRequiredCheck: check(
      "execution_commands_prompt_owner_required",
      sql`${t.kind} <> 'session.prompt' OR ${t.ownerKind} IS NOT NULL`,
    ),
    ownerShapeCheck: check(
      "execution_commands_owner_shape_check",
      sql`(${t.ownerKind} IS NULL AND ${t.ownerRef} IS NULL AND ${t.logicalOperationKey} IS NULL AND ${t.requestSchema} IS NULL AND ${t.requestSha256} IS NULL) OR (${t.ownerKind} IN ('flow_node_attempt', 'scratch_message', 'gate_chat', 'agent_turn', 'sync_resolution', 'librarian_turn', 'space_discussion_turn') AND jsonb_typeof(${t.ownerRef}) = 'object' AND ${t.logicalOperationKey} IS NOT NULL AND ${t.requestSchema} IS NOT NULL AND ${t.requestSha256} ~ '^[a-f0-9]{64}$')`,
    ),
    requestShapeCheck: check(
      "execution_commands_request_v2_check",
      sql`(((${t.requestSchema} IS DISTINCT FROM 'maister.command.request.v2') AND ${t.requestCanonicalJson} IS NULL) OR
        (${t.requestSchema} = 'maister.command.request.v2' AND ${t.kind} = 'session.prompt'
        AND ${t.targetSessionId} IS NOT NULL
        AND ${t.ownerKind} IS NOT NULL AND ${t.ownerRef} IS NOT NULL
        AND length(${t.logicalOperationKey}) BETWEEN 1 AND 256
        AND ((${t.retiredAt} IS NOT NULL AND ${t.requestCanonicalJson} IS NULL AND ${t.requestSha256} ~ '^[a-f0-9]{64}$')
        OR (${t.requestCanonicalJson} IS NOT NULL
        AND ${t.requestSha256} = encode(sha256(convert_to(${t.requestCanonicalJson}, 'UTF8')), 'hex')
        AND (${t.requestCanonicalJson}::jsonb->'requestVersion') = '2'::jsonb
        AND (${t.requestCanonicalJson}::jsonb->'command'->>'id') = ${t.id}
        AND (${t.requestCanonicalJson}::jsonb->'command'->>'kind') = ${t.kind}
        AND (${t.requestCanonicalJson}::jsonb->'fence'->>'runId') = ${t.runId}
        AND (${t.requestCanonicalJson}::jsonb->'fence'->>'assignmentId') = ${t.executionAssignmentId}
        AND (${t.requestCanonicalJson}::jsonb->'fence'->'assignmentEpoch') = to_jsonb(${t.assignmentEpoch})
        AND (${t.requestCanonicalJson}::jsonb->'target'->>'hostSessionId') = ${t.targetSessionId}))
        AND (${t.ownerRef}->>'runId') = ${t.runId}
        AND (${t.ownerRef}->>'assignmentId') = ${t.executionAssignmentId}
        AND (${t.ownerRef}->'assignmentEpoch') = to_jsonb(${t.assignmentEpoch})
        AND (${t.ownerRef}->'version') = '1'::jsonb
        AND (${sql.join(
          PROMPT_OWNER_SHAPES.map(({ kind, variant, keys }) => {
            const allowed = sql.raw(
              `ARRAY[${keys.map((key) => `'${key}'`).join(",")}]::text[]`,
            );
            const fields = keys.map((key) => {
              const name = sql.raw(`'${key}'`);

              if (key === "scopeGeneration") {
                return sql`CASE WHEN jsonb_typeof(${t.ownerRef}->${name}) = 'number' THEN (${t.ownerRef}->>${name})::numeric BETWEEN 1 AND 2147483647 AND (${t.ownerRef}->>${name}) ~ '^[1-9][0-9]*$' ELSE false END`;
              }

              return [
                "version",
                "assignmentEpoch",
                "promptOrdinal",
                "round",
              ].includes(key)
                ? sql`CASE WHEN jsonb_typeof(${t.ownerRef}->${name}) = 'number' THEN (${t.ownerRef}->>${name})::numeric BETWEEN 0 AND 9007199254740991 AND (${t.ownerRef}->>${name}) ~ '^[0-9]+$' ELSE false END`
                : sql`jsonb_typeof(${t.ownerRef}->${name}) = 'string' AND length(${t.ownerRef}->>${name}) BETWEEN 1 AND 128`;
            });

            return sql`(${t.ownerKind} = ${sql.raw(`'${kind}'`)} AND ${t.ownerRef}->>'variant' = ${sql.raw(`'${variant}'`)} AND ${t.ownerRef} ?& ${allowed} AND ${t.ownerRef} - ${allowed} = '{}'::jsonb AND ${sql.join(fields, sql` AND `)}${variant === "resolver" ? sql` AND ${t.ownerRef}->>'expectedPhase' = 'agent_running'` : sql``})`;
          }),
          sql` OR `,
        )}))) IS TRUE`,
    ),
    coordinatorChildContextCheck: check(
      "execution_commands_coordinator_child_context_check",
      sql`${t.coordinatorChildLaunchContext} IS NULL OR (${t.kind}='session.prompt' AND ${t.ownerKind}='flow_node_attempt' AND ${t.ownerRef}->>'variant' IN ('node','permission_resume') AND jsonb_typeof(${t.coordinatorChildLaunchContext})='object' AND ${t.coordinatorChildLaunchContext}->'version'='1'::jsonb AND ${t.coordinatorChildLaunchContext}->>'nodeAttemptId'=${t.ownerRef}->>'nodeAttemptId' AND ${t.coordinatorChildLaunchContext}->'promptOrdinal'=${t.ownerRef}->'promptOrdinal' AND ${t.coordinatorChildLaunchContext}->>'requestSha256'=${t.requestSha256} AND jsonb_typeof(${t.coordinatorChildLaunchContext}->'receipts')='array' AND jsonb_array_length(${t.coordinatorChildLaunchContext}->'receipts') BETWEEN 1 AND 64 AND ${t.coordinatorChildLaunchContext}-ARRAY['version','nodeAttemptId','promptOrdinal','requestSha256','receipts']='{}'::jsonb AND octet_length(${t.coordinatorChildLaunchContext}::text)<=65536) IS TRUE`,
    ),
    transportStateCheck: check(
      "execution_commands_transport_state_check",
      inLiteralList(t.transportState, COMMAND_TRANSPORT_STATES),
    ),
    applicationStateCheck: check(
      "execution_commands_application_state_check",
      inLiteralList(t.applicationState, COMMAND_APPLICATION_STATES),
    ),
    applicationShapeCheck: check(
      "execution_commands_application_shape_check",
      sql`
      (${t.applicationState} = 'applied') = (${t.completionAppliedAt} IS NOT NULL)
      AND (${t.applicationState} = 'applying') = (${t.applicationClaimOwner} IS NOT NULL AND ${t.applicationClaimExpiresAt} IS NOT NULL)
      AND (${t.applicationClaimOwner} IS NULL) = (${t.applicationClaimExpiresAt} IS NULL)
      AND ${t.applicationAttempts} >= 0
      AND (${t.applicationState} != 'poisoned' OR ${t.applicationNextRetryAt} IS NULL)`,
    ),
  }),
);

export type ExecutionCommand = typeof executionCommands.$inferSelect;

// Only the original delivery owner can reconstruct these private command bodies.
export const executionCommandRequests = pgTable(
  "execution_command_requests",
  {
    commandId: text("command_id")
      .primaryKey()
      .references(() => executionCommands.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: ["session.steer", "mcp.prepare", "workspace.publication"],
    }).notNull(),
    requestVersion: integer("request_version").notNull().default(1),
    requestSha256: text("request_sha256").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    kindCheck: check(
      "execution_command_requests_kind",
      sql`${t.kind} IN ('session.steer','mcp.prepare','workspace.publication')`,
    ),
    versionCheck: check(
      "execution_command_requests_version",
      sql`${t.requestVersion} >= 1`,
    ),
    digestCheck: check(
      "execution_command_requests_digest",
      sql`${t.requestSha256} ~ '^[a-f0-9]{64}$'`,
    ),
    payloadCheck: check(
      "execution_command_requests_payload",
      sql`jsonb_typeof(${t.payload}) = 'object' AND octet_length(${t.payload}::text) <= 1048576`,
    ),
  }),
);

// M42 (ADR-114): per-(run, session) runner state — the SOLE source of truth for
// a run's runner(s). One row per logical session (`default` / solo / named) for a
// flow run; exactly one `default` row for a scratch/agent run. The run-level
// runner columns (runs.{runner_id, runner_resolution_tier, capability_agent,
// runner_snapshot, acp_session_id}) were dropped in the M42 contract migration
// after every reader moved to this table.
export const runSessions = pgTable(
  "run_sessions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    sessionName: text("session_name").notNull(),
    runnerId: text("runner_id").references(() => platformAcpRunners.id, {
      onDelete: "set null",
    }),
    runnerResolutionTier: text("runner_resolution_tier", {
      enum: [
        "launchOverride",
        "runDefault",
        "stepTarget",
        // M42 (ADR-114) per-slot binding + unique host auto-match tiers.
        "binding",
        "autoMatch",
        "projectFlowDefault",
        "platformFlowDefault",
        "projectDefault",
        "platformDefault",
        // M34 (ADR-089) standalone agent chain tiers.
        "agentLinkOverride",
        "agentDefault",
        // ADR-141: branch-sync AI-resolver default (projects.sync_runner_id).
        "syncDefault",
        // ADR-185: platform_runtime_settings.librarian_runner_id.
        "librarianDefault",
      ],
    }),
    capabilityAgent: text("capability_agent", { enum: ADAPTER_IDS }),
    runnerSnapshot: jsonb("runner_snapshot").$type<RunnerSnapshot>(),
    acpSessionId: text("acp_session_id"),
    // Audit descriptor of the concrete source that resolved this session's
    // runner (the slot_key for a binding/auto-match, the chain scope for the
    // default chain, or "launch-dialog" for an ephemeral per-run override).
    resolutionSource: text("resolution_source"),
    resolutionWarning: jsonb(
      "resolution_warning",
    ).$type<RunnerResolutionWarning | null>(),
    // ADR-166 (migration 0130): which assignment epoch spawned this session's
    // current process (updated per spawn), and the SUPERVISOR session id —
    // written by the session.create acknowledgement, so it is present from
    // spawn, unlike acp_session_id which lands only after the first prompt.
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    hostSessionId: text("host_session_id"),
    // ADR-185 (migration 0185): the librarian conversation's context_epoch
    // this session's ACP context was created under; session/resume is used
    // only while it still matches.
    librarianContextEpoch: integer("librarian_context_epoch"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqRunSession: unique("run_sessions_run_session_uq").on(
      t.runId,
      t.sessionName,
    ),
    idxRunner: index("run_sessions_runner_idx").on(t.runnerId),
    idxHostSession: index("run_sessions_host_session_idx").on(t.hostSessionId),
    idxAssignment: index("run_sessions_assignment_idx").on(
      t.executionAssignmentId,
    ),
  }),
);

export type RunSession = typeof runSessions.$inferSelect;

// Accepted agent input outlives its submitting process and capacity wait.
// Transcript rows remain the canonical ACP projection, not dispatch authority.
export const agentTurns = pgTable(
  "agent_turns",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    variant: text("variant", {
      enum: [
        "initial",
        "resume",
        "rework",
        "live_message",
        "persistent_message",
        "consensus_draft",
        // ADR-182: a message injected into the running parent turn. It owns no
        // prompt and is invisible to every owned-turn reader.
        "steer",
      ],
    }).notNull(),
    logicalKey: text("logical_key").notNull(),
    prompt: text("prompt").notNull(),
    parentTurnId: text("parent_turn_id").references(
      (): AnyPgColumn => agentTurns.id,
      { onDelete: "cascade" },
    ),
    requestedByUserId: text("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    state: text("state", {
      enum: ["queued", "claimed", "dispatched", "applied", "superseded"],
    })
      .notNull()
      .default("queued"),
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "restrict" },
    ),
    assignmentEpoch: integer("assignment_epoch"),
    runSessionId: text("run_session_id").references(() => runSessions.id, {
      onDelete: "restrict",
    }),
    incarnationId: text("incarnation_id").references(
      () => runSessionIncarnations.id,
      { onDelete: "restrict" },
    ),
    commandId: text("command_id").references(() => executionCommands.id, {
      onDelete: "restrict",
    }),
    // ADR-183: a writable host-pressure park has no HITL grant. The
    // interrupted prompt owns the checkpoint for its repeated generation.
    parkedWorkspaceSnapshot: jsonb("parked_workspace_snapshot").$type<ParkedWritableWorktreeSnapshot>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    ordinalUnique: unique("agent_turns_run_ordinal_uq").on(t.runId, t.ordinal),
    logicalKeyUnique: unique("agent_turns_run_logical_key_uq").on(
      t.runId,
      t.logicalKey,
    ),
    commandUnique: unique("agent_turns_command_uq").on(t.commandId),
    // ADR-182: a dispatched steer sits beside its dispatched parent.
    activeUnique: uniqueIndex("agent_turns_active_run_uq")
      .on(t.runId)
      .where(
        sql`${t.state} IN ('claimed', 'dispatched') AND ${t.variant} <> 'steer'`,
      ),
    dueIndex: index("agent_turns_due_idx")
      .on(t.state, t.createdAt, t.runId)
      .where(sql`${t.state} IN ('queued', 'claimed', 'dispatched')`),
    sourceCheck: check(
      "agent_turns_source_check",
      sql`${t.ordinal} >= 0
      AND ${t.variant} IN ('initial', 'resume', 'rework', 'live_message', 'persistent_message', 'consensus_draft', 'steer')
      AND length(${t.logicalKey}) BETWEEN 1 AND 256 AND length(${t.prompt}) BETWEEN 1 AND 1000000`,
    ),
    steerParentCheck: check(
      "agent_turns_steer_parent_check",
      sql`(${t.variant} = 'steer') = (${t.parentTurnId} IS NOT NULL)`,
    ),
    stateCheck: check(
      "agent_turns_state_check",
      sql`${t.state} IN ('queued', 'claimed', 'dispatched', 'applied', 'superseded')
      AND ((${t.completedAt} IS NOT NULL) = (${t.state} IN ('applied', 'superseded')))
      AND ((num_nonnulls(${t.executionAssignmentId}, ${t.assignmentEpoch}, ${t.runSessionId}) = 0)
        OR (num_nonnulls(${t.executionAssignmentId}, ${t.assignmentEpoch}, ${t.runSessionId}) = 3 AND ${t.assignmentEpoch} > 0))
      AND num_nonnulls(${t.incarnationId}, ${t.commandId}) IN (0, 2)
      AND (${t.commandId} IS NULL OR ${t.executionAssignmentId} IS NOT NULL)
      AND (${t.state} = 'superseded'
        OR (${t.state} = 'queued' AND ${t.executionAssignmentId} IS NULL AND ${t.commandId} IS NULL)
        OR (${t.state} = 'claimed' AND ${t.executionAssignmentId} IS NOT NULL AND ${t.commandId} IS NULL)
        OR (${t.state} IN ('dispatched', 'applied') AND ${t.executionAssignmentId} IS NOT NULL AND ${t.commandId} IS NOT NULL))`,
    ),
  }),
);

export type AgentTurn = typeof agentTurns.$inferSelect;

// ADR-167 canonical execution event plane. These tables deliberately do not
// reuse domain_events: host stream order and acknowledgement retention are a
// separate protocol concern.
export const executionEventStreams = pgTable(
  "execution_event_streams",
  {
    id: text("id").primaryKey(),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    streamId: text("stream_id").notNull(),
    state: text("state", { enum: ["observed", "active", "closed", "lost"] })
      .notNull()
      .default("observed"),
    lastReceivedSequence: bigint("last_received_sequence", { mode: "bigint" }),
    lastContiguousSequence: bigint("last_contiguous_sequence", {
      mode: "bigint",
    }),
    lastAckConfirmedSequence: bigint("last_ack_confirmed_sequence", {
      mode: "bigint",
    }),
    replayFloorSequence: bigint("replay_floor_sequence", { mode: "bigint" }),
    lastBootId: text("last_boot_id"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "date" }),
    firstGapSequence: bigint("first_gap_sequence", { mode: "bigint" }),
    gapDetectedAt: timestamp("gap_detected_at", {
      withTimezone: true,
      mode: "date",
    }),
    gapStatus: text("gap_status", { enum: ["open", "unrecoverable"] }),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    nextRetryAt: timestamp("next_retry_at", {
      withTimezone: true,
      mode: "date",
    }),
    claimOwner: text("claim_owner"),
    claimExpiresAt: timestamp("claim_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    uniqHostStream: unique("execution_event_streams_host_stream_uq").on(
      t.executionHostId,
      t.streamId,
    ),
    uniqActiveHost: uniqueIndex("execution_event_streams_active_host_uq")
      .on(t.executionHostId)
      .where(sql`${t.state} = 'active'`),
    idxRetry: index("execution_event_streams_retry_idx").on(
      t.nextRetryAt,
      t.claimExpiresAt,
    ),
  }),
);

// A host event whose run this manager does not know can never become
// ingestable: `execution_events.run_id` is a real FK, and a run id is never
// created retroactively. Refusing such an event permanently wedged the whole
// stream — the contiguity walk stops at the first missing sequence, so every
// later event of a live run stayed locked behind it. This ledger lets the walk
// step over the sequence while keeping an auditable record of exactly what was
// dropped and why. `run_id` is deliberately plain text: the run it names does
// not exist here, so it cannot carry a foreign key.
export const executionEventSkips = pgTable(
  "execution_event_skips",
  {
    id: text("id").primaryKey(),
    eventStreamId: text("event_stream_id")
      .notNull()
      .references(() => executionEventStreams.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "cascade" }),
    hostSequence: bigint("host_sequence", { mode: "bigint" }).notNull(),
    eventId: text("event_id").notNull(),
    runId: text("run_id"),
    workspaceCommandId: text("workspace_command_id"),
    envelopeSha256: text("envelope_sha256"),
    eventType: text("event_type").notNull(),
    reason: text("reason", {
      enum: ["unknown_run", "payload_unstorable", "workspace_owner_unverified"],
    }).notNull(),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    ownerShape: check(
      "execution_event_skips_owner_shape_check",
      sql`(
      (${t.reason} = 'workspace_owner_unverified' AND ${t.runId} IS NULL
        AND ${t.workspaceCommandId} IS NOT NULL AND ${t.envelopeSha256} ~ '^[a-f0-9]{64}$'
        AND ${t.envelopeSha256} IS NOT NULL)
      OR (${t.reason} <> 'workspace_owner_unverified' AND ${t.runId} IS NOT NULL
        AND ${t.workspaceCommandId} IS NULL AND ${t.envelopeSha256} IS NULL)
    )`,
    ),
    uniqStreamSequence: unique(
      "execution_event_skips_stream_sequence_unique",
    ).on(t.eventStreamId, t.hostSequence),
    uniqEvent: unique("execution_event_skips_event_unique").on(t.eventId),
    idxScan: index("execution_event_skips_stream_scan_idx").on(
      t.eventStreamId,
      t.hostSequence,
    ),
  }),
);

export const runSessionIncarnations = pgTable(
  "run_session_incarnations",
  {
    id: text("id").primaryKey(),
    runSessionId: text("run_session_id")
      .notNull()
      .references(() => runSessions.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    assignmentEpoch: integer("assignment_epoch"),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    hostSessionId: text("host_session_id").notNull(),
    hostBootId: text("host_boot_id"),
    acpSessionId: text("acp_session_id"),
    state: text("state", {
      enum: [
        "created",
        "active",
        "checkpointed",
        "exited",
        "crashed",
        "lost",
        "deleted",
      ],
    }).notNull(),
    contextNodeAttemptId: text("context_node_attempt_id").references(
      (): AnyPgColumn => nodeAttempts.id,
      { onDelete: "set null" },
    ),
    origin: text("origin", { enum: ["native", "legacy_backfill"] }).notNull(),
    // ADR-182: this incarnation's `initialize` steering advertisement. NULL =
    // not observed (pre-contract rows, older hosts) and reads as unsupported.
    steeringSupported: boolean("steering_supported"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    activatedAt: timestamp("activated_at", {
      withTimezone: true,
      mode: "date",
    }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    terminalReason: jsonb("terminal_reason").$type<Record<string, unknown>>(),
  },
  (t) => ({
    isolationOwner: unique("isolation_incarnation_owner_uq").on(t.id, t.runId, t.executionAssignmentId, t.executionHostId, t.assignmentEpoch),
    uniqRunIncarnation: unique(
      "run_session_incarnations_run_incarnation_uq",
    ).on(t.runId, t.id),
    uniqHostSession: unique("run_session_incarnations_host_session_uq").on(
      t.executionHostId,
      t.hostSessionId,
    ),
    uniqActiveRunSession: uniqueIndex(
      "run_session_incarnations_active_run_session_uq",
    )
      .on(t.runSessionId)
      .where(sql`${t.state} IN ('created', 'active', 'checkpointed')`),
    byContextAttempt: index("run_session_incarnations_context_attempt_idx")
      .on(t.runId, t.contextNodeAttemptId, t.createdAt.desc(), t.id.desc())
      .where(sql`${t.contextNodeAttemptId} IS NOT NULL`),
    byCurrentContext: index("run_session_incarnations_current_context_idx").on(
      t.runId,
      sql`(${t.state} IN ('created', 'active', 'checkpointed')) DESC`,
      t.createdAt.desc(),
      t.id.desc(),
    ),
  }),
);

export const executionEvents = pgTable(
  "execution_events",
  {
    id: text("id").primaryKey(),
    source: text("source", {
      enum: ["host", "manager", "legacy_import"],
    }).notNull(),
    sourceKey: text("source_key"),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id").references(
      () => executionHosts.id,
      { onDelete: "restrict" },
    ),
    eventStreamId: text("event_stream_id").references(
      () => executionEventStreams.id,
      { onDelete: "restrict" },
    ),
    hostSequence: bigint("host_sequence", { mode: "bigint" }),
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    assignmentEpoch: integer("assignment_epoch"),
    runSessionIncarnationId: text("run_session_incarnation_id").references(
      () => runSessionIncarnations.id,
      { onDelete: "set null" },
    ),
    hostBootId: text("host_boot_id"),
    hostSessionId: text("host_session_id"),
    envelopeVersion: integer("envelope_version"),
    eventType: text("event_type").notNull(),
    payloadSchema: text("payload_schema").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    payloadSha256: text("payload_sha256"),
    payloadBytes: integer("payload_bytes"),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    runSequence: bigint("run_sequence", { mode: "bigint" }),
    ingestDisposition: text("ingest_disposition", {
      enum: ["pending_gap", "accepted", "stale_epoch", "quarantined"],
    }).notNull(),
    ingestError: jsonb("ingest_error").$type<Record<string, unknown>>(),
  },
  (t) => ({
    uniqHostPosition: uniqueIndex("execution_events_host_position_uq")
      .on(t.eventStreamId, t.hostSequence)
      .where(sql`${t.eventStreamId} IS NOT NULL`),
    uniqSourceKey: uniqueIndex("execution_events_source_run_key_uq")
      .on(t.source, t.runId, t.sourceKey)
      .where(sql`${t.sourceKey} IS NOT NULL`),
    uniqRunSequence: uniqueIndex("execution_events_run_sequence_uq")
      .on(t.runId, t.runSequence)
      .where(sql`${t.runSequence} IS NOT NULL`),
    idxRunSequence: index("execution_events_run_sequence_idx").on(
      t.runId,
      t.runSequence,
    ),
    idxAcceptedUsage: index("execution_events_accepted_usage_run_sequence_idx")
      .on(t.runId, t.runSequence)
      .where(
        sql`${t.eventType} = 'usage.recorded' AND ${t.ingestDisposition} = 'accepted' AND ${t.runSequence} IS NOT NULL`,
      ),
    sourceShapeCheck: check(
      "execution_events_source_shape_check",
      sql`(${t.source} = 'host' AND ${t.eventStreamId} IS NOT NULL AND ${t.hostSequence} IS NOT NULL) OR (${t.source} IN ('manager', 'legacy_import') AND ${t.sourceKey} IS NOT NULL AND ${t.eventStreamId} IS NULL AND ${t.hostSequence} IS NULL)`,
    ),
    protocolBoundsCheck: check(
      "execution_events_protocol_bounds_check",
      sql`(${t.hostSequence} IS NULL OR ${t.hostSequence} >= 0) AND (${t.runSequence} IS NULL OR ${t.runSequence} >= 0) AND (${t.assignmentEpoch} IS NULL OR ${t.assignmentEpoch} >= 1) AND (${t.payloadBytes} IS NULL OR ${t.payloadBytes} BETWEEN 0 AND 1048576) AND (${t.source} <> 'host' OR (${t.executionHostId} IS NOT NULL AND ${t.hostBootId} IS NOT NULL AND (${t.envelopeVersion} = 1 OR (${t.envelopeVersion} = 2 AND ${t.eventType} = 'workspace.command.terminal' AND ${t.payloadSchema} = 'maister.workspace.command.terminal.v1'))))`,
    ),
  }),
);

// ADR-167 D8: manager-owned metadata for host-owned runtime bytes. The private
// host path exists only in supervisor SQLite; the web tier addresses content by
// this opaque ID and derives the host/run binding from this catalog.
export const executionRuntimeObjects = pgTable(
  "execution_runtime_objects",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    assignmentEpoch: integer("assignment_epoch"),
    runSessionIncarnationId: text("run_session_incarnation_id").references(
      () => runSessionIncarnations.id,
      { onDelete: "set null" },
    ),
    kind: text("kind", { enum: RUNTIME_OBJECT_KINDS }).notNull(),
    logicalName: text("logical_name").notNull(),
    mimeType: text("mime_type").notNull(),
    declaredSizeBytes: bigint("declared_size_bytes", { mode: "bigint" }),
    declaredSha256: text("declared_sha256"),
    sizeBytes: bigint("size_bytes", { mode: "bigint" }),
    sha256: text("sha256"),
    generation: integer("generation").notNull(),
    retentionClass: text("retention_class", {
      enum: RUNTIME_OBJECT_RETENTION_CLASSES,
    }).notNull(),
    state: text("state", { enum: RUNTIME_OBJECT_STATES }).notNull(),
    sourceEventId: text("source_event_id").references(
      () => executionEvents.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    sealedAt: timestamp("sealed_at", { withTimezone: true, mode: "date" }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    // S3.6 (D5): the last reason the retention sweep kept this object — an
    // actionable hold, never an error. Cleared by nothing; overwritten per sweep.
    retentionHold: jsonb("retention_hold").$type<RuntimeObjectRetentionHold>(),
  },
  (t) => ({
    runGeneration: unique("execution_runtime_objects_run_generation_uq").on(
      t.runId,
      t.id,
      t.generation,
    ),
    uniqSourceEvent: uniqueIndex("execution_runtime_objects_source_event_uq")
      .on(t.sourceEventId)
      .where(sql`${t.sourceEventId} IS NOT NULL`),
    idxRunState: index("execution_runtime_objects_run_state_idx").on(
      t.runId,
      t.state,
    ),
    idxExpiry: index("execution_runtime_objects_expiry_idx")
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} IS NOT NULL`),
    // S3.6 (D5): the fair sweep walks candidates in (created_at, id) keyset
    // order so protected rows at the front cannot starve later eligible ones.
    idxRetentionScan: index("execution_runtime_objects_retention_scan_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.state} IN ('available', 'deleting')`),
    idxPendingAttachments: index(
      "execution_runtime_objects_pending_attachments_idx",
    )
      .on(t.createdAt, t.id)
      .where(sql`${t.state} = 'pending' AND ${t.kind} = 'attachment'`),
    idxDiagnosticAvailable: index(
      "execution_runtime_objects_diagnostic_available_idx",
    )
      .on(t.runId)
      .where(sql`${t.kind} = 'diagnostic' AND ${t.state} = 'available'`),
    sizeCheck: check(
      "execution_runtime_objects_size_check",
      sql`${t.sizeBytes} IS NULL OR ${t.sizeBytes} >= 0`,
    ),
    generationCheck: check(
      "execution_runtime_objects_generation_check",
      sql`${t.generation} >= 1`,
    ),
    logicalNameCheck: check(
      "execution_runtime_objects_logical_name_check",
      sql`char_length(${t.logicalName}) BETWEEN 1 AND 255 AND ${t.logicalName} NOT IN ('.', '..') AND ${t.logicalName} !~ '[\\\\/]'`,
    ),
    metadataStateCheck: check(
      "execution_runtime_objects_metadata_state_check",
      sql`((${t.state} = 'pending' OR (${t.state} IN ('deleting', 'deleted') AND ${t.kind} = 'attachment' AND ${t.retentionClass} = 'run' AND ${t.declaredSizeBytes} IS NOT NULL AND ${t.declaredSha256} IS NOT NULL)) AND ${t.sizeBytes} IS NULL AND ${t.sha256} IS NULL AND ${t.sealedAt} IS NULL) OR (${t.state} IN ('pending', 'available', 'deleting', 'missing', 'deleted', 'expired', 'corrupt') AND ${t.sizeBytes} IS NOT NULL AND ${t.sha256} IS NOT NULL AND ${t.sha256} ~ '^[a-f0-9]{64}$' AND ${t.sealedAt} IS NOT NULL)`,
    ),
    declarationCheck: check(
      "execution_runtime_objects_declaration_check",
      sql`(${t.declaredSizeBytes} IS NULL AND ${t.declaredSha256} IS NULL) OR (${t.declaredSizeBytes} IS NOT NULL AND ${t.declaredSizeBytes} >= 0 AND ${t.declaredSha256} IS NOT NULL AND ${t.declaredSha256} ~ '^[a-f0-9]{64}$')`,
    ),
    ephemeralExpiryCheck: check(
      "execution_runtime_objects_ephemeral_expiry_check",
      sql`(${t.retentionClass} = 'ephemeral') = (${t.expiresAt} IS NOT NULL)`,
    ),
  }),
);

// S3.6 (D5): one durable keyset marker for the fair runtime-object retention
// sweep. It advances past protected rows too, so every later eligible object is
// reached; a sweep that examines fewer rows than its page wraps to the start.
export const executionRuntimeObjectRetentionProgress = pgTable(
  "execution_runtime_object_retention_progress",
  {
    id: text("id").primaryKey(),
    cursorCreatedAt: timestamp("cursor_created_at", {
      withTimezone: true,
      mode: "date",
    }),
    cursorId: text("cursor_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    cursorCheck: check(
      "execution_runtime_object_retention_progress_cursor_check",
      sql`(${t.cursorCreatedAt} IS NULL AND ${t.cursorId} IS NULL) OR (${t.cursorCreatedAt} IS NOT NULL AND ${t.cursorId} IS NOT NULL)`,
    ),
  }),
);

export type ExecutionRuntimeObjectRetentionProgress =
  typeof executionRuntimeObjectRetentionProgress.$inferSelect;

export const executionEventConsumers = pgTable(
  "execution_event_consumers",
  {
    consumerName: text("consumer_name").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    lastRunSequence: bigint("last_run_sequence", { mode: "bigint" }),
    maxAvailableSequence: bigint("max_available_sequence", { mode: "bigint" })
      .notNull()
      .default(sql`-1`),
    state: text("state", { enum: ["ready", "retrying", "poisoned"] })
      .notNull()
      .default("ready"),
    attempts: integer("attempts").notNull().default(0),
    nextRetryAt: timestamp("next_retry_at", {
      withTimezone: true,
      mode: "date",
    }),
    poisonEventId: text("poison_event_id").references(
      () => executionEvents.id,
      { onDelete: "set null" },
    ),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    claimOwner: text("claim_owner"),
    claimExpiresAt: timestamp("claim_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastServedAt: timestamp("last_served_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.consumerName, t.runId] }),
    idxRetry: index("execution_event_consumers_retry_idx").on(
      t.nextRetryAt,
      t.claimExpiresAt,
    ),
    idxService: index("execution_event_consumers_service_idx")
      .on(t.lastServedAt.asc().nullsFirst(), t.runId, t.consumerName)
      .where(sql`${t.state} <> 'poisoned'`),
    idxDueService: index("execution_event_consumers_due_service_idx")
      .on(t.lastServedAt.asc().nullsFirst(), t.runId, t.consumerName)
      .where(
        sql`${t.state} <> 'poisoned' AND ${t.maxAvailableSequence} > COALESCE(${t.lastRunSequence}, -1)`,
      ),
    chkMaxAvailableSequence: check(
      "execution_event_consumers_max_available_sequence_check",
      sql`${t.maxAvailableSequence} >= -1`,
    ),
    // The service index is partial on `state <> 'poisoned'`, so the operator
    // poison count and its keyset page had no index at all. Complement, in the
    // page's own keyset order.
    idxPoisoned: index("execution_event_consumers_poisoned_idx")
      .on(t.runId, t.consumerName)
      .where(sql`${t.state} = 'poisoned'`),
  }),
);

export const executionProjectionBackfills = pgTable(
  "execution_projection_backfills",
  {
    consumerName: text("consumer_name").primaryKey(),
    afterRunId: text("after_run_id"),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
);

export const executionDataPlaneImports = pgTable(
  "execution_data_plane_imports",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    sourceKind: text("source_kind", {
      enum: [
        "events",
        "transcript",
        "cost",
        "runtime_objects",
        "scratch_session",
      ],
    }).notNull(),
    state: text("state", { enum: ["pending", "complete", "missing", "failed"] })
      .notNull()
      .default("pending"),
    sourceFingerprint: text("source_fingerprint"),
    lastSourcePosition: text("last_source_position"),
    importedCount: integer("imported_count").notNull().default(0),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.runId, t.sourceKind] }),
    // S4.7 / D9 step 10: 0135's five-lane preflight, made permanent. A
    // `complete` record carries its proof or it is not a record.
    completeProofCheck: check(
      "execution_data_plane_imports_complete_proof_check",
      sql`${t.state} <> 'complete' OR (${t.sourceFingerprint} IS NOT NULL AND ${t.lastSourcePosition} IS NOT NULL AND ${t.startedAt} IS NOT NULL AND ${t.completedAt} IS NOT NULL AND ${t.attempts} > 0 AND ${t.lastError} IS NULL)`,
    ),
  }),
);

export const executionEventIngestFailures = pgTable(
  "execution_event_ingest_failures",
  {
    id: text("id").primaryKey(),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    streamId: text("stream_id"),
    eventIdText: text("event_id_text"),
    sequenceText: text("sequence_text"),
    reason: text("reason").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>(),
    encodedBytes: integer("encoded_bytes").notNull().default(0),
    occurrences: integer("occurrences").notNull().default(1),
    firstSeenAt: timestamp("first_seen_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqFailure: unique("execution_event_ingest_failures_identity_uq").on(
      t.executionHostId,
      t.streamId,
      t.eventIdText,
      t.sequenceText,
      t.reason,
    ),
  }),
);

export type ExecutionEvent = typeof executionEvents.$inferSelect;

export type ExecutionEventStream = typeof executionEventStreams.$inferSelect;

export type RunSessionIncarnation = typeof runSessionIncarnations.$inferSelect;

export type ExecutionRuntimeObject =
  typeof executionRuntimeObjects.$inferSelect;

export const executionIsolationBindings = pgTable(
  "execution_isolation_bindings",
  {
    id: uuid("id").primaryKey(),
    ownerKind: text("owner_kind", { enum: ["acp_session", "workspace_command", "project_setup", "mcp_probe"] }).notNull(),
    commandId: text("command_id"),
    runId: text("run_id"),
    assignmentId: text("assignment_id"),
    assignmentEpoch: integer("assignment_epoch"),
    operationId: uuid("operation_id"),
    executionHostId: text("execution_host_id").notNull(),
    hostKey: text("host_key").notNull(),
    hostStoreId: text("host_store_id").notNull(),
    hostBootId: text("host_boot_id").notNull(),
    capabilityDigest: text("capability_digest").notNull(),
    workspaceHandle: text("workspace_handle"),
    workspaceGeneration: integer("workspace_generation"),
    slotKey: text("slot_key"),
    sessionName: text("session_name"),
    createGeneration: integer("create_generation"),
    policyDigest: text("policy_digest").notNull(),
    authorityDigest: text("authority_digest").notNull(),
    requestDigest: text("request_digest").notNull(),
    isolationIntent: jsonb("isolation_intent").$type<StoredIsolationIntent>(),
    executionId: uuid("execution_id"),
    incarnationId: text("incarnation_id"),
    driver: text("driver", { enum: ["darwin_seatbelt", "linux_bwrap"] }),
    appliedDigest: text("applied_digest"),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    state: text("state", { enum: ["pending", "applied", "retiring", "held", "retired"] }).notNull(),
    holdReason: text("hold_reason", { enum: ["receipt_unavailable", "proof_mismatch", "scope_unverified", "owner_conflict"] }),
    stopRequestedAt: timestamp("stop_requested_at", { withTimezone: true }),
    retirementKind: text("retirement_kind", { enum: ["scope_empty", "boot_changed", "no_start"] }),
    retirementDigest: text("retirement_digest"),
    physicalRetiredAt: timestamp("physical_retired_at", { withTimezone: true }),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    retryDeadlineAt: timestamp("retry_deadline_at", { withTimezone: true }).notNull(),
    claimToken: uuid("claim_token"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    compactedAt: timestamp("compacted_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "isolation_binding_command_fk",
      columns: [t.commandId, t.runId, t.assignmentId, t.executionHostId, t.assignmentEpoch],
      foreignColumns: [executionCommands.id, executionCommands.runId, executionCommands.executionAssignmentId, executionCommands.executionHostId, executionCommands.assignmentEpoch],
    }).onDelete("cascade"),
    foreignKey({
      name: "isolation_binding_assignment_fk",
      columns: [t.assignmentId, t.runId, t.executionHostId, t.assignmentEpoch],
      foreignColumns: [executionAssignments.id, executionAssignments.runId, executionAssignments.executionHostId, executionAssignments.epoch],
    }),
    foreignKey({
      name: "isolation_binding_incarnation_fk",
      columns: [t.incarnationId, t.runId, t.assignmentId, t.executionHostId, t.assignmentEpoch],
      foreignColumns: [runSessionIncarnations.id, runSessionIncarnations.runId, runSessionIncarnations.executionAssignmentId, runSessionIncarnations.executionHostId, runSessionIncarnations.assignmentEpoch],
    }),
    foreignKey({
      name: "isolation_binding_operation_fk",
      columns: [t.operationId, t.executionHostId, t.hostStoreId],
      foreignColumns: [projectHostOperations.id, projectHostOperations.executionHostId, projectHostOperations.hostStoreId],
    }).onDelete("cascade"),
    uniqueIndex("isolation_binding_command_uq").on(t.commandId).where(sql`${t.commandId} IS NOT NULL`),
    uniqueIndex("isolation_binding_operation_uq").on(t.operationId).where(sql`${t.operationId} IS NOT NULL`),
    uniqueIndex("isolation_binding_incarnation_uq").on(t.incarnationId).where(sql`${t.incarnationId} IS NOT NULL`),
    uniqueIndex("isolation_binding_execution_uq").on(t.executionHostId, t.hostStoreId, t.executionId).where(sql`${t.executionId} IS NOT NULL`),
    index("isolation_binding_due_idx").on(t.executionHostId, t.hostStoreId, t.nextRetryAt, t.id).where(sql`${t.state} <> 'retired' AND ${t.nextRetryAt} IS NOT NULL`),
    index("isolation_binding_workspace_idx").on(t.executionHostId, t.workspaceHandle, t.hostStoreId, t.workspaceGeneration).where(sql`${t.state} <> 'retired' AND ${t.workspaceHandle} IS NOT NULL`),
    index("isolation_binding_run_idx").on(t.runId, t.assignmentId, t.id).where(sql`${t.runId} IS NOT NULL AND ${t.state} <> 'retired'`),
    index("isolation_binding_run_projection_idx").on(t.runId, t.assignmentId, t.slotKey),
    check("isolation_binding_owner_ck", sql`(
      num_nonnulls(${t.commandId}, ${t.operationId}) = 1
      AND ((${t.commandId} IS NOT NULL AND num_nonnulls(${t.runId}, ${t.assignmentId}, ${t.assignmentEpoch}) = 3 AND ${t.assignmentEpoch} > 0
            AND ${t.ownerKind} IN ('acp_session', 'workspace_command'))
        OR (${t.operationId} IS NOT NULL AND num_nonnulls(${t.runId}, ${t.assignmentId}, ${t.assignmentEpoch}) = 0
            AND ${t.ownerKind} IN ('project_setup', 'mcp_probe')))
      AND ((${t.ownerKind} = 'acp_session' AND ${t.slotKey} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$'
            AND length(${t.sessionName}) BETWEEN 1 AND 256 AND ${t.createGeneration} >= 0)
        OR (${t.ownerKind} <> 'acp_session' AND num_nonnulls(${t.slotKey}, ${t.sessionName}, ${t.createGeneration}) = 0))
    ) IS TRUE`),
    check("isolation_binding_target_ck", sql`(
      ${t.hostKey} ~ '^[A-Za-z0-9_-]{8,64}$' AND ${t.hostStoreId} ~ '^[A-Za-z0-9_-]{1,128}$'
      AND public.isolation_uuid_text(${t.hostBootId})
      AND ${t.policyDigest} ~ '^[a-f0-9]{64}$' AND ${t.authorityDigest} ~ '^[a-f0-9]{64}$'
      AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ${t.capabilityDigest} ~ '^[a-f0-9]{64}$'
      AND (num_nonnulls(${t.workspaceHandle}, ${t.workspaceGeneration}) = 0
        OR (${t.workspaceHandle} ~ '^ws_[a-f0-9]{32}$' AND ${t.workspaceGeneration} > 0))
      AND (${t.isolationIntent} IS NULL OR public.valid_isolation_dispatch_intent(${t.isolationIntent}))
      AND ((${t.isolationIntent} IS NULL) = (${t.compactedAt} IS NOT NULL))
    ) IS TRUE`),
    check("isolation_binding_application_ck", sql`(
      (num_nonnulls(${t.driver}, ${t.appliedDigest}, ${t.appliedAt}) = 0 AND ${t.incarnationId} IS NULL
        AND ${t.state} <> 'applied'
        OR (${t.driver} IN ('darwin_seatbelt', 'linux_bwrap') AND ${t.appliedDigest} ~ '^[a-f0-9]{64}$'
          AND ${t.appliedAt} IS NOT NULL AND ${t.executionId} IS NOT NULL AND ${t.state} <> 'pending'
          AND ((${t.ownerKind} = 'acp_session') = (${t.incarnationId} IS NOT NULL))))
    ) IS TRUE`),
    check("isolation_binding_lifecycle_ck", sql`(
      ${t.state} IN ('pending','applied','retiring','held','retired')
      AND ((${t.state} = 'held') = (${t.holdReason} IS NOT NULL))
      AND (${t.holdReason} IS NULL OR ${t.holdReason} IN ('receipt_unavailable','proof_mismatch','scope_unverified','owner_conflict'))
      AND (${t.state} <> 'retiring' OR ${t.stopRequestedAt} IS NOT NULL)
      AND (${t.state} <> 'applied' OR ${t.stopRequestedAt} IS NULL)
      AND ((${t.claimToken} IS NULL) = (${t.claimExpiresAt} IS NULL))
      AND (${t.compactedAt} IS NULL OR ${t.state} = 'retired')
      AND ((${t.state} <> 'retired' AND num_nonnulls(${t.retirementKind}, ${t.retirementDigest}, ${t.physicalRetiredAt}) = 0)
        OR (${t.state} = 'retired' AND ${t.nextRetryAt} IS NULL AND ${t.claimToken} IS NULL
            AND ${t.retirementDigest} ~ '^[a-f0-9]{64}$' AND ${t.physicalRetiredAt} IS NOT NULL
            AND ((${t.retirementKind} = 'no_start' AND ${t.executionId} IS NULL AND ${t.appliedAt} IS NULL)
              OR (${t.retirementKind} IN ('scope_empty','boot_changed') AND ${t.executionId} IS NOT NULL))))
    ) IS TRUE`),
  ],
);
