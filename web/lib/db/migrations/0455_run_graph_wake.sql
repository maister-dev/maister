-- Notify only the owning Run. PostgreSQL coalesces identical notifications per transaction.
CREATE FUNCTION public.maister_run_graph_wake() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous_run text;
  current_run text;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF OLD.run_kind = 'flow' THEN previous_run := OLD.id; END IF;
    IF NEW.run_kind = 'flow' THEN current_run := NEW.id; END IF;
  ELSIF TG_TABLE_NAME = 'run_waits' THEN
    IF OLD.state = 'open' THEN previous_run := OLD.run_id; END IF;
    IF NEW.state = 'open' THEN current_run := NEW.run_id; END IF;
  ELSE
    previous_run := OLD.run_id;
    current_run := NEW.run_id;
  END IF;

  IF previous_run IS NOT NULL AND previous_run IS DISTINCT FROM current_run THEN
    PERFORM pg_notify('maister_run_graph', json_build_object('runId', previous_run)::text);
  END IF;
  IF current_run IS NOT NULL THEN
    PERFORM pg_notify('maister_run_graph', json_build_object('runId', current_run)::text);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER graph_runs_lifecycle AFTER INSERT OR DELETE ON public.runs FOR EACH ROW
EXECUTE FUNCTION public.maister_run_graph_wake();
--> statement-breakpoint
CREATE TRIGGER graph_runs_change AFTER UPDATE OF id, run_kind, project_id, flow_id, flow_revision_id, status, current_step_id ON public.runs FOR EACH ROW
WHEN ((OLD.run_kind = 'flow' OR NEW.run_kind = 'flow')
  AND (OLD.id, OLD.run_kind, OLD.project_id, OLD.flow_id, OLD.flow_revision_id, OLD.status, OLD.current_step_id)
    IS DISTINCT FROM (NEW.id, NEW.run_kind, NEW.project_id, NEW.flow_id, NEW.flow_revision_id, NEW.status, NEW.current_step_id))
EXECUTE FUNCTION public.maister_run_graph_wake();
--> statement-breakpoint
CREATE TRIGGER graph_attempts_lifecycle AFTER INSERT OR DELETE ON public.node_attempts FOR EACH ROW
EXECUTE FUNCTION public.maister_run_graph_wake();
--> statement-breakpoint
CREATE TRIGGER graph_attempts_change AFTER UPDATE OF run_id, node_id, node_type, attempt, status, auto_retry ON public.node_attempts FOR EACH ROW
WHEN ((OLD.run_id, OLD.node_id, OLD.node_type, OLD.attempt, OLD.status, OLD.auto_retry)
  IS DISTINCT FROM (NEW.run_id, NEW.node_id, NEW.node_type, NEW.attempt, NEW.status, NEW.auto_retry))
EXECUTE FUNCTION public.maister_run_graph_wake();
--> statement-breakpoint
CREATE TRIGGER graph_gates_lifecycle AFTER INSERT OR DELETE ON public.gate_results FOR EACH ROW
EXECUTE FUNCTION public.maister_run_graph_wake();
--> statement-breakpoint
CREATE TRIGGER graph_gates_change AFTER UPDATE OF id, run_id, node_attempt_id, mode, status, created_at ON public.gate_results FOR EACH ROW
WHEN ((OLD.id, OLD.run_id, OLD.node_attempt_id, OLD.mode, OLD.status, OLD.created_at)
  IS DISTINCT FROM (NEW.id, NEW.run_id, NEW.node_attempt_id, NEW.mode, NEW.status, NEW.created_at))
EXECUTE FUNCTION public.maister_run_graph_wake();
--> statement-breakpoint
CREATE TRIGGER graph_waits_insert AFTER INSERT ON public.run_waits FOR EACH ROW WHEN (NEW.state = 'open')
EXECUTE FUNCTION public.maister_run_graph_wake();
--> statement-breakpoint
CREATE TRIGGER graph_waits_delete AFTER DELETE ON public.run_waits FOR EACH ROW WHEN (OLD.state = 'open')
EXECUTE FUNCTION public.maister_run_graph_wake();
--> statement-breakpoint
CREATE TRIGGER graph_waits_change AFTER UPDATE OF project_id, run_id, node_attempt_id, state, condition_kind, condition, deadline_at ON public.run_waits FOR EACH ROW
WHEN ((OLD.state = 'open' OR NEW.state = 'open')
  AND (OLD.project_id, OLD.run_id, OLD.node_attempt_id, OLD.state, OLD.condition_kind, OLD.condition->'parameters'->>'name', OLD.deadline_at)
    IS DISTINCT FROM (NEW.project_id, NEW.run_id, NEW.node_attempt_id, NEW.state, NEW.condition_kind, NEW.condition->'parameters'->>'name', NEW.deadline_at))
EXECUTE FUNCTION public.maister_run_graph_wake();
