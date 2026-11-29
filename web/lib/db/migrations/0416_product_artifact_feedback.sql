CREATE TABLE "product_artifact_feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"revision_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"message_id" text NOT NULL,
	"target_id" text NOT NULL,
	"target_label" text NOT NULL,
	"request_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_artifact_feedback_shape_check" CHECK ("product_artifact_feedback"."target_id" ~ '^[0-9]{1,3}$' AND length("product_artifact_feedback"."target_label") BETWEEN 1 AND 96 AND "product_artifact_feedback"."request_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "product_artifact_feedback" ADD CONSTRAINT "product_artifact_feedback_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_artifact_feedback" ADD CONSTRAINT "product_artifact_feedback_revision_id_product_artifact_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."product_artifact_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_artifact_feedback" ADD CONSTRAINT "product_artifact_feedback_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_artifact_feedback" ADD CONSTRAINT "product_artifact_feedback_message_id_run_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."run_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_artifact_feedback_revision_idx" ON "product_artifact_feedback" USING btree ("revision_id");--> statement-breakpoint
CREATE INDEX "product_artifact_feedback_actor_idx" ON "product_artifact_feedback" USING btree ("actor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_artifact_feedback_message_idx" ON "product_artifact_feedback" USING btree ("message_id");