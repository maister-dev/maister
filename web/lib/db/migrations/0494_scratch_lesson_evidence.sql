CREATE TABLE "scratch_lesson_source_audiences" (
	"run_id" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"digest" text NOT NULL,
	"visibility" text NOT NULL,
	CONSTRAINT "scratch_lesson_source_audiences_run_id_source_kind_source_id_pk" PRIMARY KEY("run_id","source_kind","source_id"),
	CONSTRAINT "scratch_lesson_source_audience_shape" CHECK ("scratch_lesson_source_audiences"."source_kind" IN ('message','result') AND "scratch_lesson_source_audiences"."visibility" IN ('private','project') AND "scratch_lesson_source_audiences"."digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_receipts" ADD COLUMN "candidate" jsonb;--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_receipts" ADD COLUMN "lease_token" text;--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_receipts" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_receipts" ADD COLUMN "generated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "personal_lesson_processed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scratch_lesson_source_audiences" ADD CONSTRAINT "scratch_lesson_source_audiences_run_id_scratch_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."scratch_runs"("run_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE FUNCTION public.maister_capture_scratch_lesson_audience() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  source_visibility text;
  identity text;
  text_body text;
  kind text;
BEGIN
  IF TG_TABLE_NAME = 'run_messages' THEN
    IF NEW.role NOT IN ('user','assistant') THEN RETURN NEW; END IF;
    kind := 'message';
    identity := NEW.id;
    text_body := NEW.content;
  ELSE
    IF NEW.validity <> 'valid' THEN RETURN NEW; END IF;
    kind := 'result';
    identity := NEW.revision::text;
    text_body := NEW.value::text;
  END IF;

  SELECT s.visibility INTO source_visibility FROM public.scratch_runs s
  WHERE s.run_id=NEW.run_id FOR SHARE;
  IF source_visibility IS NULL OR text_body IS NULL THEN RETURN NEW; END IF;

  INSERT INTO public.scratch_lesson_source_audiences(run_id,source_kind,source_id,digest,visibility)
  VALUES (NEW.run_id,kind,identity,encode(sha256(convert_to(text_body,'UTF8')),'hex'),source_visibility)
  ON CONFLICT (run_id,source_kind,source_id) DO UPDATE SET digest=excluded.digest
  WHERE scratch_lesson_source_audiences.visibility=excluded.visibility;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER maister_capture_scratch_message_audience
AFTER INSERT OR UPDATE OF content ON public.run_messages
FOR EACH ROW EXECUTE FUNCTION public.maister_capture_scratch_lesson_audience();
--> statement-breakpoint
CREATE TRIGGER maister_capture_scratch_result_audience
AFTER INSERT ON public.run_results
FOR EACH ROW EXECUTE FUNCTION public.maister_capture_scratch_lesson_audience();
--> statement-breakpoint
CREATE FUNCTION public.maister_retain_private_scratch_lesson_generation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.visibility='private' AND NEW.personal_lesson_generation IS NULL
    AND OLD.dialog_status NOT IN ('Review','Done','Abandoned')
    AND NEW.dialog_status IN ('Review','Done','Abandoned') THEN
    SELECT c.personal_lesson_generation INTO NEW.personal_lesson_generation
    FROM public.librarian_conversations c
    WHERE c.user_id=NEW.created_by_user_id AND c.personal_lesson_enabled_at <= clock_timestamp()
    FOR SHARE;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER maister_retain_private_scratch_lesson_generation
BEFORE UPDATE OF dialog_status ON public.scratch_runs
FOR EACH ROW EXECUTE FUNCTION public.maister_retain_private_scratch_lesson_generation();
