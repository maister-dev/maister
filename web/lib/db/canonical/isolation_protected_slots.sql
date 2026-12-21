CREATE OR REPLACE FUNCTION public.isolation_protected_slots(capture jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(capture->'slots') item WHERE item->'required'='true'::jsonb)
$function$;
