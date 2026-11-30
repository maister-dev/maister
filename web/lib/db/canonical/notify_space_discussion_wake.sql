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
