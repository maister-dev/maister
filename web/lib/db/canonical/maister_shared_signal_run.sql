CREATE OR REPLACE FUNCTION public.maister_shared_signal_run(run_key text)
 RETURNS boolean
 LANGUAGE sql
 STABLE STRICT
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.runs r WHERE r.id = run_key AND r.agent_conversation_id IS NULL
  )
$function$;
