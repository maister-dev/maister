CREATE OR REPLACE FUNCTION public.workspace_dependency_setup_pending(workspace_key text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM workspace_input_captures capture
    JOIN workspaces w ON w.id=capture.workspace_id
    JOIN runs r ON r.id=w.run_id
    CROSS JOIN LATERAL unnest(capture.dependency_setup_keys) AS expected(material_key)
    WHERE capture.workspace_id=workspace_key AND NOT EXISTS (
      SELECT FROM project_dependency_setup_receipts proof
      JOIN project_host_operations op ON op.id=proof.host_operation_id AND op.state='succeeded'
        AND op.purpose='dependency_setup' AND op.project_id=r.project_id AND op.applied_at IS NOT NULL
        AND op.execution_host_id=w.execution_host_id AND op.host_store_id=proof.host_store_id
        AND op.request_payload->>'materialKey'=expected.material_key
      JOIN execution_host_enrollments enrollment ON enrollment.host_id=w.execution_host_id
        AND enrollment.store_id=proof.host_store_id AND enrollment.credential_revoked_at IS NULL
      JOIN execution_host_project_grants g ON g.project_id=r.project_id AND g.host_id=w.execution_host_id
        AND g.revision=op.grant_revision AND g.source_revision=op.source_revision::text
        AND g.revoked_at IS NULL AND g.binding_ack_action='install'
      JOIN capability_imports c ON c.id=op.request_payload->>'memberId' AND c.project_id=r.project_id
        AND c.package_status='Installed' AND c.trust_status IN ('trusted','trusted_by_policy')
        AND coalesce(c.package_install_id,c.id)=op.request_payload->>'packageId'
      JOIN project_dependency_declarations d ON d.project_id=r.project_id
        AND d.effective_generation=d.generation AND d.generation=proof.install_generation
        AND ((c.package_install_id IS NULL AND d.kind='capability_import' AND d.logical_id=c.capability_ref_id
            AND d.effective_revision=c.resolved_revision) OR
          (d.kind='package' AND EXISTS (
            SELECT FROM project_package_attachments a JOIN package_installs i ON i.id=a.package_install_id
            WHERE a.id=d.effective_attachment_id AND a.project_id=c.project_id AND i.id=c.package_install_id
              AND d.effective_revision=i.resolved_revision AND i.trust_status IN ('trusted','trusted_by_policy')
              AND i.package_status='Installed')))
      WHERE proof.material_key=expected.material_key AND proof.execution_host_id=w.execution_host_id
        AND proof.status='succeeded'
    )
  )
$function$;
