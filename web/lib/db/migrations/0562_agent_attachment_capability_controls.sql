-- ADR-255 (P6: DAD-03, DAD-04, DAD-06, EDGE-DAD-01)
-- Sparse capability-control columns on agent_project_links preserving v1
-- snapshots, declared defaults, existing pins, and older host payloads.

ALTER TABLE "agent_project_links"
  ADD COLUMN IF NOT EXISTS "selected_skill_pins" jsonb,
  ADD COLUMN IF NOT EXISTS "tool_authority_override" jsonb,
  ADD COLUMN IF NOT EXISTS "native_subagent_policy" text NOT NULL DEFAULT 'inherited';
--> statement-breakpoint
ALTER TABLE "agent_project_links"
  DROP CONSTRAINT IF EXISTS "agent_project_links_selected_skill_pins_check",
  ADD CONSTRAINT "agent_project_links_selected_skill_pins_check"
    CHECK ("selected_skill_pins" IS NULL OR jsonb_typeof("selected_skill_pins") = 'array');
--> statement-breakpoint
ALTER TABLE "agent_project_links"
  DROP CONSTRAINT IF EXISTS "agent_project_links_tool_authority_check",
  ADD CONSTRAINT "agent_project_links_tool_authority_check"
    CHECK ("tool_authority_override" IS NULL OR jsonb_typeof("tool_authority_override") = 'object');
--> statement-breakpoint
ALTER TABLE "agent_project_links"
  DROP CONSTRAINT IF EXISTS "agent_project_links_native_subagent_policy_check",
  ADD CONSTRAINT "agent_project_links_native_subagent_policy_check"
    CHECK ("native_subagent_policy" IN ('inherited', 'allowed', 'forbidden'));
