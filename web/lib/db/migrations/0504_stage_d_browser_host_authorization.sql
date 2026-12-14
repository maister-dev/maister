CREATE TABLE "execution_host_browser_authorizations" (
	"id" text PRIMARY KEY NOT NULL,
	"instance_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"public_launch_ref" text NOT NULL,
	"host_key" text NOT NULL,
	"store_id" text NOT NULL,
	"public_key" text NOT NULL,
	"key_fingerprint" text NOT NULL,
	"display_label" text NOT NULL,
	"platform" text NOT NULL,
	"arch" text NOT NULL,
	"protocol_version" integer NOT NULL,
	"display_digest" text NOT NULL,
	"request_digest" text NOT NULL,
	"discovery_at" timestamp with time zone NOT NULL,
	"policy_revision" bigint NOT NULL,
	"presentation_mode" text NOT NULL,
	"presentation_generation" integer DEFAULT 1 NOT NULL,
	"launch_generation" text,
	"loopback_port" integer,
	"user_code_lookup_digest" text,
	"state" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"browser_cookie_digest" text,
	"session_binding_digest" text,
	"decision_nonce_digest" text,
	"decision_witness_digest" text,
	"reviewed_by_user_id" text,
	"reviewed_account_security_revision" bigint,
	"approved_by_user_id" text,
	"approved_account_security_revision" bigint,
	"approved_at" timestamp with time zone,
	"committed_host_id" text,
	"committed_credential_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	"outcome_expires_at" timestamp with time zone,
	CONSTRAINT "execution_host_browser_authorizations_public_launch_ref_unique" UNIQUE("public_launch_ref"),
	CONSTRAINT "execution_host_browser_authorizations_committed_host_id_unique" UNIQUE("committed_host_id"),
	CONSTRAINT "execution_host_browser_authorizations_committed_credential_id_unique" UNIQUE("committed_credential_id"),
	CONSTRAINT "execution_host_browser_auth_attempt_uq" UNIQUE("instance_id","attempt_id"),
	CONSTRAINT "execution_host_browser_auth_presentation_ck" CHECK ((
      ("execution_host_browser_authorizations"."presentation_mode" = 'manual' AND "execution_host_browser_authorizations"."loopback_port" IS NULL AND "execution_host_browser_authorizations"."launch_generation" IS NULL)
      OR ("execution_host_browser_authorizations"."presentation_mode" = 'loopback' AND "execution_host_browser_authorizations"."loopback_port" BETWEEN 1024 AND 65535 AND "execution_host_browser_authorizations"."launch_generation" IS NOT NULL)
    ) IS TRUE),
	CONSTRAINT "execution_host_browser_auth_values_ck" CHECK (
      "execution_host_browser_authorizations"."protocol_version" > 0 AND "execution_host_browser_authorizations"."policy_revision" > 0 AND "execution_host_browser_authorizations"."revision" > 0 AND "execution_host_browser_authorizations"."presentation_generation" > 0
      AND "execution_host_browser_authorizations"."platform" in ('darwin', 'linux', 'win32')
      AND "execution_host_browser_authorizations"."arch" in ('arm64', 'x64')
      AND char_length("execution_host_browser_authorizations"."display_label") BETWEEN 1 AND 128
      AND "execution_host_browser_authorizations"."expires_at" > "execution_host_browser_authorizations"."created_at"),
	CONSTRAINT "execution_host_browser_auth_state_shape_ck" CHECK ((
      CASE WHEN "execution_host_browser_authorizations"."state" in ('pending', 'browser_bound', 'reviewing', 'approved') THEN
        "execution_host_browser_authorizations"."committed_host_id" IS NULL AND "execution_host_browser_authorizations"."committed_credential_id" IS NULL AND "execution_host_browser_authorizations"."settled_at" IS NULL
        AND ("execution_host_browser_authorizations"."state" NOT IN ('browser_bound','reviewing') OR "execution_host_browser_authorizations"."browser_cookie_digest" IS NOT NULL)
        AND ("execution_host_browser_authorizations"."state" NOT IN ('reviewing','approved') OR ("execution_host_browser_authorizations"."reviewed_by_user_id" IS NOT NULL
          AND "execution_host_browser_authorizations"."reviewed_account_security_revision" IS NOT NULL AND "execution_host_browser_authorizations"."session_binding_digest" IS NOT NULL))
        AND ("execution_host_browser_authorizations"."state" <> 'approved' OR ("execution_host_browser_authorizations"."reviewed_by_user_id" = "execution_host_browser_authorizations"."approved_by_user_id"
          AND "execution_host_browser_authorizations"."reviewed_account_security_revision" = "execution_host_browser_authorizations"."approved_account_security_revision"
          AND "execution_host_browser_authorizations"."approved_at" IS NOT NULL AND "execution_host_browser_authorizations"."decision_witness_digest" IS NOT NULL))
      WHEN "execution_host_browser_authorizations"."state" = 'committed' THEN
        "execution_host_browser_authorizations"."committed_host_id" IS NOT NULL AND "execution_host_browser_authorizations"."committed_credential_id" IS NOT NULL
        AND "execution_host_browser_authorizations"."approved_by_user_id" IS NOT NULL AND "execution_host_browser_authorizations"."settled_at" IS NOT NULL
        AND "execution_host_browser_authorizations"."user_code_lookup_digest" IS NULL AND "execution_host_browser_authorizations"."browser_cookie_digest" IS NULL
        AND "execution_host_browser_authorizations"."session_binding_digest" IS NULL AND "execution_host_browser_authorizations"."decision_nonce_digest" IS NULL AND "execution_host_browser_authorizations"."decision_witness_digest" IS NULL
      WHEN "execution_host_browser_authorizations"."state" in ('rejected', 'cancelled', 'expired', 'policy_invalid') THEN
        "execution_host_browser_authorizations"."committed_host_id" IS NULL AND "execution_host_browser_authorizations"."committed_credential_id" IS NULL AND "execution_host_browser_authorizations"."settled_at" IS NOT NULL
        AND "execution_host_browser_authorizations"."user_code_lookup_digest" IS NULL AND "execution_host_browser_authorizations"."browser_cookie_digest" IS NULL
        AND "execution_host_browser_authorizations"."session_binding_digest" IS NULL AND "execution_host_browser_authorizations"."decision_nonce_digest" IS NULL AND "execution_host_browser_authorizations"."decision_witness_digest" IS NULL
      ELSE false END
    ) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "execution_host_browser_candidates" (
	"id" text PRIMARY KEY NOT NULL,
	"authorization_id" text NOT NULL,
	"launch_generation" text NOT NULL,
	"cookie_digest" text NOT NULL,
	"public_challenge" text NOT NULL,
	"loopback_port" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"bound_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "execution_host_browser_candidates_cookie_digest_unique" UNIQUE("cookie_digest"),
	CONSTRAINT "execution_host_browser_candidates_public_challenge_unique" UNIQUE("public_challenge"),
	CONSTRAINT "execution_host_browser_candidates_loopback_port_ck" CHECK ("execution_host_browser_candidates"."loopback_port" BETWEEN 1024 AND 65535)
);
--> statement-breakpoint
CREATE TABLE "execution_host_browser_rate_limits" (
	"bucket_kind" text NOT NULL,
	"bucket_key_hash" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"hits" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "execution_host_browser_rate_limits_bucket_kind_bucket_key_hash_window_start_pk" PRIMARY KEY("bucket_kind","bucket_key_hash","window_start"),
	CONSTRAINT "execution_host_browser_rate_limits_hits_ck" CHECK ("execution_host_browser_rate_limits"."hits" > 0)
);
--> statement-breakpoint
ALTER TABLE "execution_host_challenges" DROP CONSTRAINT "execution_host_challenges_action_ck";--> statement-breakpoint
ALTER TABLE "execution_host_instances" ADD COLUMN "personal_registration_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_host_instances" ADD COLUMN "personal_registration_policy_revision" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_host_instances" ADD COLUMN "personal_registration_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "execution_host_instances" ADD COLUMN "personal_registration_updated_by_user_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "account_security_revision" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_host_browser_authorizations" ADD CONSTRAINT "execution_host_browser_authorizations_instance_id_execution_host_instances_instance_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."execution_host_instances"("instance_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_browser_authorizations" ADD CONSTRAINT "execution_host_browser_authorizations_reviewed_by_user_id_users_id_fk" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_browser_authorizations" ADD CONSTRAINT "execution_host_browser_authorizations_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_browser_authorizations" ADD CONSTRAINT "execution_host_browser_authorizations_committed_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("committed_host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_browser_authorizations" ADD CONSTRAINT "execution_host_browser_authorizations_committed_credential_id_execution_host_credentials_id_fk" FOREIGN KEY ("committed_credential_id") REFERENCES "public"."execution_host_credentials"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_browser_candidates" ADD CONSTRAINT "execution_host_browser_candidates_authorization_id_execution_host_browser_authorizations_id_fk" FOREIGN KEY ("authorization_id") REFERENCES "public"."execution_host_browser_authorizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_host_browser_auth_code_uq" ON "execution_host_browser_authorizations" USING btree ("user_code_lookup_digest") WHERE "execution_host_browser_authorizations"."state" in ('pending', 'browser_bound', 'reviewing') AND "execution_host_browser_authorizations"."user_code_lookup_digest" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "execution_host_browser_auth_active_exp_idx" ON "execution_host_browser_authorizations" USING btree ("expires_at","id") WHERE "execution_host_browser_authorizations"."state" in ('pending', 'browser_bound', 'reviewing', 'approved');--> statement-breakpoint
CREATE INDEX "execution_host_browser_auth_tombstone_idx" ON "execution_host_browser_authorizations" USING btree ("settled_at","id") WHERE "execution_host_browser_authorizations"."state" in ('rejected', 'cancelled', 'expired', 'policy_invalid');--> statement-breakpoint
CREATE INDEX "execution_host_browser_candidates_generation_idx" ON "execution_host_browser_candidates" USING btree ("authorization_id","launch_generation");--> statement-breakpoint
CREATE INDEX "execution_host_browser_candidates_expiration_idx" ON "execution_host_browser_candidates" USING btree ("expires_at","id");--> statement-breakpoint
CREATE INDEX "execution_host_browser_rate_limits_expiry_idx" ON "execution_host_browser_rate_limits" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "execution_host_instances" ADD CONSTRAINT "execution_host_instances_personal_registration_updated_by_user_id_users_id_fk" FOREIGN KEY ("personal_registration_updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_challenges" ADD CONSTRAINT "execution_host_challenges_action_ck" CHECK ("execution_host_challenges"."action" in ('enroll', 'recoverEnrollment', 'authenticate', 'beginRotation', 'confirmRotation', 'recoverRotation', 'unpair', 'browserBegin', 'browserBind', 'browserStatus', 'browserComplete', 'browserCancel'));--> statement-breakpoint
ALTER TABLE "execution_host_instances" ADD CONSTRAINT "execution_host_instances_personal_policy_revision_ck" CHECK ("execution_host_instances"."personal_registration_policy_revision" > 0);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_account_security_revision_ck" CHECK ("users"."account_security_revision" > 0);
--> statement-breakpoint
CREATE FUNCTION users_bump_account_security_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.account_status, NEW.role, NEW.must_change_password, NEW.password_hash IS NULL)
    IS DISTINCT FROM ROW(OLD.account_status, OLD.role, OLD.must_change_password, OLD.password_hash IS NULL)
  THEN
    NEW.account_security_revision := OLD.account_security_revision + 1;
  ELSE
    NEW.account_security_revision := OLD.account_security_revision;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER users_bump_account_security_revision_trg
BEFORE UPDATE ON users
FOR EACH ROW EXECUTE FUNCTION users_bump_account_security_revision();
--> statement-breakpoint
CREATE FUNCTION execution_host_browser_auth_preserve_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id, NEW.instance_id, NEW.attempt_id, NEW.host_key, NEW.store_id,
      NEW.public_key, NEW.key_fingerprint, NEW.display_label, NEW.platform, NEW.arch,
      NEW.protocol_version, NEW.display_digest, NEW.request_digest, NEW.discovery_at,
      NEW.policy_revision, NEW.created_at, NEW.expires_at)
    IS DISTINCT FROM ROW(OLD.id, OLD.instance_id, OLD.attempt_id, OLD.host_key, OLD.store_id,
      OLD.public_key, OLD.key_fingerprint, OLD.display_label, OLD.platform, OLD.arch,
      OLD.protocol_version, OLD.display_digest, OLD.request_digest, OLD.discovery_at,
      OLD.policy_revision, OLD.created_at, OLD.expires_at)
  THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      CONSTRAINT = 'execution_host_browser_auth_immutable',
      MESSAGE = 'browser authorization identity and deadline are immutable';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER execution_host_browser_auth_preserve_identity_trg
BEFORE UPDATE ON execution_host_browser_authorizations
FOR EACH ROW EXECUTE FUNCTION execution_host_browser_auth_preserve_identity();
