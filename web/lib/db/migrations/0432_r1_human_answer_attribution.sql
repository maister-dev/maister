ALTER TABLE "hitl_requests" ADD COLUMN "answer_attribution" jsonb;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "additional_note" text;--> statement-breakpoint
ALTER TABLE "task_clarifications" ADD COLUMN "answer_attribution" jsonb;--> statement-breakpoint
ALTER TABLE "task_clarifications" ADD COLUMN "additional_note" text;--> statement-breakpoint
ALTER TABLE "token_audit_log" ADD COLUMN "human_answer_target_kind" text;--> statement-breakpoint
ALTER TABLE "token_audit_log" ADD COLUMN "human_answer_target_id" text;--> statement-breakpoint
ALTER TABLE "token_audit_log" ADD COLUMN "human_answer_owner_user_id" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_requests_answer_attribution_check" CHECK (("hitl_requests"."answer_attribution" IS NULL OR (
    jsonb_typeof("hitl_requests"."answer_attribution")='object' AND "hitl_requests"."answer_attribution"->'version'='1'::jsonb
    AND jsonb_typeof("hitl_requests"."answer_attribution"->'ownerUserId')='string'
    AND length("hitl_requests"."answer_attribution"->>'ownerUserId') BETWEEN 1 AND 192
    AND (
      ("hitl_requests"."answer_attribution"->>'answeredVia'='session'
        AND "hitl_requests"."answer_attribution"-ARRAY['version','answeredVia','ownerUserId']='{}'::jsonb)
      OR ("hitl_requests"."answer_attribution"->>'answeredVia'='personal_token'
        AND jsonb_typeof("hitl_requests"."answer_attribution"->'tokenId')='string' AND length("hitl_requests"."answer_attribution"->>'tokenId') BETWEEN 1 AND 192
        AND jsonb_typeof("hitl_requests"."answer_attribution"->'tokenLabel')='string' AND length("hitl_requests"."answer_attribution"->>'tokenLabel') BETWEEN 1 AND 256
        AND "hitl_requests"."answer_attribution"-ARRAY['version','answeredVia','ownerUserId','tokenId','tokenLabel']='{}'::jsonb)
    )
  )) IS TRUE);--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_requests_additional_note_check" CHECK (("hitl_requests"."additional_note" IS NULL OR (length("hitl_requests"."additional_note") BETWEEN 1 AND 2000 AND "hitl_requests"."additional_note" ~ '[^[:space:]]')) IS TRUE);--> statement-breakpoint
ALTER TABLE "task_clarifications" ADD CONSTRAINT "task_clarifications_answer_attribution_check" CHECK (("task_clarifications"."answer_attribution" IS NULL OR (
    jsonb_typeof("task_clarifications"."answer_attribution")='object' AND "task_clarifications"."answer_attribution"->'version'='1'::jsonb
    AND jsonb_typeof("task_clarifications"."answer_attribution"->'ownerUserId')='string'
    AND length("task_clarifications"."answer_attribution"->>'ownerUserId') BETWEEN 1 AND 192
    AND (
      ("task_clarifications"."answer_attribution"->>'answeredVia'='session'
        AND "task_clarifications"."answer_attribution"-ARRAY['version','answeredVia','ownerUserId']='{}'::jsonb)
      OR ("task_clarifications"."answer_attribution"->>'answeredVia'='personal_token'
        AND jsonb_typeof("task_clarifications"."answer_attribution"->'tokenId')='string' AND length("task_clarifications"."answer_attribution"->>'tokenId') BETWEEN 1 AND 192
        AND jsonb_typeof("task_clarifications"."answer_attribution"->'tokenLabel')='string' AND length("task_clarifications"."answer_attribution"->>'tokenLabel') BETWEEN 1 AND 256
        AND "task_clarifications"."answer_attribution"-ARRAY['version','answeredVia','ownerUserId','tokenId','tokenLabel']='{}'::jsonb)
    )
  )) IS TRUE);--> statement-breakpoint
ALTER TABLE "task_clarifications" ADD CONSTRAINT "task_clarifications_additional_note_check" CHECK (("task_clarifications"."additional_note" IS NULL OR (length("task_clarifications"."additional_note") BETWEEN 1 AND 2000 AND "task_clarifications"."additional_note" ~ '[^[:space:]]')) IS TRUE);--> statement-breakpoint
ALTER TABLE "token_audit_log" ADD CONSTRAINT "token_audit_human_answer_check" CHECK (((
        "token_audit_log"."human_answer_target_kind" IS NULL AND "token_audit_log"."human_answer_target_id" IS NULL AND "token_audit_log"."human_answer_owner_user_id" IS NULL
      ) OR (
        "token_audit_log"."human_answer_target_kind" IN ('hitl','task_clarification')
        AND length("token_audit_log"."human_answer_target_id") BETWEEN 1 AND 192
        AND length("token_audit_log"."human_answer_owner_user_id") BETWEEN 1 AND 192
      )) IS TRUE);