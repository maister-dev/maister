-- Optional Brain tables share the main database and its scoped attention
-- channel. Indexing, embeddings and reinforcement counters do not notify.
CREATE TRIGGER attention_brain_proposals_wake
  AFTER INSERT OR DELETE OR UPDATE OF project_id, company_id, status, revision, draft, source_restrictions ON brain_proposals FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project_or_company');
--> statement-breakpoint
CREATE TRIGGER attention_brain_record_grants_wake
  AFTER INSERT OR DELETE OR UPDATE OF principal_type, principal_id, record_id, action, revoked_at ON brain_record_grants FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('grant');
--> statement-breakpoint
CREATE TRIGGER attention_brain_record_removed_wake
  AFTER DELETE ON brain_items FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_brain_record_access_wake
  AFTER UPDATE OF project_id, company_id, status, visibility, current_revision, source_restrictions ON brain_items FOR EACH ROW
  WHEN ((OLD.project_id, OLD.company_id, OLD.status, OLD.visibility, OLD.current_revision, OLD.source_restrictions) IS DISTINCT FROM (NEW.project_id, NEW.company_id, NEW.status, NEW.visibility, NEW.current_revision, NEW.source_restrictions))
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_brain_proposal_access_wake
  AFTER UPDATE OF project_id, company_id, source_restrictions ON brain_proposals FOR EACH ROW
  WHEN ((OLD.project_id, OLD.company_id, OLD.source_restrictions) IS DISTINCT FROM (NEW.project_id, NEW.company_id, NEW.source_restrictions))
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_brain_witness_removed_wake
  AFTER DELETE ON brain_evidence_witnesses FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
