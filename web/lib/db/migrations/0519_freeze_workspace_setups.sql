ALTER TABLE "workspace_input_captures" ADD COLUMN "dependency_setup_keys" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE FUNCTION public.workspace_dependency_setup_pending(workspace_key text)
RETURNS boolean LANGUAGE sql STABLE AS $function$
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
--> statement-breakpoint
CREATE FUNCTION public.guard_dependency_setup_owner() RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.execution_host_id IS NOT NULL OR NEW.execution_host_id IS NOT NULL) AND
    ((to_jsonb(NEW)-'status'-'updated_at') IS DISTINCT FROM (to_jsonb(OLD)-'status'-'updated_at') OR OLD.status<>'running') THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Dependency setup owner is immutable';
  END IF;
  IF NEW.execution_host_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM project_host_operations op WHERE op.id=NEW.host_operation_id AND op.purpose='dependency_setup'
      AND op.execution_host_id=NEW.execution_host_id AND op.host_store_id=NEW.host_store_id
      AND op.request_payload->>'materialKey'=NEW.material_key AND op.request_payload->>'physicalKey'=NEW.physical_key
      AND op.request_payload->>'scriptDigest'=NEW.script_digest AND op.request_payload#>>'{projection,sha256}'=NEW.content_witness
      AND op.request_payload->>'installGeneration'=NEW.install_generation::text
      AND ((NEW.status='running' AND op.state='queued') OR (NEW.status='failed') OR
        (NEW.status='succeeded' AND op.receipt_ref->>'phase'='completed' AND op.completed_at IS NOT NULL))
    FOR SHARE
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Dependency setup needs the matching physical operation';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE TRIGGER dependency_setup_owner_guard BEFORE INSERT OR UPDATE ON project_dependency_setup_receipts
FOR EACH ROW EXECUTE FUNCTION public.guard_dependency_setup_owner();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_workspace_requirements_before_effect()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  required_index integer;
  setup_revision text;
  setup_pending boolean;
  dependency_pending boolean;
BEGIN
  IF NEW.kind NOT IN ('workspace.run', 'session.create', 'session.prompt',
      'workspace.checkpoint', 'workspace.restore', 'mcp.prepare') THEN
    RETURN NEW;
  END IF;
  IF NEW.kind = 'workspace.run' AND NEW.payload->>'workload' IN ('setup', 'requirementProbe') THEN
    PERFORM 1 FROM runs WHERE id = NEW.run_id FOR UPDATE;
  END IF;
  SELECT next_workspace_requirement_probe(workspace.preparation_assignment_id, capture.requirement_probe_count),
    capture.flow_setup_revision_id,
    workspace_flow_setup_pending(workspace.preparation_assignment_id, capture.flow_setup_revision_id),
    workspace_dependency_setup_pending(workspace.id)
  INTO required_index, setup_revision, setup_pending, dependency_pending
  FROM workspaces workspace JOIN workspace_input_captures capture ON capture.workspace_id = workspace.id
  JOIN execution_assignments owner ON owner.id=workspace.preparation_assignment_id
  JOIN execution_assignments active_owner ON active_owner.id=NEW.execution_assignment_id
  WHERE (workspace.run_id=NEW.run_id OR (owner.execution_workspace_id=active_owner.execution_workspace_id
      AND owner.execution_host_id=active_owner.execution_host_id))
    AND workspace.ownership_kind = 'host_owned' AND workspace.removed_at IS NULL
  ORDER BY (workspace.run_id=NEW.run_id) DESC LIMIT 1;
  IF dependency_pending THEN
    RAISE EXCEPTION 'Execution requires successful selected host dependency setup'
      USING ERRCODE='23514', CONSTRAINT='host_setup_unverified';
  END IF;
  IF NEW.kind = 'workspace.run' AND NEW.payload->>'workload' = 'setup' THEN
    IF NOT COALESCE(setup_pending, false) OR NEW.payload->>'declarationId' IS DISTINCT FROM 'flow:setup' OR
      NOT EXISTS (
        SELECT 1 FROM runs run
        JOIN flow_revisions revision ON revision.id = run.flow_revision_id
        WHERE run.id = NEW.run_id AND run.status = 'Pending'
          AND revision.id = setup_revision AND revision.exec_trust = 'trusted'
          AND revision.package_status = 'Installed'
      ) OR EXISTS (
        SELECT 1 FROM execution_commands command
        WHERE command.execution_assignment_id = NEW.execution_assignment_id
          AND command.kind = 'workspace.run' AND command.payload->>'workload' = 'setup'
      ) THEN
      RAISE EXCEPTION 'Setup admission requires the frozen trusted revision'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_flow_setup_invalid';
    END IF;
  ELSIF setup_pending THEN
    RAISE EXCEPTION 'Execution requires successful selected-supervisor setup'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_flow_setup_pending';
  ELSIF NEW.kind = 'workspace.run' AND NEW.payload->>'workload' = 'requirementProbe' THEN
    IF required_index IS NULL OR NEW.payload->>'declarationId' <> 'probe:' || required_index OR
      NOT EXISTS (SELECT 1 FROM runs WHERE id = NEW.run_id AND status = 'Pending') OR
      EXISTS (SELECT 1 FROM execution_commands command
        WHERE command.execution_assignment_id = NEW.execution_assignment_id AND command.kind = 'workspace.run'
          AND command.payload->>'workload' = 'requirementProbe'
          AND command.payload->>'declarationId' = NEW.payload->>'declarationId') THEN
      RAISE EXCEPTION 'Probe admission requires the next frozen workspace requirement'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_requirement_probe_invalid';
    END IF;
  ELSIF required_index IS NOT NULL THEN
    RAISE EXCEPTION 'Execution requires successful workspace requirement probes'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_requirements_pending';
  END IF;
  RETURN NEW;
END $function$;
