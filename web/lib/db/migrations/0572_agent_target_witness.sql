ALTER TABLE "task_activity" ADD COLUMN "agent_target_witness" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "task_activity_agent_target_revision_uq" ON "task_activity" USING btree ("task_id",("agent_target_witness"->>'nextTargetRevision')) WHERE "task_activity"."agent_target_witness" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_activity_previous_agent_idx" ON "task_activity" USING btree ("project_id",("agent_target_witness"#>>'{previous,agentId}'),"created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "task_activity"."agent_target_witness"#>>'{previous,agentId}' IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_activity_next_agent_idx" ON "task_activity" USING btree ("project_id",("agent_target_witness"#>>'{next,agentId}'),"created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "task_activity"."agent_target_witness"#>>'{next,agentId}' IS NOT NULL;--> statement-breakpoint
-- Keep pre-cutover NULLs, including detached links that no longer resolve.
CREATE FUNCTION public.valid_task_agent_target_witness(kind text, payload jsonb, witness jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  side text;
  target jsonb;
  identity jsonb;
BEGIN
  IF kind <> 'execution_target_changed' OR jsonb_typeof(witness) <> 'object'
     OR NOT witness ?& ARRAY['version','previous','next','previousTargetRevision','nextTargetRevision']
     OR witness - ARRAY['version','previous','next','previousTargetRevision','nextTargetRevision'] <> '{}'
     OR witness->'version' <> '1'::jsonb
     OR jsonb_typeof(witness->'previousTargetRevision') <> 'number'
     OR jsonb_typeof(witness->'nextTargetRevision') <> 'number'
     OR witness->>'previousTargetRevision' !~ '^[0-9]{1,10}$'
     OR witness->>'nextTargetRevision' !~ '^[0-9]{1,10}$'
     OR witness->'previousTargetRevision' IS DISTINCT FROM payload->'previousTargetRevision'
     OR witness->'nextTargetRevision' IS DISTINCT FROM payload->'nextTargetRevision'
  THEN RETURN false; END IF;
  IF (witness->>'previousTargetRevision')::bigint + 1 <> (witness->>'nextTargetRevision')::bigint
  THEN RETURN false; END IF;
  FOREACH side IN ARRAY ARRAY['previous','next'] LOOP
    target := payload->(side || 'Target');
    identity := witness->side;
    IF target->>'kind' = 'agent' THEN
      IF jsonb_typeof(identity) <> 'object'
         OR jsonb_typeof(identity->'agentId') IS DISTINCT FROM 'string'
         OR jsonb_typeof(identity->'linkId') IS DISTINCT FROM 'string'
         OR btrim(identity->>'agentId') = '' OR btrim(identity->>'linkId') = ''
         OR identity - ARRAY['agentId','linkId'] <> '{}'
         OR target <> jsonb_build_object('kind','agent','attachmentId',identity->'linkId')
      THEN RETURN false; END IF;
    ELSIF identity <> 'null'::jsonb OR target IS NULL OR NOT (
        target = '{"kind":"unassigned"}'::jsonb OR
        (target->>'kind' = 'flow' AND target - ARRAY['kind','flowId'] = '{}'
          AND jsonb_typeof(target->'flowId') IS NOT DISTINCT FROM 'string'
          AND btrim(target->>'flowId') <> '')) IS TRUE THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN witness->'previous' <> 'null'::jsonb OR witness->'next' <> 'null'::jsonb;
END $$;
--> statement-breakpoint
ALTER TABLE "task_activity" ADD CONSTRAINT "task_agent_target_witness_shape" CHECK ("task_activity"."agent_target_witness" IS NULL OR public.valid_task_agent_target_witness("task_activity"."event_kind", "task_activity"."payload", "task_activity"."agent_target_witness") IS TRUE);
--> statement-breakpoint
CREATE FUNCTION public.assert_agent_work_history_writer()
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('maister.project_agent_work_history_writer',true) IS DISTINCT FROM 'v1' THEN
    RAISE check_violation USING MESSAGE='Project agent work history writer v1 required',
      CONSTRAINT='project_agent_work_history_writer_capability';
  END IF;
END $$;
--> statement-breakpoint
-- Resolve both links before an authorized detach removes the old attachment.
CREATE FUNCTION public.guard_agent_target_activity()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  side jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.agent_target_witness IS NULL OR NOT EXISTS (SELECT 1 FROM tasks WHERE id=OLD.task_id) THEN
      RETURN OLD;
    END IF;
    RAISE check_violation USING MESSAGE='Assignment evidence belongs to its task',
      CONSTRAINT='task_agent_target_witness_immutable';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW IS DISTINCT FROM OLD AND (OLD.agent_target_witness IS NOT NULL
       OR NEW.agent_target_witness IS NOT NULL OR NEW.event_kind='execution_target_changed'
       OR OLD.event_kind='execution_target_changed') THEN
      RAISE check_violation USING MESSAGE='Task target evidence is immutable',
        CONSTRAINT='task_agent_target_witness_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.event_kind <> 'execution_target_changed' OR
    (NEW.payload#>>'{previousTarget,kind}' IS DISTINCT FROM 'agent'
     AND NEW.payload#>>'{nextTarget,kind}' IS DISTINCT FROM 'agent') THEN RETURN NEW; END IF;
  PERFORM public.assert_agent_work_history_writer();
  IF NEW.agent_target_witness IS NULL THEN
    RAISE check_violation USING MESSAGE='Missing agent assignment evidence',
      CONSTRAINT='task_agent_target_witness_required';
  END IF;
  -- Leave malformed JSON to the shape constraint. Match identities under
  -- deterministic locks even for writers outside the application service.
  IF NOT public.valid_task_agent_target_witness(NEW.event_kind,NEW.payload,NEW.agent_target_witness)
    THEN RETURN NEW; END IF;
  PERFORM id FROM agent_project_links
    WHERE project_id=NEW.project_id AND id IN (NEW.agent_target_witness#>>'{previous,linkId}',
      NEW.agent_target_witness#>>'{next,linkId}') ORDER BY id FOR SHARE;
  FOREACH side IN ARRAY ARRAY[NEW.agent_target_witness->'previous',NEW.agent_target_witness->'next'] LOOP
    IF side <> 'null'::jsonb AND NOT EXISTS (
      SELECT 1 FROM agent_project_links WHERE project_id=NEW.project_id
        AND id=side->>'linkId' AND agent_id=side->>'agentId'
    ) THEN
      RAISE check_violation USING MESSAGE='Assignment identity does not match this project attachment',
        CONSTRAINT='task_agent_target_witness_binding';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=NEW.task_id AND t.project_id=NEW.project_id
      AND t.target_revision::text=NEW.agent_target_witness->>'nextTargetRevision'
      AND t.assigned_agent_link_id IS NOT DISTINCT FROM NEW.agent_target_witness#>>'{next,linkId}'
      AND t.flow_id IS NOT DISTINCT FROM NEW.payload#>>'{nextTarget,flowId}') THEN
    RAISE check_violation USING MESSAGE='Assignment evidence does not match the task',
      CONSTRAINT='task_agent_target_witness_binding';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER task_activity_agent_target_guard BEFORE INSERT OR UPDATE OR DELETE ON task_activity
  FOR EACH ROW EXECUTE FUNCTION public.guard_agent_target_activity();
--> statement-breakpoint
-- A legacy task at the right revision alone cannot authorize a retrospective
-- insert. Pair each write with a transition in this transaction, including
-- bulk changes and savepoints. The deferred check below verifies both sides.
CREATE FUNCTION public.pair_agent_target_transition()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pending jsonb := coalesce(nullif(current_setting('maister.pending_agent_targets',true),''),'{}')::jsonb;
  transition_key text;
BEGIN
  IF TG_TABLE_NAME='tasks' THEN
    IF TG_OP='INSERT' THEN
      IF NEW.assigned_agent_link_id IS NULL THEN RETURN NULL; END IF;
    ELSE
      IF (OLD.assigned_agent_link_id IS NULL AND NEW.assigned_agent_link_id IS NULL)
         OR (OLD.assigned_agent_link_id IS NOT DISTINCT FROM NEW.assigned_agent_link_id
             AND OLD.target_revision=NEW.target_revision) THEN RETURN NULL; END IF;
    END IF;
    PERFORM public.assert_agent_work_history_writer();
    transition_key := jsonb_build_array(NEW.id,NEW.target_revision)::text;
    pending := pending || jsonb_build_object(transition_key,true);
  ELSE
    transition_key := jsonb_build_array(NEW.task_id,NEW.agent_target_witness->'nextTargetRevision')::text;
    IF NOT pending ? transition_key THEN
      RAISE check_violation USING MESSAGE='No pending transition for this assignment',
        CONSTRAINT='task_agent_target_witness_binding';
    END IF;
    pending := pending - transition_key;
  END IF;
  PERFORM set_config('maister.pending_agent_targets',pending::text,true);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER task_agent_target_pending AFTER INSERT OR UPDATE OF assigned_agent_link_id,target_revision ON tasks
  FOR EACH ROW EXECUTE FUNCTION public.pair_agent_target_transition();
--> statement-breakpoint
CREATE TRIGGER task_activity_agent_target_paired AFTER INSERT ON task_activity
  FOR EACH ROW WHEN (NEW.agent_target_witness IS NOT NULL) EXECUTE FUNCTION public.pair_agent_target_transition();
--> statement-breakpoint
CREATE FUNCTION public.guard_assigned_agent_identity()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM tasks WHERE project_id=OLD.project_id AND assigned_agent_link_id=OLD.id) THEN
    RAISE check_violation USING MESSAGE='Clear assigned tasks before changing the attachment identity',
      CONSTRAINT='task_agent_target_witness_binding';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER assigned_agent_identity_guard BEFORE UPDATE OF agent_id ON agent_project_links
  FOR EACH ROW WHEN (OLD.agent_id IS DISTINCT FROM NEW.agent_id) EXECUTE FUNCTION public.guard_assigned_agent_identity();
--> statement-breakpoint
-- The activity writer follows the task mutation in the same transaction.
-- Use the captured OLD/NEW pair, never the possibly detached live link.
CREATE FUNCTION public.check_task_agent_target_transition()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prior_link text;
  prior_flow text;
  prior_revision integer := 0;
BEGIN
  IF TG_OP='UPDATE' THEN
    prior_link := OLD.assigned_agent_link_id;
    prior_flow := OLD.flow_id;
    prior_revision := OLD.target_revision;
    IF prior_link IS NOT DISTINCT FROM NEW.assigned_agent_link_id AND prior_revision=NEW.target_revision
      THEN RETURN NULL; END IF;
  END IF;
  IF prior_link IS NULL AND NEW.assigned_agent_link_id IS NULL THEN RETURN NULL; END IF;
  PERFORM public.assert_agent_work_history_writer();
  IF NOT EXISTS (SELECT 1 FROM tasks WHERE id=NEW.id) THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM task_activity a WHERE a.task_id=NEW.id AND a.project_id=NEW.project_id
      AND a.agent_target_witness IS NOT NULL
      AND a.agent_target_witness->>'nextTargetRevision'=NEW.target_revision::text
      AND a.agent_target_witness->>'previousTargetRevision'=prior_revision::text
      AND a.agent_target_witness#>>'{previous,linkId}' IS NOT DISTINCT FROM prior_link
      AND a.agent_target_witness#>>'{next,linkId}' IS NOT DISTINCT FROM NEW.assigned_agent_link_id
      AND a.payload#>>'{previousTarget,flowId}' IS NOT DISTINCT FROM prior_flow
      AND a.payload#>>'{nextTarget,flowId}' IS NOT DISTINCT FROM NEW.flow_id
  ) THEN
    RAISE check_violation USING MESSAGE='Agent target mutation requires matching activity',
      CONSTRAINT='task_agent_target_witness_required';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER task_agent_target_transition AFTER INSERT OR UPDATE OF assigned_agent_link_id,target_revision ON tasks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_task_agent_target_transition();
