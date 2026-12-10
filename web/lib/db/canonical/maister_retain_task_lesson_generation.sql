CREATE OR REPLACE FUNCTION public.maister_retain_task_lesson_generation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.kind IN ('run.done','run.failed','run.crashed','run.abandoned')
      AND NEW.run_id IS NOT NULL AND NEW.project_id IS NOT NULL THEN
    UPDATE public.runs r
    SET lesson_suggestion_generation = (
      SELECT p.lesson_suggestion_generation
      FROM public.projects p
      WHERE p.id = NEW.project_id AND p.archived_at IS NULL AND p.brain_enabled
        AND p.lesson_suggestion_enabled_at <= NEW.occurred_at
      FOR SHARE
    )
    WHERE r.id = NEW.run_id AND r.project_id = NEW.project_id
      AND r.task_id IS NOT NULL AND r.run_kind <> 'scratch'
      AND r.lesson_suggestion_generation IS NULL
      AND NOT EXISTS (
        SELECT FROM public.domain_events e WHERE e.run_id=NEW.run_id
          AND e.kind IN ('run.done','run.failed','run.crashed','run.abandoned')
      );
  END IF;
  RETURN NEW;
END;
$function$;
