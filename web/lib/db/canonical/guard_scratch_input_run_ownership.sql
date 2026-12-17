CREATE OR REPLACE FUNCTION public.guard_scratch_input_run_ownership()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'scratch_turn_input_captures' THEN
    IF NEW.execution_assignment_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.execution_assignment_id IS DISTINCT FROM OLD.execution_assignment_id) THEN
      PERFORM 1 FROM execution_assignments ea
      WHERE ea.id = NEW.execution_assignment_id AND ea.run_id = NEW.run_id
      FOR KEY SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Scratch turn input capture assignment must belong to the same Run'
          USING ERRCODE = '23514', CONSTRAINT = 'scratch_turn_input_captures_assignment_run_check';
      END IF;
    END IF;
    IF NEW.workspace_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id) THEN
      PERFORM 1 FROM workspaces w
      WHERE w.id = NEW.workspace_id AND w.run_id = NEW.run_id
      FOR KEY SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Scratch turn input capture workspace must belong to the same Run'
          USING ERRCODE = '23514', CONSTRAINT = 'scratch_turn_input_captures_workspace_run_check';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'scratch_turn_input_items' THEN
    IF NEW.runtime_object_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.runtime_object_id IS DISTINCT FROM OLD.runtime_object_id OR NEW.runtime_object_generation IS DISTINCT FROM OLD.runtime_object_generation) THEN
      PERFORM 1 FROM execution_runtime_objects ro
      WHERE ro.id = NEW.runtime_object_id
        AND ro.run_id = NEW.run_id
        AND (NEW.runtime_object_generation IS NULL OR ro.generation = NEW.runtime_object_generation)
      FOR KEY SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Scratch turn input item runtime object must belong to the same Run'
          USING ERRCODE = '23514', CONSTRAINT = 'scratch_turn_input_items_runtime_object_run_check';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'scratch_attachments' THEN
    IF NEW.runtime_object_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.runtime_object_id IS DISTINCT FROM OLD.runtime_object_id) THEN
      PERFORM 1 FROM execution_runtime_objects ro
      WHERE ro.id = NEW.runtime_object_id AND ro.run_id = NEW.run_id
      FOR KEY SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Scratch attachment runtime object must belong to the same Run'
          USING ERRCODE = '23514', CONSTRAINT = 'scratch_attachments_runtime_object_run_check';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END $function$;
