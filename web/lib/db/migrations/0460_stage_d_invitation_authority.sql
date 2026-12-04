CREATE TABLE "execution_host_instances" (
	"id" text PRIMARY KEY DEFAULT 'singleton' NOT NULL,
	"instance_id" text NOT NULL,
	"origin" text NOT NULL,
	CONSTRAINT "execution_host_instances_instance_id_unique" UNIQUE("instance_id"),
	CONSTRAINT "execution_host_instances_singleton_ck" CHECK ("execution_host_instances"."id" = 'singleton')
);
--> statement-breakpoint
ALTER TABLE "execution_host_invitations" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_host_invitations" ADD CONSTRAINT "execution_host_invitations_revision_ck" CHECK ("execution_host_invitations"."revision" > 0);