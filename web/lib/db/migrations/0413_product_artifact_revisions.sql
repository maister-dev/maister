CREATE TABLE "product_artifact_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"result_id" text NOT NULL,
	"revision" integer NOT NULL,
	"predecessor_id" text,
	"intent_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"content_digest" text NOT NULL,
	"assignment_id" text NOT NULL,
	"assignment_epoch" integer NOT NULL,
	"turn_id" text NOT NULL,
	"title" text NOT NULL,
	"object_id" text NOT NULL,
	"artifact_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_artifact_revisions_identity_check" CHECK ("product_artifact_revisions"."assignment_epoch" > 0 AND "product_artifact_revisions"."revision" > 0 AND
        (("product_artifact_revisions"."revision" = 1 AND "product_artifact_revisions"."predecessor_id" IS NULL) OR
         ("product_artifact_revisions"."revision" > 1 AND "product_artifact_revisions"."predecessor_id" IS NOT NULL)) AND
        "product_artifact_revisions"."request_digest" ~ '^[a-f0-9]{64}$' AND "product_artifact_revisions"."content_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "product_artifact_revisions" ADD CONSTRAINT "product_artifact_revisions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_artifact_revisions" ADD CONSTRAINT "product_artifact_revisions_artifact_id_artifact_instances_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifact_instances"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "product_artifact_revisions_intent_idx" ON "product_artifact_revisions" USING btree ("run_id","intent_key");--> statement-breakpoint
CREATE UNIQUE INDEX "product_artifact_revisions_series_idx" ON "product_artifact_revisions" USING btree ("run_id","result_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "product_artifact_revisions_artifact_idx" ON "product_artifact_revisions" USING btree ("artifact_id");