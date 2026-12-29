ALTER TABLE "hitl_requests" DROP CONSTRAINT "hitl_requests_agent_question_supersession_check";--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "assigned_question_version" integer;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "assigned_question_turn_ordinal" integer;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "assigned_question_request_key" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "assigned_question_payload_digest" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "requested_disposition" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "chosen_disposition" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "continuation_instruction" text;--> statement-breakpoint
CREATE UNIQUE INDEX "hitl_assigned_question_turn_request_uq" ON "hitl_requests" USING btree ("run_id","assigned_question_turn_ordinal","assigned_question_request_key") WHERE "hitl_requests"."assigned_question_version" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "hitl_assigned_question_open_run_uq" ON "hitl_requests" USING btree ("run_id") WHERE "hitl_requests"."assigned_question_version" IS NOT NULL AND "hitl_requests"."responded_at" IS NULL AND "hitl_requests"."superseded_at" IS NULL AND "hitl_requests"."activation_state" IN ('pending_termination', 'active');--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_assigned_question_shape_check" CHECK ((
        (
          "hitl_requests"."assigned_question_version" IS NULL
          AND "hitl_requests"."assigned_question_turn_ordinal" IS NULL
          AND "hitl_requests"."assigned_question_request_key" IS NULL
          AND "hitl_requests"."assigned_question_payload_digest" IS NULL
          AND "hitl_requests"."requested_disposition" IS NULL
          AND "hitl_requests"."chosen_disposition" IS NULL
          AND "hitl_requests"."continuation_instruction" IS NULL
        )
        OR (
          "hitl_requests"."assigned_question_version" = 1
          AND "hitl_requests"."kind" = 'agent_question'
          AND "hitl_requests"."task_id" IS NOT NULL
          AND "hitl_requests"."flow_node_attempt_id" IS NULL
          AND "hitl_requests"."specialist_assignment_id" IS NULL
          AND "hitl_requests"."retrigger_mode" IS DISTINCT FROM 'triage'
          AND "hitl_requests"."assigned_question_turn_ordinal" >= 0
          AND length("hitl_requests"."assigned_question_request_key") BETWEEN 1 AND 128
          AND "hitl_requests"."assigned_question_payload_digest" ~ '^[a-f0-9]{64}$'
          AND "hitl_requests"."requested_disposition" IN ('resume', 'new_attempt', 'record_only', 'human_choice')
          AND (
            "hitl_requests"."continuation_instruction" IS NULL
            OR (
              length("hitl_requests"."continuation_instruction") <= 2000
              AND length(btrim("hitl_requests"."continuation_instruction")) >= 1
            )
          )
          AND (
            "hitl_requests"."chosen_disposition" IS NULL
            OR (
              "hitl_requests"."responded_at" IS NOT NULL
              AND "hitl_requests"."chosen_disposition" IN ('resume', 'new_attempt', 'record_only')
              AND (
                "hitl_requests"."requested_disposition" = 'human_choice'
                OR "hitl_requests"."chosen_disposition" = "hitl_requests"."requested_disposition"
                OR "hitl_requests"."chosen_disposition" = 'record_only'
              )
            )
          )
        )
      ) IS TRUE);--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_requests_agent_question_supersession_check" CHECK ((
        "hitl_requests"."kind" <> 'agent_question'
        AND "hitl_requests"."superseded_at" IS NULL
        AND "hitl_requests"."superseded_by_hitl_request_id" IS NULL
        AND "hitl_requests"."superseded_by_run_id" IS NULL
      ) OR (
        "hitl_requests"."kind" = 'agent_question'
        AND (
          (
            "hitl_requests"."superseded_at" IS NULL
            AND "hitl_requests"."superseded_by_hitl_request_id" IS NULL
            AND "hitl_requests"."superseded_by_run_id" IS NULL
          ) OR (
            "hitl_requests"."superseded_at" IS NOT NULL
            AND (
              ("hitl_requests"."superseded_by_hitl_request_id" IS NOT NULL AND "hitl_requests"."superseded_by_run_id" IS NULL)
              OR ("hitl_requests"."superseded_by_hitl_request_id" IS NULL AND "hitl_requests"."superseded_by_run_id" IS NOT NULL)
              OR (
                "hitl_requests"."flow_node_attempt_id" IS NOT NULL
                AND "hitl_requests"."responded_at" IS NULL
                AND "hitl_requests"."superseded_by_hitl_request_id" IS NULL
                AND "hitl_requests"."superseded_by_run_id" IS NULL
              )
              OR (
                "hitl_requests"."assigned_question_version" IS NOT NULL
                AND "hitl_requests"."responded_at" IS NULL
                AND "hitl_requests"."superseded_by_hitl_request_id" IS NULL
                AND "hitl_requests"."superseded_by_run_id" IS NULL
              )
            )
          )
        )
      ) OR (
        "hitl_requests"."kind" = 'permission'
        AND "hitl_requests"."superseded_at" IS NOT NULL
        AND "hitl_requests"."superseded_by_hitl_request_id" IS NOT NULL
        AND "hitl_requests"."superseded_by_run_id" IS NULL
        AND "hitl_requests"."responded_at" IS NULL
        AND coalesce("hitl_requests"."schema"->'agentPrompt'->>'version', '') = '1'
      ));

