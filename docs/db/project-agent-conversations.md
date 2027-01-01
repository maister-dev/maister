# Project agent work and conversation storage

**Implemented** under [ADR-258](../decisions/adr-258.md). This is the main
PostgreSQL lineage. The [work reader](../system-analytics/project-agent-work-history.md)
uses task activity. Only the [private conversation](../system-analytics/project-agent-conversations.md)
creates a new Run. A historical task or Run is a reference, never its parent.

These are the ownership edges. Each private turn has one Run. Ordinary
Runs have no private association.

```mermaid
erDiagram
  tasks ||--o{ task_activity : records
  projects ||--o{ project_agent_conversations : contains
  users ||--o{ project_agent_conversations : owns
  project_agent_conversations ||--|{ project_agent_conversation_turns : orders
  projects ||--o{ runs : scopes
  runs ||--o| project_agent_conversation_turns : executes
  project_agent_conversation_turns ||--o{ project_agent_conversation_change_receipts : confirms
  runs ||--o{ agent_memory_consultations : receives
  agent_memory_revisions ||--o{ agent_memory_consultations : identifies
  runs ||--o{ run_sessions : configures
```

## Assignment evidence

Implemented in [0572](../../web/lib/db/migrations/0572_agent_target_witness.sql).
The nullable `task_activity.agent_target_witness jsonb` stores only proven identities. The exact v1 shape
for a reassignment appears below. The project is the row's `project_id`.
A non-agent side is JSON null. Use both revisions from the same mutation.

```yaml
version: 1
previous: {agentId: "core:developer", linkId: link-a}
next: {agentId: "core:reviewer", linkId: link-b}
previousTargetRevision: 4
nextTargetRevision: 5
```

- Check `agent_target_witness IS NULL OR (valid_shape) IS TRUE`. Present
  values require an `execution_target_changed` event, exact keys,
  nonblank IDs, at least one agent side, and consecutive integer revisions
  starting at zero or higher. Match both payload revisions, target kinds
  and attachment IDs. Guard casts before using them.
- Require `maister.project_agent_work_history_writer = 'v1'` for new
  agent-side target transitions and their events. Check task and project
  identity and resolve the qualified agent for each attachment under the
  transaction's locks before deleting a link. Require the inserted event
  to consume the transaction-local pending task and revision pair. A
  savepoint rollback restores that pair. Verify both sides at commit.
  Reject missing events, forged sides, and changes to the bound identity,
  payload, time or witness. Keep task and project cascades.
- Unique `(task_id, nextTargetRevision)` on witnessed rows. For each
  present side index `(project_id, side.agentId, created_at DESC, id DESC)`.
  Migration [0580](../../web/lib/db/migrations/0580_guard_hardening_and_partial_indexes.sql)
  adds partial index `task_activity_unwitnessed_target_change_idx` on
  `(project_id, task_id, created_at DESC NULLS LAST, id DESC) WHERE event_kind = 'execution_target_changed' AND agent_target_witness IS NULL`
  for legacy unwitnessed lookup, denies direct deletion of unwitnessed
  `execution_target_changed` rows on live tasks while permitting `projects`
  cascade deletions even when `task_activity` cascades before `tasks`,
  requires `assert_agent_work_history_writer()` on any witnessed insert, and
  locks `tasks FOR SHARE` before `agent_project_links ORDER BY id FOR SHARE`.
  Keep internal witnesses outside public timeline payloads.
- An upgrade leaves existing unwitnessed activity unchanged. For example,
  a legacy assignment at revision 4 may lack a label. A subsequent clear
  records 4 → 5 while the old link can still prove its identity. Leave
  unrelated historical gaps unknown. A Flow-only package detach retains
  its existing null next target and single `targetRevision`.

## Private records

[0573](../../web/lib/db/migrations/0573_private_agent_conversations.sql) implements
the private pair and writer floor. The database freezes both the historical
profile and configuration on the Run and prevents replacement of its only
session. The [store](../../web/lib/agent-conversations/store.ts) inserts all
four records in the admission transaction.

