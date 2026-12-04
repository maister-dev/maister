CREATE TABLE "product_gallery_feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"target_run_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"source_publication_id" text,
	"source_run_id" text NOT NULL,
	"message_id" text NOT NULL,
	"image_anchor" jsonb NOT NULL,
	"request_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_gallery_feedback_shape_check" CHECK ("product_gallery_feedback"."request_digest" ~ '^[a-f0-9]{64}$'
      and ("product_gallery_feedback"."image_anchor"->>'kind' = 'image') is true
      and ("product_gallery_feedback"."source_publication_id" is null or ("product_gallery_feedback"."image_anchor"->>'attachmentId' = "product_gallery_feedback"."source_publication_id") is true))
);
--> statement-breakpoint
ALTER TABLE "review_comments" DROP CONSTRAINT "review_comments_anchor_root_check";--> statement-breakpoint
ALTER TABLE "review_comments" ADD COLUMN "image_publication_id" text;--> statement-breakpoint
ALTER TABLE "review_comments" ADD COLUMN "image_anchor" jsonb;--> statement-breakpoint
ALTER TABLE "review_comments" ADD COLUMN "image_intent" text;--> statement-breakpoint
ALTER TABLE "review_comments" ADD COLUMN "image_request_digest" text;--> statement-breakpoint
ALTER TABLE "product_gallery_feedback" ADD CONSTRAINT "product_gallery_feedback_target_run_id_runs_id_fk" FOREIGN KEY ("target_run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_gallery_feedback" ADD CONSTRAINT "product_gallery_feedback_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_gallery_feedback" ADD CONSTRAINT "product_gallery_feedback_source_publication_id_media_publications_id_fk" FOREIGN KEY ("source_publication_id") REFERENCES "public"."media_publications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_gallery_feedback" ADD CONSTRAINT "product_gallery_feedback_message_id_run_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."run_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "product_gallery_feedback_message_uq" ON "product_gallery_feedback" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "product_gallery_feedback_publication_idx" ON "product_gallery_feedback" USING btree ("source_publication_id");--> statement-breakpoint
ALTER TABLE "review_comments" ADD CONSTRAINT "review_comments_media_publication_fk" FOREIGN KEY ("run_id","image_publication_id") REFERENCES "public"."media_publications"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "review_comments_image_intent_uq" ON "review_comments" USING btree ("run_id","author_user_id","image_intent") WHERE "review_comments"."image_intent" is not null;--> statement-breakpoint
ALTER TABLE "review_comments" ADD CONSTRAINT "review_comments_anchor_root_check" CHECK (("review_comments"."parent_id" is null and "review_comments"."file_path" is not null and "review_comments"."side" is not null and "review_comments"."line" is not null and "review_comments"."line_content" is not null
            and "review_comments"."image_publication_id" is null and "review_comments"."image_anchor" is null and "review_comments"."image_intent" is null and "review_comments"."image_request_digest" is null)
          or ("review_comments"."parent_id" is null and "review_comments"."file_path" is null and "review_comments"."side" is null and "review_comments"."line" is null and "review_comments"."line_content" is null
            and "review_comments"."image_publication_id" is not null and "review_comments"."image_anchor" is not null and "review_comments"."image_intent" is not null and "review_comments"."image_request_digest" is not null
            and jsonb_typeof("review_comments"."image_anchor") = 'object' and ("review_comments"."image_anchor"->>'kind' = 'image') is true
            and ("review_comments"."image_anchor"->>'attachmentId' = "review_comments"."image_publication_id") is true and "review_comments"."image_request_digest" ~ '^[a-f0-9]{64}$')
          or ("review_comments"."parent_id" is not null and "review_comments"."file_path" is null and "review_comments"."side" is null and "review_comments"."line" is null and "review_comments"."line_content" is null
            and "review_comments"."image_publication_id" is null and "review_comments"."image_anchor" is null and "review_comments"."image_intent" is null and "review_comments"."image_request_digest" is null));
--> statement-breakpoint
UPDATE workspaces AS workspace
SET base_commit = scratch.base_commit
FROM scratch_runs AS scratch
WHERE workspace.run_id = scratch.run_id
  AND workspace.project_id = scratch.project_id
  AND workspace.ownership_kind = 'legacy_path'
  AND workspace.base_commit IS NULL
  AND scratch.base_commit ~ '^([a-f0-9]{40}|[a-f0-9]{64})$';
