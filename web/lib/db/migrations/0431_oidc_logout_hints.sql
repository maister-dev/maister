CREATE TABLE "oidc_logout_hints" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"provider_account_id" text NOT NULL,
	"issuer" text NOT NULL,
	"encrypted_id_token" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "oidc_logout_hints" ADD CONSTRAINT "oidc_logout_hints_account_fk" FOREIGN KEY ("provider","provider_account_id") REFERENCES "public"."accounts"("provider","provider_account_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oidc_logout_hints_account_idx" ON "oidc_logout_hints" USING btree ("provider","provider_account_id");--> statement-breakpoint
CREATE INDEX "oidc_logout_hints_expires_idx" ON "oidc_logout_hints" USING btree ("expires_at");