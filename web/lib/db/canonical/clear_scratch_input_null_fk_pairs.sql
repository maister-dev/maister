CREATE OR REPLACE FUNCTION public.clear_scratch_input_null_fk_pairs()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'scratch_turn_input_captures' THEN
    IF OLD.execution_assignment_id IS NOT NULL
       AND NEW.execution_assignment_id IS NULL
       AND NEW.assignment_epoch IS NOT DISTINCT FROM OLD.assignment_epoch THEN
      NEW.assignment_epoch := NULL;
    END IF;
    IF OLD.workspace_id IS NOT NULL
       AND NEW.workspace_id IS NULL
       AND NEW.workspace_generation IS NOT DISTINCT FROM OLD.workspace_generation THEN
      NEW.workspace_generation := NULL;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'scratch_turn_input_items' THEN
    IF OLD.runtime_object_id IS NOT NULL
       AND NEW.runtime_object_id IS NULL
       AND NEW.runtime_object_generation IS NOT DISTINCT FROM OLD.runtime_object_generation THEN
      NEW.runtime_object_generation := NULL;
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END $function$;