Unless marked nullable, fields are required. IDs and opaque keys use text.
All times are `timestamptz`. Generate thread and Run IDs server-side
within the create-owner limit of 128 characters. A request key
matches `^[A-Za-z0-9_.:-]{8,128}$` and each digest is 64 lowercase hex
characters over canonical bytes. Use the same key format in the
[HTTP contract](../api/web.openapi.yaml).

| Table | Columns and constraints |
| --- | --- |
| `project_agent_conversations` | `id` PK, `project_id` FK projects CASCADE, `owner_user_id` FK users RESTRICT, `source_agent_id` and `agent_link_id` immutable historical identifiers without cascading catalog references, `creation_key`, `creation_digest`, `version bigint DEFAULT 1 CHECK (version >= 1)`, nullable `archived_at`, `created_at` and `updated_at` default now. |
| `project_agent_conversation_turns` | `run_id` PK and deferred FK to runs with NO ACTION, `conversation_id` FK to thread CASCADE, `ordinal integer` in 1–64, `request_key`, `request_digest`, nullable `prior_turn_run_id` and `retry_of_turn_run_id`, immutable versioned `request_envelope jsonb` (64 KiB), immutable `context_manifest jsonb`, nullable write-once `answer_payload jsonb` (16 KiB), `disposition`, nullable `stop_requested_at` and `stop_reason`, `queue_deadline_at`, nullable `exec_deadline_at`, `settled_at` and `released_at`, `created_at` default now. |
| `runs` | Nullable immutable `agent_conversation_id`. Deferred composite FK `(id, agent_conversation_id)` to turns `(run_id, conversation_id) MATCH SIMPLE ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED`. A null marker keeps existing Runs outside this relation. |

**Thread.** Unique `(owner_user_id, project_id, agent_link_id, creation_key)`.
Index `(owner_user_id, project_id, source_agent_id, updated_at DESC NULLS LAST, id DESC NULLS LAST)`. Authorize each original attachment independently.
Forbid identity or creation receipt changes and version regression. Advance
the version on every visible transition. Archive and reopen only while idle.
The live link must match at creation. Subsequent link deletion or catalog
removal can never transfer the thread or rewrite its historical keys.

**Turn.** Unique `(conversation_id, ordinal)`, `(conversation_id, request_key)`
and `(run_id, conversation_id)`. Both predecessor references use the same
thread and the referenced Run key as a composite FK. Check strictly earlier
ordinals. Serialize append under the thread lock. Permit at most one open
turn via unique `(conversation_id) WHERE released_at IS NULL`.
Index `(run_id) WHERE released_at IS NULL` for recovery.
Validate closed JSON shapes and byte limits before storing. Keep only
authorized source references, applied restrictions and revision proofs in
the manifest. Never duplicate transcripts, command bytes or raw sources.

