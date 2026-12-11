CREATE OR REPLACE FUNCTION public.lock_project_automation_scratch_audience(source_run_id text, source_project_id text)
 RETURNS boolean
 LANGUAGE sql
AS $function$
  WITH RECURSIVE lineage(id) AS (
    SELECT source_run_id
    UNION
    SELECT s.branch_source_run_id FROM lineage
    JOIN scratch_runs s ON s.run_id = lineage.id
    WHERE s.branch_source_run_id IS NOT NULL
  ), locked AS (
    SELECT s.run_id, s.project_id, s.visibility FROM scratch_runs s
    JOIN lineage ON lineage.id = s.run_id
    ORDER BY s.run_id FOR SHARE OF s
  )
  SELECT bool_and((locked.project_id = source_project_id AND locked.visibility = 'project') IS TRUE)
  FROM lineage LEFT JOIN locked ON locked.run_id = lineage.id
$function$;
