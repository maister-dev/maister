CREATE OR REPLACE FUNCTION public.guard_project_agent_turn()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  thread project_agent_conversations%ROWTYPE;
  prior project_agent_conversation_turns%ROWTYPE;
BEGIN
  PERFORM public.assert_project_agent_conversation_writer();
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_OP='INSERT' THEN
    SELECT * INTO thread FROM project_agent_conversations WHERE id=NEW.conversation_id FOR UPDATE;
    IF NOT FOUND OR thread.archived_at IS NOT NULL THEN
      RAISE check_violation USING MESSAGE='Conversation missing or archived', CONSTRAINT='agent_turn_inactive';
    END IF;
    SELECT * INTO prior FROM project_agent_conversation_turns
      WHERE conversation_id=NEW.conversation_id ORDER BY ordinal DESC LIMIT 1;
    IF NEW.disposition<>'queued' OR NEW.stop_requested_at IS NOT NULL
       OR NEW.ordinal<>coalesce(prior.ordinal,0)+1 OR NEW.prior_turn_run_id IS DISTINCT FROM prior.run_id
       OR (NEW.ordinal=1 AND (NEW.request_digest<>thread.creation_digest OR NEW.request_key<>thread.creation_key))
       OR NEW.request_envelope->>'kind' IS DISTINCT FROM
          (CASE WHEN NEW.ordinal=1 THEN 'new' WHEN NEW.retry_of_turn_run_id IS NULL THEN 'append' ELSE 'retry' END)
       OR (NEW.retry_of_turn_run_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM project_agent_conversation_turns WHERE run_id=NEW.retry_of_turn_run_id
            AND conversation_id=NEW.conversation_id AND ordinal<NEW.ordinal
            AND released_at IS NOT NULL AND disposition<>'answered' AND request_envelope-'kind'=NEW.request_envelope-'kind'))
    THEN RAISE check_violation USING MESSAGE='Invalid turn chain or request receipt',
       CONSTRAINT='agent_turn_append'; END IF;
  ELSIF ROW(NEW.run_id,NEW.conversation_id,NEW.ordinal,NEW.request_key,NEW.request_digest,NEW.prior_turn_run_id,
            NEW.retry_of_turn_run_id,NEW.request_envelope,NEW.context_manifest,NEW.queue_deadline_at,NEW.created_at)
        IS DISTINCT FROM
        ROW(OLD.run_id,OLD.conversation_id,OLD.ordinal,OLD.request_key,OLD.request_digest,OLD.prior_turn_run_id,
            OLD.retry_of_turn_run_id,OLD.request_envelope,OLD.context_manifest,OLD.queue_deadline_at,OLD.created_at)
     OR (OLD.released_at IS NOT NULL AND NEW IS DISTINCT FROM OLD)
     OR (OLD.settled_at IS NOT NULL AND (to_jsonb(OLD)-'released_at') IS DISTINCT FROM (to_jsonb(NEW)-'released_at'))
     OR (OLD.stop_requested_at IS NOT NULL AND (ROW(NEW.stop_requested_at,NEW.stop_reason)
         IS DISTINCT FROM ROW(OLD.stop_requested_at,OLD.stop_reason) OR NEW.answer_payload IS NOT NULL))
     OR (NEW.stop_requested_at IS NOT NULL AND NEW.answer_payload IS NOT NULL)
     OR (OLD.exec_deadline_at IS NOT NULL AND NEW.exec_deadline_at IS DISTINCT FROM OLD.exec_deadline_at)
     OR (OLD.disposition='queued' AND NEW.disposition NOT IN ('queued','running','cancelled','queue_expired'))
     OR (OLD.disposition IN ('running','reconciliation_required') AND NEW.disposition IN ('queued','queue_expired'))
     OR (OLD.disposition='reconciliation_required' AND NEW.disposition='running')
    THEN RAISE check_violation USING MESSAGE='Invalid private turn transition',
      CONSTRAINT='agent_turn_immutable'; END IF;
  RETURN NEW;
END $function$;
