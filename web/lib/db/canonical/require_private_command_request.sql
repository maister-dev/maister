CREATE OR REPLACE FUNCTION public.require_private_command_request()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.kind NOT IN ('session.steer','mcp.prepare','workspace.publication')
     OR NEW.payload->'privateRequestVersion' IS DISTINCT FROM '1'::jsonb
     OR NOT EXISTS (SELECT 1 FROM execution_command_requests WHERE command_id = NEW.id) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_request_required',
      MESSAGE = 'Private command issuance requires the original body in the same transaction';
  END IF;
  RETURN NULL;
END $function$;
