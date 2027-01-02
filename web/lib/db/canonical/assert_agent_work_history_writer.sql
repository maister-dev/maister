CREATE OR REPLACE FUNCTION public.assert_agent_work_history_writer()
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF current_setting('maister.project_agent_work_history_writer',true) IS DISTINCT FROM 'v1' THEN
    RAISE check_violation USING MESSAGE='Project agent work history writer v1 required',
      CONSTRAINT='project_agent_work_history_writer_capability';
  END IF;
END $function$;
