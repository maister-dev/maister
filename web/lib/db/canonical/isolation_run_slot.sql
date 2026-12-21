CREATE OR REPLACE FUNCTION public.isolation_run_slot(capture jsonb, slot_key text)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT item FROM jsonb_array_elements(capture->'slots') item
  WHERE item->>'slot'=slot_key
$function$;
