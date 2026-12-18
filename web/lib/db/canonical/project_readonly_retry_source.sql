CREATE OR REPLACE FUNCTION public.project_readonly_retry_source(source_id text)
 RETURNS jsonb
 LANGUAGE sql
AS $function$
  SELECT CASE WHEN EXISTS (SELECT FROM workspaces w WHERE w.run_id=source_id AND w.ownership_kind='host_owned') THEN
    (SELECT jsonb_build_object('commit',witness->>'commit','repositorySha256',task_launch_admission_digest(witness),
      'preparation',witness) FROM project_host_retry_source(source_id,'readOnlyCheckout') witness WHERE witness IS NOT NULL)
  WHEN project.source_kind='local'
    AND source.operational_integrity_baseline->>'resourceKind' IN ('shared_repository','ephemeral_checkout')
    AND source.operational_integrity_baseline->>'head' ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'
    AND source.operational_integrity_baseline->'owner'->>'repoPath'=project.repo_path
    AND source.operational_integrity_baseline->'owner'->>'projectSlug'=project.slug
    THEN jsonb_build_object('commit',source.operational_integrity_baseline->>'head',
      'repositorySha256',task_launch_admission_digest(to_jsonb(project.repo_path))) END
  FROM runs source JOIN projects project ON project.id=source.project_id
  WHERE source.id=source_id AND source.agent_workspace='repo_read'
  FOR SHARE OF project
$function$;
