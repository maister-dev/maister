CREATE TABLE "execution_host_run_token_grants" (
	"token_id" text PRIMARY KEY NOT NULL,
	"host_id" text NOT NULL,
	"project_id" text NOT NULL,
	"grant_revision" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "execution_host_run_token_grants" ADD CONSTRAINT "execution_host_run_token_grants_token_id_project_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."project_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_run_token_grants" ADD CONSTRAINT "execution_host_run_token_grants_grant_fk" FOREIGN KEY ("host_id","project_id","grant_revision") REFERENCES "public"."execution_host_project_grants"("host_id","project_id","revision") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE FUNCTION guard_execution_host_run_token_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' OR NOT EXISTS (
    SELECT 1 FROM project_tokens token
    JOIN runs execution ON execution.id = token.bound_run_id AND execution.project_id = token.project_id
    JOIN execution_assignments assignment ON assignment.id = execution.execution_assignment_id
      AND assignment.run_id = execution.id AND assignment.state = 'active'
    JOIN execution_host_project_grants grant_row ON grant_row.host_id = assignment.execution_host_id
      AND grant_row.project_id = token.project_id AND grant_row.revision = NEW.grant_revision
    WHERE token.id = NEW.token_id AND token.project_id = NEW.project_id
      AND assignment.execution_host_id = NEW.host_id AND grant_row.revoked_at IS NULL
      AND grant_row.applied_at IS NOT NULL AND grant_row.binding_ack_action = 'install'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'execution_host_run_token_grant_owner',
      MESSAGE = 'A Run token requires its assigned host and applied immutable project grant';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER execution_host_run_token_grant_owner
  BEFORE INSERT OR UPDATE ON execution_host_run_token_grants
  FOR EACH ROW EXECUTE FUNCTION guard_execution_host_run_token_grant();
