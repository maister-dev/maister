SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- FK SET NULL and older writers must invalidate existing binding reviews.
CREATE FUNCTION advance_agent_link_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.link_revision := OLD.link_revision + 1;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER agent_link_writer_revision
BEFORE UPDATE ON agent_project_links
FOR EACH ROW EXECUTE FUNCTION advance_agent_link_revision();
