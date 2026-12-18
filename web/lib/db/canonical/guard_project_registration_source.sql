CREATE OR REPLACE FUNCTION public.guard_project_registration_source()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NOT check_project_locator(NEW.locator,NEW.locator_digest) OR
      (TG_OP='UPDATE' AND (
        ROW(NEW.id,NEW.reserved_project_id,NEW.idempotency_key,NEW.actor_user_id,NEW.execution_host_id,
            NEW.expected_store_id,NEW.locator,NEW.locator_digest,NEW.canonical_digest,NEW.consent_required,
            NEW.consent_owner_user_id,NEW.created_at,NEW.expires_at)
        IS DISTINCT FROM
        ROW(OLD.id,OLD.reserved_project_id,OLD.idempotency_key,OLD.actor_user_id,OLD.execution_host_id,
            OLD.expected_store_id,OLD.locator,OLD.locator_digest,OLD.canonical_digest,OLD.consent_required,
            OLD.consent_owner_user_id,OLD.created_at,OLD.expires_at)
        OR NEW.preview_revision<OLD.preview_revision OR NEW.consent_epoch<OLD.consent_epoch
        OR ((NEW.consent_granted_at,NEW.consent_revoked_at) IS DISTINCT FROM (OLD.consent_granted_at,OLD.consent_revoked_at)
          AND NEW.consent_epoch<=OLD.consent_epoch)
        OR (OLD.state IN ('committed','expired','cancelled') AND
            (to_jsonb(OLD)-'manifest_snapshot'-'updated_at' IS DISTINCT FROM to_jsonb(NEW)-'manifest_snapshot'-'updated_at'
              OR (NEW.manifest_snapshot IS NOT NULL AND OLD.manifest_snapshot IS DISTINCT FROM NEW.manifest_snapshot))))) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='registration_source_immutable',
      MESSAGE='Registration requires an immutable reviewed source and monotone consent';
  END IF;
  IF NEW.state='committed' AND (TG_OP='INSERT' OR OLD.state<>'committed') AND
    (TG_OP='INSERT' OR OLD.state<>'reviewed' OR NEW.expires_at<=clock_timestamp() OR
      OLD.consent_epoch<>NEW.consent_epoch OR OLD.preview_revision<>NEW.preview_revision OR
      (OLD.observed_default_ref, OLD.observed_commit, OLD.manifest_state, OLD.manifest_digest)
        IS DISTINCT FROM (NEW.observed_default_ref, NEW.observed_commit, NEW.manifest_state, NEW.manifest_digest)
      OR NOT EXISTS (SELECT FROM projects p WHERE p.id=NEW.reserved_project_id AND p.source_kind='remote'
        AND p.source_locator_digest=NEW.locator_digest AND p.repo_url=NEW.locator FOR SHARE)) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='registration_preview_current',
      MESSAGE='Registration must commit its current reviewed preview';
  END IF;
  RETURN NEW;
END $function$;
