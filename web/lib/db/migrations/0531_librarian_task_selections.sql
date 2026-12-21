SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "librarian_task_selections" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"segment_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"context_epoch" integer NOT NULL,
	"card_id" text NOT NULL,
	"operation_id" text NOT NULL,
	"project_id" text NOT NULL,
	"audience_digest" text NOT NULL,
	"content_digest" text NOT NULL,
	"task_id" text,
	"task_revision" integer,
	"statement_revision" integer,
	"manifest_digest" text,
	"source_refs" jsonb NOT NULL,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "librarian_task_selections_card_id_unique" UNIQUE("card_id"),
	CONSTRAINT "librarian_task_selections_operation_id_unique" UNIQUE("operation_id"),
	CONSTRAINT "librarian_task_selection_target_check" CHECK ((
      ("librarian_task_selections"."task_id" IS NULL AND "librarian_task_selections"."task_revision" IS NULL AND "librarian_task_selections"."statement_revision" IS NULL AND "librarian_task_selections"."manifest_digest" IS NULL)
      OR ("librarian_task_selections"."task_id" IS NOT NULL AND "librarian_task_selections"."task_revision" >= 0 AND "librarian_task_selections"."manifest_digest" ~ '^[a-f0-9]{64}$'
          AND ("librarian_task_selections"."statement_revision" IS NULL OR "librarian_task_selections"."statement_revision" >= 0))
    ) IS TRUE),
	CONSTRAINT "librarian_task_selection_source_check" CHECK ((
      "librarian_task_selections"."state" IN ('pending','selected','consumed') AND "librarian_task_selections"."expires_at" > "librarian_task_selections"."created_at"
      AND "librarian_task_selections"."audience_digest" ~ '^[a-f0-9]{64}$' AND "librarian_task_selections"."content_digest" ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof("librarian_task_selections"."source_refs") = 'array'
      AND jsonb_array_length("librarian_task_selections"."source_refs") BETWEEN 1 AND 6
    ) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "librarian_task_selections" ADD CONSTRAINT "librarian_task_selections_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_task_selections" ADD CONSTRAINT "librarian_task_selections_card_id_librarian_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."librarian_cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_task_selections" ADD CONSTRAINT "librarian_task_selections_operation_id_librarian_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."librarian_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_task_selections" ADD CONSTRAINT "librarian_task_selections_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_task_selections" ADD CONSTRAINT "librarian_task_selections_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_task_selections" ADD CONSTRAINT "librarian_task_selection_turn_fk" FOREIGN KEY ("turn_id","conversation_id","segment_id") REFERENCES "public"."librarian_turns"("id","conversation_id","segment_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "librarian_task_selection_expiry_idx" ON "librarian_task_selections" USING btree ("expires_at") WHERE "librarian_task_selections"."state" <> 'consumed';--> statement-breakpoint
CREATE INDEX "librarian_task_selection_turn_idx" ON "librarian_task_selections" USING btree ("turn_id","conversation_id","segment_id");--> statement-breakpoint
CREATE INDEX "librarian_task_selection_owner_idx" ON "librarian_task_selections" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "librarian_task_selection_task_idx" ON "librarian_task_selections" USING btree ("task_id") WHERE "librarian_task_selections"."task_id" IS NOT NULL;