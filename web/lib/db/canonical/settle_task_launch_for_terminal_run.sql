CREATE OR REPLACE FUNCTION public.settle_task_launch_for_terminal_run()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE current_run runs%ROWTYPE; intent task_launch_intents%ROWTYPE;
  handoff jsonb; admitted_prompt text;
BEGIN
  SELECT * INTO current_run FROM runs WHERE id=NEW.id;
  IF NOT FOUND OR current_run.task_launch_intent_id IS NULL OR current_run.status NOT IN ('Done','Failed','Crashed','Abandoned') THEN RETURN NULL; END IF;
  SELECT * INTO intent FROM task_launch_intents WHERE id=current_run.task_launch_intent_id FOR UPDATE;
  -- A bound question transfer may terminate before its first prompt is admitted.
  -- A durable admission wins even if the driver died before recording the answer outcome.
  handoff := current_run.execution_witness->'predecessorHandoff';
  IF intent.run_id = current_run.id AND handoff->>'kind' = 'question_new_attempt' THEN
    SELECT c.id INTO admitted_prompt FROM agent_turns t
      JOIN execution_commands c ON c.id=t.command_id AND c.run_id=t.run_id
        AND c.execution_assignment_id=t.execution_assignment_id AND c.assignment_epoch=t.assignment_epoch
      WHERE t.run_id=current_run.id AND t.variant='initial' AND t.ordinal=0
        AND c.kind='session.prompt' AND c.owner_kind='agent_turn'
        AND c.owner_ref->>'turnId'=t.id AND c.owner_ref->>'variant'='initial'
        AND c.owner_ref->>'assignmentId'=c.execution_assignment_id
        AND (c.state IN ('accepted','succeeded') OR c.accepted_at IS NOT NULL);
    UPDATE hitl_requests SET
      continuation_outcome=CASE WHEN admitted_prompt IS NULL THEN 'refused' ELSE 'continued' END,
      continuation_reason=CASE WHEN admitted_prompt IS NOT NULL THEN NULL
        WHEN current_run.status='Abandoned' THEN 'launch_cancelled' ELSE 'launch_failed' END,
      delivery_command_id=COALESCE(delivery_command_id,admitted_prompt)
      WHERE id=handoff->>'hitlRequestId' AND run_id=handoff->>'predecessorRunId'
        AND accepted_id=handoff->>'acceptedAnswerId' AND successor_run_id=current_run.id
        AND kind='agent_question' AND assigned_question_version IS NOT NULL
        AND chosen_disposition='new_attempt' AND continuation_outcome='queued';
  END IF;
  IF intent.id IS NULL OR intent.state IN ('settled','cancelled','failed') THEN RETURN NULL; END IF;
  IF intent.run_id IS DISTINCT FROM current_run.id OR intent.state NOT IN ('run_bound','held','queued','preparing') THEN
    RAISE EXCEPTION 'Terminal execution must settle its own bound launch'
      USING ERRCODE='23514',CONSTRAINT='task_launch_terminal_owner';
  END IF;
  PERFORM set_config('maister.stage_d_terminal_settlement', intent.id, true);
  BEGIN
    UPDATE task_launch_intents SET state='settled',terminal_outcome=current_run.status,
      state_version=state_version+1,lease_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
      WHERE id=intent.id RETURNING * INTO intent;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('maister.stage_d_terminal_settlement', '', true);
    RAISE;
  END;
  PERFORM set_config('maister.stage_d_terminal_settlement', '', true);
  INSERT INTO domain_events(project_id,task_id,run_id,kind,actor_type,actor_id,payload,occurred_at)
    VALUES(intent.project_id,intent.task_id,current_run.id,'task.launch_changed','system',NULL,
      jsonb_build_object('intentId',intent.id,'state',intent.state,'stateVersion',intent.state_version,'basis',intent.basis->>'kind'),clock_timestamp());
  RETURN NULL;
END $function$;
