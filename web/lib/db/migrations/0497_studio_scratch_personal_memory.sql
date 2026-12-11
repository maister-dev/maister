ALTER TABLE "project_tokens" DROP CONSTRAINT "project_tokens_origin_binding_check";--> statement-breakpoint
ALTER TABLE "project_tokens" ADD CONSTRAINT "project_tokens_origin_binding_check" CHECK ((("project_tokens"."origin_kind" IS NULL AND "project_tokens"."bound_run_id" IS NULL) OR (
        "project_tokens"."bound_run_id" IS NOT NULL AND length("project_tokens"."bound_run_id") > 0
        AND (("project_tokens"."project_id" IS NOT NULL AND (("project_tokens"."origin_kind" = 'orchestrator_run' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL)
          OR ("project_tokens"."origin_kind" = 'agent_run' AND "project_tokens"."token_kind" = 'agent' AND "project_tokens"."agent_id" IS NOT NULL)
          OR ("project_tokens"."origin_kind" = 'product_scratch' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL
            AND "project_tokens"."owner_user_id" IS NOT NULL AND "project_tokens"."expires_at" IS NOT NULL
            AND "project_tokens"."scopes" IN ('["product_artifact:publish"]'::jsonb, '["product_artifact:publish","run_attachment:publish"]'::jsonb))
          OR ("project_tokens"."origin_kind" = 'scratch_question' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL
            AND "project_tokens"."owner_user_id" IS NOT NULL AND "project_tokens"."expires_at" IS NOT NULL
            AND "project_tokens"."scopes" = '["hitl:scratch:request"]'::jsonb)
          OR ("project_tokens"."origin_kind" = 'scratch_knowledge' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL
            AND "project_tokens"."owner_user_id" IS NOT NULL AND "project_tokens"."expires_at" IS NOT NULL
            AND "project_tokens"."scopes" = '["scratch:knowledge:read"]'::jsonb)))
          OR ("project_tokens"."origin_kind" = 'scratch_personal_memory' AND "project_tokens"."project_id" IS NULL
            AND "project_tokens"."token_kind" = 'user' AND "project_tokens"."agent_id" IS NULL AND "project_tokens"."owner_user_id" IS NOT NULL
            AND "project_tokens"."expires_at" IS NOT NULL AND "project_tokens"."scopes" = '["scratch:personal-memory:read"]'::jsonb)))) IS TRUE);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_project_token_run_origin()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.origin_kind IS NOT NULL AND NOT EXISTS(
      SELECT 1 FROM runs owner WHERE owner.id=NEW.bound_run_id AND owner.project_id IS NOT DISTINCT FROM NEW.project_id
        AND ((NEW.origin_kind='orchestrator_run' AND owner.run_kind='flow')
          OR (NEW.origin_kind='agent_run' AND owner.run_kind='agent' AND owner.agent_id=NEW.agent_id)
          OR (NEW.origin_kind='product_scratch' AND owner.run_kind='scratch'
            AND owner.company_id IS NULL AND owner.local_package_id IS NULL
            AND owner.created_by_user_id=NEW.owner_user_id AND EXISTS (
              SELECT 1 FROM scratch_runs s WHERE s.run_id=owner.id AND s.launch_key IS NOT NULL
            ))
          OR (NEW.origin_kind IN ('scratch_question','scratch_knowledge') AND owner.run_kind='scratch'
            AND owner.company_id IS NULL AND owner.local_package_id IS NULL
            AND EXISTS (
              SELECT 1 FROM scratch_runs s WHERE s.run_id=owner.id
                AND s.project_id=NEW.project_id AND s.created_by_user_id=NEW.owner_user_id
            ))
          OR (NEW.origin_kind='scratch_personal_memory' AND owner.run_kind='scratch'
            AND owner.project_id IS NULL AND owner.company_id IS NULL AND owner.local_package_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM scratch_runs s WHERE s.run_id=owner.id AND s.project_id IS NULL
                AND s.local_package_id=owner.local_package_id AND s.visibility='private'
                AND s.created_by_user_id=NEW.owner_user_id
            )))
    ) THEN
      RAISE EXCEPTION 'Machine token origin must match its actual run'
        USING ERRCODE='23514',CONSTRAINT='project_tokens_run_origin_owner';
    END IF;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.origin_kind,NEW.bound_run_id) IS DISTINCT FROM ROW(OLD.origin_kind,OLD.bound_run_id)
      OR OLD.origin_kind IS NOT NULL AND ROW(NEW.project_id,NEW.token_kind,NEW.agent_id)
        IS DISTINCT FROM ROW(OLD.project_id,OLD.token_kind,OLD.agent_id)
      OR OLD.origin_kind IN ('product_scratch','scratch_question','scratch_knowledge','scratch_personal_memory')
        AND ROW(NEW.name,NEW.owner_user_id,NEW.expires_at,NEW.scopes,NEW.token_hash)
          IS DISTINCT FROM ROW(OLD.name,OLD.owner_user_id,OLD.expires_at,OLD.scopes,OLD.token_hash) THEN
      RAISE EXCEPTION 'Machine token origin is immutable'
        USING ERRCODE='23514',CONSTRAINT='project_tokens_run_origin_immutable';
    END IF;
    IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
      OR OLD.revocation_reason='revoked' AND NEW.revocation_reason IS DISTINCT FROM 'revoked'
      OR OLD.revocation_reason='rotation' AND NEW.revocation_reason IS NULL
      OR OLD.revoked_at IS NOT NULL AND OLD.revocation_reason IS NULL AND NEW.revocation_reason='rotation' THEN
      RAISE EXCEPTION 'Token revocation cannot be restored or reclassified as rotation'
        USING ERRCODE='23514',CONSTRAINT='project_tokens_revocation_monotonic';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
