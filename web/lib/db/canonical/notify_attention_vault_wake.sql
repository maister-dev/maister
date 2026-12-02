CREATE OR REPLACE FUNCTION public.notify_attention_vault_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  owner record;
BEGIN
  FOR owner IN SELECT DISTINCT v.project_id, v.company_id FROM agent_memory_vaults v
    WHERE v.id IN (OLD.vault_id, NEW.vault_id)
  LOOP
    PERFORM attention_wake_scoped('project', 'projectId', NULL, owner.project_id);
    PERFORM attention_wake_scoped('company', 'companyId', NULL, owner.company_id);
  END LOOP;
  RETURN NULL;
END;
$function$;
