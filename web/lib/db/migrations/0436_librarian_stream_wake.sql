CREATE INDEX "librarian_cards_pending_expiry_idx" ON "librarian_cards" USING btree ("conversation_id","expires_at") WHERE "librarian_cards"."status" = 'pending';
--> statement-breakpoint
DROP INDEX "librarian_cards_pending_idx";
--> statement-breakpoint
CREATE INDEX "librarian_cards_pending_target_idx" ON "librarian_cards" USING gin ("target" jsonb_path_ops) WHERE "librarian_cards"."status" = 'pending';
--> statement-breakpoint
-- PostgreSQL delivers these content-free hints only after commit and folds
-- identical notifications within a transaction. Consumers re-read authorized state.
CREATE FUNCTION notify_librarian_owner_wake() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner_ids text[];
  owner_id text;
BEGIN
  CASE TG_ARGV[1]
    WHEN 'conversation_id' THEN
      owner_ids := ARRAY(SELECT c.user_id FROM librarian_conversations c
                         WHERE c.id IN (OLD.conversation_id, NEW.conversation_id));
    WHEN 'user_id' THEN
      owner_ids := ARRAY[OLD.user_id, NEW.user_id];
    WHEN 'id' THEN
      owner_ids := ARRAY[OLD.id, NEW.id];
    WHEN 'principal_id' THEN
      owner_ids := ARRAY[CASE WHEN OLD.principal_type = 'user' THEN OLD.principal_id END,
                         CASE WHEN NEW.principal_type = 'user' THEN NEW.principal_id END];
  END CASE;
  FOR owner_id IN SELECT DISTINCT id FROM unnest(owner_ids) ids(id) WHERE id IS NOT NULL LOOP
    PERFORM pg_notify('maister_librarian_wake',
                      jsonb_build_object('kind', TG_ARGV[0], 'ownerId', owner_id)::text);
  END LOOP;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION notify_librarian_target_wake() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner_id text;
  target_id text := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
BEGIN
  -- The partial GIN index contains only pending cards. Unrelated task/run
  -- writes never send a notification, even to listeners in other processes.
  FOR owner_id IN
    SELECT DISTINCT c.user_id
    FROM librarian_cards card
    JOIN librarian_conversations c ON c.id = card.conversation_id
    WHERE card.status = 'pending' AND card.expires_at > now()
      AND card.target @> jsonb_build_object(TG_ARGV[0], target_id)
  LOOP
    PERFORM pg_notify('maister_librarian_wake',
                      jsonb_build_object('kind', 'work', 'ownerId', owner_id)::text);
  END LOOP;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION notify_librarian_global_wake() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  hint jsonb := jsonb_build_object('kind', TG_ARGV[0]);
BEGIN
  -- A membership or runner selection can commit concurrently with this edit.
  -- The listener resolves affected subscribers against the committed rows.
  IF TG_NARGS = 2 THEN
    hint := hint || jsonb_build_object(TG_ARGV[1], COALESCE(NEW.id, OLD.id));
  END IF;
  PERFORM pg_notify('maister_librarian_wake', hint::text);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER librarian_conversation_lifecycle_wake
  AFTER INSERT OR DELETE ON librarian_conversations FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'user_id');
--> statement-breakpoint
CREATE TRIGGER librarian_conversation_context_wake
  AFTER UPDATE OF current_segment_id, reset_state, context_epoch, history_generation, forget_generation, memory_enabled_next_segment, subject, user_id ON librarian_conversations FOR EACH ROW
  WHEN ((OLD.current_segment_id, OLD.reset_state, OLD.context_epoch, OLD.history_generation, OLD.forget_generation, OLD.memory_enabled_next_segment, OLD.subject, OLD.user_id) IS DISTINCT FROM
        (NEW.current_segment_id, NEW.reset_state, NEW.context_epoch, NEW.history_generation, NEW.forget_generation, NEW.memory_enabled_next_segment, NEW.subject, NEW.user_id))
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'user_id');
--> statement-breakpoint
CREATE TRIGGER librarian_conversation_seq_wake
  AFTER UPDATE OF last_seq, read_through_seq ON librarian_conversations FOR EACH ROW
  WHEN ((OLD.last_seq, OLD.read_through_seq) IS DISTINCT FROM
        (NEW.last_seq, NEW.read_through_seq))
  EXECUTE FUNCTION notify_librarian_owner_wake('conversation', 'user_id');
--> statement-breakpoint
CREATE TRIGGER librarian_message_insert_wake
  AFTER INSERT ON librarian_messages FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('conversation', 'conversation_id');
--> statement-breakpoint
CREATE TRIGGER librarian_message_revision_wake
  AFTER UPDATE OR DELETE ON librarian_messages FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'conversation_id');
--> statement-breakpoint
CREATE TRIGGER librarian_turn_wake
  AFTER INSERT OR DELETE OR UPDATE OF status, failure_reason, knowledge_access, segment_id ON librarian_turns FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('conversation', 'conversation_id');
--> statement-breakpoint
CREATE TRIGGER librarian_cards_wake
  AFTER INSERT OR UPDATE OR DELETE ON librarian_cards FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'conversation_id');
--> statement-breakpoint
CREATE TRIGGER librarian_operations_wake
  AFTER INSERT OR UPDATE OR DELETE ON librarian_operations FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'conversation_id');
--> statement-breakpoint
CREATE TRIGGER librarian_task_links_wake
  AFTER INSERT OR UPDATE OR DELETE ON librarian_task_links FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'conversation_id');
