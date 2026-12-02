CREATE TABLE "media_question_subjects" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"hitl_request_id" text,
	"librarian_card_id" text,
	"space_message_id" text,
	CONSTRAINT "media_question_subjects_run_id_uq" UNIQUE("run_id","id"),
	CONSTRAINT "media_question_subjects_native_owner_check" CHECK (num_nonnulls("media_question_subjects"."hitl_request_id","media_question_subjects"."librarian_card_id","media_question_subjects"."space_message_id")=1
        AND "media_question_subjects"."id"=coalesce("media_question_subjects"."hitl_request_id","media_question_subjects"."librarian_card_id","media_question_subjects"."space_message_id"))
);
--> statement-breakpoint
ALTER TABLE "hitl_media_drafts" DROP CONSTRAINT "hitl_media_drafts_request_id_hitl_requests_id_fk";
--> statement-breakpoint
ALTER TABLE "hitl_media_uploads" DROP CONSTRAINT "hitl_media_uploads_request_fk";
--> statement-breakpoint
ALTER TABLE "hitl_media_uses" DROP CONSTRAINT "hitl_media_uses_request_id_hitl_requests_id_fk";
--> statement-breakpoint
ALTER TABLE "media_question_subjects" ADD CONSTRAINT "media_question_subjects_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_question_subjects" ADD CONSTRAINT "media_question_subjects_librarian_card_id_librarian_cards_id_fk" FOREIGN KEY ("librarian_card_id") REFERENCES "public"."librarian_cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_question_subjects" ADD CONSTRAINT "media_question_subjects_space_message_id_space_discussion_messages_id_fk" FOREIGN KEY ("space_message_id") REFERENCES "public"."space_discussion_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_question_subjects" ADD CONSTRAINT "media_question_subjects_hitl_fk" FOREIGN KEY ("run_id","hitl_request_id") REFERENCES "public"."hitl_requests"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "media_question_subjects_card_idx" ON "media_question_subjects" USING btree ("librarian_card_id") WHERE "media_question_subjects"."librarian_card_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "media_question_subjects_message_idx" ON "media_question_subjects" USING btree ("space_message_id") WHERE "media_question_subjects"."space_message_id" IS NOT NULL;--> statement-breakpoint
INSERT INTO media_question_subjects(id,run_id,hitl_request_id)
SELECT request.id,request.run_id,request.id FROM hitl_requests request
WHERE request.schema->'structuredAsk'->'version'='2'::jsonb
   OR (request.schema->>'kind'='structured_ask' AND request.schema->'version'='2'::jsonb)
   OR EXISTS(SELECT 1 FROM hitl_media_uses use WHERE use.request_id=request.id)
   OR EXISTS(SELECT 1 FROM hitl_media_uploads upload WHERE upload.request_id=request.id)
   OR EXISTS(SELECT 1 FROM hitl_media_drafts draft WHERE draft.request_id=request.id);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.register_run_media_question()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (NEW.schema->'structuredAsk'->'version'='2'::jsonb OR
      (NEW.schema->>'kind'='structured_ask' AND NEW.schema->'version'='2'::jsonb)) THEN
    INSERT INTO media_question_subjects(id,run_id,hitl_request_id)
    VALUES (NEW.id,NEW.run_id,NEW.id) ON CONFLICT (id) DO NOTHING;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE TRIGGER hitl_requests_media_subject AFTER INSERT OR UPDATE OF schema ON public.hitl_requests FOR EACH ROW EXECUTE FUNCTION register_run_media_question();
--> statement-breakpoint
ALTER TABLE "hitl_media_drafts" ADD CONSTRAINT "hitl_media_drafts_request_id_media_question_subjects_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."media_question_subjects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_uploads" ADD CONSTRAINT "hitl_media_uploads_request_fk" FOREIGN KEY ("run_id","request_id") REFERENCES "public"."media_question_subjects"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hitl_media_uses" ADD CONSTRAINT "hitl_media_uses_request_id_media_question_subjects_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."media_question_subjects"("id") ON DELETE cascade ON UPDATE no action;
