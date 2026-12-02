CREATE TABLE "hitl_media_drafts" (
	"request_id" text NOT NULL,
	"field_id" text NOT NULL,
	"responder_id" text NOT NULL,
	"upload_id" text,
	"version" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "hitl_media_drafts_owner_pk" PRIMARY KEY("request_id","field_id","responder_id"),
	CONSTRAINT "hitl_media_drafts_version_check" CHECK ("hitl_media_drafts"."version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "hitl_media_uploads" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"request_id" text NOT NULL,
	"field_id" text NOT NULL,
	"responder_id" text NOT NULL,
	"publication_id" text NOT NULL,
	"intent_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"state" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "hitl_media_uploads_intent_uq" UNIQUE("request_id","field_id","responder_id","intent_key"),
	CONSTRAINT "hitl_media_uploads_draft_owner_uq" UNIQUE("request_id","field_id","responder_id","id"),
	CONSTRAINT "hitl_media_uploads_shape_check" CHECK ("hitl_media_uploads"."size_bytes" BETWEEN 0 AND 8388608 AND "hitl_media_uploads"."sha256" ~ '^[0-9a-f]{64}$' AND
        "hitl_media_uploads"."request_digest" ~ '^[0-9a-f]{64}$' AND
        "hitl_media_uploads"."state" IN ('reserved','uploading','sealed','claimed','released','superseded','expired'))
);
--> statement-breakpoint
CREATE TABLE "hitl_media_uses" (
	"request_id" text NOT NULL,
	"field_id" text NOT NULL,
	"role" text NOT NULL,
	"ordinal" integer NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"publication_id" text,
	"product_revision_id" text,
	CONSTRAINT "hitl_media_uses_position_pk" PRIMARY KEY("request_id","field_id","role","ordinal"),
	CONSTRAINT "hitl_media_uses_source_check" CHECK ("hitl_media_uses"."ordinal" >= 0 AND "hitl_media_uses"."role" IN ('author','answer')
        AND (("hitl_media_uses"."source_kind" = 'publication' AND "hitl_media_uses"."product_revision_id" IS NULL
          AND ("hitl_media_uses"."publication_id" IS NULL OR "hitl_media_uses"."publication_id" = "hitl_media_uses"."source_id"))
        OR ("hitl_media_uses"."source_kind" = 'product_revision' AND "hitl_media_uses"."role" = 'author' AND "hitl_media_uses"."publication_id" IS NULL
          AND ("hitl_media_uses"."product_revision_id" IS NULL OR "hitl_media_uses"."product_revision_id" = "hitl_media_uses"."source_id"))))
);
--> statement-breakpoint
CREATE TABLE "media_publications" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"producer_scope" text NOT NULL,
	"intent_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_witness" jsonb NOT NULL,
	"reserved_object_id" text NOT NULL,
	"object_id" text,
	"generation" integer,
	"size_bytes" bigint,
	"sha256" text,
	"verified_media_type" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_publications_run_id_uq" UNIQUE("run_id","id"),
	CONSTRAINT "media_publications_reserved_object_uq" UNIQUE("reserved_object_id"),
	CONSTRAINT "media_publications_request_digest_check" CHECK ("media_publications"."request_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "media_publications_source_check" CHECK (jsonb_typeof("media_publications"."source_witness") = 'object' AND
        CASE "media_publications"."source_kind"
          WHEN 'named_output' THEN "media_publications"."source_witness" ?| array['attemptId', 'turnId']
          WHEN 'workspace_capture' THEN "media_publications"."source_witness" ?& array['workspaceId', 'workspaceGeneration', 'witness', 'path', 'side']
          WHEN 'responder_upload' THEN "media_publications"."source_witness" ?& array['requestId', 'fieldId', 'responderId']
          ELSE false
        END),
	CONSTRAINT "media_publications_seal_check" CHECK (("media_publications"."state" = 'pending' AND "media_publications"."object_id" IS NULL AND "media_publications"."generation" IS NULL
          AND "media_publications"."size_bytes" IS NULL AND "media_publications"."sha256" IS NULL AND "media_publications"."verified_media_type" IS NULL)
        OR ("media_publications"."state" = 'available' AND "media_publications"."object_id" IS NOT NULL AND "media_publications"."object_id" = "media_publications"."reserved_object_id"
          AND "media_publications"."generation" IS NOT NULL AND "media_publications"."generation" >= 1
          AND "media_publications"."size_bytes" IS NOT NULL AND "media_publications"."size_bytes" >= 0
          AND "media_publications"."sha256" IS NOT NULL AND "media_publications"."sha256" ~ '^[0-9a-f]{64}$'
          AND "media_publications"."verified_media_type" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "execution_runtime_objects" ADD CONSTRAINT "execution_runtime_objects_run_generation_uq" UNIQUE("run_id","id","generation");--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_requests_run_id_uq" UNIQUE("run_id","id");--> statement-breakpoint
ALTER TABLE "hitl_media_drafts" ADD CONSTRAINT "hitl_media_drafts_request_id_hitl_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."hitl_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_drafts" ADD CONSTRAINT "hitl_media_drafts_responder_id_users_id_fk" FOREIGN KEY ("responder_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_drafts" ADD CONSTRAINT "hitl_media_drafts_upload_fk" FOREIGN KEY ("request_id","field_id","responder_id","upload_id") REFERENCES "public"."hitl_media_uploads"("request_id","field_id","responder_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_uploads" ADD CONSTRAINT "hitl_media_uploads_responder_id_users_id_fk" FOREIGN KEY ("responder_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_uploads" ADD CONSTRAINT "hitl_media_uploads_request_fk" FOREIGN KEY ("run_id","request_id") REFERENCES "public"."hitl_requests"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_uploads" ADD CONSTRAINT "hitl_media_uploads_publication_fk" FOREIGN KEY ("run_id","publication_id") REFERENCES "public"."media_publications"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_uses" ADD CONSTRAINT "hitl_media_uses_request_id_hitl_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."hitl_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_uses" ADD CONSTRAINT "hitl_media_uses_publication_id_media_publications_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."media_publications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_uses" ADD CONSTRAINT "hitl_media_uses_product_revision_id_product_artifact_revisions_id_fk" FOREIGN KEY ("product_revision_id") REFERENCES "public"."product_artifact_revisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_publications" ADD CONSTRAINT "media_publications_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_publications" ADD CONSTRAINT "media_publications_object_generation_fk" FOREIGN KEY ("run_id","object_id","generation") REFERENCES "public"."execution_runtime_objects"("run_id","id","generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hitl_media_uploads_publication_idx" ON "hitl_media_uploads" USING btree ("publication_id");--> statement-breakpoint
CREATE INDEX "hitl_media_uploads_deadline_idx" ON "hitl_media_uploads" USING btree ("expires_at","id") WHERE "hitl_media_uploads"."state" IN ('reserved','uploading','sealed');--> statement-breakpoint
CREATE UNIQUE INDEX "hitl_media_uploads_claimed_uq" ON "hitl_media_uploads" USING btree ("request_id","field_id") WHERE "hitl_media_uploads"."state" = 'claimed';--> statement-breakpoint
CREATE INDEX "hitl_media_uses_publication_idx" ON "hitl_media_uses" USING btree ("publication_id");--> statement-breakpoint
CREATE INDEX "hitl_media_uses_revision_idx" ON "hitl_media_uses" USING btree ("product_revision_id");--> statement-breakpoint
CREATE UNIQUE INDEX "media_publications_producer_intent_uq" ON "media_publications" USING btree ("run_id","producer_scope","intent_key");
