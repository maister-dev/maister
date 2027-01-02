CREATE OR REPLACE FUNCTION public.pair_agent_target_transition()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
END $function$;
