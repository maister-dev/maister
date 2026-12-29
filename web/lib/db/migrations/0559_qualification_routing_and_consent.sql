ALTER TABLE "tasks" ADD COLUMN "reassignment_consent" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_reassignment_consent_check" CHECK (("tasks"."reassignment_consent" IS NULL OR (jsonb_typeof("tasks"."reassignment_consent") = 'object' AND "tasks"."reassignment_consent"->'version' = '1'::jsonb AND jsonb_typeof("tasks"."reassignment_consent"->'actorUserId') = 'string' AND length(trim("tasks"."reassignment_consent"->>'actorUserId')) BETWEEN 1 AND 128 AND jsonb_typeof("tasks"."reassignment_consent"->'targetRevision') = 'number' AND ("tasks"."reassignment_consent"->>'targetRevision') ~ '^[0-9]+$' AND jsonb_typeof("tasks"."reassignment_consent"->'inputRevision') = 'number' AND ("tasks"."reassignment_consent"->>'inputRevision') ~ '^[1-9][0-9]*$' AND jsonb_typeof("tasks"."reassignment_consent"->'triageRound') = 'string' AND ("tasks"."reassignment_consent"->>'triageRound') ~ '^[0-9a-f-]{36}$' AND jsonb_typeof("tasks"."reassignment_consent"->'grantedAt') = 'string' AND length(trim("tasks"."reassignment_consent"->>'grantedAt')) BETWEEN 10 AND 64)) IS TRUE);--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_task_launch_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  guarded boolean;
  direct_guarded boolean;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    guarded := NEW.task_launch_intent_id IS NOT NULL;
    direct_guarded := NEW.task_launch_intent_id IS NOT NULL
      OR NEW.execution_role IS NOT NULL
      OR NEW.primary_attempt_number IS NOT NULL
      OR NEW.execution_witness IS NOT NULL
      OR NEW.agent_link_id IS NOT NULL
      OR coalesce(NEW.result_contract->>'kind', '') = 'agent_task';
  ELSE
    SELECT EXISTS(
      SELECT 1 FROM task_launch_intents
      WHERE task_id = NEW.id AND state IN ('queued','preparing','run_bound','held')
    ) INTO guarded;
    IF TG_OP = 'INSERT' THEN
      direct_guarded := true;
    ELSE
      direct_guarded := guarded
        OR OLD.flow_id IS DISTINCT FROM NEW.flow_id
        OR OLD.assigned_agent_link_id IS DISTINCT FROM NEW.assigned_agent_link_id
        OR OLD.target_revision IS DISTINCT FROM NEW.target_revision
        OR OLD.target_source IS DISTINCT FROM NEW.target_source
        OR OLD.reassignment_consent IS DISTINCT FROM NEW.reassignment_consent
        OR EXISTS(
          SELECT 1 FROM task_launch_requests
          WHERE task_id = NEW.id AND state IN ('pending_source','held')
        );
    END IF;
  END IF;
  IF guarded AND current_setting('maister.task_launch_writer', true) IS DISTINCT FROM 'v3' THEN
    RAISE EXCEPTION 'Task launch writer v3 required; keep incompatible writers stopped under upgrade maintenance'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_writer_capability';
  END IF;
  IF direct_guarded THEN
    PERFORM public.assert_direct_task_assignment_writer();
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.task_qualification_input_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE policy text; project_base text; semantic_change boolean;
BEGIN
  SELECT coalesce(task_qualification_override,task_qualification_baseline),main_branch INTO policy,project_base FROM projects WHERE id=NEW.project_id;
  IF TG_OP='INSERT' THEN
    IF NEW.qualification_mode <> 'execution_child' AND policy='required' THEN NEW.qualification_mode:='required'; END IF;
    IF NEW.reassignment_consent IS NOT NULL THEN
      IF (NEW.reassignment_consent->>'inputRevision')::integer <> NEW.qualification_input_revision
        OR (NEW.reassignment_consent->>'targetRevision')::integer <> NEW.target_revision THEN
        RAISE EXCEPTION 'reassignment consent must match current task input and target revisions'
          USING ERRCODE='23514',CONSTRAINT='tasks_reassignment_consent_binding';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.qualification_mode='required' AND NEW.qualification_mode='legacy' THEN
    RAISE EXCEPTION 'required task qualification cannot be waived' USING ERRCODE='23514',CONSTRAINT='tasks_qualification_required_monotonic';
  END IF;
  IF NEW.qualification_revision_counter < OLD.qualification_revision_counter THEN
    RAISE EXCEPTION 'qualification revision counter cannot decrease' USING ERRCODE='23514',CONSTRAINT='tasks_qualification_counter_monotonic';
  END IF;
  semantic_change := ROW(NEW.title,NEW.prompt,NEW.statement_revision,NEW.qualification_source_version,coalesce(NEW.base_branch,project_base),coalesce(NEW.target_branch,project_base)) IS DISTINCT FROM ROW(OLD.title,OLD.prompt,OLD.statement_revision,OLD.qualification_source_version,coalesce(OLD.base_branch,project_base),coalesce(OLD.target_branch,project_base));
  IF semantic_change OR NEW.qualification_input_revision > OLD.qualification_input_revision THEN
    NEW.qualification_input_revision:=OLD.qualification_input_revision+1;
    NEW.current_qualification_id:=NULL; NEW.current_qualification_revision:=NULL;
    IF OLD.qualification_mode='execution_child' THEN NEW.qualification_mode:='required'; NEW.qualification_child_proof:=NULL; END IF;
    IF NEW.qualification_mode<>'legacy' THEN NEW.launch_mode:=NULL; NEW.launch_armed_at:=NULL; NEW.queue_claimed_at:=NULL; END IF;
  ELSIF NEW.qualification_input_revision<>OLD.qualification_input_revision THEN
    RAISE EXCEPTION 'qualification input revision cannot decrease' USING ERRCODE='23514',CONSTRAINT='tasks_qualification_input_monotonic';
  END IF;
  IF OLD.qualification_mode<>NEW.qualification_mode AND NEW.qualification_mode='required' THEN
    NEW.current_qualification_id:=NULL; NEW.current_qualification_revision:=NULL;
    NEW.launch_mode:=NULL; NEW.launch_armed_at:=NULL; NEW.queue_claimed_at:=NULL;
  END IF;
  IF NEW.reassignment_consent IS NOT NULL THEN
    IF (NEW.reassignment_consent->>'inputRevision')::integer <> NEW.qualification_input_revision
      OR (NEW.reassignment_consent->>'targetRevision')::integer <> NEW.target_revision THEN
      IF NEW.reassignment_consent IS NOT DISTINCT FROM OLD.reassignment_consent THEN
        NEW.reassignment_consent:=NULL;
      ELSE
        RAISE EXCEPTION 'reassignment consent must match current task input and target revisions'
          USING ERRCODE='23514',CONSTRAINT='tasks_reassignment_consent_binding';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_task_qualification_routing()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  target_kind text;
  flow_ref text;
  attachment_ref text;
