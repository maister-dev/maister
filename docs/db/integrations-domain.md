# Integrations domain ERD

Tables for project API tokens and the token audit log introduced by ADR-046.
See [`../system-analytics/external-operations.md`](../system-analytics/external-operations.md)
for the token lifecycle FSM, gate-report flows, and the MCP facade auth model,
and [`../database-schema.md`](../database-schema.md) for the column-level
narrative.

> **Status: Implemented, as of 2026-06-02; expanded by
> `0031_token_actor_scope_support.sql`; global personal tokens Implemented by
> migration `0063`.** Migration `0020_m16_api_tokens.sql` (additive,
> forward-only) adds both tables. ADRs:
> [ADR-046](../decisions.md#adr-041) (token model),
> [ADR-047](../decisions.md#adr-042) (MCP facade).

```mermaid
erDiagram
    PROJECTS o|--o{ PROJECT_TOKENS : "optional project binding"
    PROJECTS o|--o{ TOKEN_AUDIT_LOG : "optional audit target"
    USERS ||--o{ PROJECT_TOKENS : "created_by (SET NULL)"
    USERS ||--o{ PROJECT_TOKENS : "owner_user_id (SET NULL)"
    PROJECT_TOKENS ||--o{ TOKEN_AUDIT_LOG : "per-call audit"
    PROJECT_TOKENS ||--o{ TOKEN_LIFECYCLE_EVENTS : "managed-token lifecycle trail"
    PROJECTS o|--o{ TOKEN_LIFECYCLE_EVENTS : "optional project binding"
    USERS o|--o{ TOKEN_LIFECYCLE_EVENTS : "actor_user_id (SET NULL)"

    PROJECT_TOKENS {
        text id PK "uuid"
        text project_id FK "NULL for personal user tokens -> projects(id) ON DELETE CASCADE"
        text name "NOT NULL"
        text token_kind "NOT NULL default project — project|user|agent"
        text owner_user_id FK "NULL -> users(id) ON DELETE SET NULL"
        text agent_id FK "NULL -> agents(id) ON DELETE CASCADE; agent tokens only"
        text prefix "NOT NULL, INDEX — first 12 chars of the token string"
        text token_hash "NOT NULL — sha256_hex(fullToken); never plaintext"
        jsonb scopes "NOT NULL default [*] — enforced route scopes"
        text created_by FK "NULL -> users(id) ON DELETE SET NULL"
        timestamp created_at "NOT NULL default now()"
        timestamp last_used_at "nullable"
        timestamp expires_at "nullable"
        timestamp revoked_at "nullable"
    }

    TOKEN_AUDIT_LOG {
        text id PK "uuid"
        text token_id FK "NOT NULL -> project_tokens(id) ON DELETE CASCADE"
        text project_id FK "NULL -> projects(id) ON DELETE SET NULL"
        text actor_label "NOT NULL — e.g. token:<name>"
        text scope_used "NOT NULL — logical label: tasks:create, gates:report …"
        text endpoint "NOT NULL — e.g. POST /api/v1/ext/runs"
        text method "NOT NULL"
        text result "NOT NULL — ok | error"
        integer status_code "NOT NULL"
        timestamp created_at "NOT NULL default now(), INDEX"
    }

    TOKEN_LIFECYCLE_EVENTS {
        text id PK "uuid"
        text token_id FK "NOT NULL -> project_tokens(id) ON DELETE CASCADE"
        text project_id FK "NULL -> projects(id) ON DELETE SET NULL"
        text event "NOT NULL — issued | scopes_changed | renamed | expiry_changed | revoked"
        text actor_user_id FK "NULL -> users(id) ON DELETE SET NULL"
        text actor_label "NOT NULL — durable attribution"
        jsonb before "nullable — prior value of the one changed field; NULL on issued"
        jsonb after "nullable — new value of the one changed field; NULL on revoked"
        timestamp created_at "NOT NULL default now()"
    }
```

## Cascade chain

```
projects
  ├── project_tokens               (nullable FK project_id, ON DELETE CASCADE)
  │     ├── token_audit_log        (FK token_id, ON DELETE CASCADE)
  │     └── token_lifecycle_events (FK token_id, ON DELETE CASCADE)
  ├── token_audit_log              (nullable FK project_id, ON DELETE SET NULL)
  └── token_lifecycle_events       (nullable FK project_id, ON DELETE SET NULL)

users
  ├── project_tokens.created_by            (FK users.id, ON DELETE SET NULL)
  ├── project_tokens.owner_user_id         (FK users.id, ON DELETE SET NULL)
  └── token_lifecycle_events.actor_user_id (FK users.id, ON DELETE SET NULL)
```

Deleting a project drops project-bound `project_tokens` and their
`token_audit_log` rows in one statement. Global personal tokens keep
`project_id = NULL` and are not removed by project deletion; they are usable
only through projects the owner can currently access. Direct audit rows keep
their token lineage and set `project_id` to NULL when the target project is
deleted. Deleting a `project_tokens` row cascades to its audit rows.
`created_by` and `owner_user_id` are `SET NULL` on user deletion; verification
fails closed for personal tokens whose owner is absent, inactive, or flagged for
password change.

`token_lifecycle_events` (Implemented,
[ADR-168](../decisions.md#adr-168-post-issuance-mutation-of-api-tokens)) mirrors
`token_audit_log`'s cascade exactly, so token and project deletion behave
identically for both evidence tables. Its `actor_user_id` is `SET NULL` on user
deletion while `actor_label` survives, so a deleted admin's edits stay
attributable.

## Designed migration `0063`

`0063` extends the project-token tables for account-level personal tokens:

- `project_tokens.project_id` becomes nullable while retaining
  `ON DELETE CASCADE`.
- `token_audit_log.project_id` becomes nullable and changes the FK action to
  `ON DELETE SET NULL`.
- New `project_tokens_owner_created_idx` on `(owner_user_id, created_at)`
  supports the `/account` token list.
- `0063` adds the first three check constraints below; existing
  `project_tokens_agent_kind_check` from migration `0049` continues to enforce
  the fourth:
  - `token_kind != 'project' OR project_id IS NOT NULL`
  - `token_kind != 'agent' OR project_id IS NOT NULL`
  - `token_kind != 'user' OR owner_user_id IS NOT NULL`
  - `(token_kind = 'agent') = (agent_id IS NOT NULL)`

Existing rows remain valid; no data backfill is required.

## Indexes

| Table | Index | Columns | Purpose |
| ----- | ----- | ------- | ------- |
| `project_tokens` | `project_tokens_prefix_idx` | `(prefix)` | Fast prefix lookup during token verification. |
| `project_tokens` | `project_tokens_project_idx` | `(project_id)` | List project-bound tokens for a project (token-management UI). |
| `project_tokens` | `project_tokens_owner_idx` | `(owner_user_id)` | Join user-owned tokens to their owner for audit display. |
| `project_tokens` | `project_tokens_owner_created_idx` | `(owner_user_id, created_at)` | List global personal tokens on the account page. |
| `token_audit_log` | `token_audit_token_idx` | `(token_id)` | Per-token audit trail. |
| `token_audit_log` | `token_audit_project_created_idx` | `(project_id, created_at)` | Chronological audit log per project; NULL rows come from global inbox or deleted targets. |
| `token_lifecycle_events` | `token_lifecycle_token_created_idx` | `(token_id, created_at)` | Per-token lifecycle trail in change order. |
| `token_lifecycle_events` | `token_lifecycle_project_created_idx` | `(project_id, created_at)` | Chronological lifecycle view per project. |

## Public operation persistence (M-OPS)

**Implemented in 0530.** The [operation service](../../web/lib/tokens/external-operation.ts) applies [ADR-249](../decisions/adr-249.md) using `external_operations` with `id text PRIMARY KEY` and a unique non-null tuple `(integration_scope_key text, operation_kind text, operation_version integer, destination_key text, idempotency_key text)`. Store a versioned digest of the key, never a bearer. Require a positive version, canonical request digest, creation time, update time and state. Keep nullable actor user, project and secondary source project IDs, native receipt kind and ID as a pair, safe HTTP status, bounded allowlisted JSONB projection and expiry. Check states `admitted`, `pending`, `succeeded`, `refused`, `unknown` and `expired`. Index terminal expiry. Migration `0513` indexes bound native receipt IDs and operation kinds for dispatch-time authorization of queued work. Expire terminal projections 30 days after settlement. Map admitted to accepted, pending to queued or running, and succeeded to the original native outcome, including stored, delivered or launch failure. Keep refused and unknown distinct. Remove sensitive projections at expiry while preserving the unique fingerprint forever. Never expire an unresolved effect. The [system sweep](../../web/lib/scheduler/system-sweeps.ts) locks up to 500 due rows per pass with `SKIP LOCKED`. Requests enforce expiry even before the sweep clears native IDs, HTTP status and projection. A lookup returns `expired`. A subsequent write with that tuple conflicts.

A verified public row contributes `token:<tokenId>` independently of its owner. `project_tokens` has no general PAT rotation lineage. Do not treat an orchestrator rotation reason as proof. Lock authenticated authority, claim by the complete tuple, recheck actor and destination rights, compare digest, then lock the native owner in its established order. Update the receipt and database effect in one transaction. Read by operation ID or complete tuple only. A current policy check precedes any replay. Reuse native receipts where possible. No second winner in `librarian_operations` or an assignment endpoint.

| Native owner | Qualified key and recovery |
| --- | --- |
| Agent retry and scheduled launch | Derive a deterministic UUID where required or bounded namespaced digest from the full tuple. Keep the retry actor and single source claim. The nullable creator in `scheduled_task_launches_project_creator_idempotency_uq` cannot serialize service callers. Require the external claim before any permitted ownerless allocation. |
| Tasks, comments, relations and messages | One native key per effect. Preserve the attachment producer's D10 request identity when present. Keep mention fan-out in the comment transaction. For relations take advisory lock `0x7461736b` and lock both endpoints in stable order after authorization. |
| Scratch | Keep ordinary `launch_key` null. Persist the preallocated Run ID and qualified request in the allocation intent before staging. When SID is available use one native request ID for delivery. Never claim the same message via two identifiers. |
| Spaces and release | Use `ext:` plus the hexadecimal SHA-256 of the canonical tuple within the native 8–128 character key domain. Preserve principal and resource bindings, release observer and lease. |

**Designed exception.** Only for operations without a durable native owner add a one-to-one `external_operation_intents` row referencing the operation, with immutable command ID unique, attempt counter, state version, lease owner, lease deadline, absolute deadline and monotonic fence. Index due unresolved work. Commit before dispatch. A recovery worker must compare the current fence at completion and reconcile the same command after timeout. Race two identical keys, changed content, distinct PATs of one user, ownerless services, lost acknowledgements and a late completion after lease takeover. Only the winning receipt can become terminal.

## Linked artifacts

- Process flows: [`../system-analytics/external-operations.md`](../system-analytics/external-operations.md).
- Global ERD: [`erd.md`](erd.md).
- Narrative: [`../database-schema.md`](../database-schema.md)
  (`project_tokens`, `token_audit_log` sections).
- SDD spec: [`../../.ai-factory/specs/feature-user-access-tokens.md`](../../.ai-factory/specs/feature-user-access-tokens.md).
- Source (Implemented): `web/lib/db/schema.ts` (migrations
  `0020_m16_api_tokens.sql`, `0031_token_actor_scope_support.sql`).
- Source targets (Designed): `web/lib/db/migrations/0076_user_access_tokens.sql`,
  `web/lib/db/schema.ts`.

## Space Librarian and external observer tokens (Implemented — ADR-229, ADR-230)

Migration `0422` adds `project_tokens.token_kind = 'space_librarian'` with nullable `space_discussion_turn_id` (`ON DELETE CASCADE`, `SET NULL` on `token_audit_log`), explicitly excluded from `guard_task_launch_token_origin.sql` so a shared discussion turn can never mint a `task_launch_intents` row. Migration `0426` supports scoped bearer authentication on `/api/v1/ext/spaces/{spaceId}/release-steps/{stepId}/observations` with `token_id` attribution on `space_release_observations`. See [`spaces-domain.md`](spaces-domain.md).
