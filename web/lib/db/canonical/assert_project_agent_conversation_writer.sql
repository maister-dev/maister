CREATE OR REPLACE FUNCTION public.assert_project_agent_conversation_writer()
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF current_setting('maister.project_agent_conversation_writer',true) IS DISTINCT FROM 'v1' THEN
    RAISE check_violation USING MESSAGE='Private conversation writer v1 required',
      CONSTRAINT='project_agent_conversation_writer_capability';
  END IF;
  PERFORM public.assert_direct_task_assignment_writer();
END $function$;
