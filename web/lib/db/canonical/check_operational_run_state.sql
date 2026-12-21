CREATE OR REPLACE FUNCTION public.check_operational_run_state()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  receipt jsonb := NEW.operational_terminal;
  cleanup jsonb := NEW.operational_cleanup;
  baseline jsonb := NEW.operational_integrity_baseline;
  is_company_flow boolean := (NEW.run_kind = 'flow' AND NEW.company_id IS NOT NULL);
  baseline_changed boolean := (TG_OP = 'INSERT' OR NEW.operational_integrity_baseline IS DISTINCT FROM OLD.operational_integrity_baseline);
BEGIN
  IF NEW.agent_kind IS DISTINCT FROM 'operational' AND NOT (is_company_flow AND (baseline IS NOT NULL OR cleanup IS NOT NULL)) THEN
    RETURN NEW;
  END IF;
  IF baseline IS NOT NULL THEN
    IF baseline->'version' = '3'::jsonb THEN
      IF NOT operational_host_baseline_v3_valid(baseline) THEN
        RAISE EXCEPTION 'invalid operational V3 integrity baseline' USING ERRCODE='23514', CONSTRAINT='runs_operational_baseline_check';
      END IF;
      IF baseline_changed THEN
        IF current_setting('maister.remote_operational_writer', true) IS DISTINCT FROM 'v1' THEN
          RAISE EXCEPTION 'Remote operational writer capability v1 is required'
            USING ERRCODE = '23514', CONSTRAINT = 'remote_operational_writer_required';
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM operational_integrity_observations obs
          WHERE obs.id = baseline->>'observationId'
            AND obs.run_id = NEW.id
            AND obs.resource_id = baseline->'owner'->>'resourceId'
            AND obs.verdict = 'clean'
            AND obs.generation = (baseline->>'generation')::integer
            AND obs.baseline_digest = baseline->>'baselineDigest'
            AND obs.materialization_digest IS NOT DISTINCT FROM (baseline->>'materializationDigest')
            AND obs.context_vector_digest IS NOT DISTINCT FROM (baseline->>'contextVectorDigest')
            AND ((obs.generation = 0 AND obs.stage = 'capture') OR (obs.generation > 0 AND obs.stage = 'advance'))
        ) THEN
          RAISE EXCEPTION 'V3 operational baseline requires a matching committed clean observation'
            USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
        END IF;
      END IF;
    ELSIF NOT (
      jsonb_typeof(baseline) = 'object' AND baseline ?& ARRAY['version','generation','resourceKind','capturedAt','head','branch','indexDigest','source','platform'] AND
      baseline->>'generation' ~ '^[0-9]{1,9}$' AND jsonb_typeof(baseline->'generation') = 'number' AND
      baseline->>'resourceKind' IN ('worktree','ephemeral_checkout','plain_directory','shared_repository') AND
      pg_input_is_valid(baseline->>'capturedAt', 'timestamp with time zone')
    ) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational integrity baseline' USING ERRCODE='23514', CONSTRAINT='runs_operational_baseline_check';
    END IF;
  END IF;
  IF NEW.agent_kind = 'operational' AND receipt IS NOT NULL THEN
    IF NOT (receipt ?& ARRAY['version','status','cause','effectiveOutcome','successful','validation','integrity','baselineGeneration','resultRevision','reasonCodes','evidenceIds'] AND
      length(receipt->>'cause') BETWEEN 1 AND 256 AND
      (receipt->'resultRevision' = 'null'::jsonb OR jsonb_typeof(receipt->'resultRevision') = 'number' AND receipt->>'resultRevision' ~ '^[1-9][0-9]{0,8}$') AND
      CASE NEW.status
        WHEN 'Done' THEN receipt->>'effectiveOutcome' = 'success'
        WHEN 'Failed' THEN receipt->>'effectiveOutcome' IN ('partial','blocked','failed')
        WHEN 'Crashed' THEN receipt->>'effectiveOutcome' = 'crashed'
        WHEN 'Abandoned' THEN receipt->>'effectiveOutcome' = 'cancelled'
        ELSE false
      END) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational terminal decision' USING ERRCODE='23514', CONSTRAINT='runs_operational_terminal_check';
    END IF;
  END IF;
  IF cleanup IS NOT NULL THEN
    IF NOT (cleanup ?& ARRAY['version','resourceKind','workspace','state','revision','armedAt','attempts','dueAt','errorCode','evidenceIds','removedAt','releasedAt','lease','rearmReceipt'] AND
      NEW.status IN ('Done','Failed','Crashed','Abandoned') AND
      pg_input_is_valid(cleanup->>'armedAt', 'timestamp with time zone') AND
      (cleanup->'dueAt' = 'null'::jsonb OR pg_input_is_valid(cleanup->>'dueAt', 'timestamp with time zone')) AND
      ((cleanup->>'resourceKind' <> 'worktree' AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.run_id = NEW.id)) OR cleanup->'lease' = 'null'::jsonb) AND
      (cleanup->'lease' = 'null'::jsonb OR
        length(cleanup->'lease'->>'id') > 0 AND length(cleanup->'lease'->>'owner') > 0 AND pg_input_is_valid(cleanup->'lease'->>'expiresAt', 'timestamp with time zone'))
    ) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational cleanup intent' USING ERRCODE='23514', CONSTRAINT='runs_operational_cleanup_check';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
