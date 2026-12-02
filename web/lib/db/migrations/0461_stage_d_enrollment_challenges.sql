CREATE TABLE "execution_host_challenges" (
	"id" text PRIMARY KEY NOT NULL,
	"instance_id" text NOT NULL,
	"action" text NOT NULL,
	"attempt_id" text NOT NULL,
	"nonce" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "execution_host_challenges_attempt_uq" UNIQUE("instance_id","action","attempt_id"),
	CONSTRAINT "execution_host_challenges_action_ck" CHECK ("execution_host_challenges"."action" = 'enroll')
);
--> statement-breakpoint
ALTER TABLE "execution_host_challenges" ADD CONSTRAINT "execution_host_challenges_instance_id_execution_host_instances_instance_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."execution_host_instances"("instance_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "execution_host_challenges_expiry_idx" ON "execution_host_challenges" USING btree ("expires_at");