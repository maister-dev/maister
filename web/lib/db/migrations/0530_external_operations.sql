SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "external_operations" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"integration_scope_key" text NOT NULL,
	"operation_kind" text NOT NULL,
	"operation_version" integer NOT NULL,
	"destination_key" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"actor_user_id" text,
	"project_id" text,
	"source_project_id" text,
	"status" text DEFAULT 'admitted' NOT NULL,
	"native_receipt_kind" text,
	"native_receipt_id" text,
	"http_status" integer,
	"projection" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "external_operations_identity" UNIQUE("integration_scope_key","operation_kind","operation_version","destination_key","idempotency_key"),
	CONSTRAINT "external_operations_shape" CHECK (
      "external_operations"."integration_scope_key" LIKE 'token:_%' AND "external_operations"."operation_version">0
      AND length("external_operations"."operation_kind") BETWEEN 1 AND 256 AND length("external_operations"."destination_key") BETWEEN 1 AND 512
      AND "external_operations"."idempotency_key" ~ '^v1:[0-9a-f]{64}$' AND "external_operations"."request_digest" ~ '^[0-9a-f]{64}$'
      AND ("external_operations"."native_receipt_kind" IS NULL)=("external_operations"."native_receipt_id" IS NULL)
      AND ("external_operations"."http_status" IS NULL OR "external_operations"."http_status" BETWEEN 200 AND 599)
      AND ("external_operations"."projection" IS NULL OR (jsonb_typeof("external_operations"."projection")='object' AND octet_length("external_operations"."projection"::text)<=4096))
      AND "external_operations"."status" IN ('admitted','pending','succeeded','refused','unknown','expired')
      AND ("external_operations"."expires_at" IS NOT NULL)=("external_operations"."status" IN ('succeeded','refused'))
      AND ("external_operations"."status"<>'expired' OR ("external_operations"."native_receipt_id" IS NULL AND "external_operations"."projection" IS NULL AND "external_operations"."http_status" IS NULL))
      AND ("external_operations"."status"<>'succeeded' OR "external_operations"."native_receipt_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "external_operations_expiry" ON "external_operations" USING btree ("expires_at","id") WHERE "external_operations"."expires_at" IS NOT NULL;