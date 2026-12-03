CREATE TABLE "workspace_input_publication_leases" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"token" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspace_input_publication_leases" ADD CONSTRAINT "workspace_input_publication_leases_workspace_id_workspace_input_captures_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace_input_captures"("workspace_id") ON DELETE cascade ON UPDATE no action;