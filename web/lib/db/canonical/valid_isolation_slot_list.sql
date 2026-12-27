CREATE OR REPLACE FUNCTION public.valid_isolation_slot_list(items jsonb, witness boolean)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
AS $function$
BEGIN
  IF jsonb_typeof(items) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  RETURN jsonb_array_length(items) BETWEEN 1 AND 64
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(items) AS entry(item)
                    WHERE NOT public.valid_isolation_decision(item,witness))
    AND (SELECT count(DISTINCT item->>'slot') FROM jsonb_array_elements(items) AS entry(item)) = jsonb_array_length(items);
END $function$;
