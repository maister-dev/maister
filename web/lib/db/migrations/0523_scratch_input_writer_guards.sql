ALTER TABLE "execution_host_read_relays" DROP CONSTRAINT "execution_host_read_relays_transfer_ck";--> statement-breakpoint
CREATE UNIQUE INDEX "execution_host_read_relays_mw_transfer_uq" ON "execution_host_read_relays" USING btree (("request"->'multiWindow'->'windowOffer'->>'transferId')) WHERE "execution_host_read_relays"."state" IN ('queued', 'running') AND "execution_host_read_relays"."window_state" <> 'single' AND ("execution_host_read_relays"."request"->'multiWindow'->'windowOffer'->>'transferId') IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scratch_turn_input_bytes_run_idx" ON "scratch_turn_input_bytes" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "scratch_turn_input_captures_message_idx" ON "scratch_turn_input_captures" USING btree ("message_id") WHERE "scratch_turn_input_captures"."message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scratch_turn_input_captures_execution_assignment_idx" ON "scratch_turn_input_captures" USING btree ("execution_assignment_id") WHERE "scratch_turn_input_captures"."execution_assignment_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scratch_turn_input_captures_workspace_idx" ON "scratch_turn_input_captures" USING btree ("workspace_id") WHERE "scratch_turn_input_captures"."workspace_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scratch_turn_input_captures_actor_user_idx" ON "scratch_turn_input_captures" USING btree ("actor_user_id");--> statement-breakpoint
CREATE INDEX "scratch_turn_input_items_run_idx" ON "scratch_turn_input_items" USING btree ("run_id");--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD CONSTRAINT "execution_host_read_relays_transfer_ck" CHECK ((
      "execution_host_read_relays"."window_state" IN ('single', 'awaiting_producer', 'window_ready', 'window_claimed', 'awaiting_final_reply')
      AND "execution_host_read_relays"."window_index" BETWEEN 0 AND 3
      AND "execution_host_read_relays"."window_offset" = "execution_host_read_relays"."window_index"::bigint * 8388608
      AND ("execution_host_read_relays"."window_length" IS NULL OR (
        "execution_host_read_relays"."window_length" BETWEEN 0 AND 8388608
        AND "execution_host_read_relays"."window_offset" + "execution_host_read_relays"."window_length" <= 26214400
        AND ("execution_host_read_relays"."window_index" = 0 OR "execution_host_read_relays"."window_length" > 0)
      ))
      AND ("execution_host_read_relays"."transfer_bytes" IS NOT NULL OR "execution_host_read_relays"."window_length" IS NULL)
      AND ("execution_host_read_relays"."window_length" IS NULL) = ("execution_host_read_relays"."window_sha256" IS NULL)
      AND ("execution_host_read_relays"."window_sha256" IS NULL OR "execution_host_read_relays"."window_sha256" ~ '^[a-f0-9]{64}$')
      AND ("execution_host_read_relays"."window_expires_at" IS NULL OR "execution_host_read_relays"."window_expires_at" <= "execution_host_read_relays"."expires_at")
      AND ("execution_host_read_relays"."transfer_bytes" IS NULL OR octet_length("execution_host_read_relays"."transfer_bytes") <= 8388608)
      AND (
        (
          "execution_host_read_relays"."window_state" = 'single'
          AND "execution_host_read_relays"."attempt_id" IS NULL
          AND "execution_host_read_relays"."window_index" = 0
          AND "execution_host_read_relays"."window_offset" = 0
          AND "execution_host_read_relays"."window_length" IS NULL
          AND "execution_host_read_relays"."window_sha256" IS NULL
          AND "execution_host_read_relays"."window_expires_at" IS NULL
          AND (
            "execution_host_read_relays"."transfer_bytes" IS NULL OR (
              (("execution_host_read_relays"."request"->>'operation' = 'openRuntimeObjectContent' AND "execution_host_read_relays"."state" IN ('running', 'done'))
                OR ("execution_host_read_relays"."request"->>'operation' = 'uploadRuntimeObject' AND "execution_host_read_relays"."state" IN ('queued', 'running')))
              AND octet_length("execution_host_read_relays"."transfer_bytes")::text = "execution_host_read_relays"."request"->'transfer'->>'length'
            ) IS TRUE
          )
          AND (NOT "execution_host_read_relays"."transfer_claimed" OR (
            "execution_host_read_relays"."state" = 'running'
            AND (("execution_host_read_relays"."request"->>'operation' = 'openRuntimeObjectContent' AND "execution_host_read_relays"."transfer_bytes" IS NULL)
              OR ("execution_host_read_relays"."request"->>'operation' = 'uploadRuntimeObject' AND "execution_host_read_relays"."transfer_bytes" IS NOT NULL))
          ) IS TRUE)
        )
        OR (
          "execution_host_read_relays"."window_state" IN ('awaiting_producer', 'window_ready', 'window_claimed', 'awaiting_final_reply')
          AND "execution_host_read_relays"."request"->>'operation' = 'uploadRuntimeObject'
          AND "execution_host_read_relays"."attempt_id" IS NOT NULL
          AND (
            (
              "execution_host_read_relays"."state" IN ('queued', 'running')
              AND ("execution_host_read_relays"."state" = 'running' OR ("execution_host_read_relays"."window_state" = 'window_ready' AND "execution_host_read_relays"."window_index" = 0))
              AND "execution_host_read_relays"."window_expires_at" IS NOT NULL
              AND (
                ("execution_host_read_relays"."window_state" IN ('window_ready', 'window_claimed')
                  AND "execution_host_read_relays"."transfer_bytes" IS NOT NULL
                  AND "execution_host_read_relays"."window_length" IS NOT NULL
                  AND octet_length("execution_host_read_relays"."transfer_bytes") = "execution_host_read_relays"."window_length")
                OR ("execution_host_read_relays"."window_state" IN ('awaiting_producer', 'awaiting_final_reply')
                  AND "execution_host_read_relays"."transfer_bytes" IS NULL)
              )
              AND "execution_host_read_relays"."transfer_claimed" = ("execution_host_read_relays"."window_state" = 'window_claimed')
            )
            OR (
              "execution_host_read_relays"."state" IN ('done', 'failed')
              AND "execution_host_read_relays"."transfer_bytes" IS NULL
              AND NOT "execution_host_read_relays"."transfer_claimed"
            )
          )
        )
      )
    ) IS TRUE) NOT VALID;--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" VALIDATE CONSTRAINT "execution_host_read_relays_transfer_ck";--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_pre_create_lease_check" CHECK ("scratch_runs"."pre_create_attempts" >= 0
        AND ("scratch_runs"."pre_create_lease_token" IS NULL) = ("scratch_runs"."pre_create_lease_expires_at" IS NULL)
        AND ("scratch_runs"."pre_create_stage" IS DISTINCT FROM 'claimed_for_create' OR "scratch_runs"."pre_create_lease_token" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_runs" VALIDATE CONSTRAINT "scratch_runs_pre_create_lease_check";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" ADD CONSTRAINT "scratch_turn_input_captures_shape_check" CHECK ("scratch_turn_input_captures"."capture_version" >= 1
        AND "scratch_turn_input_captures"."attempt_count" >= 0
        AND char_length("scratch_turn_input_captures"."turn_scope_key") >= 1
        AND ("scratch_turn_input_captures"."assignment_epoch" IS NULL OR "scratch_turn_input_captures"."execution_assignment_id" IS NOT NULL)
        AND ("scratch_turn_input_captures"."workspace_generation" IS NULL OR "scratch_turn_input_captures"."workspace_id" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" VALIDATE CONSTRAINT "scratch_turn_input_captures_shape_check";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" ADD CONSTRAINT "scratch_turn_input_captures_lease_check" CHECK (("scratch_turn_input_captures"."lease_token" IS NULL) = ("scratch_turn_input_captures"."lease_expires_at" IS NULL)
        AND ("scratch_turn_input_captures"."state" <> 'publishing' OR "scratch_turn_input_captures"."lease_token" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" VALIDATE CONSTRAINT "scratch_turn_input_captures_lease_check";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" ADD CONSTRAINT "scratch_turn_input_items_kind_check" CHECK ("scratch_turn_input_items"."kind" IN ('issue_url', 'file_path', 'text_note', 'uploaded_file')) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" VALIDATE CONSTRAINT "scratch_turn_input_items_kind_check";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" ADD CONSTRAINT "scratch_turn_input_items_file_metadata_check" CHECK (("scratch_turn_input_items"."sha256" IS NULL OR "scratch_turn_input_items"."sha256" ~ '^[a-f0-9]{64}$')
        AND (("scratch_turn_input_items"."kind" = 'uploaded_file' AND "scratch_turn_input_items"."byte_size" IS NOT NULL AND "scratch_turn_input_items"."sha256" IS NOT NULL)
          OR ("scratch_turn_input_items"."kind" <> 'uploaded_file' AND "scratch_turn_input_items"."byte_size" IS NULL AND "scratch_turn_input_items"."sha256" IS NULL))) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" VALIDATE CONSTRAINT "scratch_turn_input_items_file_metadata_check";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" ADD CONSTRAINT "scratch_turn_input_items_runtime_object_check" CHECK ("scratch_turn_input_items"."runtime_object_generation" IS NULL OR ("scratch_turn_input_items"."runtime_object_id" IS NOT NULL AND "scratch_turn_input_items"."runtime_object_generation" >= 1)) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" VALIDATE CONSTRAINT "scratch_turn_input_items_runtime_object_check";--> statement-breakpoint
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
END $function$;--> statement-breakpoint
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
END $function$;--> statement-breakpoint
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
END $function$;--> statement-breakpoint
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
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'scratch_turn_input_captures' THEN
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND ((OLD.execution_assignment_id IS NOT NULL AND NEW.execution_assignment_id IS NULL)
            OR (OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NULL))
       AND (NEW.execution_assignment_id IS NOT DISTINCT FROM OLD.execution_assignment_id
            OR (OLD.execution_assignment_id IS NOT NULL AND NEW.execution_assignment_id IS NULL AND NEW.assignment_epoch IS NULL))
       AND (NEW.execution_assignment_id IS NULL OR NEW.assignment_epoch IS NOT DISTINCT FROM OLD.assignment_epoch)
       AND (NEW.workspace_id IS NOT DISTINCT FROM OLD.workspace_id
            OR (OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NULL AND NEW.workspace_generation IS NULL))
       AND (NEW.workspace_id IS NULL OR NEW.workspace_generation IS NOT DISTINCT FROM OLD.workspace_generation)
       AND ROW(NEW.id, NEW.run_id, NEW.message_id, NEW.turn_scope_key, NEW.request_id, NEW.request_digest,
               NEW.actor_user_id, NEW.capture_version, NEW.workspace_handle, NEW.manifest_digest, NEW.state,
               NEW.lease_token, NEW.lease_expires_at, NEW.attempt_count, NEW.next_attempt_at, NEW.deadline_at,
               NEW.last_error_code, NEW.created_at, NEW.updated_at)
           IS NOT DISTINCT FROM
           ROW(OLD.id, OLD.run_id, OLD.message_id, OLD.turn_scope_key, OLD.request_id, OLD.request_digest,
               OLD.actor_user_id, OLD.capture_version, OLD.workspace_handle, OLD.manifest_digest, OLD.state,
               OLD.lease_token, OLD.lease_expires_at, OLD.attempt_count, OLD.next_attempt_at, OLD.deadline_at,
               OLD.last_error_code, OLD.created_at, OLD.updated_at) THEN
      RETURN NEW;
    END IF;
    guarded := true;
  ELSIF TG_TABLE_NAME = 'scratch_turn_input_items' THEN
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND OLD.runtime_object_id IS NOT NULL
       AND NEW.runtime_object_id IS NULL
       AND NEW.runtime_object_generation IS NULL
       AND ROW(NEW.id, NEW.capture_id, NEW.run_id, NEW.ordinal, NEW.kind, NEW.label, NEW.value, NEW.file_name,
               NEW.mime_type, NEW.byte_size, NEW.sha256, NEW.source_provenance, NEW.publication_state,
               NEW.created_at, NEW.updated_at)
           IS NOT DISTINCT FROM
           ROW(OLD.id, OLD.capture_id, OLD.run_id, OLD.ordinal, OLD.kind, OLD.label, OLD.value, OLD.file_name,
               OLD.mime_type, OLD.byte_size, OLD.sha256, OLD.source_provenance, OLD.publication_state,
               OLD.created_at, OLD.updated_at) THEN
      RETURN NEW;
    END IF;
    guarded := true;
  ELSIF TG_TABLE_NAME = 'scratch_turn_input_bytes' THEN
    guarded := true;
  ELSIF TG_TABLE_NAME = 'scratch_runs' THEN
    IF TG_OP = 'INSERT' THEN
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
    IF TG_OP = 'INSERT' THEN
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
  ELSIF TG_TABLE_NAME = 'execution_host_read_relays' THEN
    IF TG_OP = 'INSERT' THEN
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
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE TRIGGER execution_assignments_run_id_immutable_trg BEFORE UPDATE OF run_id ON public.execution_assignments FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_parent_immutability();--> statement-breakpoint
CREATE TRIGGER execution_host_read_relays_multi_window_writer_trg BEFORE INSERT OR UPDATE ON public.execution_host_read_relays FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
CREATE TRIGGER execution_runtime_objects_ownership_immutable_trg BEFORE UPDATE OF run_id, generation ON public.execution_runtime_objects FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_parent_immutability();--> statement-breakpoint
CREATE TRIGGER execution_runtime_objects_scratch_input_writer_trg BEFORE INSERT OR UPDATE ON public.execution_runtime_objects FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
CREATE TRIGGER scratch_attachments_input_delivery_writer_trg BEFORE INSERT OR UPDATE ON public.scratch_attachments FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
CREATE TRIGGER scratch_runs_input_delivery_writer_trg BEFORE INSERT OR UPDATE ON public.scratch_runs FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_bytes_writer_trg BEFORE INSERT OR UPDATE ON public.scratch_turn_input_bytes FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_captures_00_clear_null_fk_pairs_trg BEFORE UPDATE OF execution_assignment_id, workspace_id ON public.scratch_turn_input_captures FOR EACH ROW EXECUTE FUNCTION clear_scratch_input_null_fk_pairs();--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_captures_01_writer_trg BEFORE INSERT OR UPDATE ON public.scratch_turn_input_captures FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_items_00_clear_null_fk_pairs_trg BEFORE UPDATE OF runtime_object_id ON public.scratch_turn_input_items FOR EACH ROW EXECUTE FUNCTION clear_scratch_input_null_fk_pairs();--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_items_01_writer_trg BEFORE INSERT OR UPDATE ON public.scratch_turn_input_items FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
CREATE TRIGGER workspaces_run_id_immutable_trg BEFORE UPDATE OF run_id ON public.workspaces FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_parent_immutability();
