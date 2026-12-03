CREATE TABLE "web_preview_bundles" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"author_id" text,
	"label" text NOT NULL,
	"intent_key" text NOT NULL,
	"profile" text NOT NULL,
	"entry_path" text NOT NULL,
	"manifest_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_preview_bundles_intent_uq" UNIQUE("run_id","intent_key"),
	CONSTRAINT "web_preview_bundles_run_id_uq" UNIQUE("run_id","id"),
	CONSTRAINT "web_preview_bundles_shape_check" CHECK ("web_preview_bundles"."profile" in ('static', 'interactive')
    and "web_preview_bundles"."manifest_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "web_preview_members" (
	"run_id" text NOT NULL,
	"bundle_id" text NOT NULL,
	"path" text NOT NULL,
	"publication_id" text NOT NULL,
	"generation" integer NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"media_type" text NOT NULL,
	CONSTRAINT "web_preview_members_bundle_id_path_pk" PRIMARY KEY("bundle_id","path"),
	CONSTRAINT "web_preview_members_shape_check" CHECK ("web_preview_members"."generation" > 0
    and "web_preview_members"."size_bytes" between 0 and 8388608 and "web_preview_members"."sha256" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "web_preview_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"bundle_id" text NOT NULL,
	"reviewer_id" text NOT NULL,
	"origin" text NOT NULL,
	"embedder_origin" text NOT NULL,
	"exchange_digest" text NOT NULL,
	"exchange_expires_at" timestamp with time zone NOT NULL,
	"access_digest" text,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "web_preview_sessions_secrets_check" CHECK ("web_preview_sessions"."exchange_digest" ~ '^[a-f0-9]{64}$'
    and ("web_preview_sessions"."access_digest" is null or "web_preview_sessions"."access_digest" ~ '^[a-f0-9]{64}$'))
);
--> statement-breakpoint
ALTER TABLE "web_preview_bundles" ADD CONSTRAINT "web_preview_bundles_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_preview_bundles" ADD CONSTRAINT "web_preview_bundles_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_preview_members" ADD CONSTRAINT "web_preview_members_bundle_fk" FOREIGN KEY ("run_id","bundle_id") REFERENCES "public"."web_preview_bundles"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_preview_members" ADD CONSTRAINT "web_preview_members_publication_fk" FOREIGN KEY ("run_id","publication_id") REFERENCES "public"."media_publications"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_preview_sessions" ADD CONSTRAINT "web_preview_sessions_bundle_id_web_preview_bundles_id_fk" FOREIGN KEY ("bundle_id") REFERENCES "public"."web_preview_bundles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_preview_sessions" ADD CONSTRAINT "web_preview_sessions_reviewer_id_users_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_preview_sessions_expiry_idx" ON "web_preview_sessions" USING btree ("expires_at");