CREATE OR REPLACE FUNCTION public.maister_retain_private_scratch_lesson_generation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.visibility='private' AND NEW.personal_lesson_generation IS NULL
    AND OLD.dialog_status NOT IN ('Review','Done','Abandoned')
    AND NEW.dialog_status IN ('Review','Done','Abandoned') THEN
    SELECT c.personal_lesson_generation INTO NEW.personal_lesson_generation
    FROM public.librarian_conversations c
    WHERE c.user_id=NEW.created_by_user_id AND c.personal_lesson_enabled_at <= clock_timestamp()
    FOR SHARE;
  END IF;
  RETURN NEW;
END;
$function$;
