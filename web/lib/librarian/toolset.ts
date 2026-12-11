// ADR-186 / ADR-187: the librarian's tools — ONE list that feeds the
// instructions, the facade's `MAISTER_MCP_TOOLSET=librarian` listing (mirrored
// in `mcp/src/toolsets.ts`) and the supervisor L1 allow-list. The drift test
// imports the facade's copy and fails on any difference.
export const LIBRARIAN_TOOLSET = [
  "ask_human",
  "project_list",
  "project_get",
  "task_search",
  "work_list",
  "decisions_list",
  "activity_feed",
  "task_list",
  "task_get",
  "task_create",
  "task_statement_accept",
  "task_send_to_triage",
  "task_publish_excerpt",
  "clarification_request",
  "clarification_cancel",
  "clarification_list",
  "project_members_list",
  "task_update",
  "flow_list",
  "runner_list",
  "memory_recall",
  "knowledge_search",
  "knowledge_get",
  "knowledge_folders",
  "knowledge_connections",
  "knowledge_result_get",
  "personal_memory_search",
  "personal_memory_get",
  "knowledge_evidence",
  "knowledge_witness_get",
  "knowledge_conflicts",
  "knowledge_propose",
  "memory_propose",
  "agent_vault_list",
  "agent_vault_view",
  "agent_vault_search",
  "agent_vault_backlinks",
  "agent_vault_tags",
  "agent_vault_propose_edit",
  "run_launch",
  "task_launch",
  "task_launch_options",
  "task_launch_status",
  "task_launch_cancel",
  "task_launch_replace",
  "run_stop",
  "run_operator_message",
  "librarian_card_propose",
  "librarian_memory_remember",
  "librarian_history_search",
  "run_get",
  "run_activity",
  "readiness_get",
  "run_recover",
  "run_sync",
  "run_reopen",
  "hitl_list",
  "hitl_inbox",
  "comment_list",
  "comment_create",
  "relation_list",
  "relation_add",
  "relation_remove",
] as const;

export type LibrarianTool = (typeof LIBRARIAN_TOOLSET)[number];

/** The MCP server name the librarian's facade is attached under. */
export const LIBRARIAN_MCP_SERVER = "maister";

/** The ACP tool names the supervisor's L1 guard admits (`tools.allow`). */
export function librarianAllowedToolNames(): string[] {
  return LIBRARIAN_TOOLSET.map(
    (tool) => `mcp__${LIBRARIAN_MCP_SERVER}__${tool}`,
  );
}
