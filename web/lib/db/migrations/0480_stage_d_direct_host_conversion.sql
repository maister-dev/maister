ALTER TABLE "execution_host_invitations" ADD COLUMN "direct_conversion" jsonb;--> statement-breakpoint
ALTER TABLE "execution_host_invitations" ADD CONSTRAINT "execution_host_invitations_direct_conversion_ck" CHECK (
      "execution_host_invitations"."direct_conversion" IS NULL OR ("execution_host_invitations"."owner_user_id" IS NULL
        AND jsonb_typeof("execution_host_invitations"."direct_conversion") = 'object'
        AND octet_length("execution_host_invitations"."direct_conversion"::text) <= 2048
        AND "execution_host_invitations"."direct_conversion" ?& ARRAY['hostKey','storeId','streamId','acknowledgedThrough','publicKey'])
    );