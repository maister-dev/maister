CREATE TABLE "execution_host_session_offers" (
	"id" text PRIMARY KEY NOT NULL,
	"host_id" text NOT NULL,
	"credential_generation" bigint NOT NULL,
	"attempt_id" text NOT NULL,
	"mode" text NOT NULL,
	"hello" jsonb NOT NULL,
	"hello_digest" text NOT NULL,
	"wire_version" integer NOT NULL,
	"effective_operations" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "execution_host_session_offers_mode_uq" UNIQUE("host_id","mode"),
	CONSTRAINT "execution_host_session_offers_shape_ck" CHECK ((
      "execution_host_session_offers"."mode" IN ('wss', 'httpsPoll') AND "execution_host_session_offers"."wire_version" BETWEEN 1 AND 65535
      AND "execution_host_session_offers"."hello_digest" ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof("execution_host_session_offers"."hello") = 'object' AND octet_length("execution_host_session_offers"."hello"::text) <= 32768
      AND jsonb_typeof("execution_host_session_offers"."effective_operations") = 'array' AND octet_length("execution_host_session_offers"."effective_operations"::text) <= 32768
    ) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "execution_host_session_offers" ADD CONSTRAINT "execution_host_session_offers_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_session_offers" ADD CONSTRAINT "execution_host_session_offers_credential_fk" FOREIGN KEY ("host_id","credential_generation") REFERENCES "public"."execution_host_credentials"("host_id","generation") ON DELETE restrict ON UPDATE no action;