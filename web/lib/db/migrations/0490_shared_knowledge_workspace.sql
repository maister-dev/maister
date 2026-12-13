CREATE TABLE "librarian_memory_links" (
	"item_id" text NOT NULL,
	"revision" integer NOT NULL,
	"occurrence" integer NOT NULL,
	"kind" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" text NOT NULL,
	"target_revision" integer,
	"start_offset" integer,
	"end_offset" integer,
	"property" text,
	CONSTRAINT "librarian_memory_links_item_id_revision_occurrence_pk" PRIMARY KEY("item_id","revision","occurrence")
);
--> statement-breakpoint
CREATE TABLE "librarian_scratch_lesson_receipts" (
	"user_id" text NOT NULL,
	"episode_key" text NOT NULL,
	"candidate_slot" integer NOT NULL,
	"source_run_id" text,
	"card_id" text,
	"published_item_id" text,
	"suppressed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "librarian_scratch_lesson_receipts_user_id_episode_key_candidate_slot_pk" PRIMARY KEY("user_id","episode_key","candidate_slot"),
	CONSTRAINT "librarian_scratch_lesson_receipt_identity_check" CHECK ("librarian_scratch_lesson_receipts"."episode_key" ~ '^[0-9a-f]{64}$' AND "librarian_scratch_lesson_receipts"."candidate_slot" >= 0)
);
--> statement-breakpoint
CREATE TABLE "memory_authoring_decisions" (
	"installation_revision" integer PRIMARY KEY NOT NULL,
	"action" text NOT NULL,
	"revision_id" text NOT NULL,
	"actor_user_id" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_authoring_decision_action_check" CHECK ("memory_authoring_decisions"."action" IN ('activate_builtin', 'publish', 'restore'))
);
--> statement-breakpoint
CREATE TABLE "memory_authoring_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"digest" text NOT NULL,
	"content" text NOT NULL,
	"application_version" text NOT NULL,
	"builtin_base_id" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_authoring_revision_source_check" CHECK (("memory_authoring_revisions"."source" = 'builtin' AND "memory_authoring_revisions"."builtin_base_id" IS NULL) OR ("memory_authoring_revisions"."source" = 'override' AND "memory_authoring_revisions"."builtin_base_id" IS NOT NULL)),
	CONSTRAINT "memory_authoring_revision_payload_check" CHECK ("memory_authoring_revisions"."digest" ~ '^[0-9a-f]{64}$' AND length("memory_authoring_revisions"."content") BETWEEN 1 AND 32000)
);
--> statement-breakpoint
ALTER TABLE "librarian_cards" ALTER COLUMN "segment_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "librarian_cards" ADD COLUMN "source_scratch_run_id" text;--> statement-breakpoint
ALTER TABLE "librarian_cards" ADD COLUMN "source_episode_key" text;--> statement-breakpoint
ALTER TABLE "librarian_cards" ADD COLUMN "candidate_version" integer;--> statement-breakpoint
ALTER TABLE "librarian_cards" ADD COLUMN "target_memory_item_id" text;--> statement-breakpoint
ALTER TABLE "librarian_cards" ADD COLUMN "target_memory_revision" integer;--> statement-breakpoint
ALTER TABLE "librarian_conversations" ADD COLUMN "personal_memory_language" text;--> statement-breakpoint
ALTER TABLE "librarian_conversations" ADD COLUMN "personal_lesson_generation" text;--> statement-breakpoint
ALTER TABLE "librarian_conversations" ADD COLUMN "personal_lesson_enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "librarian_memory_item_revisions" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "librarian_memory_item_revisions" ADD COLUMN "path" text;--> statement-breakpoint
ALTER TABLE "librarian_memory_item_revisions" ADD COLUMN "tags" jsonb;--> statement-breakpoint
ALTER TABLE "librarian_memory_item_revisions" ADD COLUMN "aliases" jsonb;--> statement-breakpoint
ALTER TABLE "librarian_memory_item_revisions" ADD COLUMN "frontmatter" text;--> statement-breakpoint
ALTER TABLE "librarian_memory_items" ADD COLUMN "path" text;--> statement-breakpoint
ALTER TABLE "librarian_memory_items" ADD COLUMN "path_key" text;--> statement-breakpoint
ALTER TABLE "librarian_turns" ADD COLUMN "memory_authoring_revision_id" text;--> statement-breakpoint
ALTER TABLE "librarian_turns" ADD COLUMN "memory_authoring_command_id" text;--> statement-breakpoint
ALTER TABLE "librarian_turns" ADD COLUMN "knowledge_language" text;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD COLUMN "knowledge_language" text DEFAULT 'en' NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD COLUMN "authoring_settings_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD COLUMN "builtin_memory_authoring_revision_id" text;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD COLUMN "override_memory_authoring_revision_id" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "knowledge_language" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "lesson_suggestion_generation" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "lesson_suggestion_enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "memory_authoring_revision_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "memory_authoring_command_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "knowledge_language" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "lesson_suggestion_generation" text;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "personal_memory_protected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "personal_lesson_generation" text;--> statement-breakpoint
ALTER TABLE "librarian_memory_links" ADD CONSTRAINT "librarian_memory_links_revision_fk" FOREIGN KEY ("item_id","revision") REFERENCES "public"."librarian_memory_item_revisions"("item_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_receipts" ADD CONSTRAINT "librarian_scratch_lesson_receipts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_receipts" ADD CONSTRAINT "librarian_scratch_lesson_receipts_source_run_id_scratch_runs_run_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."scratch_runs"("run_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_receipts" ADD CONSTRAINT "librarian_scratch_lesson_receipts_card_id_librarian_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."librarian_cards"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_receipts" ADD CONSTRAINT "librarian_scratch_lesson_receipts_published_item_id_librarian_memory_items_id_fk" FOREIGN KEY ("published_item_id") REFERENCES "public"."librarian_memory_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_authoring_decisions" ADD CONSTRAINT "memory_authoring_decisions_revision_id_memory_authoring_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."memory_authoring_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_authoring_revisions" ADD CONSTRAINT "memory_authoring_revisions_builtin_base_id_memory_authoring_revisions_id_fk" FOREIGN KEY ("builtin_base_id") REFERENCES "public"."memory_authoring_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "librarian_memory_links_incoming_idx" ON "librarian_memory_links" USING btree ("target_kind","target_id","target_revision");--> statement-breakpoint
CREATE INDEX "librarian_scratch_lessons_item_idx" ON "librarian_scratch_lesson_receipts" USING btree ("published_item_id");--> statement-breakpoint
ALTER TABLE "librarian_cards" ADD CONSTRAINT "librarian_cards_source_scratch_run_id_scratch_runs_run_id_fk" FOREIGN KEY ("source_scratch_run_id") REFERENCES "public"."scratch_runs"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_turns" ADD CONSTRAINT "librarian_turns_memory_authoring_revision_id_memory_authoring_revisions_id_fk" FOREIGN KEY ("memory_authoring_revision_id") REFERENCES "public"."memory_authoring_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD CONSTRAINT "platform_runtime_settings_builtin_memory_authoring_revision_id_memory_authoring_revisions_id_fk" FOREIGN KEY ("builtin_memory_authoring_revision_id") REFERENCES "public"."memory_authoring_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD CONSTRAINT "platform_runtime_settings_override_memory_authoring_revision_id_memory_authoring_revisions_id_fk" FOREIGN KEY ("override_memory_authoring_revision_id") REFERENCES "public"."memory_authoring_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_memory_authoring_revision_id_memory_authoring_revisions_id_fk" FOREIGN KEY ("memory_authoring_revision_id") REFERENCES "public"."memory_authoring_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "librarian_memory_items_user_path_uq" ON "librarian_memory_items" USING btree ("user_id","path_key") WHERE "librarian_memory_items"."forgotten_at" IS NULL AND "librarian_memory_items"."path_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "librarian_cards" ADD CONSTRAINT "librarian_cards_scratch_source_shape_check" CHECK (
      ("librarian_cards"."source_scratch_run_id" IS NULL AND "librarian_cards"."segment_id" IS NOT NULL AND "librarian_cards"."source_episode_key" IS NULL AND "librarian_cards"."candidate_version" IS NULL
        AND "librarian_cards"."target_memory_item_id" IS NULL AND "librarian_cards"."target_memory_revision" IS NULL)
      OR ("librarian_cards"."kind" = 'memory_suggestion' AND "librarian_cards"."source_scratch_run_id" IS NOT NULL AND "librarian_cards"."segment_id" IS NULL
        AND "librarian_cards"."source_episode_key" IS NOT NULL AND "librarian_cards"."candidate_version" IS NOT NULL AND "librarian_cards"."candidate_version" > 0
        AND (("librarian_cards"."target_memory_item_id" IS NULL AND "librarian_cards"."target_memory_revision" IS NULL)
          OR ("librarian_cards"."target_memory_item_id" IS NOT NULL AND "librarian_cards"."target_memory_revision" > 0))));--> statement-breakpoint
