CREATE TABLE "space_discussion_bind_previews" (
	"id" text PRIMARY KEY NOT NULL,
	"discussion_id" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"old_scope_generation" integer NOT NULL,
	"target_scope_kind" text NOT NULL,
	"target_scope_id" text NOT NULL,
	"target_audience_generation" integer NOT NULL,
	"watermark_seq" bigint NOT NULL,
	"eligible_message_ids_digest" text NOT NULL,
	"token_digest" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_discussion_bind_previews_token_uq" UNIQUE("token_digest"),
	CONSTRAINT "space_discussion_bind_previews_shape_check" CHECK (("space_discussion_bind_previews"."old_scope_generation" >= 1 AND "space_discussion_bind_previews"."target_scope_kind" IN ('project','space') AND length(trim("space_discussion_bind_previews"."target_scope_id")) BETWEEN 1 AND 128 AND "space_discussion_bind_previews"."target_audience_generation" >= 1 AND "space_discussion_bind_previews"."watermark_seq" >= 0 AND "space_discussion_bind_previews"."eligible_message_ids_digest" ~ '^[a-f0-9]{64}$' AND "space_discussion_bind_previews"."token_digest" ~ '^[a-f0-9]{64}$') IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "space_discussion_bind_receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"discussion_id" text NOT NULL,
	"preview_id" text,
	"actor_user_id" text,
	"old_scope_kind" text NOT NULL,
	"old_scope_generation" integer NOT NULL,
	"new_scope_kind" text NOT NULL,
	"new_scope_id" text NOT NULL,
	"new_scope_generation" integer NOT NULL,
	"watermark_seq" bigint NOT NULL,
	"restricted_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_discussion_bind_receipts_disc_gen_uq" UNIQUE("discussion_id","new_scope_generation"),
	CONSTRAINT "space_discussion_bind_receipts_shape_check" CHECK (("space_discussion_bind_receipts"."old_scope_kind" = 'unbound' AND "space_discussion_bind_receipts"."old_scope_generation" >= 1 AND "space_discussion_bind_receipts"."new_scope_kind" IN ('project','space') AND length(trim("space_discussion_bind_receipts"."new_scope_id")) BETWEEN 1 AND 128 AND "space_discussion_bind_receipts"."new_scope_generation" > "space_discussion_bind_receipts"."old_scope_generation" AND "space_discussion_bind_receipts"."watermark_seq" >= 0 AND "space_discussion_bind_receipts"."restricted_count" >= 0) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "space_discussion_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"discussion_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"role" text NOT NULL,
	"author_user_id" text,
	"turn_id" text,
	"scope_generation" integer NOT NULL,
	"context_epoch" integer NOT NULL,
	"body" text NOT NULL,
	"visibility_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"restricted_on_bind" boolean DEFAULT false NOT NULL,
	"client_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_discussion_messages_disc_seq_uq" UNIQUE("discussion_id","seq"),
	CONSTRAINT "space_discussion_messages_disc_id_uq" UNIQUE("discussion_id","id"),
	CONSTRAINT "space_discussion_messages_role_check" CHECK ("space_discussion_messages"."role" IN ('user','assistant','system')),
	CONSTRAINT "space_discussion_messages_shape_check" CHECK (("space_discussion_messages"."seq" >= 1 AND "space_discussion_messages"."scope_generation" >= 1 AND "space_discussion_messages"."context_epoch" >= 1 AND length("space_discussion_messages"."body") BETWEEN 1 AND 60000 AND jsonb_typeof("space_discussion_messages"."visibility_refs") = 'array') IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "space_discussion_viewer_states" (
	"discussion_id" text NOT NULL,
	"user_id" text NOT NULL,
	"archived_at" timestamp with time zone,
	"read_through_seq" bigint DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_discussion_viewer_states_discussion_id_user_id_pk" PRIMARY KEY("discussion_id","user_id"),
	CONSTRAINT "space_discussion_viewer_states_shape_check" CHECK (("space_discussion_viewer_states"."read_through_seq" >= 0 AND "space_discussion_viewer_states"."revision" >= 1) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "space_discussions" (
	"id" text PRIMARY KEY NOT NULL,
	"scope_kind" text NOT NULL,
	"space_id" text,
	"project_id" text,
	"owner_user_id" text,
	"title" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"scope_generation" integer DEFAULT 1 NOT NULL,
	"context_epoch" integer DEFAULT 1 NOT NULL,
	"last_event_seq" bigint DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_discussions_scope_kind_check" CHECK ("space_discussions"."scope_kind" IN ('unbound','project','space')),
	CONSTRAINT "space_discussions_status_check" CHECK ("space_discussions"."status" IN ('open','closed')),
	CONSTRAINT "space_discussions_shape_check" CHECK ((length(trim("space_discussions"."title")) BETWEEN 1 AND 200 AND "space_discussions"."scope_generation" >= 1 AND "space_discussions"."context_epoch" >= 1 AND "space_discussions"."last_event_seq" >= 0 AND "space_discussions"."revision" >= 1 AND (("space_discussions"."scope_kind" = 'unbound' AND "space_discussions"."owner_user_id" IS NOT NULL AND "space_discussions"."space_id" IS NULL AND "space_discussions"."project_id" IS NULL) OR ("space_discussions"."scope_kind" = 'project' AND "space_discussions"."project_id" IS NOT NULL AND "space_discussions"."space_id" IS NULL) OR ("space_discussions"."scope_kind" = 'space' AND "space_discussions"."space_id" IS NOT NULL AND "space_discussions"."project_id" IS NULL))) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "space_discussion_bind_previews" ADD CONSTRAINT "space_discussion_bind_previews_discussion_id_space_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."space_discussions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussion_bind_previews" ADD CONSTRAINT "space_discussion_bind_previews_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussion_bind_receipts" ADD CONSTRAINT "space_discussion_bind_receipts_discussion_id_space_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."space_discussions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussion_bind_receipts" ADD CONSTRAINT "space_discussion_bind_receipts_preview_id_space_discussion_bind_previews_id_fk" FOREIGN KEY ("preview_id") REFERENCES "public"."space_discussion_bind_previews"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussion_bind_receipts" ADD CONSTRAINT "space_discussion_bind_receipts_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD CONSTRAINT "space_discussion_messages_discussion_id_space_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."space_discussions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD CONSTRAINT "space_discussion_messages_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussion_viewer_states" ADD CONSTRAINT "space_discussion_viewer_states_discussion_id_space_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."space_discussions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussion_viewer_states" ADD CONSTRAINT "space_discussion_viewer_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussions" ADD CONSTRAINT "space_discussions_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussions" ADD CONSTRAINT "space_discussions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussions" ADD CONSTRAINT "space_discussions_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_discussions" ADD CONSTRAINT "space_discussions_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_discussion_bind_previews_disc_idx" ON "space_discussion_bind_previews" USING btree ("discussion_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "space_discussion_bind_previews_expires_idx" ON "space_discussion_bind_previews" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "space_discussion_bind_receipts_disc_idx" ON "space_discussion_bind_receipts" USING btree ("discussion_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "space_discussion_messages_client_msg_uq" ON "space_discussion_messages" USING btree ("discussion_id","author_user_id","client_message_id") WHERE "space_discussion_messages"."client_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "space_discussion_messages_seq_idx" ON "space_discussion_messages" USING btree ("discussion_id","seq" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "space_discussion_viewer_user_idx" ON "space_discussion_viewer_states" USING btree ("user_id","archived_at","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "space_discussions_space_idx" ON "space_discussions" USING btree ("space_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "space_discussions_project_idx" ON "space_discussions" USING btree ("project_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "space_discussions_owner_idx" ON "space_discussions" USING btree ("owner_user_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);