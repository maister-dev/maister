CREATE TABLE "execution_host_delivery_nonces" (
	"session_id" text NOT NULL,
	"nonce" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "execution_host_delivery_nonces_session_id_nonce_pk" PRIMARY KEY("session_id","nonce")
);
--> statement-breakpoint
CREATE INDEX "execution_host_delivery_nonces_expiry_idx" ON "execution_host_delivery_nonces" USING btree ("expires_at");