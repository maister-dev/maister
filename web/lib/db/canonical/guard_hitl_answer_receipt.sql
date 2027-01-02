CREATE OR REPLACE FUNCTION public.guard_hitl_answer_receipt()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'hitl_api_answer_receipts' THEN
    RAISE EXCEPTION 'API answer provenance is immutable' USING ERRCODE='23514';
  END IF;
  IF (OLD.assigned_question_version IS NOT NULL OR NEW.assigned_question_version IS NOT NULL) AND (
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
        AND (
          (CASE WHEN jsonb_typeof(NEW.response) = 'object' THEN NEW.response - '_agentResume' ELSE NEW.response END)
          IS DISTINCT FROM
          (CASE WHEN jsonb_typeof(OLD.response) = 'object' THEN OLD.response - '_agentResume' ELSE OLD.response END)
          OR NEW.additional_note IS DISTINCT FROM OLD.additional_note
          OR NEW.schema IS DISTINCT FROM OLD.schema
          OR NEW.chosen_disposition IS DISTINCT FROM OLD.chosen_disposition
        ))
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
