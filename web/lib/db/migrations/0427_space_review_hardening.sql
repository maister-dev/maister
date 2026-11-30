ALTER TABLE "space_discussion_turn_sources" ADD COLUMN "knowledge_restrictions" jsonb;
--> statement-breakpoint
-- Pre-capture replies have no complete witness for the tool reads they consumed.
UPDATE space_discussion_messages
SET visibility_refs = coalesce(visibility_refs, '[]'::jsonb) ||
  jsonb_build_array(jsonb_build_object(
    'sourceKind', 'discussion',
    'projectId', NULL,
    'sourceId', id,
    'sourceRevision', seq::text,
    'restrictionClass', 'discussion_member'
  ))
WHERE role = 'assistant' AND turn_id IS NOT NULL
  AND NOT (visibility_refs @> '[{"restrictionClass":"discussion_member"}]'::jsonb);
--> statement-breakpoint
ALTER TABLE "space_release_claims" ADD COLUMN "last_recovery_attempt_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "space_agreement_revisions" DROP CONSTRAINT "space_agreement_revisions_proposal_id_space_proposals_id_fk";
--> statement-breakpoint
ALTER TABLE "space_proposal_revisions" DROP CONSTRAINT "space_proposal_revisions_source_message_id_space_discussion_messages_id_fk";
--> statement-breakpoint
ALTER TABLE "space_release_observations" DROP CONSTRAINT "space_release_observations_observed_package_install_id_package_installs_id_fk";
--> statement-breakpoint
ALTER TABLE "space_release_observations" DROP CONSTRAINT "space_release_observations_target_id_space_release_targets_id_fk";
--> statement-breakpoint
ALTER TABLE "space_release_steps" DROP CONSTRAINT "space_release_steps_target_id_space_release_targets_id_fk";
--> statement-breakpoint
ALTER TABLE "space_agreement_revisions" ADD CONSTRAINT "space_agreement_revisions_proposal_id_space_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."space_proposals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_proposal_revisions" ADD CONSTRAINT "space_proposal_revisions_source_message_id_space_discussion_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."space_discussion_messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_observations" ADD CONSTRAINT "space_release_observations_target_id_space_release_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."space_release_targets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_steps" ADD CONSTRAINT "space_release_steps_target_id_space_release_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."space_release_targets"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_space_release_observations_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN
      IF NOT EXISTS (SELECT 1 FROM space_release_steps WHERE id = OLD.release_step_id)
        OR NOT EXISTS (SELECT 1 FROM space_release_sets WHERE id = OLD.release_set_id)
        OR NOT EXISTS (SELECT 1 FROM spaces WHERE id = OLD.space_id) THEN
        RETURN OLD;
      END IF;
    ELSIF (to_jsonb(NEW) - 'observed_by_user_id' - 'token_id') =
          (to_jsonb(OLD) - 'observed_by_user_id' - 'token_id')
      AND (NEW.observed_by_user_id IS NOT DISTINCT FROM OLD.observed_by_user_id OR
        (NEW.observed_by_user_id IS NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = OLD.observed_by_user_id)))
      AND (NEW.token_id IS NOT DISTINCT FROM OLD.token_id OR
        (NEW.token_id IS NULL AND NOT EXISTS (SELECT 1 FROM project_tokens WHERE id = OLD.token_id))) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Space release observations are immutable' USING ERRCODE = '23514';
END;
$function$;
