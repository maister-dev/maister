-- ADR-255 (P5/DAR-06): allow 'automatic' direct task participation on project
-- agent attachments. Automatic launch additionally requires explicit project
-- opt-in (`projects.task_queue_settings.allowAgentAutoLaunch = true`), a
-- current accepted ready assessment, permitted launch_intent, and fresh arm.
ALTER TABLE "agent_project_links" DROP CONSTRAINT IF EXISTS "agent_project_links_task_participation_check";
--> statement-breakpoint
ALTER TABLE "agent_project_links" ADD CONSTRAINT "agent_project_links_task_participation_check" CHECK ("agent_project_links"."task_participation" IN ('off', 'manual', 'automatic'));
