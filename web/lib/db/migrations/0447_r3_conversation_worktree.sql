ALTER TABLE "media_question_subjects" ADD COLUMN "reference_worktree" jsonb;--> statement-breakpoint
ALTER TABLE "media_question_subjects" ADD CONSTRAINT "media_question_subjects_reference_worktree_check" CHECK ("media_question_subjects"."reference_worktree" is null or ("media_question_subjects"."hitl_request_id" is null
        and jsonb_typeof("media_question_subjects"."reference_worktree"->'runId') = 'string'
        and jsonb_typeof("media_question_subjects"."reference_worktree"->'workspaceId') = 'string'
        and "media_question_subjects"."reference_worktree"->>'sourceWitness' ~ '^[a-f0-9]{64}$') is true);