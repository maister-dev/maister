CREATE TABLE "oidc_logout_jti_cache" (
	"provider" text NOT NULL,
	"jti" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "oidc_logout_jti_cache_provider_jti_pk" PRIMARY KEY("provider","jti")
);
--> statement-breakpoint
CREATE TABLE "oidc_logout_revocations" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"provider_account_id" text,
	"oidc_sid" text,
	"revoked_before" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oidc_logout_revocations_target_check" CHECK ("oidc_logout_revocations"."provider_account_id" IS NOT NULL OR "oidc_logout_revocations"."oidc_sid" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "issuer" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "provider_email" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "provider_username" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "last_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "synced_claims_summary" jsonb;--> statement-breakpoint
ALTER TABLE "project_members" ADD COLUMN "managed_by_provider" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "role_managed_by_provider" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_auth_provider" text;--> statement-breakpoint
CREATE INDEX "oidc_logout_jti_cache_expires_idx" ON "oidc_logout_jti_cache" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oidc_logout_revocations_sid_idx" ON "oidc_logout_revocations" USING btree ("provider","oidc_sid") WHERE "oidc_logout_revocations"."oidc_sid" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "oidc_logout_revocations_sub_idx" ON "oidc_logout_revocations" USING btree ("provider","provider_account_id","revoked_before") WHERE "oidc_logout_revocations"."provider_account_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "oidc_logout_revocations_expires_idx" ON "oidc_logout_revocations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "accounts_user_id_idx" ON "accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "project_members_managed_by_provider_idx" ON "project_members" USING btree ("user_id","managed_by_provider") WHERE "project_members"."managed_by_provider" IS NOT NULL;