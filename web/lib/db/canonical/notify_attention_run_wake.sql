CREATE OR REPLACE FUNCTION public.notify_attention_run_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  owner record;
BEGIN
  FOR owner IN SELECT DISTINCT r.project_id, r.company_id FROM runs r
    WHERE r.id IN (OLD.run_id, NEW.run_id)
      AND (TG_ARGV[0] <> 'activity' OR r.status IN
        ('Running','NeedsInput','NeedsInputIdle','Review','Crashed','HumanWorking','WaitingOnChildren','Waiting','Failed'))
  LOOP
    PERFORM attention_wake_scoped(TG_ARGV[0], 'projectId', NULL, owner.project_id);
    IF TG_ARGV[0] <> 'activity' THEN
      PERFORM attention_wake_scoped('company', 'companyId', NULL, owner.company_id);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$function$;
