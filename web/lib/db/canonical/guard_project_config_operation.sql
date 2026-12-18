CREATE OR REPLACE FUNCTION public.guard_project_config_operation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  is_push boolean := TG_TABLE_NAME='project_config_push_intents';
BEGIN
  IF NEW.execution_host_id IS NULL THEN RETURN NEW; END IF;
  IF (TG_OP='INSERT' AND (NEW.host_operation_id IS NOT NULL OR NEW.settled_operation_digest IS NOT NULL))
      OR (NEW.host_operation_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM project_host_operations op WHERE op.id=NEW.host_operation_id AND op.project_id=NEW.project_id
          AND op.purpose=CASE WHEN is_push THEN 'config_push' ELSE 'config_commit' END
          AND op.execution_host_id=NEW.execution_host_id AND op.host_store_id=NEW.host_store_id
          AND op.actor_user_id=NEW.actor_user_id AND op.checkout_generation=NEW.checkout_generation
          AND op.scoped_key=NEW.id FOR SHARE)) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_config_operation_owner',
      MESSAGE='Configuration effect must use its own project, actor, checkout and operation';
  END IF;
  IF is_push THEN
    IF NOT EXISTS (SELECT FROM project_config_persist_operations p WHERE p.id=NEW.operation_id
        AND p.execution_host_id=NEW.execution_host_id AND p.host_store_id=NEW.host_store_id
        AND p.checkout_generation=NEW.checkout_generation AND p.state='committed' FOR SHARE) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_config_push_owner',
        MESSAGE='Push requires its original committed checkout';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
