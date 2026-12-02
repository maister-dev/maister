CREATE OR REPLACE FUNCTION public.register_run_media_question()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (NEW.schema->'structuredAsk'->'version'='2'::jsonb OR
      (NEW.schema->>'kind'='structured_ask' AND NEW.schema->'version'='2'::jsonb)) THEN
    INSERT INTO media_question_subjects(id,run_id,hitl_request_id)
    VALUES (NEW.id,NEW.run_id,NEW.id) ON CONFLICT (id) DO NOTHING;
  END IF;
  RETURN NEW;
END $function$;
