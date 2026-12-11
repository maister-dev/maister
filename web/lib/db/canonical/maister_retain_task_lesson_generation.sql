CREATE OR REPLACE FUNCTION public.maister_retain_task_lesson_generation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  generation text;
BEGIN
  IF NEW.kind NOT IN ('run.done','run.failed','run.crashed','run.abandoned')
      OR NEW.run_id IS NULL OR NEW.project_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Finishers may already hold the Run row. Read the committed project
  -- setting without taking a project lock, and keep the generation fence
  -- for the consumer to recheck before accepting the event.
  SELECT p.lesson_suggestion_generation INTO generation
  FROM public.projects p
  WHERE p.id = NEW.project_id AND p.archived_at IS NULL AND p.brain_enabled
    AND p.lesson_suggestion_enabled_at <= NEW.occurred_at;

  IF generation IS NULL THEN
    RETURN NEW;
  END IF;

  UPDATE public.runs r
  SET lesson_suggestion_generation = generation
  WHERE r.id = NEW.run_id AND r.project_id = NEW.project_id
    AND r.task_id IS NOT NULL AND r.run_kind <> 'scratch'
    AND r.lesson_suggestion_generation IS NULL
    AND NOT EXISTS (
      SELECT FROM public.domain_events e WHERE e.run_id=NEW.run_id
        AND e.kind IN ('run.done','run.failed','run.crashed','run.abandoned')
    );

  RETURN NEW;
END;
$function$;
