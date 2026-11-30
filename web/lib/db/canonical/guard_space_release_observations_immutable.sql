CREATE OR REPLACE FUNCTION public.guard_space_release_observations_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN
      IF NOT EXISTS (SELECT 1 FROM space_release_steps WHERE id = OLD.release_step_id)
        OR NOT EXISTS (SELECT 1 FROM space_release_sets WHERE id = OLD.release_set_id)
        OR NOT EXISTS (SELECT 1 FROM spaces WHERE id = OLD.space_id) THEN
        RETURN OLD;
      END IF;
    ELSIF (to_jsonb(NEW) - 'observed_by_user_id' - 'token_id') =
          (to_jsonb(OLD) - 'observed_by_user_id' - 'token_id')
      AND (NEW.observed_by_user_id IS NOT DISTINCT FROM OLD.observed_by_user_id OR
        (NEW.observed_by_user_id IS NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = OLD.observed_by_user_id)))
      AND (NEW.token_id IS NOT DISTINCT FROM OLD.token_id OR
        (NEW.token_id IS NULL AND NOT EXISTS (SELECT 1 FROM project_tokens WHERE id = OLD.token_id))) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Space release observations are immutable' USING ERRCODE = '23514';
END;
$function$;
