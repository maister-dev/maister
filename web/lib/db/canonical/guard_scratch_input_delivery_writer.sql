CREATE OR REPLACE FUNCTION public.guard_scratch_input_delivery_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  guarded boolean := false;
  new_unsealed_tombstone boolean;
  old_unsealed_tombstone boolean;
BEGIN
  IF current_setting('maister.scratch_input_delivery_writer', true) IS NOT DISTINCT FROM 'v1' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'scratch_turn_input_captures' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := true;
    ELSIF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND ((OLD.execution_assignment_id IS NOT NULL AND NEW.execution_assignment_id IS NULL)
            OR (OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NULL))
       AND (NEW.execution_assignment_id IS NOT DISTINCT FROM OLD.execution_assignment_id
            OR (OLD.execution_assignment_id IS NOT NULL AND NEW.execution_assignment_id IS NULL AND NEW.assignment_epoch IS NULL))
       AND (NEW.execution_assignment_id IS NULL OR NEW.assignment_epoch IS NOT DISTINCT FROM OLD.assignment_epoch)
       AND (NEW.workspace_id IS NOT DISTINCT FROM OLD.workspace_id
            OR (OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NULL AND NEW.workspace_generation IS NULL))
       AND (NEW.workspace_id IS NULL OR NEW.workspace_generation IS NOT DISTINCT FROM OLD.workspace_generation)
       AND (to_jsonb(NEW) - ARRAY['execution_assignment_id','assignment_epoch','workspace_id','workspace_generation'])
           IS NOT DISTINCT FROM
           (to_jsonb(OLD) - ARRAY['execution_assignment_id','assignment_epoch','workspace_id','workspace_generation']) THEN
      RETURN NEW;
    ELSE
      guarded := true;
    END IF;
  ELSIF TG_TABLE_NAME = 'scratch_turn_input_items' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := true;
    ELSIF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND OLD.runtime_object_id IS NOT NULL
       AND NEW.runtime_object_id IS NULL
       AND NEW.runtime_object_generation IS NULL
       AND (to_jsonb(NEW) - ARRAY['runtime_object_id','runtime_object_generation'])
           IS NOT DISTINCT FROM
           (to_jsonb(OLD) - ARRAY['runtime_object_id','runtime_object_generation']) THEN
      RETURN NEW;
    ELSE
      guarded := true;
    END IF;
  ELSIF TG_TABLE_NAME = 'scratch_turn_input_bytes' THEN
    IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;
    guarded := true;
  ELSIF TG_TABLE_NAME = 'scratch_runs' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := OLD.launch_request_id IS NOT NULL
        OR OLD.launch_request_digest IS NOT NULL
        OR OLD.pre_create_stage IS NOT NULL
        OR OLD.pre_create_lease_token IS NOT NULL
        OR OLD.pre_create_lease_expires_at IS NOT NULL
        OR OLD.pre_create_attempts <> 0
        OR OLD.pre_create_next_attempt_at IS NOT NULL
        OR OLD.pre_create_deadline_at IS NOT NULL
        OR OLD.pre_create_intent IS NOT NULL;
    ELSIF TG_OP = 'INSERT' THEN
      guarded := NEW.launch_request_id IS NOT NULL
        OR NEW.launch_request_digest IS NOT NULL
        OR NEW.pre_create_stage IS NOT NULL
        OR NEW.pre_create_lease_token IS NOT NULL
        OR NEW.pre_create_lease_expires_at IS NOT NULL
        OR NEW.pre_create_attempts <> 0
        OR NEW.pre_create_next_attempt_at IS NOT NULL
        OR NEW.pre_create_deadline_at IS NOT NULL
        OR NEW.pre_create_intent IS NOT NULL;
    ELSIF ROW(NEW.launch_request_id, NEW.launch_request_digest, NEW.pre_create_stage,
              NEW.pre_create_lease_token, NEW.pre_create_lease_expires_at, NEW.pre_create_attempts,
              NEW.pre_create_next_attempt_at, NEW.pre_create_deadline_at, NEW.pre_create_intent)
          IS DISTINCT FROM
          ROW(OLD.launch_request_id, OLD.launch_request_digest, OLD.pre_create_stage,
              OLD.pre_create_lease_token, OLD.pre_create_lease_expires_at, OLD.pre_create_attempts,
              OLD.pre_create_next_attempt_at, OLD.pre_create_deadline_at, OLD.pre_create_intent) THEN
      guarded := true;
    ELSIF pg_trigger_depth() = 1 AND (
      NEW.launch_request_id IS NOT NULL
      OR NEW.launch_request_digest IS NOT NULL
      OR NEW.pre_create_stage IS NOT NULL
      OR NEW.pre_create_lease_token IS NOT NULL
      OR NEW.pre_create_lease_expires_at IS NOT NULL
      OR NEW.pre_create_attempts <> 0
      OR NEW.pre_create_next_attempt_at IS NOT NULL
      OR NEW.pre_create_deadline_at IS NOT NULL
      OR NEW.pre_create_intent IS NOT NULL
    ) THEN
      guarded := true;
    END IF;
  ELSIF TG_TABLE_NAME = 'scratch_attachments' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := OLD.ordinal IS NOT NULL OR OLD.runtime_object_id IS NOT NULL;
    ELSIF TG_OP = 'INSERT' THEN
      guarded := NEW.ordinal IS NOT NULL OR NEW.runtime_object_id IS NOT NULL;
    ELSIF pg_trigger_depth() > 1
          AND OLD.runtime_object_id IS NOT NULL
          AND NEW.runtime_object_id IS NULL
          AND NEW.ordinal IS NOT DISTINCT FROM OLD.ordinal THEN
      RETURN NEW;
    ELSIF NEW.ordinal IS DISTINCT FROM OLD.ordinal
          OR NEW.runtime_object_id IS DISTINCT FROM OLD.runtime_object_id THEN
      guarded := true;
    ELSIF pg_trigger_depth() = 1 AND (
      NEW.ordinal IS NOT NULL OR NEW.runtime_object_id IS NOT NULL
    ) THEN
      guarded := true;
    END IF;
  ELSIF TG_TABLE_NAME = 'execution_runtime_objects' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      old_unsealed_tombstone := OLD.state IN ('deleting', 'deleted')
        AND OLD.size_bytes IS NULL AND OLD.sha256 IS NULL AND OLD.sealed_at IS NULL;
      guarded := old_unsealed_tombstone;
    ELSE
      new_unsealed_tombstone := NEW.state IN ('deleting', 'deleted')
        AND NEW.size_bytes IS NULL AND NEW.sha256 IS NULL AND NEW.sealed_at IS NULL;
      IF TG_OP = 'INSERT' THEN
        guarded := new_unsealed_tombstone;
      ELSE
        old_unsealed_tombstone := OLD.state IN ('deleting', 'deleted')
          AND OLD.size_bytes IS NULL AND OLD.sha256 IS NULL AND OLD.sealed_at IS NULL;
        IF new_unsealed_tombstone <> old_unsealed_tombstone THEN
          guarded := true;
        ELSIF pg_trigger_depth() = 1 AND (new_unsealed_tombstone OR old_unsealed_tombstone) THEN
          guarded := true;
        END IF;
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'execution_host_read_relays' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := OLD.window_state <> 'single'
        OR OLD.attempt_id IS NOT NULL
        OR OLD.window_index <> 0
        OR OLD.window_offset <> 0
        OR OLD.window_length IS NOT NULL
        OR OLD.window_sha256 IS NOT NULL
        OR OLD.window_expires_at IS NOT NULL;
    ELSIF TG_OP = 'INSERT' THEN
      guarded := NEW.window_state <> 'single'
        OR NEW.attempt_id IS NOT NULL
        OR NEW.window_index <> 0
        OR NEW.window_offset <> 0
        OR NEW.window_length IS NOT NULL
        OR NEW.window_sha256 IS NOT NULL
        OR NEW.window_expires_at IS NOT NULL;
    ELSIF NEW.window_state <> 'single'
          OR NEW.attempt_id IS NOT NULL
          OR OLD.window_state <> 'single'
          OR OLD.attempt_id IS NOT NULL
          OR ROW(NEW.window_state, NEW.attempt_id, NEW.window_index, NEW.window_offset,
                 NEW.window_length, NEW.window_sha256, NEW.window_expires_at)
             IS DISTINCT FROM
             ROW(OLD.window_state, OLD.attempt_id, OLD.window_index, OLD.window_offset,
                 OLD.window_length, OLD.window_sha256, OLD.window_expires_at) THEN
      guarded := true;
    END IF;
  END IF;

  IF guarded THEN
    RAISE EXCEPTION 'Scratch input delivery writer v1 required; stop incompatible writers under upgrade maintenance'
      USING ERRCODE = '23514', CONSTRAINT = 'scratch_input_delivery_writer_capability';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $function$;
