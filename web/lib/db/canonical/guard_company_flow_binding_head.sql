CREATE OR REPLACE FUNCTION public.guard_company_flow_binding_head()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Retire company Flow bindings without deleting accepted history' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.revision<>1 OR NEW.detached_at IS NOT NULL THEN
      RAISE EXCEPTION 'Company Flow bindings begin at live configuration revision one' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id,NEW.company_id,NEW.created_by,NEW.creation_key,NEW.creation_digest,NEW.created_at)
    IS DISTINCT FROM (OLD.id,OLD.company_id,OLD.created_by,OLD.creation_key,OLD.creation_digest,OLD.created_at)
    OR NEW.revision<>OLD.revision+1 OR OLD.detached_at IS NOT NULL THEN
    RAISE EXCEPTION 'Company Flow identity is immutable and revisions advance once before retirement' USING ERRCODE='23514';
  END IF;
  -- Only the reviewed upgrade of the same package-local member may replace
  -- its old bare reference with the new revision's physical alias.
  IF NEW.flow_ref_id IS DISTINCT FROM OLD.flow_ref_id AND NOT EXISTS (
    SELECT 1 FROM company_flow_binding_revisions prior
    JOIN package_installs p ON p.id=NEW.package_install_id
    JOIN company_specialist_bindings b ON b.id=NEW.specialist_binding_id
      AND b.company_id=NEW.company_id AND b.package_install_id=p.id
    JOIN company_specialist_binding_revisions s ON s.binding_id=b.id AND s.revision=b.revision
    JOIN flow_revisions f ON f.id=NEW.flow_revision_id AND f.resolved_revision=p.resolved_revision
    WHERE prior.binding_id=OLD.id AND prior.revision=OLD.revision
      AND prior.snapshot->'specialist'->>'packageName'=p.name
      AND prior.snapshot->'manifest'->>'name'=OLD.flow_ref_id
      AND s.snapshot->>'packageName'=p.name AND s.snapshot->>'coordinatorFlowRevisionId'=f.id
      AND s.snapshot->'definition'->>'flow'=OLD.flow_ref_id
      AND f.flow_ref_id=NEW.flow_ref_id AND f.manifest->>'name'=OLD.flow_ref_id
      AND f.package_status='Installed' AND f.exec_trust='trusted'
  ) THEN
    RAISE EXCEPTION 'A company Flow alias change requires the same reviewed package member' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$function$;
