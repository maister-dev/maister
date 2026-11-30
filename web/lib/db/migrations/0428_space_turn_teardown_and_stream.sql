ALTER TABLE "space_discussion_turns" ADD COLUMN "stop_outcome_json" jsonb;--> statement-breakpoint
ALTER TABLE "space_discussion_turns" ADD CONSTRAINT "space_discussion_turns_stop_outcome_check" CHECK (("space_discussion_turns"."stop_outcome_json" IS NULL OR ("space_discussion_turns"."status" = 'running' AND jsonb_typeof("space_discussion_turns"."stop_outcome_json") = 'object' AND "space_discussion_turns"."stop_outcome_json"->>'status' IN ('failed','cancelled','timed_out','stale_scope') AND jsonb_typeof("space_discussion_turns"."stop_outcome_json"->'errorCode') = 'string' AND jsonb_typeof("space_discussion_turns"."stop_outcome_json"->'errorReason') = 'string')) IS TRUE);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.notify_space_discussion_wake()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE
  row_value jsonb;
  hint jsonb;
BEGIN
  row_value := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;

  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME IN ('space_members', 'project_members') THEN
    IF (row_value->>'role', row_value->>'user_id', row_value->>'space_id', row_value->>'project_id')
      IS NOT DISTINCT FROM (to_jsonb(OLD)->>'role', to_jsonb(OLD)->>'user_id', to_jsonb(OLD)->>'space_id', to_jsonb(OLD)->>'project_id') THEN
      RETURN NULL;
    END IF;
    IF (row_value->>'user_id', row_value->>'space_id', row_value->>'project_id')
      IS DISTINCT FROM (to_jsonb(OLD)->>'user_id', to_jsonb(OLD)->>'space_id', to_jsonb(OLD)->>'project_id') THEN
      IF TG_TABLE_NAME = 'space_members' THEN
        hint := jsonb_build_object('kind', 'space_grant', 'spaceId', to_jsonb(OLD)->>'space_id', 'userId', to_jsonb(OLD)->>'user_id');
      ELSE
        hint := jsonb_build_object('kind', 'project_grant', 'projectId', to_jsonb(OLD)->>'project_id', 'userId', to_jsonb(OLD)->>'user_id');
      END IF;
      PERFORM pg_notify('maister_space_discussion_wake', hint::text);
    END IF;
  END IF;

  CASE TG_TABLE_NAME
    WHEN 'space_discussion_events' THEN
      hint := jsonb_build_object('kind', 'discussion', 'discussionId', row_value->>'discussion_id');
    WHEN 'space_discussions' THEN
      hint := jsonb_build_object('kind', 'discussion', 'discussionId', row_value->>'id');
    WHEN 'space_members' THEN
      hint := jsonb_build_object('kind', 'space_grant', 'spaceId', row_value->>'space_id', 'userId', row_value->>'user_id');
    WHEN 'project_members' THEN
      hint := jsonb_build_object('kind', 'project_grant', 'projectId', row_value->>'project_id', 'userId', row_value->>'user_id');
    WHEN 'projects' THEN
      hint := jsonb_build_object('kind', 'project_grant', 'projectId', row_value->>'id', 'userId', NULL);
    WHEN 'users' THEN
      hint := jsonb_build_object('kind', 'viewer', 'userId', row_value->>'id');
  END CASE;

  PERFORM pg_notify('maister_space_discussion_wake', hint::text);
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE TRIGGER space_discussion_events_wake
AFTER INSERT ON public.space_discussion_events
FOR EACH ROW EXECUTE FUNCTION public.notify_space_discussion_wake();
--> statement-breakpoint
CREATE TRIGGER space_discussions_wake
AFTER UPDATE OF scope_generation, context_epoch, status ON public.space_discussions
FOR EACH ROW
WHEN (OLD.scope_generation IS DISTINCT FROM NEW.scope_generation
   OR OLD.context_epoch IS DISTINCT FROM NEW.context_epoch
   OR OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.notify_space_discussion_wake();
--> statement-breakpoint
CREATE TRIGGER space_members_discussion_wake
AFTER INSERT OR UPDATE OR DELETE ON public.space_members
FOR EACH ROW EXECUTE FUNCTION public.notify_space_discussion_wake();
--> statement-breakpoint
CREATE TRIGGER project_members_discussion_wake
AFTER INSERT OR UPDATE OR DELETE ON public.project_members
FOR EACH ROW EXECUTE FUNCTION public.notify_space_discussion_wake();
--> statement-breakpoint
CREATE TRIGGER projects_discussion_wake
AFTER UPDATE OF archived_at, brain_enabled ON public.projects
FOR EACH ROW
WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at
   OR OLD.brain_enabled IS DISTINCT FROM NEW.brain_enabled)
EXECUTE FUNCTION public.notify_space_discussion_wake();
--> statement-breakpoint
CREATE TRIGGER users_discussion_wake
AFTER UPDATE OF role, account_status, must_change_password ON public.users
FOR EACH ROW
WHEN (OLD.role IS DISTINCT FROM NEW.role
   OR OLD.account_status IS DISTINCT FROM NEW.account_status
   OR OLD.must_change_password IS DISTINCT FROM NEW.must_change_password)
EXECUTE FUNCTION public.notify_space_discussion_wake();
--> statement-breakpoint
CREATE TRIGGER space_discussions_delete_wake
AFTER DELETE ON public.space_discussions
FOR EACH ROW EXECUTE FUNCTION public.notify_space_discussion_wake();