--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_hitl_answer_receipt()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'hitl_api_answer_receipts' THEN
    RAISE EXCEPTION 'API answer provenance is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.assigned_question_version IS NOT NULL AND (
    NEW.assigned_question_version IS DISTINCT FROM OLD.assigned_question_version
    OR NEW.assigned_question_turn_ordinal IS DISTINCT FROM OLD.assigned_question_turn_ordinal
    OR NEW.assigned_question_request_key IS DISTINCT FROM OLD.assigned_question_request_key
    OR NEW.assigned_question_payload_digest IS DISTINCT FROM OLD.assigned_question_payload_digest
    OR NEW.requested_disposition IS DISTINCT FROM OLD.requested_disposition
    OR NEW.continuation_instruction IS DISTINCT FROM OLD.continuation_instruction
  ) THEN
    RAISE EXCEPTION 'Assigned question identity and disposition request are immutable'
      USING ERRCODE='23514', CONSTRAINT='hitl_assigned_question_immutable';
  END IF;
  IF OLD.accepted_id IS NOT NULL AND (
    NEW.accepted_id IS DISTINCT FROM OLD.accepted_id OR NEW.answer_accepted_at IS DISTINCT FROM OLD.answer_accepted_at
    OR NEW.answer_attribution IS DISTINCT FROM OLD.answer_attribution
    OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.step_id IS DISTINCT FROM OLD.step_id
    OR (OLD.kind IN ('form','human') AND (OLD.schema ? 'structuredAsk' OR OLD.schema->>'kind' = 'structured_ask')
        AND (NEW.response IS DISTINCT FROM OLD.response OR NEW.additional_note IS DISTINCT FROM OLD.additional_note
          OR NEW.schema IS DISTINCT FROM OLD.schema))
    OR (OLD.kind = 'agent_question' AND OLD.assigned_question_version IS NOT NULL
        AND (NEW.response IS DISTINCT FROM OLD.response OR NEW.additional_note IS DISTINCT FROM OLD.additional_note
          OR NEW.schema IS DISTINCT FROM OLD.schema
          OR NEW.chosen_disposition IS DISTINCT FROM OLD.chosen_disposition))
    OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.id IS DISTINCT FROM OLD.id
    OR (OLD.delivery_command_id IS NOT NULL AND NEW.delivery_command_id IS DISTINCT FROM OLD.delivery_command_id)
    OR (OLD.retrigger_event_id IS NOT NULL AND NEW.retrigger_event_id IS DISTINCT FROM OLD.retrigger_event_id)
    OR (OLD.successor_run_id IS NOT NULL AND NEW.successor_run_id IS DISTINCT FROM OLD.successor_run_id)
  ) THEN
    RAISE EXCEPTION 'Accepted HITL identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='permission' AND NEW.responded_at IS NOT NULL AND OLD.responded_at IS NULL
     AND NEW.response->'_closed'->>'reason' IN ('permission_not_pending','session_ended','request_changed','not_requested','delivery_rejected') THEN
    NEW.closed_undelivered_at := NEW.responded_at;
    NEW.last_delivery_error_code := 'HITL_TIMEOUT';
    NEW.last_delivery_error_reason := NEW.response->'_closed'->>'reason';
    NEW.continuation_outcome := 'terminal';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_agent_continuation_episode()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT FROM execution_assignments a
    JOIN runs r ON r.id = a.run_id
    WHERE a.id = NEW.assignment_id AND a.run_id = NEW.run_id
      AND a.epoch = NEW.assignment_epoch
      AND (r.agent_kind = 'operational' OR (r.run_kind = 'agent' AND r.execution_role = 'primary'))
  ) OR (NEW.preparation_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM agent_preparation_operations p
    WHERE p.id = NEW.preparation_id AND p.run_id = NEW.run_id
      AND p.assignment_id = NEW.assignment_id AND p.assignment_epoch = NEW.assignment_epoch
  )) THEN
    RAISE EXCEPTION 'Continuation episode requires the exact operational or primary assignment and preparation'
      USING ERRCODE='23514', CONSTRAINT='agent_continuation_owner';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    ROW(OLD.run_id, OLD.logical_key, OLD.created_at) IS DISTINCT FROM ROW(NEW.run_id, NEW.logical_key, NEW.created_at)
    OR NEW.attempts < OLD.attempts OR NEW.settlement_attempts < OLD.settlement_attempts
    OR OLD.state = 'closed'
    OR (OLD.state = 'attention' AND NEW.state NOT IN ('attention', 'settlement', 'closed'))
    OR (OLD.state = 'settlement' AND NEW.state NOT IN ('settlement', 'attention', 'closed'))
  ) THEN
    RAISE EXCEPTION 'Continuation episode cannot regress or rewrite a closed receipt'
      USING ERRCODE='23514', CONSTRAINT='agent_continuation_transition';
  END IF;
  RETURN NEW;