For a [one-time exception](../system-analytics/project-agent-improvement.md#process-flows),
the immutable `request_envelope.scope` carries `taskException: true` with
the single task identifier. The scope parser rejects this member on a
general question, memory revision or comparison. An absent marker retains
the original meaning of all version 1 records. No backfill is needed.

**Outcome.** `queued` can become `running`, `cancelled` or `queue_expired`.
Claim sets the execution deadline. The stop and answer writers compete on
the same unresolved turn. Uncertain effects require `reconciliation_required`
until receipt resolution. Settle once as `answered`, `invalid_answer`,
`cancelled`, `queue_expired`, `exec_expired`, `failed` or `crashed`. Only a validated answer
can accompany `answered`. Terminal Run status, validity and release remain
independent. CAS `released_at` only after physical retirement and disposal or proven
non-allocation. Never revive or overwrite a settled turn.

**Run.** Require the entire private predicate to be true, including under
SQL null semantics. Use `run_kind='agent'`, `persistent=false`,
`agent_workspace='none'`, `flow_version='agent'`, `flow_revision='manual'`
and `activity_timestamp_provenance='launch'`. Require `project_id`,
`created_by_user_id`, `source_agent_id`, `agent_link_id`, `launched_at`,
`activity_sort_at` and `agent_activity_snapshot`. Leave `task_id`,
`flow_id`, `flow_revision_id`, `task_launch_intent_id`, `parent_run_id`,
`root_run_id`, `execution_role`, `primary_attempt_number`, `execution_witness`,
`result_contract`, `agent_event_claim_id`, `scheduled_launch_id` and
`evaluation_batch_item_id`, `retry_of_run_id`, `local_package_id`,
`delegation_snapshot`, `librarian_operation_id`, `agent_schedule_id`,
`scheduled_request_snapshot`, `trigger_event_id` and `trigger_payload` null.
Require `agent_kind='code_delivery'`, `trigger_source='manual'` and `agent_id=source_agent_id`
on insert. Only catalog deletion may clear `agent_id`. Allow Pending,
Running, Done, Failed, Crashed and Abandoned. Keep Review and HITL excluded.

Require active isolation admission, `isolation_capture_version=1` and
`isolation_decisions` with a single required `default` decision for the
frozen runner, current source revisions, `workspace='none'` in policy
and no workspace-command decision. Reject a missing or optional capture.

Enforce the pair using deferred constraint triggers on `runs`, turns and
`run_sessions` after insert, update and delete. Re-read final state for all
affected old and new Run IDs at commit. Each surviving private pair matches
thread, project, creator, source and attachment and has exactly one session
named `default`. Freeze its ID, Run, name and runner snapshot, including
against delete and reinsert while its Run survives. Preserve normal host
acknowledgements and the runner FK's SET NULL. Reject relabelling ordinary Runs,
marker removal, session reparenting and unilateral deletion. Project deletion
cascades down both ownership paths. Retire protected command evidence and
verify cleanup before removing the complete pair in one transaction.
For protected commands require the isolation binding to be retired and
compacted in the receipt retirement transaction. Reject deletion when
`compacted_at` is absent or differs from the receipt's `retired_at`.
The seven-day create-intent retention minimum gates purge. It does not
delay the next turn after physical retirement and workspace disposal.

## Writers and effects

Require `maister.project_agent_conversation_writer = 'v1'` on protected
writes alongside `maister.direct_task_assignment_writer = 'v1'` and
`maister.isolation_writer = 'v1'` for protected linked Runs.
Declare these and the history capability on pool, migration and
fixture connections. Keep unaffected legacy writes compatible. Writer
markers establish binary compatibility only. Recheck authorization at
each disclosure and effect.

Extend `execution_commands_create_intent_check` with the exact owner
`{variant: "project_agent_conversation", conversationId, turnRunId, promptOrdinal: 0}`.
Match `turnRunId` to the command Run and the key to
`project-agent-conversation-create:<turnRunId>:0`. Bind the assignment,
incarnation and private owner before create, prompt and acknowledgement.
Retain canonical prompt bytes only under existing command custody.

[0574](../../web/lib/db/migrations/0574_private_run_emissions.sql) suppresses
public notification references, activity, peek, attention,
inspector and Librarian wakes at their SQL producers. On delete check the
old marker or a surviving public parent. Missing parents emit nothing.
Execution event peek and inspector triggers check the new Run on insert
and update. Preserve internal scheduler signals.
[0575](../../web/lib/db/migrations/0575_private_conversation_wake.sql)
sends private wake identifiers on thread, user, membership, project and
link changes. These notifications carry no message or evidence text.
Reauthorize on replay independently of delivery.

**Lost response.** A new send commits the thread, turn, Pending Run,
placement and session before acknowledging. On disconnect retry the same
key, proof and body. Authorize the original scope before comparing digests.
Return the original IDs on equality even after expiry. A changed digest
conflicts. A new key requires fresh proof. If create already reached the
host, adopt the matching receipt. An ambiguous effect retains its fence.

## Confirmation and delivery receipts

The native review owners lack a per-turn retry key. A retrieved memory
revision alone cannot establish what the client received. Migrations
[0576](../../web/lib/db/migrations/0576_private_agent_change_receipts.sql),
[0577](../../web/lib/db/migrations/0577_agent_memory_consultations.sql),
and [0578](../../web/lib/db/migrations/0578_private_agent_change_receipts_immutable.sql)
record these facts independently. Migration 0578 requires the private
writer on receipt insertion and rejects updates and direct deletes. Only
the parent turn's cascade can remove the receipt.

[0579](../../web/lib/db/migrations/0579_private_agent_conversation_guards.sql)
checks the writer for every private command, including cancellation and
cleanup. It narrows wakeups to authority or version changes and invalidates
readers when an agent changes. It replaces the list and unreleased-turn
indexes above and adds reverse lookups by promotion proposal and by vault
and applied operation. Schedule a maintenance window for the transactional
index builds and trigger replacement. Quiesce writers before migration and
resume them together on the new version.

[0580](../../web/lib/db/migrations/0580_guard_hardening_and_partial_indexes.sql)
extends `private_agent_command_owner` and `guard_private_agent_command()` to
`BEFORE INSERT OR UPDATE OR DELETE ON execution_commands` so pre-`0573`
writers cannot mutate or delete private commands while preserving retirement
compaction (`retired_at IS NOT NULL AND create_intent IS NULL`), adds partial
indexes `task_activity_unwitnessed_target_change_idx` and
`runs_project_pending_idx`, hardens `guard_agent_target_activity()` and
`guard_agent_project_link_assignment_writer()`, and enforces monotonic
`tasks.target_revision` (`tasks_target_revision_monotonic`) in
`task_qualification_input_guard()`.

- `project_agent_conversation_change_receipts` holds `id` PK,
  `turn_run_id` and `conversation_id` as a composite FK to turns CASCADE,
  `request_key`, `action_kind`, `canonical_digest`, `source_closure`, nullable `base_revision_id`
  and `base_hash`, `destination_kind`, `destination_id`, nullable
  `destination_revision` and `created_at`. Unique `(turn_run_id, request_key)`.
  Commit the link with the native effect. Use the destination kind and
  ID index to authorize native review against the v1 source manifests,
  principal and original link. Keep private prose out of the closure.
  Deleting a private link leaves the native review decision intact.
- `agent_memory_consultations` has PK `(run_id, operation_key, item_ordinal)`
  with Run FK CASCADE and nonnegative ordinal. Store assignment ID, epoch,
  incarnation, turn and prompt command, `operation_kind` (`view` or
  `search`), vault, note and revision IDs, content digest, returned scope,
  bytes and digest, item count, whole-result and proof digests, delivery
  receipt and timestamp. The revision FK restricts deletion. Bind the
  operation key to the exact invocation. Compare whole-set identity on
  replay. The deferred trigger requires all ordered items at commit.
  Require verified delivery before recording any item. No historical
  backfill or duplicate note text.

## Rejection examples

Exercise each mutation separately on a seeded private pair with current
writer capabilities. The first fails immediately. Force deferred checks
or commit to observe missing-session and one-sided deletion failures.

```sql
UPDATE runs SET agent_conversation_id = NULL WHERE id = 'private-run';

DELETE FROM run_sessions WHERE run_id = 'private-run';
SET CONSTRAINTS ALL IMMEDIATE;

DELETE FROM project_agent_conversation_turns WHERE run_id = 'private-run';
SET CONSTRAINTS ALL IMMEDIATE;
```

A positive control removes both sides after command retirement and retains
unrelated work. Verify the same result through project cascade. Preserve
all authorization guards through rollout and rollback. See the
[coverage matrix](../system-analytics/project-agent-conversations-traceability.md).
