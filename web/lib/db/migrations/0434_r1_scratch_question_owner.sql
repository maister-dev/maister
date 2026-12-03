ALTER TABLE "hitl_requests" ADD COLUMN "scratch_question_source" jsonb;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "scratch_question_incarnation_id" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "scratch_question_ready_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "run_session_incarnations" ADD CONSTRAINT "run_session_incarnations_run_incarnation_uq" UNIQUE("run_id","id");--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_scratch_question_owner_fk" FOREIGN KEY ("run_id","scratch_question_incarnation_id") REFERENCES "public"."run_session_incarnations"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hitl_scratch_question_prompt_uq" ON "hitl_requests" USING btree ("run_id",("scratch_question_source"->>'commandId')) WHERE "hitl_requests"."scratch_question_source" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_scratch_question_source_shape_check" CHECK ((("hitl_requests"."scratch_question_source" IS NULL AND "hitl_requests"."scratch_question_incarnation_id" IS NULL AND "hitl_requests"."scratch_question_ready_at" IS NULL)
        OR ("hitl_requests"."kind"='form' AND "hitl_requests"."step_id"='scratch' AND "hitl_requests"."scratch_question_incarnation_id" IS NOT NULL
          AND jsonb_typeof("hitl_requests"."scratch_question_source")='object'
          AND "hitl_requests"."scratch_question_source"->'version'='1'::jsonb
          AND "hitl_requests"."scratch_question_source"->>'incarnationId'="hitl_requests"."scratch_question_incarnation_id"
          AND jsonb_typeof("hitl_requests"."scratch_question_source"->'commandId')='string'
          AND jsonb_typeof("hitl_requests"."scratch_question_source"->'assignmentId')='string'
          AND jsonb_typeof("hitl_requests"."scratch_question_source"->'assignmentEpoch')='number'
          AND jsonb_typeof("hitl_requests"."scratch_question_source"->'promptOrdinal')='number'
          AND length("hitl_requests"."scratch_question_source"->>'requestKey') BETWEEN 1 AND 128
          AND "hitl_requests"."scratch_question_source"->>'requestDigest' ~ '^[a-f0-9]{64}$'
          AND "hitl_requests"."schema"->'structuredAsk'->>'kind'='structured_ask'
          AND ("hitl_requests"."response" IS NULL OR "hitl_requests"."scratch_question_ready_at" IS NOT NULL))) IS TRUE);