END
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.valid_task_execution_witness(value jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (
    jsonb_typeof(value) = 'object'
    AND octet_length(value::text) <= 4096
    AND value ?& ARRAY['version','role','targetKind','flowId','attachmentId','targetRevision','inputRevision','attachmentDigest','resultContractSha256','predecessorRunId']
    AND value - ARRAY['version','role','targetKind','flowId','attachmentId','targetRevision','inputRevision','attachmentDigest','resultContractSha256','predecessorRunId','predecessorHandoff'] = '{}'::jsonb
    AND value->'version' = '1'::jsonb
    AND value->>'role' IN ('primary', 'auxiliary')
    AND value->>'targetKind' IN ('flow', 'agent')
    AND jsonb_typeof(value->'targetRevision') = 'number'
    AND (value->>'targetRevision') ~ '^(0|[1-9][0-9]{0,9})$'
    AND jsonb_typeof(value->'inputRevision') = 'number'
    AND (value->>'inputRevision') ~ '^[1-9][0-9]{0,9}$'
    AND (
      (
        value->>'targetKind' = 'flow'
        AND jsonb_typeof(value->'flowId') = 'string'
        AND length(value->>'flowId') BETWEEN 1 AND 256
        AND value->'attachmentId' = 'null'::jsonb
        AND value->'attachmentDigest' = 'null'::jsonb
      )
      OR (
        value->>'targetKind' = 'agent'
        AND value->'flowId' = 'null'::jsonb
        AND jsonb_typeof(value->'attachmentId') = 'string'
        AND length(value->>'attachmentId') BETWEEN 1 AND 256
        AND (
          (value->>'role' = 'primary' AND jsonb_typeof(value->'attachmentDigest') = 'string' AND value->>'attachmentDigest' ~ '^[0-9a-f]{64}$')
          OR (value->>'role' = 'auxiliary' AND (value->'attachmentDigest' = 'null'::jsonb OR (jsonb_typeof(value->'attachmentDigest') = 'string' AND value->>'attachmentDigest' ~ '^[0-9a-f]{64}$')))
        )
      )
    )
    AND (value->'resultContractSha256' = 'null'::jsonb OR (jsonb_typeof(value->'resultContractSha256') = 'string' AND value->>'resultContractSha256' ~ '^[0-9a-f]{64}$'))
    AND (value->'predecessorRunId' = 'null'::jsonb OR (jsonb_typeof(value->'predecessorRunId') = 'string' AND length(value->>'predecessorRunId') BETWEEN 1 AND 256))
    AND (
      NOT (value ? 'predecessorHandoff')
      OR value->'predecessorHandoff' = 'null'::jsonb
      OR (
        jsonb_typeof(value->'predecessorHandoff') = 'object'
        AND (value->'predecessorHandoff') ?& ARRAY['version','kind','predecessorRunId','hitlRequestId','acceptedAnswerId','verifiedSeedSha','preservedSnapshotRef']
        AND (value->'predecessorHandoff') - ARRAY['version','kind','predecessorRunId','hitlRequestId','acceptedAnswerId','verifiedSeedSha','preservedSnapshotRef','feedbackIds','reopenedCompletedTask'] = '{}'::jsonb
        AND (value->'predecessorHandoff')->'version' = '1'::jsonb
        AND (value->'predecessorHandoff')->>'kind' IN ('question_new_attempt', 'return_for_corrections')
        AND jsonb_typeof((value->'predecessorHandoff')->'predecessorRunId') = 'string'
        AND (value->'predecessorHandoff')->>'predecessorRunId' = value->>'predecessorRunId'
        AND ((value->'predecessorHandoff')->'hitlRequestId' = 'null'::jsonb OR (jsonb_typeof((value->'predecessorHandoff')->'hitlRequestId') = 'string' AND length((value->'predecessorHandoff')->>'hitlRequestId') BETWEEN 1 AND 256))
        AND ((value->'predecessorHandoff')->'acceptedAnswerId' = 'null'::jsonb OR (jsonb_typeof((value->'predecessorHandoff')->'acceptedAnswerId') = 'string' AND length((value->'predecessorHandoff')->>'acceptedAnswerId') BETWEEN 1 AND 256))
        AND ((value->'predecessorHandoff')->'verifiedSeedSha' = 'null'::jsonb OR (jsonb_typeof((value->'predecessorHandoff')->'verifiedSeedSha') = 'string' AND (value->'predecessorHandoff')->>'verifiedSeedSha' ~ '^[0-9a-f]{40,64}$'))
        AND ((value->'predecessorHandoff')->'preservedSnapshotRef' = 'null'::jsonb OR (jsonb_typeof((value->'predecessorHandoff')->'preservedSnapshotRef') = 'string' AND length((value->'predecessorHandoff')->>'preservedSnapshotRef') BETWEEN 1 AND 256))
        AND (NOT ((value->'predecessorHandoff') ? 'feedbackIds') OR jsonb_typeof((value->'predecessorHandoff')->'feedbackIds') = 'array')
        AND (NOT ((value->'predecessorHandoff') ? 'reopenedCompletedTask') OR jsonb_typeof((value->'predecessorHandoff')->'reopenedCompletedTask') = 'boolean')
      )
    )
  ) IS TRUE
$function$;
