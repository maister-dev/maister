ALTER TABLE "librarian_cards" ADD COLUMN "additional_note" text;--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD COLUMN "structured_ask" jsonb;--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD COLUMN "structured_ask_recipient_id" text;--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD COLUMN "structured_ask_answer" jsonb;--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD COLUMN "ask_response_to_id" text;--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD CONSTRAINT "space_discussion_messages_ask_response_fk" FOREIGN KEY ("discussion_id","ask_response_to_id") REFERENCES "public"."space_discussion_messages"("discussion_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "space_discussion_messages_ask_response_uq" ON "space_discussion_messages" USING btree ("discussion_id","ask_response_to_id") WHERE "space_discussion_messages"."ask_response_to_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "librarian_cards" ADD CONSTRAINT "librarian_cards_additional_note_shape_check" CHECK (("librarian_cards"."additional_note" IS NULL OR ("librarian_cards"."kind" = 'question' AND "librarian_cards"."status" = 'accepted' AND length("librarian_cards"."additional_note") BETWEEN 1 AND 2000)) IS TRUE);--> statement-breakpoint
ALTER TABLE "space_discussion_messages" ADD CONSTRAINT "space_discussion_messages_structured_ask_shape_check" CHECK (((("space_discussion_messages"."structured_ask" IS NULL AND "space_discussion_messages"."structured_ask_recipient_id" IS NULL AND "space_discussion_messages"."structured_ask_answer" IS NULL)
        OR ("space_discussion_messages"."role" = 'assistant' AND "space_discussion_messages"."turn_id" IS NOT NULL AND length("space_discussion_messages"."structured_ask_recipient_id") BETWEEN 1 AND 192
          AND jsonb_typeof("space_discussion_messages"."structured_ask") = 'object' AND jsonb_typeof("space_discussion_messages"."structured_ask"->'schema') = 'object'
          AND "space_discussion_messages"."structured_ask"->'schema'->>'kind' = 'structured_ask'
          AND ("space_discussion_messages"."structured_ask_answer" IS NULL OR (jsonb_typeof("space_discussion_messages"."structured_ask_answer"->'response'->'answers') = 'object'
            AND "space_discussion_messages"."structured_ask_answer"->>'userId' = "space_discussion_messages"."structured_ask_recipient_id"
            AND ("space_discussion_messages"."structured_ask_answer"->'additionalNote' = 'null'::jsonb OR length("space_discussion_messages"."structured_ask_answer"->>'additionalNote') BETWEEN 1 AND 2000)))))
        AND ("space_discussion_messages"."ask_response_to_id" IS NULL OR ("space_discussion_messages"."role" = 'user' AND "space_discussion_messages"."structured_ask" IS NULL AND "space_discussion_messages"."ask_response_to_id" <> "space_discussion_messages"."id"))) IS TRUE);