CREATE TABLE "chunked_recordings" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"intent_key" text NOT NULL,
	"name" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"sha256" text NOT NULL,
	"manifest_digest" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chunked_recordings_run_intent_uq" UNIQUE("run_id","intent_key"),
	CONSTRAINT "chunked_recordings_run_id_uq" UNIQUE("run_id","id"),
	CONSTRAINT "chunked_recordings_seal_check" CHECK ("chunked_recordings"."generation" = 1 and "chunked_recordings"."size_bytes" > 8388608
    and "chunked_recordings"."size_bytes" <= 262144000 and "chunked_recordings"."sha256" ~ '^[a-f0-9]{64}$' and "chunked_recordings"."manifest_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "recording_chunks" (
	"run_id" text NOT NULL,
	"recording_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"publication_id" text NOT NULL,
	"generation" integer NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" integer NOT NULL,
	CONSTRAINT "recording_chunks_recording_id_ordinal_pk" PRIMARY KEY("recording_id","ordinal"),
	CONSTRAINT "recording_chunks_seal_check" CHECK ("recording_chunks"."ordinal" between 0 and 63 and "recording_chunks"."generation" > 0
    and "recording_chunks"."size_bytes" between 1 and 4194304 and "recording_chunks"."sha256" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "chunked_recordings" ADD CONSTRAINT "chunked_recordings_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_chunks" ADD CONSTRAINT "recording_chunks_recording_fk" FOREIGN KEY ("run_id","recording_id") REFERENCES "public"."chunked_recordings"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_chunks" ADD CONSTRAINT "recording_chunks_publication_fk" FOREIGN KEY ("run_id","publication_id") REFERENCES "public"."media_publications"("run_id","id") ON DELETE cascade ON UPDATE no action;