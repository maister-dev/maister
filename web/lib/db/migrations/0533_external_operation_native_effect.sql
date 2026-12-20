SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE INDEX "external_operations_native" ON "external_operations" USING btree ("native_receipt_id","operation_kind") WHERE "external_operations"."native_receipt_id" IS NOT NULL;