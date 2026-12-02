CREATE TABLE "media_shared_locations" (
	"publication_id" text NOT NULL,
	"live_publication_id" text,
	"profile_id" text NOT NULL,
	"prior_profile_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"object_id" text NOT NULL,
	"generation" integer NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"version_id" text,
	"state" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_shared_locations_publication_id_profile_id_pk" PRIMARY KEY("publication_id","profile_id"),
	CONSTRAINT "media_shared_locations_exact_seal_check" CHECK ("media_shared_locations"."generation" > 0 and "media_shared_locations"."size_bytes" between 0 and 26214400 and
      "media_shared_locations"."fingerprint" ~ '^[a-f0-9]{64}$' and "media_shared_locations"."sha256" ~ '^[a-f0-9]{64}$'
      and ("media_shared_locations"."live_publication_id" is null or "media_shared_locations"."live_publication_id" = "media_shared_locations"."publication_id")
      and ("media_shared_locations"."version_id" is null or length("media_shared_locations"."version_id") between 1 and 1024)
      and ("media_shared_locations"."state" not in ('available','retiring','retired') or "media_shared_locations"."version_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "media_publications" ADD COLUMN "storage_profile" text DEFAULT 'host-filesystem' NOT NULL;--> statement-breakpoint
ALTER TABLE "media_shared_locations" ADD CONSTRAINT "media_shared_locations_live_publication_id_media_publications_id_fk" FOREIGN KEY ("live_publication_id") REFERENCES "public"."media_publications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "media_shared_locations_generation_idx" ON "media_shared_locations" USING btree ("object_id","generation");--> statement-breakpoint
CREATE INDEX "media_shared_locations_next_attempt_idx" ON "media_shared_locations" USING btree ("next_attempt_at") WHERE "media_shared_locations"."state" <> 'retired';