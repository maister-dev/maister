ALTER TABLE "execution_host_read_relays" DROP CONSTRAINT "execution_host_read_relays_transfer_ck";--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD COLUMN "attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD COLUMN "window_index" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD COLUMN "window_offset" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD COLUMN "window_length" integer;--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD COLUMN "window_sha256" text;--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD COLUMN "window_state" text DEFAULT 'single' NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD COLUMN "window_expires_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "execution_host_read_relays_active_slots_idx" ON "execution_host_read_relays" USING btree ("host_id","expires_at") WHERE "execution_host_read_relays"."state" IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX "execution_host_read_relays_window_dispatch_idx" ON "execution_host_read_relays" USING btree ("owner_gateway_id","window_expires_at") WHERE "execution_host_read_relays"."state" = 'running' AND "execution_host_read_relays"."window_state" = 'window_ready';--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD CONSTRAINT "execution_host_read_relays_transfer_ck" CHECK ((
      "execution_host_read_relays"."window_state" IN ('single', 'awaiting_producer', 'window_ready', 'window_claimed', 'awaiting_final_reply')
      AND "execution_host_read_relays"."window_index" BETWEEN 0 AND 3
      AND "execution_host_read_relays"."window_offset" >= 0
      AND ("execution_host_read_relays"."window_length" IS NULL OR "execution_host_read_relays"."window_length" BETWEEN 0 AND 8388608)
      AND ("execution_host_read_relays"."window_length" IS NULL) = ("execution_host_read_relays"."window_sha256" IS NULL)
      AND ("execution_host_read_relays"."window_sha256" IS NULL OR "execution_host_read_relays"."window_sha256" ~ '^[a-f0-9]{64}$')
      AND ("execution_host_read_relays"."window_expires_at" IS NULL OR "execution_host_read_relays"."window_expires_at" <= "execution_host_read_relays"."expires_at")
      AND ("execution_host_read_relays"."transfer_bytes" IS NULL OR octet_length("execution_host_read_relays"."transfer_bytes") <= 8388608)
      AND (
        (
          "execution_host_read_relays"."window_state" = 'single'
          AND "execution_host_read_relays"."attempt_id" IS NULL
          AND "execution_host_read_relays"."window_index" = 0
          AND "execution_host_read_relays"."window_offset" = 0
          AND "execution_host_read_relays"."window_length" IS NULL
          AND "execution_host_read_relays"."window_sha256" IS NULL
          AND "execution_host_read_relays"."window_expires_at" IS NULL
          AND (
            "execution_host_read_relays"."transfer_bytes" IS NULL OR (
              (("execution_host_read_relays"."request"->>'operation' = 'openRuntimeObjectContent' AND "execution_host_read_relays"."state" IN ('running', 'done'))
                OR ("execution_host_read_relays"."request"->>'operation' = 'uploadRuntimeObject' AND "execution_host_read_relays"."state" IN ('queued', 'running')))
              AND octet_length("execution_host_read_relays"."transfer_bytes")::text = "execution_host_read_relays"."request"->'transfer'->>'length'
            ) IS TRUE
          )
          AND (NOT "execution_host_read_relays"."transfer_claimed" OR (
            "execution_host_read_relays"."state" = 'running'
            AND (("execution_host_read_relays"."request"->>'operation' = 'openRuntimeObjectContent' AND "execution_host_read_relays"."transfer_bytes" IS NULL)
              OR ("execution_host_read_relays"."request"->>'operation' = 'uploadRuntimeObject' AND "execution_host_read_relays"."transfer_bytes" IS NOT NULL))
          ) IS TRUE)
        )
        OR (
          "execution_host_read_relays"."window_state" IN ('awaiting_producer', 'window_ready', 'window_claimed', 'awaiting_final_reply')
          AND "execution_host_read_relays"."request"->>'operation' = 'uploadRuntimeObject'
          AND "execution_host_read_relays"."attempt_id" IS NOT NULL
          AND (
            (
              "execution_host_read_relays"."state" IN ('queued', 'running')
              AND (
                ("execution_host_read_relays"."window_state" IN ('window_ready', 'window_claimed')
                  AND "execution_host_read_relays"."transfer_bytes" IS NOT NULL
                  AND "execution_host_read_relays"."window_length" IS NOT NULL
                  AND octet_length("execution_host_read_relays"."transfer_bytes") = "execution_host_read_relays"."window_length")
                OR ("execution_host_read_relays"."window_state" IN ('awaiting_producer', 'awaiting_final_reply')
                  AND "execution_host_read_relays"."transfer_bytes" IS NULL)
              )
              AND "execution_host_read_relays"."transfer_claimed" = ("execution_host_read_relays"."window_state" = 'window_claimed')
            )
            OR (
              "execution_host_read_relays"."state" IN ('done', 'failed')
              AND "execution_host_read_relays"."transfer_bytes" IS NULL
              AND NOT "execution_host_read_relays"."transfer_claimed"
            )
          )
        )
      )
    ) IS TRUE) NOT VALID;--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" VALIDATE CONSTRAINT "execution_host_read_relays_transfer_ck";