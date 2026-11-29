CREATE TABLE "space_agreement_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"initiative_id" text NOT NULL,
	"agreement_revision" integer NOT NULL,
	"proposal_id" text NOT NULL,
	"proposal_revision" integer NOT NULL,
	"coverage_kind" text NOT NULL,
	"participating_project_ids" jsonb NOT NULL,
	"criteria_json" jsonb NOT NULL,
	"amendment_diff_json" jsonb,
	"confirmed_by_user_id" text NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_agreement_revisions_revision_uq" UNIQUE("initiative_id","agreement_revision"),
	CONSTRAINT "space_agreement_revisions_shape_check" CHECK ("space_agreement_revisions"."agreement_revision" >= 1 AND "space_agreement_revisions"."coverage_kind" IN ('deliverable_only','release_coupled'))
);
--> statement-breakpoint
CREATE TABLE "space_initiative_confirmations" (
	"id" text PRIMARY KEY NOT NULL,
	"initiative_id" text NOT NULL,
	"agreement_revision" integer NOT NULL,
	"proposal_id" text NOT NULL,
	"proposal_revision" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"confirmed_by_user_id" text NOT NULL,
	"receipt_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_initiative_confirmations_proposal_uq" UNIQUE("proposal_id","proposal_revision"),
	CONSTRAINT "space_initiative_confirmations_digest_check" CHECK ("space_initiative_confirmations"."request_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "space_initiative_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"initiative_id" text NOT NULL,
	"agreement_revision" integer NOT NULL,
	"proposal_item_id" text NOT NULL,
	"task_id" text,
	"project_id" text,
	"state" text DEFAULT 'active' NOT NULL,
	"superseded_by_revision" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_initiative_tasks_item_uq" UNIQUE("initiative_id","proposal_item_id","agreement_revision"),
	CONSTRAINT "space_initiative_tasks_shape_check" CHECK ("space_initiative_tasks"."state" IN ('active','retained','superseded') AND ("space_initiative_tasks"."superseded_by_revision" IS NULL OR "space_initiative_tasks"."superseded_by_revision" > "space_initiative_tasks"."agreement_revision"))
);
--> statement-breakpoint
CREATE TABLE "space_initiatives" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"key_seq" integer NOT NULL,
	"title" text NOT NULL,
	"outcome_summary" text NOT NULL,
	"coverage_kind" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"current_agreement_revision" integer DEFAULT 1 NOT NULL,
	"current_review_generation" integer DEFAULT 1 NOT NULL,
	"owner_user_id" text,
	"origin_discussion_id" text,
	"origin_message_id" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_initiatives_space_key_uq" UNIQUE("space_id","key_seq"),
	CONSTRAINT "space_initiatives_shape_check" CHECK ("space_initiatives"."key_seq" >= 1 AND "space_initiatives"."current_agreement_revision" >= 1 AND "space_initiatives"."current_review_generation" >= 1 AND "space_initiatives"."revision" >= 1 AND "space_initiatives"."coverage_kind" IN ('deliverable_only','release_coupled') AND "space_initiatives"."status" IN ('active','held','ready_for_review','returned','accepted','retired'))
);
--> statement-breakpoint
CREATE TABLE "space_proposal_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"proposal_id" text NOT NULL,
	"source_message_id" text NOT NULL,
	"turn_id" text,
	"revision" integer NOT NULL,
	"scope_generation" integer NOT NULL,
	"coverage_kind" text NOT NULL,
	"title" text NOT NULL,
	"outcome_summary" text NOT NULL,
	"criteria_json" jsonb NOT NULL,
	"items_json" jsonb NOT NULL,
	"edges_json" jsonb NOT NULL,
	"visibility_refs" jsonb NOT NULL,
	"diff_json" jsonb,
	"payload_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_proposal_revisions_revision_uq" UNIQUE("proposal_id","revision"),
	CONSTRAINT "space_proposal_revisions_turn_uq" UNIQUE("turn_id"),
	CONSTRAINT "space_proposal_revisions_shape_check" CHECK ("space_proposal_revisions"."revision" >= 1 AND "space_proposal_revisions"."scope_generation" >= 1 AND "space_proposal_revisions"."coverage_kind" IN ('deliverable_only','release_coupled') AND length(trim("space_proposal_revisions"."title")) BETWEEN 1 AND 200 AND length("space_proposal_revisions"."outcome_summary") <= 8000 AND "space_proposal_revisions"."payload_digest" ~ '^[a-f0-9]{64}$' AND jsonb_array_length("space_proposal_revisions"."criteria_json") BETWEEN 1 AND 32 AND jsonb_array_length("space_proposal_revisions"."items_json") BETWEEN 1 AND 100 AND jsonb_array_length("space_proposal_revisions"."edges_json") <= 100)
);
--> statement-breakpoint
CREATE TABLE "space_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"discussion_id" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"coverage_kind" text NOT NULL,
	"current_revision" integer DEFAULT 1 NOT NULL,
	"proposed_owner_user_id" text,
	"linked_initiative_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_proposals_shape_check" CHECK ("space_proposals"."status" IN ('draft','confirmed','superseded') AND "space_proposals"."coverage_kind" IN ('deliverable_only','release_coupled') AND "space_proposals"."current_revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "task_relations" ADD COLUMN "space_id" text;--> statement-breakpoint
ALTER TABLE "task_relations" ADD COLUMN "initiative_id" text;--> statement-breakpoint
ALTER TABLE "space_agreement_revisions" ADD CONSTRAINT "space_agreement_revisions_initiative_id_space_initiatives_id_fk" FOREIGN KEY ("initiative_id") REFERENCES "public"."space_initiatives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_agreement_revisions" ADD CONSTRAINT "space_agreement_revisions_proposal_id_space_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."space_proposals"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_agreement_revisions" ADD CONSTRAINT "space_agreement_revisions_confirmed_by_user_id_users_id_fk" FOREIGN KEY ("confirmed_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_agreement_revisions" ADD CONSTRAINT "space_agreement_proposal_revision_fk" FOREIGN KEY ("proposal_id","proposal_revision") REFERENCES "public"."space_proposal_revisions"("proposal_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiative_confirmations" ADD CONSTRAINT "space_initiative_confirmations_confirmed_by_user_id_users_id_fk" FOREIGN KEY ("confirmed_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiative_confirmations" ADD CONSTRAINT "space_confirmation_agreement_revision_fk" FOREIGN KEY ("initiative_id","agreement_revision") REFERENCES "public"."space_agreement_revisions"("initiative_id","agreement_revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiative_confirmations" ADD CONSTRAINT "space_confirmation_proposal_revision_fk" FOREIGN KEY ("proposal_id","proposal_revision") REFERENCES "public"."space_proposal_revisions"("proposal_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiative_tasks" ADD CONSTRAINT "space_initiative_tasks_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiative_tasks" ADD CONSTRAINT "space_initiative_tasks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiative_tasks" ADD CONSTRAINT "space_initiative_task_agreement_revision_fk" FOREIGN KEY ("initiative_id","agreement_revision") REFERENCES "public"."space_agreement_revisions"("initiative_id","agreement_revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiatives" ADD CONSTRAINT "space_initiatives_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiatives" ADD CONSTRAINT "space_initiatives_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiatives" ADD CONSTRAINT "space_initiatives_origin_discussion_id_space_discussions_id_fk" FOREIGN KEY ("origin_discussion_id") REFERENCES "public"."space_discussions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_initiatives" ADD CONSTRAINT "space_initiatives_origin_message_id_space_discussion_messages_id_fk" FOREIGN KEY ("origin_message_id") REFERENCES "public"."space_discussion_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_proposal_revisions" ADD CONSTRAINT "space_proposal_revisions_proposal_id_space_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."space_proposals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_proposal_revisions" ADD CONSTRAINT "space_proposal_revisions_source_message_id_space_discussion_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."space_discussion_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_proposal_revisions" ADD CONSTRAINT "space_proposal_revisions_turn_id_space_discussion_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."space_discussion_turns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_proposals" ADD CONSTRAINT "space_proposals_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_proposals" ADD CONSTRAINT "space_proposals_discussion_id_space_discussions_id_fk" FOREIGN KEY ("discussion_id") REFERENCES "public"."space_discussions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_proposals" ADD CONSTRAINT "space_proposals_proposed_owner_user_id_users_id_fk" FOREIGN KEY ("proposed_owner_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_initiative_tasks_task_idx" ON "space_initiative_tasks" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "space_proposals_discussion_idx" ON "space_proposals" USING btree ("discussion_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "space_proposals_discussion_draft_uq" ON "space_proposals" USING btree ("discussion_id") WHERE "space_proposals"."status" = 'draft';--> statement-breakpoint
ALTER TABLE "task_relations" ADD CONSTRAINT "task_relations_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_relations" ADD CONSTRAINT "task_relations_initiative_id_space_initiatives_id_fk" FOREIGN KEY ("initiative_id") REFERENCES "public"."space_initiatives"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_relations_space_idx" ON "task_relations" USING btree ("space_id") WHERE "task_relations"."space_id" IS NOT NULL;