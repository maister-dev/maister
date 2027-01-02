ALTER TABLE "runs" DROP CONSTRAINT "runs_primary_attempt_shape_check";--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_primary_attempt_shape_check" CHECK ((("runs"."execution_role" IS NULL AND "runs"."primary_attempt_number" IS NULL AND "runs"."execution_witness" IS NULL) OR ("runs"."execution_role" = 'primary' AND "runs"."task_id" IS NOT NULL AND "runs"."task_launch_intent_id" IS NOT NULL AND "runs"."primary_attempt_number" IS NOT NULL AND "runs"."primary_attempt_number" >= 1 AND "runs"."execution_witness" IS NOT NULL AND public.valid_task_execution_witness("runs"."execution_witness") AND "runs"."execution_witness"->>'role' = 'primary' AND "runs"."execution_witness"->>'targetKind' = "runs"."run_kind" AND ("runs"."run_kind" <> 'flow' OR "runs"."execution_witness"->>'flowId' = "runs"."flow_id" OR ("runs"."flow_id" IS NULL AND "runs"."flow_revision_id" IS NOT NULL)) AND ("runs"."run_kind" <> 'agent' OR ("runs"."agent_kind" = 'code_delivery' AND "runs"."persistent" = false))) OR ("runs"."execution_role" = 'auxiliary' AND "runs"."primary_attempt_number" IS NULL AND ("runs"."execution_witness" IS NULL OR (public.valid_task_execution_witness("runs"."execution_witness") AND "runs"."execution_witness"->>'role' = 'auxiliary')))) IS TRUE);--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_task_admission_snapshot()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.task_admission_snapshot IS DISTINCT FROM NEW.task_admission_snapshot
    OR OLD.task_qualification_snapshot IS DISTINCT FROM NEW.task_qualification_snapshot THEN
    RAISE EXCEPTION 'task admission snapshot is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_task_admission_immutable';
  END IF;
  IF OLD.task_qualification_snapshot IS NOT NULL
    AND ROW(NEW.project_id, NEW.task_id, NEW.source_agent_id) IS DISTINCT FROM ROW(OLD.project_id, OLD.task_id, OLD.source_agent_id) THEN
    RAISE EXCEPTION 'qualifier run provenance is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_qualification_provenance_immutable';
  END IF;
  IF OLD.execution_role IS DISTINCT FROM NEW.execution_role
    OR OLD.primary_attempt_number IS DISTINCT FROM NEW.primary_attempt_number
    OR OLD.execution_witness IS DISTINCT FROM NEW.execution_witness THEN
    RAISE EXCEPTION 'Run primary execution role, attempt number and witness are immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_primary_execution_immutable';
  END IF;
  IF OLD.execution_role = 'primary' AND OLD.run_kind = 'flow' AND (
    NEW.flow_revision_id IS DISTINCT FROM OLD.flow_revision_id
    OR (NEW.flow_id IS DISTINCT FROM OLD.flow_id AND (
      NEW.flow_id IS NOT NULL OR NEW.status IS DISTINCT FROM OLD.status
      OR OLD.status NOT IN ('Done', 'Failed', 'Abandoned', 'Crashed')
      OR (OLD.status = 'Crashed' AND (OLD.ended_at IS NULL OR NEW.ended_at IS NULL))
      OR NOT EXISTS (SELECT 1 FROM flows f WHERE f.id = OLD.flow_id
        AND f.project_id = OLD.project_id AND f.package_install_id IS NOT NULL)
    ))
  ) THEN
    RAISE EXCEPTION 'Primary Flow identity may only unlink a finished package member'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_primary_execution_immutable';
  END IF;
  IF OLD.agent_link_id IS DISTINCT FROM NEW.agent_link_id THEN
    RAISE EXCEPTION 'Run agent link attribution is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_agent_link_immutable';
  END IF;
  RETURN NEW;
END $function$;
