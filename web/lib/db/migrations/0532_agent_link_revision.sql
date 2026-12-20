SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "agent_project_links" ADD COLUMN "link_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_project_links" ADD CONSTRAINT "agent_project_links_revision_check" CHECK ("agent_project_links"."link_revision" >= 1) NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_project_links" VALIDATE CONSTRAINT "agent_project_links_revision_check";
