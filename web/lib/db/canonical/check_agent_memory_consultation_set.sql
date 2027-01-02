CREATE OR REPLACE FUNCTION public.check_agent_memory_consultation_set()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF EXISTS (SELECT 1 FROM runs WHERE id = NEW.run_id) AND NOT EXISTS (
    SELECT 1 FROM agent_memory_consultations first_item
    WHERE first_item.run_id = NEW.run_id AND first_item.operation_key = NEW.operation_key
      AND first_item.item_ordinal = 0 AND first_item.item_count = NEW.item_count
      AND first_item.receipt_id = NEW.receipt_id AND first_item.result_sha256 = NEW.result_sha256
      AND first_item.proof_sha256 = NEW.proof_sha256 AND first_item.operation_kind = NEW.operation_kind
      AND first_item.prompt_command_id = NEW.prompt_command_id
      AND (NEW.item_ordinal <> 0 OR NEW.item_count = (
        SELECT count(*) FROM agent_memory_consultations item
        WHERE item.run_id = NEW.run_id AND item.operation_key = NEW.operation_key
      ))
  ) THEN
    RAISE EXCEPTION 'Memory consultation requires one complete ordered result'
      USING ERRCODE='23514', CONSTRAINT='agent_memory_consultation_whole_set';
  END IF;
  RETURN NULL;
END
$function$;
