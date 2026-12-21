CREATE OR REPLACE FUNCTION public.project_host_preparation_source(w workspaces)
 RETURNS jsonb
 LANGUAGE sql
AS $function$
  SELECT jsonb_build_object(
    'version',1,'projectId',p.id,'sourceRevision',p.execution_host_source_revision::text,
    'sourceDigest',coalesce(p.source_locator_digest,task_launch_admission_digest(to_jsonb(p.repo_path))),
    'commit',w.base_commit,'hostId',h.id,'generation',w.workspace_generation,
    'storeId',CASE WHEN h.kind='outbound' THEN e.store_id ELSE h.capabilities->'capabilityEvidence'->>'storeId' END,
    'grantRevision',g.revision::text,'bindingDigest',g.binding_digest)
  FROM projects p
  JOIN execution_hosts h ON h.id=w.execution_host_id AND h.retired_at IS NULL
  LEFT JOIN execution_host_enrollments e ON e.host_id=h.id AND e.credential_revoked_at IS NULL
  LEFT JOIN execution_host_project_grants g ON g.host_id=h.id AND g.project_id=p.id
    AND g.source_revision=p.execution_host_source_revision::text AND g.revoked_at IS NULL
    AND g.binding_ack_action='install' AND g.repository_id=p.id
  WHERE p.id=w.project_id AND w.ownership_kind='host_owned' AND w.root_workspace_id IS NULL
    AND w.base_commit ~ '^[a-f0-9]{40}([a-f0-9]{24})?$' AND w.workspace_generation>0
    AND ((h.kind='outbound' AND g.revision IS NOT NULL AND length(e.store_id)>0)
      OR (h.kind<>'outbound' AND (p.source_kind='local' OR g.revision IS NOT NULL)
        AND length(h.capabilities->'capabilityEvidence'->>'storeId')>0))
  FOR SHARE OF p,h
$function$;
