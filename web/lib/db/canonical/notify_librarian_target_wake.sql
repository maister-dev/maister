CREATE OR REPLACE FUNCTION public.notify_librarian_target_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
$function$;
