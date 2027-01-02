CREATE OR REPLACE FUNCTION public.guard_assignment_policy_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM public.assert_direct_task_assignment_writer();
  RETURN NEW;
END $function$;