BEGIN
  IF jsonb_typeof(NEW.routing) <> 'object' OR NEW.routing ? 'model' THEN
    RAISE EXCEPTION 'task qualification routing shape is invalid'
      USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
  END IF;

  IF NEW.routing ? 'schemaVersion' THEN
    IF NEW.routing->'schemaVersion' IS DISTINCT FROM '2'::jsonb
      OR jsonb_typeof(NEW.routing->'targetKind') <> 'string'
      OR jsonb_typeof(NEW.routing->'routeDigest') <> 'string'
      OR NOT ((NEW.routing->>'routeDigest') ~ '^[a-f0-9]{64}$') THEN
      RAISE EXCEPTION 'task qualification v2 routing envelope is invalid'
        USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
    END IF;

    target_kind := NEW.routing->>'targetKind';

    IF target_kind = 'flow' THEN
      flow_ref := NEW.routing->>'flowId';
      IF jsonb_typeof(NEW.routing->'flowId') <> 'string'
        OR length(trim(coalesce(flow_ref, ''))) = 0
        OR (NEW.routing ? 'attachmentId' AND jsonb_typeof(NEW.routing->'attachmentId') <> 'null')
        OR (NEW.routing ? 'expectedLinkRevision' AND jsonb_typeof(NEW.routing->'expectedLinkRevision') <> 'null')
        OR NEW.value->>'decision' <> 'ready' THEN
        RAISE EXCEPTION 'task qualification flow routing shape is invalid'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM flows f WHERE f.id = flow_ref AND f.project_id = NEW.project_id
      ) THEN
        RAISE EXCEPTION 'task qualification routing flow must belong to the same project'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_flow_scope';
      END IF;
    ELSIF target_kind = 'agent' THEN
      attachment_ref := NEW.routing->>'attachmentId';
      IF jsonb_typeof(NEW.routing->'attachmentId') <> 'string'
        OR length(trim(coalesce(attachment_ref, ''))) = 0
        OR jsonb_typeof(NEW.routing->'expectedLinkRevision') <> 'number'
        OR NOT ((NEW.routing->>'expectedLinkRevision') ~ '^[1-9][0-9]*$')
        OR (NEW.routing ? 'flowId' AND jsonb_typeof(NEW.routing->'flowId') <> 'null')
        OR (NEW.routing ? 'runnerId' AND jsonb_typeof(NEW.routing->'runnerId') <> 'null')
        OR NEW.value->>'decision' <> 'ready' THEN
        RAISE EXCEPTION 'task qualification agent routing shape is invalid'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM agent_project_links l WHERE l.id = attachment_ref AND l.project_id = NEW.project_id
      ) THEN
        RAISE EXCEPTION 'task qualification routing attachment must belong to the same project'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_link_scope';
      END IF;
    ELSIF target_kind = 'none' THEN
      IF (NEW.routing ? 'flowId' AND jsonb_typeof(NEW.routing->'flowId') <> 'null')
        OR (NEW.routing ? 'attachmentId' AND jsonb_typeof(NEW.routing->'attachmentId') <> 'null')
        OR (NEW.routing ? 'expectedLinkRevision' AND jsonb_typeof(NEW.routing->'expectedLinkRevision') <> 'null')
        OR (NEW.routing ? 'runnerId' AND jsonb_typeof(NEW.routing->'runnerId') <> 'null')
        OR coalesce(NEW.routing->'enqueue', 'false'::jsonb) <> 'false'::jsonb THEN
        RAISE EXCEPTION 'task qualification hold routing must not carry a target or enqueue'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
      END IF;
    ELSE
      RAISE EXCEPTION 'task qualification routing targetKind is invalid'
        USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
    END IF;
  ELSE
    IF (NEW.routing ? 'attachmentId' AND jsonb_typeof(NEW.routing->'attachmentId') <> 'null')
      OR (NEW.routing ? 'expectedLinkRevision' AND jsonb_typeof(NEW.routing->'expectedLinkRevision') <> 'null')
      OR NEW.routing->>'targetKind' = 'agent' THEN
      RAISE EXCEPTION 'legacy task qualification routing cannot target an agent attachment'
        USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
    END IF;
    flow_ref := NEW.routing->>'flowId';
    IF jsonb_typeof(NEW.routing->'flowId') = 'string' AND length(trim(flow_ref)) > 0 THEN
      IF NOT EXISTS (
        SELECT 1 FROM flows f WHERE f.id = flow_ref AND f.project_id = NEW.project_id
      ) THEN
        RAISE EXCEPTION 'task qualification routing flow must belong to the same project'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_flow_scope';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END $function$;--> statement-breakpoint
