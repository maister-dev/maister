ALTER TABLE "project_dependency_setup_receipts" DROP CONSTRAINT "project_dependency_setup_receipts_physical_key_unique";--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" ADD COLUMN "execution_host_id" text;--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" ADD COLUMN "host_store_id" text;--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" ADD COLUMN "host_operation_id" uuid;--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" ADD COLUMN "install_generation" integer;--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" ADD CONSTRAINT "project_dependency_setup_receipts_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" VALIDATE CONSTRAINT "project_dependency_setup_receipts_execution_host_id_execution_hosts_id_fk";--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" ADD CONSTRAINT "project_dependency_setup_receipts_host_operation_id_project_host_operations_id_fk" FOREIGN KEY ("host_operation_id") REFERENCES "public"."project_host_operations"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" VALIDATE CONSTRAINT "project_dependency_setup_receipts_host_operation_id_project_host_operations_id_fk";--> statement-breakpoint
CREATE UNIQUE INDEX "setup_local_resource" ON "project_dependency_setup_receipts" USING btree ("physical_key") WHERE "project_dependency_setup_receipts"."execution_host_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "setup_host_resource" ON "project_dependency_setup_receipts" USING btree ("execution_host_id","host_store_id","physical_key") WHERE "project_dependency_setup_receipts"."execution_host_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "setup_host_operation" ON "project_dependency_setup_receipts" USING btree ("host_operation_id") WHERE "project_dependency_setup_receipts"."host_operation_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" ADD CONSTRAINT "dependency_setup_owner" CHECK ((
      num_nonnulls("project_dependency_setup_receipts"."execution_host_id", "project_dependency_setup_receipts"."host_store_id", "project_dependency_setup_receipts"."host_operation_id", "project_dependency_setup_receipts"."install_generation") = 0
      OR ("project_dependency_setup_receipts"."execution_host_id" IS NOT NULL AND "project_dependency_setup_receipts"."host_store_id" <> '' AND "project_dependency_setup_receipts"."host_operation_id" IS NOT NULL
        AND "project_dependency_setup_receipts"."install_generation" > 0 AND "project_dependency_setup_receipts"."physical_key" ~ '^[a-f0-9]{64}$'
        AND "project_dependency_setup_receipts"."script_digest" ~ '^[a-f0-9]{64}$' AND "project_dependency_setup_receipts"."content_witness" ~ '^[a-f0-9]{64}$'
        AND "project_dependency_setup_receipts"."owner_host" IS NULL AND "project_dependency_setup_receipts"."owner_pid" IS NULL)
    ) IS TRUE) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_dependency_setup_receipts" VALIDATE CONSTRAINT "dependency_setup_owner";--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_workspace_requirements_before_effect()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  required_index integer;
  setup_revision text;
  setup_pending boolean;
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
    workspace_flow_setup_pending(workspace.preparation_assignment_id, capture.flow_setup_revision_id)
  INTO required_index, setup_revision, setup_pending
  FROM workspaces workspace JOIN workspace_input_captures capture ON capture.workspace_id = workspace.id
  JOIN execution_assignments owner ON owner.id=workspace.preparation_assignment_id
  JOIN execution_assignments active_owner ON active_owner.id=NEW.execution_assignment_id
  WHERE (workspace.run_id=NEW.run_id OR (owner.execution_workspace_id=active_owner.execution_workspace_id
      AND owner.execution_host_id=active_owner.execution_host_id))
    AND workspace.ownership_kind = 'host_owned' AND workspace.removed_at IS NULL
  ORDER BY (workspace.run_id=NEW.run_id) DESC LIMIT 1;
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
