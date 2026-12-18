# AI output repair and rework session persistence

**Status:** Designed ([ADR-247](../decisions/adr-247.md), forward-only PostgreSQL migration `0526_output_repair_and_rework_session.sql`).

This domain adds **zero** new PostgreSQL tables and requires **no** supervisor SQLite schema bump (SQLite stays at `HOST_STATE_SCHEMA_VERSION = 29`, reusing `command_receipts` and `workspaces.file_roots`). It extends `node_attempts` and `hitl_requests` with three nullable columns and tightens CHECK constraints using `NOT VALID` followed by `VALIDATE CONSTRAINT`.

The diagram shows how `node_attempts` and `hitl_requests` relate to `runs`, `execution_assignments`, `execution_commands`, `run_session_incarnations`, and `artifact_instances` for output repair and rework session selection.

```mermaid
erDiagram
    RUNS ||--o{ NODE_ATTEMPTS : executes
    RUNS ||--o{ HITL_REQUESTS : pauses_for
    RUNS ||--o{ EXECUTION_ASSIGNMENTS : binds
    EXECUTION_ASSIGNMENTS |o--o{ NODE_ATTEMPTS : owns
    RUN_SESSION_INCARNATIONS |o--o{ EXECUTION_COMMANDS : runs
    NODE_ATTEMPTS ||--o{ ARTIFACT_INSTANCES : publishes
    NODE_ATTEMPTS {
        text id PK
        text run_id FK
        text execution_assignment_id FK
        int action_prompt_ordinal
        jsonb action_resume
        jsonb output_repair
        jsonb output_repair_snapshot
    }
    HITL_REQUESTS {
        text id PK
        text run_id FK
        text session_policy
    }
    EXECUTION_COMMANDS {
        text id PK
        text run_id FK
        text logical_operation_key
        text transport_state
    }
    RUN_SESSION_INCARNATIONS {
        text id PK
        text run_session_id FK
        text execution_assignment_id FK
        text acp_session_id
        text state
    }
    ARTIFACT_INSTANCES {
        text id PK
        text node_attempt_id FK
        text runtime_object_id
        text validity
    }
```

## Column and constraint summary (migration `0526`)

- **`node_attempts.output_repair` (`jsonb`, nullable):** Public-safe compact repair ledger (`node_attempts_output_repair_check`). Enforces `schemaVersion = 1`, `status IN ('pending','running','repaired','exhausted','session_unavailable','non_recoverable','cancelled')`, integer `maxTurns` and `usedTurns` in `0..5`, `usedTurns <= maxTurns`, `originalFailure` object, `rounds` array with `jsonb_array_length(rounds) = usedTurns`, and `pg_column_size(output_repair) <= 65536`. Full prompt text is never stored here (worst-case size `~41 KiB` at 5 rounds × 25 deficiencies × 160-char summaries).
- **`node_attempts.output_repair_snapshot` (`jsonb`, nullable):** Private ephemeral working state (`node_attempts_output_repair_snapshot_check`). Enforces `schemaVersion = 1` and restricts top-level keys to `{ schemaVersion, validStructuredOutput, workspaceFileBaseline, pendingPrompt, pendingVerification }`. Cleared (`pendingPrompt` and `pendingVerification` set to `null`) on terminal closure and omitted from `getRunTimeline`.
- **`node_attempts.action_resume` (`jsonb`, existing):** `node_attempts_action_resume_check` retains all 7 existing `kind` branches verbatim and adds `kind = 'output_repair'` requiring `action_prompt_ordinal > 0`, `round` in `1..5`, `sourceIncarnationId` (1..128 chars), lowercase 64-hex `promptSha256`, `onSessionUnavailable IN ('fail','new_session')`, `workspacePreserved = true`, `dispatchMode IN ('live_reuse','session_resume','fresh_fallback')`, optional 64-hex `fallbackPromptSha256` (mandatory alongside `onSessionUnavailable = 'new_session'` when `dispatchMode = 'fresh_fallback'`), and the shared envelope checks (`sourceCommandId`, `sourceAssignmentId`, `assignmentId = execution_assignment_id`, `promptOrdinal = action_prompt_ordinal`, `resumeSessionId`).
- **`hitl_requests.session_policy` (`text`, nullable):** `hitl_requests_session_policy_check` enforces `NULL` or `IN ('resume', 'new_session')`.
- **Indexes and writer guards:** Existing `node_attempts` PK and `node_attempts_run_idx` cover all lookups. Migration `0525`'s `execution_runtime_objects_scratch_input_writer_trg` is already satisfied by `declareWriterCapability()`; neither `node_attempts` nor `hitl_requests` has blocking writer-guard triggers in `0525`.

[Consolidated ERD](erd.dbml) · [AI output repair](../system-analytics/ai-output-repair.md) · [AI output verification](../system-analytics/ai-output-verification.md) · [Rework session selection](../system-analytics/rework-session-selection.md) · [Migration rules](../../web/lib/db/README.md)
