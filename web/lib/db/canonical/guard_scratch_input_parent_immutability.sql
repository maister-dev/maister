CREATE OR REPLACE FUNCTION public.guard_scratch_input_parent_immutability()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'execution_assignments' THEN
    IF NEW.run_id IS DISTINCT FROM OLD.run_id THEN
      RAISE EXCEPTION 'Execution assignment run_id is immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'execution_assignments_run_id_immutable';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'workspaces' THEN
    IF NEW.run_id IS DISTINCT FROM OLD.run_id THEN
      RAISE EXCEPTION 'Workspace run_id is immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'workspaces_run_id_immutable';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'execution_runtime_objects' THEN
    IF NEW.run_id IS DISTINCT FROM OLD.run_id THEN
      RAISE EXCEPTION 'Execution runtime object run_id is immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'execution_runtime_objects_run_id_immutable';
    END IF;
    IF NEW.generation IS DISTINCT FROM OLD.generation AND (
      EXISTS (SELECT 1 FROM scratch_turn_input_items i WHERE i.runtime_object_id = OLD.id)
      OR EXISTS (SELECT 1 FROM scratch_attachments a WHERE a.runtime_object_id = OLD.id)
    ) THEN
      RAISE EXCEPTION 'Execution runtime object generation is immutable while referenced by Scratch inputs'
        USING ERRCODE = '23514', CONSTRAINT = 'execution_runtime_objects_generation_immutable';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END $function$;
