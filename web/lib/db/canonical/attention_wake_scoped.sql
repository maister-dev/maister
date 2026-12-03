CREATE OR REPLACE FUNCTION public.attention_wake_scoped(kind text, scope_key text, previous_id text, current_id text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF previous_id IS NOT NULL AND previous_id IS DISTINCT FROM current_id THEN
    PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', kind, scope_key, previous_id)::text);
  END IF;
  IF current_id IS NOT NULL THEN
    PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', kind, scope_key, current_id)::text);
  END IF;
END;
$function$;
