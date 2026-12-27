CREATE OR REPLACE FUNCTION public.valid_isolation_decision(value jsonb, witness boolean)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (octet_length(value::text) <= 20480 AND jsonb_typeof(value->'slot') = 'string'
    AND value->>'slot' ~ '^([A-Za-z0-9._-]{1,128}|[A-Za-z0-9][A-Za-z0-9._:-]{0,255})$'
    AND public.valid_isolation_sources(value->'sourceRevisions')
    AND (CASE WHEN witness THEN
      public.isolation_object(value, ARRAY['slot','sourceRevisions','decisionDigest'], ARRAY['slot','sourceRevisions','decisionDigest'])
      AND jsonb_typeof(value->'decisionDigest') = 'string' AND value->>'decisionDigest' ~ '^[a-f0-9]{64}$'
    ELSE
      public.isolation_object(value, ARRAY['version','slot','runnerId','required','policy','policyDigest','sourceRevisions'], ARRAY['version','slot','runnerId','required','policy','policyDigest','sourceRevisions'])
      AND value->'version' = '1'::jsonb AND jsonb_typeof(value->'required') = 'boolean'
      AND (value->'runnerId' = 'null'::jsonb OR (jsonb_typeof(value->'runnerId') = 'string' AND length(value->>'runnerId') BETWEEN 1 AND 256))
      AND (value->>'runnerId' IS NOT DISTINCT FROM value#>>'{sourceRevisions,runner,id}')
      AND jsonb_typeof(value->'policyDigest') = 'string' AND value->>'policyDigest' ~ '^[a-f0-9]{64}$'
      AND public.valid_isolation_policy(value->'policy',true)
    END)) IS TRUE
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_isolation_command()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  capture jsonb;
  mode text;
  binding public.execution_isolation_bindings%ROWTYPE;
  session_bound boolean;
  present_required boolean;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT * INTO binding FROM public.execution_isolation_bindings WHERE command_id=OLD.id;
    IF FOUND THEN
      PERFORM public.assert_isolation_writer();
      IF TG_OP = 'DELETE' OR NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
        IF binding.state <> 'retired' OR (TG_OP='DELETE' AND binding.compacted_at IS NULL) THEN
          RAISE check_violation USING MESSAGE='Physical isolation retirement is unresolved', CONSTRAINT='isolation_binding_retirement_required';
        END IF;
      END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  END IF;
  IF NEW.kind NOT IN ('session.create','workspace.run','session.prompt','session.input','session.steer','workspace.release') THEN RETURN NEW; END IF;
  -- A fresh delivery attempt can retain the same state. Evidence-only updates remain writable.
  IF TG_OP = 'UPDATE' AND NEW.state IS NOT DISTINCT FROM OLD.state
     AND (NEW.kind NOT IN ('session.prompt','session.input','session.steer','workspace.release')
       OR (NEW.attempts IS NOT DISTINCT FROM OLD.attempts
           AND NEW.delivering_since IS NOT DISTINCT FROM OLD.delivering_since)) THEN RETURN NEW; END IF;
  capture := public.isolation_run_decisions(NEW.run_id);
  present_required := public.isolation_protected_slots(capture)
      OR coalesce(capture#>'{workspace,required}'='true',false);
  IF TG_OP = 'INSERT' THEN
    mode := (public.isolation_platform_settings()).isolation_admission_state;
    IF mode <> 'prepare' OR present_required OR NEW.create_intent ? 'isolationIntent' THEN
      PERFORM public.assert_isolation_writer();
    END IF;
    IF mode <> 'prepare' AND capture IS NULL AND NEW.kind IN ('session.create','workspace.run') THEN
      RAISE check_violation USING MESSAGE='Launch requires an isolation-era admission', CONSTRAINT='isolation_capture_required';
    END IF;
  END IF;
  IF NEW.kind = 'workspace.run' AND NEW.state IN ('queued','delivering') AND present_required
     AND capture#>'{workspace,required}' IS NULL THEN
    RAISE check_violation USING MESSAGE='Protected workspace command lacks an admitted workload decision', CONSTRAINT='isolation_capture_required';
  END IF;
  IF NEW.kind = 'workspace.release' AND NEW.state IN ('queued','delivering') THEN
    -- Release has its own command id. The frozen Run still owns the writer fence after compaction.
    IF present_required THEN PERFORM public.assert_isolation_writer(); END IF;
    IF EXISTS (
      SELECT 1 FROM public.execution_isolation_bindings b WHERE b.run_id=NEW.run_id AND b.state<>'retired'
    ) THEN
      RAISE check_violation USING MESSAGE='Outstanding isolation scope holds this workspace', CONSTRAINT='isolation_binding_retirement_required';
    END IF;
  END IF;
  IF NEW.kind IN ('session.prompt','session.input','session.steer') AND NEW.state IN ('queued','delivering') AND present_required THEN
    PERFORM public.assert_isolation_writer();
    SELECT EXISTS (SELECT 1 FROM public.run_session_incarnations i
      JOIN public.run_sessions s ON s.id=i.run_session_id
      LEFT JOIN public.execution_isolation_bindings b ON b.incarnation_id=i.id
      WHERE i.run_id=NEW.run_id AND i.execution_host_id=NEW.execution_host_id AND i.execution_assignment_id=NEW.execution_assignment_id
        AND i.assignment_epoch=NEW.assignment_epoch AND i.host_session_id=NEW.target_session_id AND i.state IN ('created','active')
        AND ((b.state='applied' AND b.stop_requested_at IS NULL
          AND CASE WHEN pg_input_is_valid(b.isolation_intent->>'expiresAt','timestamp with time zone')
                   THEN (b.isolation_intent->>'expiresAt')::timestamptz > clock_timestamp()
                   ELSE false END)
          OR (b.id IS NULL AND public.isolation_run_slot(capture,s.session_name)->'required'='false')))
      INTO session_bound;
    IF NOT session_bound THEN
      RAISE check_violation USING MESSAGE='Prompt, input or steer needs its applied isolation scope', CONSTRAINT='isolation_binding_application_required';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