DROP TRIGGER IF EXISTS task_qualification_routing_guard ON public.task_qualifications;--> statement-breakpoint
CREATE TRIGGER task_qualification_routing_guard BEFORE INSERT ON public.task_qualifications FOR EACH ROW EXECUTE FUNCTION public.guard_task_qualification_routing();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.validate_task_qualification_publication()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE assessment task_qualifications%ROWTYPE; owner_task tasks%ROWTYPE; source runs%ROWTYPE; result_value jsonb;
BEGIN
  SELECT * INTO assessment FROM task_qualifications WHERE id=NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO owner_task FROM tasks WHERE id=assessment.task_id;
  IF NOT FOUND OR owner_task.project_id<>assessment.project_id OR assessment.revision>owner_task.qualification_revision_counter THEN
    RAISE EXCEPTION 'qualification assessment must belong to its task and allocated revision' USING ERRCODE='23514',CONSTRAINT='task_qualification_assessment_scope';
  END IF;
  IF assessment.routing->>'targetKind' = 'agent' AND assessment.publication_state <> 'rejected' THEN
    IF NOT EXISTS (
      SELECT 1 FROM agent_project_links l
      WHERE l.id = assessment.routing->>'attachmentId'
        AND l.project_id = assessment.project_id
    ) THEN
      RAISE EXCEPTION 'qualification agent routing attachment must belong to the same project'
        USING ERRCODE='23514',CONSTRAINT='task_qualification_routing_link_scope';
    END IF;
  END IF;
  IF assessment.author_kind='agent_run' AND assessment.publication_state<>'rejected' THEN
    SELECT * INTO source FROM runs WHERE id=assessment.author_run_id;
    IF NOT FOUND OR source.project_id<>assessment.project_id OR source.task_id<>assessment.task_id OR source.agent_kind IS DISTINCT FROM 'operational' OR source.task_qualification_snapshot->>'role' IS DISTINCT FROM 'qualifier' OR source.task_qualification_snapshot->>'target' IS DISTINCT FROM assessment.evidence_target OR source.task_qualification_snapshot->>'sha' IS DISTINCT FROM assessment.evidence_sha OR coalesce(source.source_agent_id,source.agent_id) IS DISTINCT FROM assessment.author_identity OR NOT (source.result_contract->'definition'->'taskQualification'->>'role'='qualifier') IS TRUE THEN
      RAISE EXCEPTION 'qualification requires its bound declared qualifier run' USING ERRCODE='23514',CONSTRAINT='task_qualification_author_scope';
    END IF;
    IF assessment.publication_state='accepted' THEN
      IF NOT (source.operational_terminal->'successful'='true'::jsonb AND source.operational_terminal->>'validation'='valid' AND source.operational_terminal->>'integrity'='clean') IS TRUE THEN
        RAISE EXCEPTION 'agent qualification requires clean validated terminal evidence' USING ERRCODE='23514',CONSTRAINT='task_qualification_source_evidence';
      END IF;
      SELECT value INTO result_value FROM run_results WHERE run_id=source.id AND revision::text=source.operational_terminal->>'resultRevision';
      IF NOT (result_value->'references' @> jsonb_build_array(jsonb_build_object('kind','other','id',assessment.id,'state','confirmed'))) IS TRUE THEN
        RAISE EXCEPTION 'operational result must reference its qualification receipt' USING ERRCODE='23514',CONSTRAINT='task_qualification_source_reference';
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END $function$;
