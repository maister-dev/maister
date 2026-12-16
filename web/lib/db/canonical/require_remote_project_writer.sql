CREATE OR REPLACE FUNCTION public.require_remote_project_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_ARGV[0]='source' THEN
    IF ((TG_OP <> 'INSERT' AND OLD.source_kind='remote') OR
        (TG_OP <> 'DELETE' AND NEW.source_kind='remote'))
        AND current_setting('maister.remote_project_source_writer',true) IS DISTINCT FROM 'v1' THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='remote_project_source_writer_required',
        MESSAGE='Remote project source writer v1 required';
    END IF;
  ELSIF current_setting('maister.remote_project_ops_writer',true) IS DISTINCT FROM 'v1' THEN
    IF TG_ARGV[0]='operation' OR
        (TG_OP <> 'INSERT' AND to_jsonb(OLD)->>'execution_host_id' IS NOT NULL) OR
        (TG_OP <> 'DELETE' AND to_jsonb(NEW)->>'execution_host_id' IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='remote_project_ops_writer_required',
        MESSAGE='Remote project operations writer v1 required';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $function$;
