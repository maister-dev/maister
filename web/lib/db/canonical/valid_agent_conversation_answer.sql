CREATE OR REPLACE FUNCTION public.valid_agent_conversation_answer(answer jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE STRICT
AS $function$
DECLARE
  keys text[] := ARRAY['version','facts','rationale','interpretations','missingEvidence','suggestions','generalAdvice','clarification'];
  section text;
  item jsonb;
  entries int := 0;
BEGIN
  IF NOT public.isolation_object(answer,keys,keys) OR answer->'version'<>'1'::jsonb
     OR octet_length(answer::text)>16384 THEN RETURN false; END IF;
  FOREACH section IN ARRAY ARRAY['generalAdvice','clarification'] LOOP
    IF answer->section <> 'null'::jsonb THEN
      IF jsonb_typeof(answer->section)<>'string' OR length(answer->>section)>2000 OR answer->>section !~ '[^[:space:]]'
        THEN RETURN false; END IF;
      entries:=entries+1;
    END IF;
  END LOOP;
  FOREACH section IN ARRAY ARRAY['facts','rationale','interpretations','suggestions','missingEvidence'] LOOP
    IF jsonb_typeof(answer->section)<>'array' THEN RETURN false; END IF;
    IF jsonb_array_length(answer->section)>24 THEN RETURN false; END IF;
    FOR item IN SELECT value FROM jsonb_array_elements(answer->section) LOOP
      IF section='missingEvidence' THEN
        IF jsonb_typeof(item)<>'string' OR length(item#>>'{}') NOT BETWEEN 1 AND 512 THEN RETURN false; END IF;
      ELSE
        IF NOT public.isolation_object(item,ARRAY['text','citations'],ARRAY['text','citations'])
           OR jsonb_typeof(item->'text')<>'string' OR item->>'text' !~ '[^[:space:]]' OR length(item->>'text')>2000
           OR jsonb_typeof(item->'citations')<>'array' THEN RETURN false; END IF;
        IF jsonb_array_length(item->'citations') NOT BETWEEN 1 AND 24 THEN RETURN false; END IF;
      END IF;
      entries:=entries+1;
    END LOOP;
  END LOOP;
  RETURN entries>0;
END $function$;
