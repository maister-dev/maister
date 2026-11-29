CREATE TABLE "product_run_archives" (
	"user_id" text NOT NULL,
	"run_id" text NOT NULL,
	"archived_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_run_archives_user_id_run_id_pk" PRIMARY KEY("user_id","run_id")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "workspace_mode" text DEFAULT 'engineering' NOT NULL;--> statement-breakpoint
ALTER TABLE "product_run_archives" ADD CONSTRAINT "product_run_archives_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_run_archives" ADD CONSTRAINT "product_run_archives_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_run_archives_run_idx" ON "product_run_archives" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "product_run_archives_user_order_idx" ON "product_run_archives" USING btree ("user_id","archived_at" DESC NULLS LAST,"run_id" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_workspace_mode_check" CHECK ("users"."workspace_mode" IN ('engineering', 'product'));