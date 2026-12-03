ALTER TABLE "execution_host_read_relays" DROP CONSTRAINT "execution_host_read_relays_transfer_ck";--> statement-breakpoint
ALTER TABLE "execution_host_read_relays" ADD CONSTRAINT "execution_host_read_relays_transfer_ck" CHECK ((
      "execution_host_read_relays"."transfer_bytes" IS NULL OR (
        (("execution_host_read_relays"."request"->>'operation' = 'openRuntimeObjectContent' AND "execution_host_read_relays"."state" IN ('running', 'done'))
          OR ("execution_host_read_relays"."request"->>'operation' = 'uploadRuntimeObject' AND "execution_host_read_relays"."state" IN ('queued', 'running')))
        AND octet_length("execution_host_read_relays"."transfer_bytes") <= 8388608
        AND octet_length("execution_host_read_relays"."transfer_bytes")::text = "execution_host_read_relays"."request"->'transfer'->>'length'
      ) IS TRUE
    ) AND (NOT "execution_host_read_relays"."transfer_claimed" OR (
      "execution_host_read_relays"."state" = 'running'
      AND (("execution_host_read_relays"."request"->>'operation' = 'openRuntimeObjectContent' AND "execution_host_read_relays"."transfer_bytes" IS NULL)
        OR ("execution_host_read_relays"."request"->>'operation' = 'uploadRuntimeObject' AND "execution_host_read_relays"."transfer_bytes" IS NOT NULL))
    ) IS TRUE));