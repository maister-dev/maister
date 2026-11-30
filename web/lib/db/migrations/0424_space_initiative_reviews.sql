CREATE TABLE "space_criterion_evidence" (
	"id" text PRIMARY KEY NOT NULL,
	"review_basis_id" text NOT NULL,
	"criterion_id" text NOT NULL,
	"evidence_kind" text NOT NULL,
	"producer_project_id" text,
	"source_id" text NOT NULL,
	"source_revision" text,
	"content_digest" text NOT NULL,
	"restriction_meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"validity" text DEFAULT 'valid' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_criterion_evidence_pin_uq" UNIQUE("review_basis_id","criterion_id","source_id"),
	CONSTRAINT "space_criterion_evidence_shape_check" CHECK (length("space_criterion_evidence"."criterion_id") BETWEEN 1 AND 64 AND length("space_criterion_evidence"."source_id") BETWEEN 1 AND 256 AND "space_criterion_evidence"."content_digest" ~ '^[a-f0-9]{64}$' AND "space_criterion_evidence"."evidence_kind" IN ('artifact_revision','run_result','report_sample','release_observation') AND "space_criterion_evidence"."validity" IN ('valid','stale','revoked','unavailable'))
);
--> statement-breakpoint
CREATE TABLE "space_review_bases" (
	"id" text PRIMARY KEY NOT NULL,
	"initiative_id" text NOT NULL,
	"agreement_revision" integer NOT NULL,
	"review_generation" integer NOT NULL,
	"coverage_kind" text NOT NULL,
	"release_set_id" text,
	"release_set_digest" text,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_review_bases_generation_uq" UNIQUE("initiative_id","agreement_revision","review_generation"),
	CONSTRAINT "space_review_bases_shape_check" CHECK ("space_review_bases"."review_generation" >= 1 AND "space_review_bases"."status" IN ('open','accepted','returned','stale') AND "space_review_bases"."coverage_kind" IN ('deliverable_only','release_coupled') AND (("space_review_bases"."release_set_id" IS NULL AND "space_review_bases"."release_set_digest" IS NULL) OR ("space_review_bases"."coverage_kind" = 'release_coupled' AND "space_review_bases"."release_set_id" IS NOT NULL AND "space_review_bases"."release_set_digest" ~ '^[a-f0-9]{64}$')))
);
--> statement-breakpoint
CREATE TABLE "space_review_decisions" (
	"id" text PRIMARY KEY NOT NULL,
	"review_basis_id" text NOT NULL,
	"initiative_id" text NOT NULL,
	"decision" text NOT NULL,
	"reviewer_user_id" text NOT NULL,
	"comment" text,
	"affected_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"discussion_message_id" text,
	"request_digest" text NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_review_decisions_basis_uq" UNIQUE("review_basis_id"),
	CONSTRAINT "space_review_decisions_shape_check" CHECK (("space_review_decisions"."decision" = 'accept' OR ("space_review_decisions"."decision" = 'return' AND "space_review_decisions"."comment" IS NOT NULL AND length(trim("space_review_decisions"."comment")) > 0)) AND ("space_review_decisions"."comment" IS NULL OR length("space_review_decisions"."comment") <= 4000) AND "space_review_decisions"."request_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "space_criterion_evidence" ADD CONSTRAINT "space_criterion_evidence_review_basis_id_space_review_bases_id_fk" FOREIGN KEY ("review_basis_id") REFERENCES "public"."space_review_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_criterion_evidence" ADD CONSTRAINT "space_criterion_evidence_producer_project_id_projects_id_fk" FOREIGN KEY ("producer_project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_review_bases" ADD CONSTRAINT "space_review_bases_agreement_fk" FOREIGN KEY ("initiative_id","agreement_revision") REFERENCES "public"."space_agreement_revisions"("initiative_id","agreement_revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_review_decisions" ADD CONSTRAINT "space_review_decisions_review_basis_id_space_review_bases_id_fk" FOREIGN KEY ("review_basis_id") REFERENCES "public"."space_review_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_review_decisions" ADD CONSTRAINT "space_review_decisions_initiative_id_space_initiatives_id_fk" FOREIGN KEY ("initiative_id") REFERENCES "public"."space_initiatives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_review_decisions" ADD CONSTRAINT "space_review_decisions_reviewer_user_id_users_id_fk" FOREIGN KEY ("reviewer_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_review_decisions" ADD CONSTRAINT "space_review_decisions_discussion_message_id_space_discussion_messages_id_fk" FOREIGN KEY ("discussion_message_id") REFERENCES "public"."space_discussion_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_review_decisions_initiative_idx" ON "space_review_decisions" USING btree ("initiative_id","decided_at" DESC NULLS LAST);