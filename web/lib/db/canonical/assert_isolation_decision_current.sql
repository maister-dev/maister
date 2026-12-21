CREATE OR REPLACE FUNCTION public.assert_isolation_decision_current(value jsonb, project_scope text, is_witness boolean)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE
  settings public.platform_runtime_settings%ROWTYPE;
  project public.projects%ROWTYPE;
  runner public.platform_acp_runners%ROWTYPE;
  sources jsonb := value->'sourceRevisions';
  runner_id text := sources#>>'{runner,id}';
  required boolean;
BEGIN
  settings := public.isolation_platform_settings();
  IF project_scope IS NOT NULL THEN
    SELECT * INTO project FROM public.projects WHERE id=project_scope FOR SHARE;
    IF NOT FOUND THEN RAISE foreign_key_violation USING MESSAGE='Isolation project owner is missing'; END IF;
  END IF;
  IF runner_id IS NOT NULL THEN
    SELECT * INTO runner FROM public.platform_acp_runners WHERE id=runner_id FOR SHARE;
    IF NOT FOUND THEN RAISE foreign_key_violation USING MESSAGE='Isolation runner owner is missing'; END IF;
  END IF;
  IF sources->'platform' IS DISTINCT FROM to_jsonb(settings.isolation_revision)
     OR sources->'project' IS DISTINCT FROM
       (CASE WHEN project_scope IS NULL THEN 'null'::jsonb ELSE jsonb_build_object('id',project_scope,'revision',project.isolation_revision) END)
     OR sources->'runner' IS DISTINCT FROM
       (CASE WHEN runner_id IS NULL THEN 'null'::jsonb ELSE jsonb_build_object('id',runner_id,'revision',runner.isolation_revision) END) THEN
    RAISE EXCEPTION 'Isolation settings revisions or tenant changed before admission'
      USING ERRCODE='23514', CONSTRAINT='isolation_capture_current';
  END IF;
  required := coalesce(settings.isolation_policy->'required' = 'true'::jsonb,false)
    OR coalesce(project.isolation_policy->'required' = 'true'::jsonb,false)
    OR coalesce(runner.isolation_policy->'required' = 'true'::jsonb,false);
  IF (required OR (NOT is_witness AND value->'required' = 'true'::jsonb))
     AND settings.isolation_admission_state <> 'active' THEN
    RAISE EXCEPTION 'Required isolation admission is disabled'
      USING ERRCODE='23514', CONSTRAINT='isolation_admission_disabled';
  END IF;
  IF NOT is_witness AND ((required AND value->'required' IS DISTINCT FROM 'true'::jsonb)
     OR value->>'policyDigest' IS DISTINCT FROM public.isolation_json_digest(value->'policy')) THEN
    RAISE EXCEPTION 'Isolation decision does not preserve the policy or requirement'
      USING ERRCODE='23514', CONSTRAINT='isolation_capture_current';
  END IF;
END $function$;
