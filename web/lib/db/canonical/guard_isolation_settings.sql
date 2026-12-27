CREATE OR REPLACE FUNCTION public.guard_isolation_settings()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  mode text;
  floor_rev bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'platform_runtime_settings' THEN
      IF OLD.id = 'singleton'
         AND (OLD.isolation_revision > 0 OR OLD.isolation_admission_state <> 'prepare') THEN
        RAISE EXCEPTION 'The isolation settings singleton has a retained writer floor'
          USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
      END IF;
    ELSIF TG_TABLE_NAME = 'platform_acp_runners' THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('maister.isolation.runner:' || OLD.id, 0));
      INSERT INTO public.runner_isolation_revision_floors (runner_id, min_revision, updated_at)
      VALUES (OLD.id, OLD.isolation_revision + 1, now())
      ON CONFLICT (runner_id) DO UPDATE
        SET min_revision = GREATEST(public.runner_isolation_revision_floors.min_revision, EXCLUDED.min_revision),
            updated_at = now();
    END IF;
    RETURN OLD;
  END IF;

  IF TG_TABLE_NAME = 'platform_runtime_settings' THEN
    IF TG_OP='INSERT' AND NEW.id='singleton'
       AND NOT EXISTS (SELECT 1 FROM public.platform_runtime_settings WHERE id='singleton') THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('maister.isolation.settings.singleton',0));
    END IF;
    mode := NEW.isolation_admission_state;
    IF TG_OP = 'UPDATE' AND OLD.isolation_admission_state IS DISTINCT FROM mode THEN
      PERFORM public.assert_isolation_writer();
      IF OLD.id <> 'singleton' OR NEW.id <> OLD.id OR mode = 'prepare'
         OR (OLD.isolation_admission_state = 'prepare' AND mode <> 'active') THEN
        RAISE EXCEPTION 'Invalid transition of the retained isolation writer floor'
          USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
      END IF;
    ELSIF TG_OP = 'INSERT' AND mode <> 'prepare' THEN
      RAISE EXCEPTION 'Initialize the isolation singleton in prepare'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.id = 'singleton' AND NEW.id <> OLD.id THEN
      RAISE EXCEPTION 'The isolation settings singleton id is immutable'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'platform_acp_runners' AND TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('maister.isolation.runner:' || NEW.id, 0));
    SELECT min_revision INTO floor_rev
      FROM public.runner_isolation_revision_floors
     WHERE runner_id = NEW.id;
    floor_rev := coalesce(floor_rev, 0);
    IF floor_rev > 0 THEN
      IF NEW.isolation_policy IS NULL AND NEW.isolation_revision = 0 THEN
        NEW.isolation_revision := floor_rev;
        RETURN NEW;
      END IF;
      IF NEW.isolation_policy IS NULL AND NEW.isolation_revision = floor_rev THEN
        RETURN NEW;
      END IF;
      PERFORM public.assert_isolation_writer();
      IF NEW.isolation_revision <> floor_rev + 1 THEN
        RAISE EXCEPTION 'An isolation settings edit must advance exactly one revision'
          USING ERRCODE='23514', CONSTRAINT='isolation_settings_revision';
      END IF;
      mode := coalesce((SELECT isolation_admission_state FROM public.platform_runtime_settings WHERE id='singleton'),'prepare');
      IF mode = 'prepare' AND NEW.isolation_policy IS NOT NULL AND NEW.isolation_policy->'required' = 'true'::jsonb THEN
        RAISE EXCEPTION 'Requirements can be set after the isolation writer floor activates'
          USING ERRCODE='23514', CONSTRAINT='isolation_admission_disabled';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  IF (TG_OP = 'INSERT' AND (NEW.isolation_revision <> 0 OR NEW.isolation_policy IS NOT NULL))
     OR (TG_OP = 'UPDATE' AND ROW(OLD.isolation_revision,OLD.isolation_policy)
                             IS DISTINCT FROM ROW(NEW.isolation_revision,NEW.isolation_policy)) THEN
    PERFORM public.assert_isolation_writer();
    IF (TG_OP = 'INSERT' AND NEW.isolation_revision <> 1)
       OR (TG_OP = 'UPDATE' AND NEW.isolation_revision <> OLD.isolation_revision + 1) THEN
      RAISE EXCEPTION 'An isolation settings edit must advance exactly one revision'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_revision';
    END IF;
    IF mode IS NULL THEN
      mode := coalesce((SELECT isolation_admission_state FROM public.platform_runtime_settings WHERE id='singleton'),'prepare');
    END IF;
    IF mode = 'prepare' AND NEW.isolation_policy->'required' = 'true'::jsonb THEN
      RAISE EXCEPTION 'Requirements can be set after the isolation writer floor activates'
        USING ERRCODE='23514', CONSTRAINT='isolation_admission_disabled';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
