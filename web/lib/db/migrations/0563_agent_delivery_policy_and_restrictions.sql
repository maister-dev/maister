-- ADR-255 (P7: DAD-07)
-- Separate mandatory project delivery restrictions from project defaults, and
-- add sparse per-attachment delivery policy override on agent_project_links.

ALTER TABLE "projects"
  ADD COLUMN IF NOT EXISTS "delivery_policy_restrictions" jsonb;
--> statement-breakpoint
ALTER TABLE "projects"
  DROP CONSTRAINT IF EXISTS "projects_delivery_policy_restrictions_check",
  ADD CONSTRAINT "projects_delivery_policy_restrictions_check"
    CHECK ("delivery_policy_restrictions" IS NULL OR jsonb_typeof("delivery_policy_restrictions") = 'object');
--> statement-breakpoint
ALTER TABLE "agent_project_links"
  ADD COLUMN IF NOT EXISTS "delivery_policy_override" jsonb;
--> statement-breakpoint
ALTER TABLE "agent_project_links"
  DROP CONSTRAINT IF EXISTS "agent_project_links_delivery_policy_override_check",
  ADD CONSTRAINT "agent_project_links_delivery_policy_override_check"
    CHECK ("delivery_policy_override" IS NULL OR jsonb_typeof("delivery_policy_override") = 'object');
