CREATE OR REPLACE FUNCTION public.isolation_target_is_current(binding execution_isolation_bindings)
 RETURNS boolean
 LANGUAGE sql
 STABLE
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.execution_hosts h
    LEFT JOIN public.execution_host_enrollments e ON e.host_id=h.id
    WHERE h.id=binding.execution_host_id AND h.host_key=binding.host_key
      AND h.last_boot_id=binding.host_boot_id AND h.retired_at IS NULL
      AND ((h.kind='outbound' AND e.store_id=binding.host_store_id AND e.credential_revoked_at IS NULL)
        OR (h.kind='local_direct' AND h.capabilities#>>'{capabilityEvidence,storeId}'=binding.host_store_id
          AND h.capabilities#>>'{capabilityEvidence,bootId}'=binding.host_boot_id))
  ) AND (
    binding.command_id IS NULL OR EXISTS (
      SELECT 1 FROM public.execution_assignments a
      JOIN public.runs r ON r.id=a.run_id AND r.execution_assignment_id=a.id
      JOIN public.workspaces w ON w.run_id=r.id AND w.execution_host_id=a.execution_host_id
        AND w.execution_workspace_id=a.execution_workspace_id
      WHERE a.id=binding.assignment_id AND a.run_id=binding.run_id AND a.epoch=binding.assignment_epoch
        AND a.execution_host_id=binding.execution_host_id AND a.state='active'
        AND a.execution_workspace_id=binding.workspace_handle
        AND w.workspace_generation=binding.workspace_generation AND w.ownership_kind='host_owned'
        AND w.removed_at IS NULL
    )
  )
$function$;
