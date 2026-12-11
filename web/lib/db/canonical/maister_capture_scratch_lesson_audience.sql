CREATE OR REPLACE FUNCTION public.maister_capture_scratch_lesson_audience()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  source_visibility text;
  identity text;
  text_body text;
  kind text;
BEGIN
  IF TG_TABLE_NAME = 'run_messages' THEN
    IF NEW.role NOT IN ('user','assistant') THEN RETURN NEW; END IF;
    kind := 'message';
    identity := NEW.id;
    text_body := NEW.content;
  ELSE
    IF NEW.validity <> 'valid' THEN RETURN NEW; END IF;
    kind := 'result';
    identity := NEW.revision::text;
    text_body := NEW.value::text;
  END IF;

  SELECT s.visibility INTO source_visibility FROM public.scratch_runs s
  WHERE s.run_id=NEW.run_id FOR SHARE;
  IF source_visibility IS NULL OR text_body IS NULL THEN RETURN NEW; END IF;

  INSERT INTO public.scratch_lesson_source_audiences(run_id,source_kind,source_id,digest,visibility)
  VALUES (NEW.run_id,kind,identity,encode(sha256(convert_to(text_body,'UTF8')),'hex'),source_visibility)
  ON CONFLICT (run_id,source_kind,source_id) DO UPDATE SET digest=excluded.digest
  WHERE scratch_lesson_source_audiences.visibility=excluded.visibility;
  RETURN NEW;
END;
$function$;
