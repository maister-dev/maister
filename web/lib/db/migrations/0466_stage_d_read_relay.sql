CREATE TABLE "execution_host_read_relays" (
	"id" text PRIMARY KEY NOT NULL,
	"host_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"session_id" text NOT NULL,
	"owner_gateway_id" text NOT NULL,
	"requester_gateway_id" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"request" jsonb NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "execution_host_read_relays_shape_ck" CHECK ((
      "execution_host_read_relays"."generation" > 0 AND "execution_host_read_relays"."expires_at" > "execution_host_read_relays"."created_at"
      AND "execution_host_read_relays"."state" IN ('queued','running','done','failed')
      AND jsonb_typeof("execution_host_read_relays"."request") = 'object' AND octet_length("execution_host_read_relays"."request"::text) <= 4096
      AND (("execution_host_read_relays"."state" = 'done' AND jsonb_typeof("execution_host_read_relays"."result") = 'object'
        AND octet_length("execution_host_read_relays"."result"::text) <= 2097152)
        OR ("execution_host_read_relays"."state" <> 'done' AND "execution_host_read_relays"."result" IS NULL))
    ) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD CONSTRAINT "execution_host_read_relays_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "execution_host_read_relays_queue_idx" ON "execution_host_read_relays" USING btree ("owner_gateway_id","created_at") WHERE "execution_host_read_relays"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "execution_host_read_relays_expiry_idx" ON "execution_host_read_relays" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "execution_host_read_relays_host_idx" ON "execution_host_read_relays" USING btree ("host_id","expires_at");