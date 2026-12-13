CREATE TABLE "knowledge_navigation_receipts" (
	"ordinal" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "knowledge_navigation_receipts_ordinal_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" text,
	"librarian_turn_id" text,
	"node_attempt_id" text,
	"scratch_turn_key" text,
	"operation" text NOT NULL,
	"selection" jsonb NOT NULL,
	"references" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_navigation_receipt_consumer_check" CHECK (("knowledge_navigation_receipts"."run_id" IS NOT NULL) <> ("knowledge_navigation_receipts"."librarian_turn_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "knowledge_navigation_receipts" ADD CONSTRAINT "knowledge_navigation_receipts_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_navigation_receipts" ADD CONSTRAINT "knowledge_navigation_receipts_librarian_turn_id_librarian_turns_id_fk" FOREIGN KEY ("librarian_turn_id") REFERENCES "public"."librarian_turns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_navigation_receipts" ADD CONSTRAINT "knowledge_navigation_receipts_node_attempt_id_node_attempts_id_fk" FOREIGN KEY ("node_attempt_id") REFERENCES "public"."node_attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_navigation_receipts_run_idx" ON "knowledge_navigation_receipts" USING btree ("run_id","ordinal" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "knowledge_navigation_receipts_librarian_idx" ON "knowledge_navigation_receipts" USING btree ("librarian_turn_id","ordinal" DESC NULLS LAST);