--> statement-breakpoint
CREATE TRIGGER librarian_segments_wake
  AFTER INSERT OR UPDATE OR DELETE ON librarian_segments FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'conversation_id');
--> statement-breakpoint
CREATE TRIGGER librarian_memory_items_wake
  AFTER INSERT OR UPDATE OR DELETE ON librarian_memory_items FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'user_id');
--> statement-breakpoint
CREATE TRIGGER librarian_memory_tombstones_wake
  AFTER INSERT OR UPDATE OR DELETE ON librarian_memory_tombstones FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'user_id');
--> statement-breakpoint
CREATE TRIGGER librarian_update_wake
  AFTER INSERT OR DELETE OR UPDATE OF status, message_id ON librarian_updates FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('work', 'conversation_id');
--> statement-breakpoint
CREATE TRIGGER librarian_user_delete_wake
  AFTER DELETE ON users FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('access', 'id');
--> statement-breakpoint
CREATE TRIGGER librarian_user_access_wake
  AFTER UPDATE OF role, account_status, must_change_password, password_hash ON users FOR EACH ROW
  WHEN ((OLD.role, OLD.account_status, OLD.must_change_password, OLD.password_hash IS NULL) IS DISTINCT FROM
        (NEW.role, NEW.account_status, NEW.must_change_password, NEW.password_hash IS NULL))
  EXECUTE FUNCTION notify_librarian_owner_wake('access', 'id');
--> statement-breakpoint
CREATE TRIGGER librarian_membership_wake
  AFTER INSERT OR DELETE OR UPDATE OF role, project_id, user_id ON project_members FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('access', 'user_id');
--> statement-breakpoint
CREATE TRIGGER librarian_company_grant_wake
  AFTER INSERT OR UPDATE OR DELETE ON company_grants FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_owner_wake('access', 'principal_id');
--> statement-breakpoint
CREATE TRIGGER librarian_project_lifecycle_wake
  AFTER INSERT OR DELETE ON projects FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_global_wake('project', 'projectId');
--> statement-breakpoint
CREATE TRIGGER librarian_project_access_wake
  AFTER UPDATE OF slug, name, archived_at, brain_enabled ON projects FOR EACH ROW
  WHEN ((OLD.slug, OLD.name, OLD.archived_at, OLD.brain_enabled) IS DISTINCT FROM
        (NEW.slug, NEW.name, NEW.archived_at, NEW.brain_enabled))
  EXECUTE FUNCTION notify_librarian_global_wake('project', 'projectId');
--> statement-breakpoint
CREATE TRIGGER librarian_tasks_target_lifecycle_wake
  AFTER INSERT OR DELETE ON tasks FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_target_wake('taskId');
--> statement-breakpoint
CREATE TRIGGER librarian_tasks_target_update_wake
  AFTER UPDATE OF revision, project_id ON tasks FOR EACH ROW
  WHEN ((OLD.revision, OLD.project_id) IS DISTINCT FROM
        (NEW.revision, NEW.project_id))
  EXECUTE FUNCTION notify_librarian_target_wake('taskId');
--> statement-breakpoint
CREATE TRIGGER librarian_runs_target_lifecycle_wake
  AFTER INSERT OR DELETE ON runs FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_target_wake('runId');
--> statement-breakpoint
CREATE TRIGGER librarian_runs_target_update_wake
  AFTER UPDATE OF status, project_id ON runs FOR EACH ROW
  WHEN ((OLD.status, OLD.project_id) IS DISTINCT FROM
        (NEW.status, NEW.project_id))
  EXECUTE FUNCTION notify_librarian_target_wake('runId');
--> statement-breakpoint
CREATE TRIGGER librarian_hitl_target_wake
  AFTER INSERT OR UPDATE OR DELETE ON hitl_requests FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_target_wake('hitlRequestId');
--> statement-breakpoint
CREATE TRIGGER librarian_platform_runtime_settings_lifecycle_wake
  AFTER INSERT OR DELETE ON platform_runtime_settings FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_global_wake('settings');
--> statement-breakpoint
CREATE TRIGGER librarian_platform_runtime_settings_update_wake
  AFTER UPDATE OF librarian_enabled, librarian_runner_id ON platform_runtime_settings FOR EACH ROW
  WHEN ((OLD.librarian_enabled, OLD.librarian_runner_id) IS DISTINCT FROM
        (NEW.librarian_enabled, NEW.librarian_runner_id))
  EXECUTE FUNCTION notify_librarian_global_wake('settings');
--> statement-breakpoint
CREATE TRIGGER librarian_platform_acp_runners_lifecycle_wake
  AFTER INSERT OR DELETE ON platform_acp_runners FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_global_wake('runner', 'runnerId');
--> statement-breakpoint
CREATE TRIGGER librarian_platform_acp_runners_update_wake
  AFTER UPDATE OF adapter, capability_agent, model, provider, env, permission_policy, enabled, readiness_status ON platform_acp_runners FOR EACH ROW
  WHEN ((OLD.adapter, OLD.capability_agent, OLD.model, OLD.provider, OLD.env, OLD.permission_policy, OLD.enabled, OLD.readiness_status) IS DISTINCT FROM
        (NEW.adapter, NEW.capability_agent, NEW.model, NEW.provider, NEW.env, NEW.permission_policy, NEW.enabled, NEW.readiness_status))
  EXECUTE FUNCTION notify_librarian_global_wake('runner', 'runnerId');
--> statement-breakpoint
CREATE TRIGGER librarian_oidc_logout_wake
  AFTER INSERT OR UPDATE ON oidc_logout_revocations FOR EACH ROW
  EXECUTE FUNCTION notify_librarian_global_wake('reauth');
