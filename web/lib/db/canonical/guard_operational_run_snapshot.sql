CREATE OR REPLACE FUNCTION public.guard_operational_run_snapshot()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (OLD.agent_kind = 'operational' OR NEW.agent_kind = 'operational') AND
     (OLD.agent_kind IS DISTINCT FROM NEW.agent_kind OR
      OLD.result_contract IS DISTINCT FROM NEW.result_contract OR
      OLD.agent_workspace IS DISTINCT FROM NEW.agent_workspace OR
      OLD.workspace_mode IS DISTINCT FROM NEW.workspace_mode OR
      OLD.persistent IS DISTINCT FROM NEW.persistent) THEN
    RAISE EXCEPTION 'operational launch snapshot is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_snapshot_immutable';
  END IF;
  IF (
    coalesce(OLD.result_contract->>'kind', '') = 'agent_task'
    OR coalesce(NEW.result_contract->>'kind', '') = 'agent_task'
    OR OLD.execution_role = 'primary'
  ) AND OLD.result_contract IS DISTINCT FROM NEW.result_contract THEN
    RAISE EXCEPTION 'primary run result contract is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_result_contract_immutable';
  END IF;
  IF OLD.operational_terminal IS NOT NULL AND OLD.operational_terminal IS DISTINCT FROM NEW.operational_terminal THEN
    RAISE EXCEPTION 'operational terminal receipt is write-once'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_terminal_immutable';
  END IF;
  IF OLD.operational_integrity_baseline IS NOT NULL AND OLD.operational_integrity_baseline IS DISTINCT FROM NEW.operational_integrity_baseline THEN
    IF NEW.operational_integrity_baseline IS NULL THEN
      RAISE EXCEPTION 'operational baseline cannot be cleared once recorded'
        USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
    END IF;
    IF NOT (
      jsonb_typeof(NEW.operational_integrity_baseline->'generation') = 'number' AND
      NEW.operational_integrity_baseline->>'generation' ~ '^[0-9]{1,9}$'
    ) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational baseline generation'
        USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_check';
    END IF;
    IF (OLD.operational_integrity_baseline->'version' = '3'::jsonb)
       IS DISTINCT FROM (NEW.operational_integrity_baseline->'version' = '3'::jsonb) THEN
      RAISE EXCEPTION 'operational baseline cannot switch between local V1/V2 and host V3'
        USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
    END IF;
    IF OLD.operational_integrity_baseline->'version' = '3'::jsonb THEN
      IF current_setting('maister.remote_operational_writer', true) IS DISTINCT FROM 'v1' THEN
        RAISE EXCEPTION 'Remote operational writer capability v1 is required'
          USING ERRCODE = '23514', CONSTRAINT = 'remote_operational_writer_required';
      END IF;
      IF (OLD.operational_integrity_baseline - ARRAY['generation','observationId','baselineDigest','materializationDigest','contextVectorDigest','indexDigest'])
           IS DISTINCT FROM
         (NEW.operational_integrity_baseline - ARRAY['generation','observationId','baselineDigest','materializationDigest','contextVectorDigest','indexDigest'])
         OR (NEW.operational_integrity_baseline->>'generation')::bigint <> (OLD.operational_integrity_baseline->>'generation')::bigint + 1
         OR NOT EXISTS (
           SELECT 1 FROM operational_integrity_observations obs
           WHERE obs.id = NEW.operational_integrity_baseline->>'observationId'
             AND obs.run_id = NEW.id
             AND obs.resource_id = NEW.operational_integrity_baseline->'owner'->>'resourceId'
             AND obs.stage = 'advance'
             AND obs.verdict = 'clean'
             AND obs.prior_generation = (OLD.operational_integrity_baseline->>'generation')::integer
             AND obs.generation = (NEW.operational_integrity_baseline->>'generation')::integer
             AND obs.baseline_digest = NEW.operational_integrity_baseline->>'baselineDigest'
             AND obs.materialization_digest IS NOT DISTINCT FROM (NEW.operational_integrity_baseline->>'materializationDigest')
             AND obs.context_vector_digest IS NOT DISTINCT FROM (NEW.operational_integrity_baseline->>'contextVectorDigest')
         ) THEN
        RAISE EXCEPTION 'V3 operational baseline advance requires exact frozen fields and a committed clean advance observation'
          USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
      END IF;
      RETURN NEW;
    END IF;
    IF (OLD.operational_integrity_baseline - ARRAY['generation','platform','indexDigest']) IS DISTINCT FROM
       (NEW.operational_integrity_baseline - ARRAY['generation','platform','indexDigest']) OR
       (NEW.operational_integrity_baseline->>'generation')::bigint <> (OLD.operational_integrity_baseline->>'generation')::bigint + 1 OR
       (SELECT coalesce(jsonb_agg(item ORDER BY ordinal), '[]'::jsonb)
          FROM jsonb_array_elements(NEW.operational_integrity_baseline->'platform') WITH ORDINALITY AS entries(item, ordinal)
          WHERE ordinal <= jsonb_array_length(OLD.operational_integrity_baseline->'platform'))
         IS DISTINCT FROM (OLD.operational_integrity_baseline->'platform') THEN
      RAISE EXCEPTION 'operational baseline source is immutable and generations are append-only'
        USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
