ALTER TABLE "execution_host_delivery" DROP CONSTRAINT "execution_host_delivery_shape_ck";--> statement-breakpoint
ALTER TABLE "execution_host_session_offers" DROP CONSTRAINT "execution_host_session_offers_shape_ck";--> statement-breakpoint
ALTER TABLE "execution_host_delivery" ADD COLUMN "wire_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_host_delivery" ADD COLUMN "effective_operations" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_host_session_offers" ADD COLUMN "attachment_id" text;--> statement-breakpoint
ALTER TABLE "execution_host_session_offers" ADD COLUMN "gateway_id" text;--> statement-breakpoint
ALTER TABLE "execution_host_delivery" ADD CONSTRAINT "execution_host_delivery_shape_ck" CHECK ((
      "execution_host_delivery"."generation" > 0 AND "execution_host_delivery"."attempt_digest" ~ '^[a-f0-9]{64}$'
      AND "execution_host_delivery"."wire_version" BETWEEN 1 AND 65535
      AND jsonb_typeof("execution_host_delivery"."effective_operations") = 'array' AND octet_length("execution_host_delivery"."effective_operations"::text) <= 32768
      AND "execution_host_delivery"."expires_at" > "execution_host_delivery"."last_contact_at"
      AND (("execution_host_delivery"."mode" = 'wss' AND "execution_host_delivery"."attachment_id" IS NOT NULL AND "execution_host_delivery"."poll_nonce" IS NULL)
        OR ("execution_host_delivery"."mode" = 'httpsPoll' AND "execution_host_delivery"."attachment_id" IS NULL))
    ) IS TRUE);--> statement-breakpoint
ALTER TABLE "execution_host_session_offers" ADD CONSTRAINT "execution_host_session_offers_shape_ck" CHECK ((
      "execution_host_session_offers"."mode" IN ('wss', 'httpsPoll') AND "execution_host_session_offers"."wire_version" BETWEEN 1 AND 65535
      AND "execution_host_session_offers"."hello_digest" ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof("execution_host_session_offers"."hello") = 'object' AND octet_length("execution_host_session_offers"."hello"::text) <= 32768
      AND jsonb_typeof("execution_host_session_offers"."effective_operations") = 'array' AND octet_length("execution_host_session_offers"."effective_operations"::text) <= 32768
      AND (("execution_host_session_offers"."gateway_id" IS NULL AND "execution_host_session_offers"."attachment_id" IS NULL)
        OR ("execution_host_session_offers"."gateway_id" IS NOT NULL AND "execution_host_session_offers"."attachment_id" IS NOT NULL AND "execution_host_session_offers"."mode" = 'wss'))
    ) IS TRUE);