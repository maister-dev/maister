CREATE OR REPLACE FUNCTION public.notify_librarian_owner_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
$function$;
