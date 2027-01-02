CREATE OR REPLACE FUNCTION public.assert_direct_task_assignment_writer()
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF current_setting('maister.direct_task_assignment_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'Direct task assignment writer v1 required; keep incompatible writers stopped under upgrade maintenance'
      USING ERRCODE = '23514', CONSTRAINT = 'direct_task_assignment_writer_required';
  END IF;
END $function$;
