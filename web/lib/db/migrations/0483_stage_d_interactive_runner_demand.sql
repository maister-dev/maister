CREATE TABLE "execution_host_interactive_runner_demand" (
	"project_id" text NOT NULL,
	"runner_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "execution_host_interactive_runner_demand_project_id_runner_id_pk" PRIMARY KEY("project_id","runner_id")
);
--> statement-breakpoint
ALTER TABLE "execution_host_interactive_runner_demand" ADD CONSTRAINT "execution_host_interactive_runner_demand_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_interactive_runner_demand" ADD CONSTRAINT "execution_host_interactive_runner_demand_runner_id_platform_acp_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."platform_acp_runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "execution_host_interactive_runner_demand_runner_idx" ON "execution_host_interactive_runner_demand" USING btree ("runner_id");