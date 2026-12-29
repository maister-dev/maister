CREATE OR REPLACE FUNCTION public.guard_assigned_agent_identity()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF EXISTS (SELECT 1 FROM tasks WHERE project_id=OLD.project_id AND assigned_agent_link_id=OLD.id) THEN
    RAISE check_violation USING MESSAGE='Clear assigned tasks before changing the attachment identity',
      CONSTRAINT='task_agent_target_witness_binding';
  END IF;
  RETURN NEW;
END $function$;
