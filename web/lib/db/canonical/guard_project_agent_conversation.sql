CREATE OR REPLACE FUNCTION public.guard_project_agent_conversation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM public.assert_project_agent_conversation_writer();
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_OP='INSERT' THEN
    PERFORM 1 FROM agent_project_links WHERE id=NEW.agent_link_id AND project_id=NEW.project_id
      AND agent_id=NEW.source_agent_id AND enabled FOR SHARE;
    IF NOT FOUND OR NEW.version<>1 OR NEW.archived_at IS NOT NULL THEN
      RAISE check_violation USING MESSAGE='A conversation needs its current attachment',
        CONSTRAINT='agent_conversation_attachment';
    END IF;
  ELSIF ROW(NEW.id,NEW.project_id,NEW.owner_user_id,NEW.source_agent_id,NEW.agent_link_id,
            NEW.creation_key,NEW.creation_digest,NEW.created_at)
        IS DISTINCT FROM
        ROW(OLD.id,OLD.project_id,OLD.owner_user_id,OLD.source_agent_id,OLD.agent_link_id,
            OLD.creation_key,OLD.creation_digest,OLD.created_at)
     OR NEW.version<OLD.version OR (NEW.archived_at IS DISTINCT FROM OLD.archived_at AND
        (NEW.version<>OLD.version+1 OR EXISTS (SELECT 1 FROM project_agent_conversation_turns
          WHERE conversation_id=OLD.id AND released_at IS NULL))) THEN
    RAISE check_violation USING MESSAGE='Conversation identity is immutable or a turn remains active',
      CONSTRAINT='agent_conversation_immutable';
  END IF;
  RETURN NEW;
END $function$;
