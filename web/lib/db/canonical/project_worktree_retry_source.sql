CREATE OR REPLACE FUNCTION public.project_worktree_retry_source(source_id text)
 RETURNS jsonb
 LANGUAGE sql
AS $function$
  SELECT jsonb_build_object('workspaceId',w.id,'baseCommit',w.base_commit,'baseBranch',w.base_branch) ||
    CASE WHEN w.ownership_kind='host_owned' THEN
      (SELECT jsonb_build_object('repositorySha256',task_launch_admission_digest(witness),'preparation',witness)
        FROM project_host_retry_source(source_id,'ownWorktree') witness WHERE witness IS NOT NULL)
    WHEN p.source_kind='local' AND p.repo_path=w.parent_repo_path THEN
      jsonb_build_object('repositorySha256',task_launch_admission_digest(to_jsonb(w.parent_repo_path))) END
  FROM workspaces w JOIN runs r ON r.id=w.run_id AND r.project_id=w.project_id
  JOIN projects p ON p.id=w.project_id
  WHERE w.run_id=source_id AND w.base_commit ~ '^[a-f0-9]{40}([a-f0-9]{24})?$'
    AND char_length(w.base_branch) BETWEEN 1 AND 1024
    AND NOT EXISTS (SELECT FROM workspaces other WHERE other.run_id=source_id AND other.id<>w.id)
  FOR SHARE OF w,p
$function$;
