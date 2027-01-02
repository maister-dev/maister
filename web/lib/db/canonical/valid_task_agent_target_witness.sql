CREATE OR REPLACE FUNCTION public.valid_task_agent_target_witness(kind text, payload jsonb, witness jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE STRICT
AS $function$
DECLARE
  side text;
  target jsonb;
  identity jsonb;
BEGIN
  IF kind <> 'execution_target_changed' OR jsonb_typeof(witness) <> 'object'
     OR NOT witness ?& ARRAY['version','previous','next','previousTargetRevision','nextTargetRevision']
     OR witness - ARRAY['version','previous','next','previousTargetRevision','nextTargetRevision'] <> '{}'
     OR witness->'version' <> '1'::jsonb
     OR jsonb_typeof(witness->'previousTargetRevision') <> 'number'
     OR jsonb_typeof(witness->'nextTargetRevision') <> 'number'
     OR witness->>'previousTargetRevision' !~ '^[0-9]{1,10}$'
     OR witness->>'nextTargetRevision' !~ '^[0-9]{1,10}$'
     OR witness->'previousTargetRevision' IS DISTINCT FROM payload->'previousTargetRevision'
     OR witness->'nextTargetRevision' IS DISTINCT FROM payload->'nextTargetRevision'
  THEN RETURN false; END IF;
  IF (witness->>'previousTargetRevision')::bigint + 1 <> (witness->>'nextTargetRevision')::bigint
  THEN RETURN false; END IF;
  FOREACH side IN ARRAY ARRAY['previous','next'] LOOP
    target := payload->(side || 'Target');
    identity := witness->side;
    IF target->>'kind' = 'agent' THEN
      IF jsonb_typeof(identity) <> 'object'
         OR jsonb_typeof(identity->'agentId') IS DISTINCT FROM 'string'
         OR jsonb_typeof(identity->'linkId') IS DISTINCT FROM 'string'
         OR btrim(identity->>'agentId') = '' OR btrim(identity->>'linkId') = ''
         OR identity - ARRAY['agentId','linkId'] <> '{}'
         OR target <> jsonb_build_object('kind','agent','attachmentId',identity->'linkId')
      THEN RETURN false; END IF;
    ELSIF identity <> 'null'::jsonb OR target IS NULL OR NOT (
        target = '{"kind":"unassigned"}'::jsonb OR
        (target->>'kind' = 'flow' AND target - ARRAY['kind','flowId'] = '{}'
          AND jsonb_typeof(target->'flowId') IS NOT DISTINCT FROM 'string'
          AND btrim(target->>'flowId') <> '')) IS TRUE THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN witness->'previous' <> 'null'::jsonb OR witness->'next' <> 'null'::jsonb;
END $function$;
