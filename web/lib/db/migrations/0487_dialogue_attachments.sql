CREATE TABLE "dialogue_attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_kind" text NOT NULL,
	"librarian_message_id" text,
	"space_discussion_id" text,
	"space_message_id" text,
	"specialist_assignment_id" text,
	"specialist_input_revision" integer,
	"gate_chat_message_id" text,
	"ordinal" integer NOT NULL,
	"file_name" text NOT NULL,
	"verified_media_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"sha256" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"content_bytes" "bytea",
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dialogue_attachments_owner_kind_check" CHECK ("dialogue_attachments"."owner_kind" IN ('librarian_message', 'space_message', 'specialist_input', 'gate_chat_message')),
	CONSTRAINT "dialogue_attachments_owner_xor_check" CHECK ((
        ("dialogue_attachments"."owner_kind" = 'librarian_message'
          AND "dialogue_attachments"."librarian_message_id" IS NOT NULL
          AND "dialogue_attachments"."space_discussion_id" IS NULL
          AND "dialogue_attachments"."space_message_id" IS NULL
          AND "dialogue_attachments"."specialist_assignment_id" IS NULL
          AND "dialogue_attachments"."specialist_input_revision" IS NULL
          AND "dialogue_attachments"."gate_chat_message_id" IS NULL)
        OR ("dialogue_attachments"."owner_kind" = 'space_message'
          AND "dialogue_attachments"."librarian_message_id" IS NULL
          AND "dialogue_attachments"."space_discussion_id" IS NOT NULL
          AND "dialogue_attachments"."space_message_id" IS NOT NULL
          AND "dialogue_attachments"."specialist_assignment_id" IS NULL
          AND "dialogue_attachments"."specialist_input_revision" IS NULL
          AND "dialogue_attachments"."gate_chat_message_id" IS NULL)
        OR ("dialogue_attachments"."owner_kind" = 'specialist_input'
          AND "dialogue_attachments"."librarian_message_id" IS NULL
          AND "dialogue_attachments"."space_discussion_id" IS NULL
          AND "dialogue_attachments"."space_message_id" IS NULL
          AND "dialogue_attachments"."specialist_assignment_id" IS NOT NULL
          AND "dialogue_attachments"."specialist_input_revision" IS NOT NULL
          AND "dialogue_attachments"."gate_chat_message_id" IS NULL)
        OR ("dialogue_attachments"."owner_kind" = 'gate_chat_message'
          AND "dialogue_attachments"."librarian_message_id" IS NULL
          AND "dialogue_attachments"."space_discussion_id" IS NULL
          AND "dialogue_attachments"."space_message_id" IS NULL
          AND "dialogue_attachments"."specialist_assignment_id" IS NULL
          AND "dialogue_attachments"."specialist_input_revision" IS NULL
          AND "dialogue_attachments"."gate_chat_message_id" IS NOT NULL)
      )),
	CONSTRAINT "dialogue_attachments_media_bounds_check" CHECK ((
        "dialogue_attachments"."ordinal" >= 0 AND "dialogue_attachments"."ordinal" < 6
        AND char_length("dialogue_attachments"."file_name") BETWEEN 1 AND 160
        AND "dialogue_attachments"."verified_media_type" IN ('image/png', 'image/jpeg')
        AND "dialogue_attachments"."byte_size" BETWEEN 1 AND 8388608
        AND "dialogue_attachments"."sha256" ~ '^[a-f0-9]{64}$'
        AND "dialogue_attachments"."width" BETWEEN 1 AND 4096
        AND "dialogue_attachments"."height" BETWEEN 1 AND 4096
      ))
);
--> statement-breakpoint
ALTER TABLE "space_discussion_messages" DROP CONSTRAINT "space_discussion_messages_shape_check";--> statement-breakpoint
ALTER TABLE "librarian_messages" ADD COLUMN "attachment_digest" text;--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD COLUMN "has_attachments" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD COLUMN "attachment_digest" text;--> statement-breakpoint
ALTER TABLE "dialogue_attachments" ADD CONSTRAINT "dialogue_attachments_librarian_message_id_librarian_messages_id_fk" FOREIGN KEY ("librarian_message_id") REFERENCES "public"."librarian_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dialogue_attachments" ADD CONSTRAINT "dialogue_attachments_gate_chat_message_id_gate_chat_messages_id_fk" FOREIGN KEY ("gate_chat_message_id") REFERENCES "public"."gate_chat_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dialogue_attachments" ADD CONSTRAINT "dialogue_attachments_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dialogue_attachments" ADD CONSTRAINT "dialogue_attachments_space_message_fk" FOREIGN KEY ("space_discussion_id","space_message_id") REFERENCES "public"."space_discussion_messages"("discussion_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dialogue_attachments" ADD CONSTRAINT "dialogue_attachments_specialist_input_fk" FOREIGN KEY ("specialist_assignment_id","specialist_input_revision") REFERENCES "public"."specialist_input_revisions"("assignment_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dialogue_attachments_librarian_ord_uq" ON "dialogue_attachments" USING btree ("librarian_message_id","ordinal") WHERE "dialogue_attachments"."librarian_message_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "dialogue_attachments_space_ord_uq" ON "dialogue_attachments" USING btree ("space_discussion_id","space_message_id","ordinal") WHERE "dialogue_attachments"."space_message_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "dialogue_attachments_specialist_ord_uq" ON "dialogue_attachments" USING btree ("specialist_assignment_id","specialist_input_revision","ordinal") WHERE "dialogue_attachments"."specialist_assignment_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "dialogue_attachments_gate_chat_ord_uq" ON "dialogue_attachments" USING btree ("gate_chat_message_id","ordinal") WHERE "dialogue_attachments"."gate_chat_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "dialogue_attachments_librarian_idx" ON "dialogue_attachments" USING btree ("librarian_message_id");--> statement-breakpoint
CREATE INDEX "dialogue_attachments_space_idx" ON "dialogue_attachments" USING btree ("space_discussion_id","space_message_id");--> statement-breakpoint
CREATE INDEX "dialogue_attachments_specialist_idx" ON "dialogue_attachments" USING btree ("specialist_assignment_id","specialist_input_revision");--> statement-breakpoint
CREATE INDEX "dialogue_attachments_gate_chat_idx" ON "dialogue_attachments" USING btree ("gate_chat_message_id");--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD CONSTRAINT "space_discussion_messages_shape_check" CHECK (("space_discussion_messages"."seq" >= 1 AND "space_discussion_messages"."scope_generation" >= 1 AND "space_discussion_messages"."context_epoch" >= 1 AND ((length("space_discussion_messages"."body") BETWEEN 1 AND 60000) OR ("space_discussion_messages"."has_attachments" = true AND length("space_discussion_messages"."body") = 0)) AND jsonb_typeof("space_discussion_messages"."visibility_refs") = 'array') IS TRUE);