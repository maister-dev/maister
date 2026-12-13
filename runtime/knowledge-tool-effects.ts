/** Native facade effects are platform contracts, never model-supplied annotations. */
export const NATIVE_KNOWLEDGE_TOOL_EFFECTS = {
  assignment_get: "read",
  assignment_question_ask: "write",
  assignment_question_respond: "write",
  assignment_context_get: "read",
  assignment_context_update: "write",
  knowledge_search: "read",
  knowledge_get: "read",
  knowledge_folders: "read",
  knowledge_connections: "read",
  knowledge_result_get: "read",
  personal_memory_search: "read",
  personal_memory_get: "read",
  knowledge_evidence: "read",
  knowledge_conflicts: "read",
  knowledge_witness_get: "read",
  knowledge_proposal_get: "read",
  knowledge_proposals_list: "read",
  knowledge_capture_source: "write",
  knowledge_propose: "write",
  knowledge_decide: "write",
  knowledge_confirm: "write",
  proposal_reviews_list: "read",
  proposal_review_get: "read",
  proposal_review_decide: "write",
  personal_vault_list: "read",
  personal_vault_view: "read",
  personal_vault_revisions: "read",
  personal_vault_revision_get: "read",
  knowledge_revisions_list: "read",
} as const;

export const PERSONAL_KNOWLEDGE_TOOLS = [
  "proposal_reviews_list",
  "proposal_review_get",
  "proposal_review_decide",
  "personal_vault_list",
  "personal_vault_view",
  "personal_vault_revisions",
  "personal_vault_revision_get",
  "knowledge_revisions_list",
] as const;

export const PERSONAL_MEMORY_TOOLS = ["personal_memory_search", "personal_memory_get"] as const;

export function isNativeKnowledgeReadTool(name: string): boolean {
  return (
    Object.hasOwn(NATIVE_KNOWLEDGE_TOOL_EFFECTS, name) &&
    NATIVE_KNOWLEDGE_TOOL_EFFECTS[
      name as keyof typeof NATIVE_KNOWLEDGE_TOOL_EFFECTS
    ] === "read"
  );
}