ALTER TABLE "librarian_conversations" ADD CONSTRAINT "librarian_personal_language_check" CHECK ("librarian_conversations"."personal_memory_language" IN ('en', 'ru'));--> statement-breakpoint
ALTER TABLE "librarian_conversations" ADD CONSTRAINT "librarian_personal_lesson_generation_check" CHECK (("librarian_conversations"."personal_lesson_generation" IS NULL) = ("librarian_conversations"."personal_lesson_enabled_at" IS NULL));--> statement-breakpoint
ALTER TABLE "librarian_memory_items" ADD CONSTRAINT "librarian_memory_items_path_check" CHECK (("librarian_memory_items"."path" IS NULL AND "librarian_memory_items"."path_key" IS NULL) OR ("librarian_memory_items"."path" IS NOT NULL AND "librarian_memory_items"."path_key" IS NOT NULL AND octet_length("librarian_memory_items"."path") BETWEEN 1 AND 512 AND octet_length("librarian_memory_items"."path_key") BETWEEN 1 AND 512));--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD CONSTRAINT "platform_knowledge_language_check" CHECK ("platform_runtime_settings"."knowledge_language" IN ('en', 'ru'));--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD CONSTRAINT "platform_authoring_settings_revision_check" CHECK ("platform_runtime_settings"."authoring_settings_revision" > 0);--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD CONSTRAINT "platform_memory_authoring_override_check" CHECK ("platform_runtime_settings"."override_memory_authoring_revision_id" IS NULL OR "platform_runtime_settings"."builtin_memory_authoring_revision_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_knowledge_language_check" CHECK ("projects"."knowledge_language" IN ('en', 'ru'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_lesson_suggestion_generation_check" CHECK (("projects"."lesson_suggestion_generation" IS NULL) = ("projects"."lesson_suggestion_enabled_at" IS NULL));