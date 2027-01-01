# External operations domain

**Current launch boundary:** [explicit task launch](task-launch-admission.md) owns the implemented manual/automatic admission, immutable request and dispatch contract. New task-delivery allocations use that boundary; historical v1 receipts remain readable without invented authorization. Qualification content and publication remain separate. Final combined acceptance is tracked by the active implementation plan; this is not production qualification.

> **Status: Implemented, expanded by migration `0031_token_actor_scope_support.sql`.**
> Project API tokens, user-owned tokens, route-scope enforcement, token audit log,
> the `/api/v1/ext` external REST surface, the `external_check` gate report loop,
> and the thin MCP facade. Global personal API tokens are **Implemented** by
> migration `0076_user_access_tokens.sql`. Locked decisions:
> [ADR-040](../decisions.md#adr-040), [ADR-041](../decisions.md#adr-041),
> [ADR-042](../decisions.md#adr-042).
>
> **Implemented:** cross-project relation addressing over `toTaskKey` plus the
> `requires` kind on the ext relations route and the MCP facade
> ([ADR-155](../decisions.md#adr-155-cross-project-task-relations)), and
> opt-in cross-project reach for agent tokens at the ext-handler seam
> ([ADR-156](../decisions.md#adr-156-cross-project-agent-facade-reach)).
>
> **Implemented (personal librarian):** the `librarian` token kind with per-request
> live RBAC ([ADR-186](../decisions.md#adr-186-librarian-delegated-authority-per-turn-owner-bound-tokens-with-live-rbac)),
> `Idempotency-Key` on effectful routes, the new ext routes and the librarian MCP
> toolset ([ADR-187](../decisions.md#adr-187-librarian-operation-ledger-confirmation-cards-and-launch-intent)).
> See "Librarian external surface" below.
>
> **Implemented (External API & MCP P0/P1 — ADR-247..250):** profile-scoped MCP
> transport ([external-mcp-transport.md](external-mcp-transport.md)), personal HITL
> ([external-personal-hitl.md](external-personal-hitl.md)), Librarian task-attachment
> selection ([librarian-task-attachments.md](librarian-task-attachments.md),
> publication Designed), scoped event claims and operation recovery
> ([external-event-claims-and-idempotency.md](external-event-claims-and-idempotency.md)),
> agents and schedules ([external-agents-and-schedules.md](external-agents-and-schedules.md)),
> signals and signed subscriptions ([external-signals-and-subscriptions.md](external-signals-and-subscriptions.md)),
> and personal Scratch/Spaces/initiatives ([external-personal-workspaces.md](external-personal-workspaces.md)).

## Purpose

This domain covers how external callers — CI/CD pipelines, automation scripts, and
AI tool-calling agents via the MCP facade — authenticate to MAIster and interact
with the project API. A `project_tokens` row carries a sha256-hashed secret,
token kind (`project`, `user`, or `agent`), optional human owner, optional
project binding, and route scopes for `/api/v1/ext`. A user token with
`project_id IS NULL` is a global personal token: it can act only on projects the
owner can currently access. Every identified token call is recorded in
`token_audit_log`. The
`external_check` gate kind closes the
CI feedback loop: an external runner posts a pass/fail report to the gate-report
endpoint, which atomically flips the gate, records a `test_report` artifact, and
writes an audit entry; `assertEvidenceReady` then enforces the result at the
review chokepoint. The thin MCP facade (`@maister/mcp`) is a standalone REST
client of `/api/v1/ext` and carries no ambient project token of its own under the
Streamable-HTTP transport.

Domain boundary: token lifecycle management (issue/verify/revoke), the
`token_audit_log` write path, the `/api/v1/ext` versioned external surface,
the `external_check` gate-report→artifact→review-refusal loop, global personal
token authorization, and the MCP transport-scoped auth model. Out of scope:
promotion, readiness DSL calibration, and platform-wide tokens.
Platform tokens remain a design question until a platform-authenticated external
surface exists.

## Domain entities

- **`project_tokens`** — one row per issued token. Stores `prefix` (first 12
  chars of the token string, indexed) + `token_hash` (sha256 hex), never the
  plaintext. `token_kind='project'` represents a project automation identity.
  `token_kind='user'` records `owner_user_id` so actions can be attributed to
  the human who owns a personal agent or webhook token. Existing project-bound
  rows keep `project_id NOT NULL`; global personal tokens use
  `token_kind='user'`, `owner_user_id NOT NULL`, and `project_id IS NULL`.
  `scopes` authorizes the matching `/api/v1/ext` route label; `*` remains the
  broad project API wildcard except it does not imply `hitl:respond:human`.
  See [`../db/integrations-domain.md`](../db/integrations-domain.md).
  (Implemented)
- **Agent tokens** (Implemented, ADR-089) — `token_kind='agent'` rows with
  an `agent_id` FK: per-LAUNCH ephemeral credentials for platform-agent runs.
  Issued at agent-run spawn with exactly the fixed scope set `tasks:read,
tasks:update, tasks:triage, comments:read, comments:create, relations:read,
relations:create, relations:delete, flows:read, runners:read`; injected
  server-side into the
  session's MCP-facade `mcpServers` entry; revoked at the run's terminal
  transition, on attachment detach, and by GC. Verification maps them to the
  polymorphic actor `{type: 'agent', id: agent_id}` (ADR-083's first agent
  writer) and `token_audit_log.actor_label` records `agent:<id>`. See
  [agents.md](agents.md).
- **`tasks:create` joins `AGENT_TOKEN_SCOPES`** (Implemented — ADR-156) — agents hold
  no `tasks:create` in ANY project today (`web/types/token-scopes.ts:61-84`), so an
  agent cannot open a task anywhere. The route
  (`POST /api/v1/ext/projects/{slug}/tasks`, `scopeLabel: "tasks:create"`) and the
  mapping (`PROJECT_ACTION_BY_SCOPE["tasks:create"] = "createTask"`) already exist,
  so only the grant list changes — but that grant is a **same-project privilege
  expansion too**: every agent in every project gains task creation the moment it
  lands, which is exactly what forces the `runs.agent_chain_depth` containment
  below. A task an agent creates without a `flowId` is a flowless simple-intent
  task and stays `unconfigured` until triage assigns a flow — the existing ADR-112
  path, not a defect.
- **New scopes** (Implemented) — `tasks:triage` (the triage verdict op),
  `relations:read` / `relations:create` / `relations:delete` (typed-relation
  ops), `agents:trigger` (the inbound `POST /api/agents/{agentId}/event`
  webhook trigger — the only token-authenticated route outside
  `/api/v1/ext`).
- **`toTaskKey` — the cross-project relation locator** (Implemented — ADR-155) —
  `POST|DELETE /api/v1/ext/projects/{slug}/tasks/{taskId}/relations` gains a body
  field `toTaskKey`, a platform-unique `KEY-N` address such as `"API-42"`, resolved
  against the globally-unique `projects.task_key` + `tasks.number`. It is
  **mutually exclusive** with the existing `toNumber`: exactly one MUST be present;
  both or neither is a body-validation failure. `toNumber` keeps its
  "cross-project reach impossible by construction" property — it stays resolved
  strictly within the URL-param project — so `toTaskKey` is the single
  body-controlled cross-resource locator on this surface, and it is the field that
  carries the target-project authorization checks below.
- **`requires` on the ext relations surface** (Implemented — ADR-155) — `opBodySchema`
  (`web/app/api/v1/ext/projects/[slug]/tasks/[taskId]/relations/route.ts:38`)
  enumerates only `blocks | depends_on | parent_of | duplicate_of`; it gains
  `requires`, bringing ext to the same five kinds as the internal route. **The
  schema is shared by POST and DELETE**, so the missing kind today is not "cannot
  create" — it is **"cannot REMOVE"**: a `requires` edge minted by the
  orchestrator's `run_plan` is visible through `relation_list` yet unremovable over
  ext or MCP. That is the dangerous half, because `requires` is **success-gated** —
  it does NOT release when its dependency ends `Abandoned` or `Failed`, so a
  wrongly-minted edge blocks its dependent forever. A caller that wants the
  self-healing kind must reach for `depends_on`. See
  [orchestrator.md](orchestrator.md) and [social-board.md](social-board.md).
- **`CROSS_PROJECT_AGENT_SCOPES`** (Implemented — ADR-156) — the allow-list that lets
  an agent token minted for project **A** act in project **B** at the ext-handler
  cross-project seam (`web/lib/tokens/ext-handler.ts:255-274` for the slug arm,
  `:358-377` for the `resolveProjectId` arm). Exactly: `tasks:read`,
  `tasks:create`, `comments:read`, `comments:create`, `relations:read`,
  `relations:create`, `relations:delete` — read, comment, and relate. It is
  evaluated as an **allow-list**, never as a deny-list, so a scope added to
  `TOKEN_SCOPES` or `AGENT_TOKEN_SCOPES` later cannot silently acquire reach.
  `relations:delete` carries one extra restriction the others do not: across a
  project boundary it matches **only edges the calling agent authored**
  (`actor_type='agent' AND actor_id=<caller>` as AND-terms on the DELETE), so
  reach cannot be used to drop a human-authored gating edge and un-gate the
  target project. Same-project agent tokens keep the unrestricted behaviour.
  Deliberately excluded: every `runs:*` op, `tasks:update`, `tasks:triage`,
  `hitl:request`, `flows:read`, `runners:read`, `memory:*`, and
  `agent_memory:write`. Reach is admitted only when ALL three hold — (1) the agent
  has an **enabled** `agent_project_links` row in the **target** project with
  `cross_project_reach = true` (the owner's per-project attach confirmation is the
  consent event; no new grant table), (2) the route's `scopeLabel` is in the subset
  AND in the token's own scopes, and (3)
  `runs.agent_chain_depth < MAISTER_MAX_AGENT_CHAIN_DEPTH` (default `2`).
  Every denial keeps the existing **existence-hidden 404** — an agent must never be
  able to probe whether a sibling project exists — accompanied by a WARN carrying
  `reason: "no_link" | "link_disabled" | "reach_off" | "scope_not_in_subset" |
"chain_depth_exhausted"`, and the reasons stay indistinguishable from the
  response. The failure audit row records the **target** project in
  `token_audit_log.project_id` with `actor_label = agent:<id>`. Because
  `projectActionForScope` ends in `?? "readBoard"`
  (`ext-handler.ts:84-116`), every scope in the subset MUST also carry a
  `PROJECT_ACTION_BY_SCOPE` entry — an unmapped write scope silently downgrades to
  the viewer-level action. See [agents.md](agents.md) and
  [identity-access.md](identity-access.md).
- **New scopes** (M-triager — Implemented, ADR-112) — `flows:read` (the
  project's launchable flows a triage verdict may assign) and `runners:read`
  (the enabled platform ACP runners), both mapping to the `readBoard` project
  action and added to the agent-token scope set for the triager's discovery
  reads. `tasks:update` (pre-existing, maps to `editTask`) is also in the
  agent-token set so the triager's clarify mode can sharpen the task
  title/prompt before recording a verdict.
- **New scope** (ADR-141 — Implemented) — `runs:sync` authorizes BOTH
  `POST /api/v1/ext/runs/sync` and `POST /api/v1/ext/runs/reopen`, and backs the
  MCP tools `run_sync` / `run_reopen`. The routes are **run-bound** — the project
  is derived server-side from the run row (`resolveProjectId`), existence-hidden
  `404` on cross-project mismatch. `runs:sync` MUST be mapped in
  `PROJECT_ACTION_BY_SCOPE` to the **`promoteRun`** project action (member-level),
  mirroring the internal `POST /api/runs/{runId}/sync` route (FR-B9); leaving it
  unmapped would fall through to the `readBoard` (viewer) default —
  `projectActionForScope` returns `PROJECT_ACTION_BY_SCOPE[scope] ?? "readBoard"`
  — an authorization DOWNGRADE that would let a viewer-owned token launch a
  resolver. It is **manual-only**: NOT in `AGENT_TOKEN_SCOPES` and NOT in
  `ORCHESTRATOR_TOKEN_SCOPES` (`web/lib/agents/tokens.ts`). See
  [branch-sync.md](branch-sync.md) and ADR-141.
- **New scope** (ADR-034 amendment — Implemented) — `runs:recover` authorizes
  BOTH `POST /api/v1/ext/runs/{runId}/recover` and
  `POST /api/v1/ext/runs/{runId}/discard`, and backs the MCP tools
  `run_recover` / `run_discard`. ONE scope for the pair because ADR-034 defined
  them under ONE project action; it MUST be mapped in `PROJECT_ACTION_BY_SCOPE`
  to **`recoverRun`** (member-level), mirroring the internal routes — the
  `?? "readBoard"` fallback would downgrade a write scope to the viewer action.
  The routes take an empty body and the `runId` path param; the project comes
  from the token and the run is existence-hidden `404` against it. Recovery is
  **safe to automate**: the `Crashed → Running|Pending` claim is a
  status-guarded CAS (a concurrent second call is `409`, never a double-spawn),
  it re-admits through `MAISTER_MAX_CONCURRENT_RUNS` rather than bypassing it,
  and `discard-only`/`unresumable` are terminal `409`/`410` classifications —
  only `503 EXECUTOR_UNAVAILABLE` is retryable. Discard ships with recover
  because those refusals instruct the caller to discard — which is how an
  unattended caller ends an unrecoverable attempt (`Abandoned`, branch archived,
  worktree released, `run.abandoned` emitted) instead of parking a `Crashed` row
  until the 7-day GC. Relaunching never required it: `Crashed` is already
  `launchable`. It is
  **operator/CI-only**: NOT in `AGENT_TOKEN_SCOPES`, NOT in
  `ORCHESTRATOR_TOKEN_SCOPES`, and NOT in `CROSS_PROJECT_AGENT_SCOPES` — like
  every other `runs:*` scope. The `RecoverResult → HTTP` projection is shared
  (`web/lib/runs/recover-http.ts`) so the internal and external surfaces cannot
  answer one outcome differently. See
  [reconciliation-gc.md](reconciliation-gc.md) and ADR-034.
- **Memory scopes** (ADR-122/127/128) — `memory:read` covers recall and
  clusters; `memory:write` covers retain and propose. Both are in the
  `AGENT_TOKEN_SCOPES` fixed set. Scope alone never suffices: access is
  additionally gated by `projects.brain_enabled` and, for agent tokens, the
  per-link `agent_project_links.can_read_brain` (recall/clusters) /
  `can_write_brain` (retain/propose) axes. A `memory:read`/`can_read_brain`
  grant NEVER opens retain or propose.
- **Personal-token scopes** (Implemented) — `hitl:inbox:read` grants read-only
  cross-project pending HITL listing. `hitl:respond:human` is an exact critical
  scope for human, infra-recovery, and budget-breach HITL responses; `*` does
  not imply it.
- **Librarian turn tokens** (Designed — ADR-186) — `token_kind='librarian'`
  rows: one per personal-librarian turn, `owner_user_id` NOT NULL, `project_id`
  and `agent_id` NULL, `librarian_turn_id` set, `expires_at` = the turn
  deadline, named `librarian-turn:<turnId>`, issued when the conversation's run
  flips `Running` and revoked in the turn-end transaction (CHECK
  `project_tokens_librarian_check`, migration `0183`). The owner is the only
  principal: `actorUserIdForToken` / `socialActorForToken` return the owner, and
  `token_audit_log` gains `on_behalf_of_user_id`, `librarian_turn_id` and
  `operation_id`. Scopes, admission and the MCP toolset are in "Librarian
  external surface" below; the full contract is
  [librarian-authority.md](librarian-authority.md).
- **`token_audit_log`** — append-only audit record per `/api/v1/ext` call.
  Captures actor label, scope label, endpoint, method, result, and HTTP status
  code. Global personal inbox calls write `project_id IS NULL`; per-resource
  calls write the server-derived target project. See
  [`../db/integrations-domain.md`](../db/integrations-domain.md).
  (Implemented)
- **Token string** — `mai_` + base64url(randomBytes(32)). `prefix` = first 12
  chars of the full string. Plaintext returned once at creation, never stored.
  (Implemented)
- **`/api/v1/ext`** — versioned external REST surface; token-auth only via
  `projectToken` HTTP bearer; session auth is not accepted here. (Implemented)
- **`external_check` gate** — a `gate_results` row of `kind: external_check`
  whose status starts `pending` and is driven to `passed`/`failed` by the
  gate-report endpoint. (Implemented)
- **`assertEvidenceReady`** — the review chokepoint guard
  (`web/lib/flows/graph/evidence-readiness.ts`) extended to treat
  a blocking `external_check` in `pending`, `failed`, `stale`, or `skipped` as NOT ready.
  (Implemented)
- **MCP facade (`@maister/mcp`)** — standalone `mcp/` workspace package; external
  tools, each a thin REST client of `/api/v1/ext`; zero DB or web coupling.
  (Implemented) ADR-078 adds `comment_create` / `comment_list` over the ext
  comment routes, following the `hitl_*` idiom. (Implemented) ADR-089
  (Implemented) adds `triage_set` (the triager's verdict op over
  `POST .../tasks/{taskId}/triage`) and `relation_add` / `relation_remove` /
  `relation_list` over the ext relation routes. Personal tokens add stdio
  fallback `MAISTER_ACCESS_TOKEN` and the `hitl_inbox` tool. (Implemented)
  M-triager (Implemented, ADR-112) adds the read-only discovery tools
  `flow_list` (`GET .../flows`, scope `flows:read`, launchable flows only) and
  `runner_list` (`GET .../runners`, scope `runners:read`, enabled runners only),
  and extends the triage op with two body booleans — `flag` (sets
  `triage_status='flagged'`, mutually exclusive with verdict fields → `CONFIG`)
  and `enqueue` (sets `launch_mode='auto'`, requires a verdict yielding a
  `flowId` → else `CONFIG`). See [triage.md](triage.md). (Implemented)
  - `relation_add` / `relation_remove` (scopes `relations:create` /
    `relations:delete`; `mcp/src/specs/tasks-specs.ts` + `mcp/src/routing/projects-tasks-routing.ts`,
    composed by `mcp/src/tools.ts`) (Implemented — ADR-155): both `inputSchema`s gain
    `toTaskKey: { type: "string" }` as the alternative to
    `toNumber: { type: "integer", minimum: 1 }`, and both `kind` enums gain
    `requires` — yielding `{ slug, taskId, kind:
"blocks"|"depends_on"|"parent_of"|"requires"|"duplicate_of", toNumber?,
toTaskKey? }` with `required: ["slug", "taskId", "kind"]` and exactly one
    locator supplied. The tool **descriptions** change with the schema: the target
    may be a per-project number OR a platform-unique `KEY-N`, and `requires` is
    success-gated — it does NOT release on `Abandoned`/`Failed`, so a model that
    wants the self-healing kind picks `depends_on`. `relation_list` is unchanged:
    it already returns the counterpart's own `taskKey`, so a cross-project
    counterpart already reads correctly.
  - ⚠ **Operational — the facade runs `mcp/dist`, not `mcp/src`.** A `TOOL_SPECS`
    change is not live until the bundle is rebuilt. `dispatchTool` must also be
    extended to **forward** `toTaskKey`: it destructures known keys, so a
    schema-only change ships a facade that advertises the field and silently drops
    it. `mcp/src/__tests__/tool-contract.test.ts` (with its `TOOL_OP` map at `:96`)
    anchors both `inputSchema`s to their operation in
    `docs/api/external/operations.openapi.yaml` and is the drift guard; it is
    written RED-first, so it must fail on the `toTaskKey` / `requires` drift before
    `TOOL_SPECS` is touched.
- **MCP memory tools** (ADR-122/127/128) — `memory_recall`, `memory_retain`,
  `memory_clusters`, and `memory_propose` join `TOOL_SPECS`/`resolveRouting` in
  `mcp/src/tools.ts`, following the
  `hitl_*`/`comment_*` idiom (thin REST clients of `/api/v1/ext/projects/{slug}/memory`,
  `projectId` server-derived from the token + slug). See
  [project-brain.md](project-brain.md).
  - `memory_recall` (scope `memory:read`, `GET`): `inputSchema` =
    `{ slug: string, query: string(1..2000), limit?: integer(1..50, default 5),
kinds?: ("lesson"|"observation"|"state_fact"|"decision"|"direction")[],
minConfidence?: number(0..1) }` — an unknown `kinds` value → 422 `CONFIG`
    (not silently ignored). Returns the owned/indexed recall union and writes a
    `brain_snapshots` audit row (`run_id` = the token's `boundRunId` when the
    token is run-bound, else NULL). Indexed hits include canonical pointers and
    capped previews, never file-content payloads.
  - `memory_retain` (scope `memory:write`, `POST`): `inputSchema` =
    `{ slug: string, content: string(≤ 32000 chars), kind:
"lesson"|"observation"|"state_fact"|"decision"|"direction", title?:
string(1..512), tags?: string[] (≤ 10 items, each ≤ 64 chars) }` — body
    carries NO project id. Embeds, no-ops an exact duplicate, otherwise inserts
    at confidence₀ (a near same-kind item gets a `potential_conflict` review
    candidate, never a reinforce). `decision`/`direction` retain is refused when a registered
    canonical home covers the kind.
  - `memory_clusters` (scope `memory:read`, `GET
/api/v1/ext/projects/{slug}/memory/clusters`): server-computed recurring
    evidence clusters for the improver. It is read-only and returns evidence ids,
    recurrence, summary, and `clusterHash`.
  - `memory_propose` (scope `memory:write`, `POST
/api/v1/ext/projects/{slug}/memory/proposals`): creates a
    `brain_proposals` row. Project autonomy may immediately auto-draft allowed
    low-risk catalog proposals into unpublished authored drafts, but the route
    never publishes or writes repo files. Duplicate `clusterHash` values are
    idempotent and return the existing proposal status.
    All memory tools are gated by `brain_enabled` + the `can_read_brain`/`can_write_brain` link
    axis. When the Brain migration lineage is not provisioned, tools stay
    **listed** (static `TOOL_SPECS`) but fail closed with `PRECONDITION`; a transient embedding outage returns
    `EMBEDDING_UNAVAILABLE` (503, retryable) while a deterministic provider 4xx maps
    to 422 `CONFIG`. Ext rate limiting remains deferred until the multi-tenant
    middleware exists.

## State machine — token lifecycle

A `project_tokens` row is active from creation until it is revoked or expires.
Revocation sets `revoked_at`; no row is deleted. Post-issuance edits to `scopes`,
`name`, and `expires_at` — the `active → active` self-transitions and the
`token_lifecycle_events` ledger behind them — are owned by
[`token-lifecycle.md`](token-lifecycle.md) (ADR-168).

```mermaid
stateDiagram-v2
    [*] --> active: POST project/account token route\n(plaintext returned once)
    active --> revoked: DELETE project/account token route\nsets revoked_at
    active --> expired: expires_at passes\nchecked at verify time
    active --> owner_blocked: personal token owner missing/inactive/password-change
    owner_blocked --> active: owner active again and password clear
    revoked --> [*]
    expired --> [*]
```

Transitions:

- `[*] → active`: session-auth `POST /api/projects/{slug}/tokens` with
  `requireProjectAction(editSettings)`. Generates a 256-bit random token string,
  stores `prefix` + `sha256` hash, returns the plaintext once; `expires_at` is
  optional.
- `active → revoked`: `DELETE /api/projects/{slug}/tokens/{tokenId}` sets
  `revoked_at`; verify of a revoked token → 401.
- `active → expired`: `expires_at` is compared at verify time; past expiry → 401.
  No sweeper; expiry is evaluated on each request.
- `active → owner_blocked`: global personal-token owner state is evaluated at
  verification/authorization time; no token row mutation is required.
  (Implemented)

New machine Run-bound actors derive their parent from immutable server-stamped
token metadata, independently of the display name. Only fully unstamped live
legacy rows use the existing reserved-name decoder; partial or malformed stamps
refuse rather than selecting that compatibility decoder. Binding and revocation
reason remain internal and add no token transport fields. An internally rotated
credential still receives HTTP 401: the finite accepted-child dispatch validator
described in [task-launch admission](task-launch-admission.md) does not restore a
presented secret or authorize a new operation key.

## State machine — external_check gate

The gate-report endpoint drives a `gate_results` row from `pending` through its
verdict. Staleness and override reuse the existing flow-graph machinery.

```mermaid
stateDiagram-v2
    [*] --> pending: createGateResult\n(node attempt starts)
    pending --> passed: POST .../gates/{gateId}/report\n{status: passed}
    pending --> failed: POST .../gates/{gateId}/report\n{status: failed}
    passed --> stale: markDownstreamStale (rework/takeover)\nOR new commitSha when staleOnNewCommit
    failed --> stale: markDownstreamStale\n(rework/takeover)
    stale --> passed: fresh gate-report {status: passed}
    stale --> failed: fresh gate-report {status: failed}
    failed --> overridden: markGateOverridden\n(human review admits)
    stale --> overridden: markGateOverridden\n(human review admits)
    passed --> [*]
    overridden --> [*]
```

Transitions:

- `pending → passed|failed`: the gate-report endpoint atomically updates the
  `gate_results` row, records a `test_report` artifact, and writes a success
  `token_audit_log` row — all in one `db.transaction`.
- `passed → stale`: either `markDownstreamStale` on rework/takeover, or a new
  gate-report arriving with a different `commitSha` when `staleOnNewCommit !== false`
  on the gate's `external` config. No sweeper; event-driven.
- `stale → passed|failed`: a fresh gate-report supersedes the stale result.
- `failed|stale → overridden`: `markGateOverridden` — original verdict preserved,
  never deleted.

## Process flows

### Token issue, verify, and audit

Session-auth token-management routes issue and revoke tokens. The external REST
surface verifies the bearer for each HTTP request. MCP discovery lists the
selected catalog. Web authorizes resource access and audits the operation
when a tool dispatches a request.

```mermaid
sequenceDiagram
    actor Admin as Admin session-auth
    participant WEB as Next.js web
    participant DB as Postgres
    actor CI as CI or MCP caller

    Admin->>WEB: POST /api/projects/slug/tokens name+kind+scopes+expiresAt
    WEB->>WEB: requireProjectAction editSettings
    WEB->>WEB: token = mai_ + base64url(randomBytes(32))
    WEB->>WEB: prefix = first 12 chars and token_hash = sha256_hex(token)
    WEB->>DB: INSERT project_tokens — prefix + token_hash + kind + owner + scopes
    WEB-->>Admin: 201 — id name kind scopes prefix token-plaintext createdAt

    CI->>WEB: ANY /api/v1/ext/... Bearer mai_...
    WEB->>WEB: prefix = presented chars 0 to 11
    WEB->>DB: SELECT FROM project_tokens WHERE prefix = ?
    WEB->>WEB: timingSafeEqual(sha256_hex(presented) vs row.token_hash)
    WEB->>WEB: assert revoked_at IS NULL and expires_at check
    alt token invalid or expired or revoked
        WEB->>DB: INSERT token_audit_log result=error status=401
        WEB-->>CI: 401
    else token valid
        WEB->>WEB: validate resource project_id == token.project_id
        WEB->>WEB: assert token.scopes contains required route scope or *
        WEB->>DB: business logic handler runs
        WEB->>DB: INSERT token_audit_log result=ok scope_used=...
        WEB->>DB: UPDATE project_tokens SET last_used_at = now()
        WEB-->>CI: 200/201/202
    end
```

### Personal token authorization across projects (Implemented)

Global personal tokens do not carry a project binding. Each external route must
derive the target project from URL or server state, then authorize the token
owner as a live MAIster user.

```mermaid
sequenceDiagram
    actor PA as Personal agent
    participant EXT as /api/v1/ext route
    participant DB as Postgres
    participant AZ as requireProjectActionForUser
    participant AU as audit log

    PA->>EXT: request with Bearer personal token
    EXT->>DB: verify token hash and load project_tokens row
    EXT->>DB: load owner users row
    alt owner missing/inactive/password change required
        EXT->>AU: token_audit_log result=error status=403 project_id=null
        EXT-->>PA: 403
    else owner active
        EXT->>DB: derive target project from slug/run/task server state
        EXT->>AZ: authorize owner for required project action
        EXT->>EXT: enforce route scope
        EXT->>DB: run route work
        EXT->>AU: token_audit_log result=ok project_id=target project
        EXT-->>PA: route response
    end
```

### Cross-project relation mutation (Implemented — ADR-155 / ADR-156)

`handleExt` authorizes the **URL-param** project exactly as it does today. A
`toTaskKey` that resolves outside that project is a second, body-supplied target
and needs its own authorization, which differs by actor class. Note the deliberate
asymmetry: the project-bound refusal is an **actionable 403**, because the caller
supplied a globally-unique key and hiding the target would leave them with nothing
to fix; the agent refusal stays an **existence-hidden 404**, because an agent must
never be able to probe for project existence.

```mermaid
sequenceDiagram
    actor C as Ext caller with token
    participant EXT as ext relations route
    participant H as handleExt
    participant AZ as requireProjectActionForUser
    participant R as canAgentReachProject
    participant AU as token_audit_log

    C->>EXT: POST or DELETE .../tasks/taskId/relations — kind + toNumber XOR toTaskKey
    EXT->>H: authorize the URL-param project by slug — unchanged
    alt both locators present, or neither
        EXT->>AU: result=error status=422
        EXT-->>C: 422 CONFIG
    else toNumber
        EXT->>EXT: resolveProjectTaskByNumber inside the URL project
        EXT-->>C: unchanged same-project behavior
    else toTaskKey resolving inside the URL project
        EXT->>EXT: resolveTaskByKeyRef then proceed
        EXT-->>C: unchanged same-project behavior
    else toTaskKey resolving to a DIFFERENT project
        alt project-bound token — actor.projectId is not null
            EXT->>AU: result=error status=403 project_id=target
            EXT-->>C: 403 UNAUTHORIZED — actionable, NOT existence-hidden
        else NULL-project user token
            EXT->>AZ: re-check manageTaskRelations on the TARGET project
            AZ-->>EXT: allow, or the project normal refusal shape
        else agent token
            EXT->>R: enabled link + cross_project_reach + scope in subset + chain depth
            R-->>EXT: grant, or deny carrying a reason
            Note over EXT,AU: deny — existence-hidden 404 + WARN reason + audit on the target
        end
        EXT->>EXT: on allow — addTaskRelation or removeTaskRelation
        EXT->>AU: result=ok project_id=target, inside the work transaction
    end
```

### Gate-report: gate flip, test_report artifact, review refusal

For keyed reports use an S credential and `gate_report.operationKey`. A matching token, Run, gate, key and canonical report recover the original status and artifact ID even after the Run settles. A changed report under that key conflicts. Unkeyed calls preserve the original live-report behavior.

The success path is atomic. A blocking `external_check` gate that is `pending`,
`failed`, `stale`, or `skipped` blocks `assertEvidenceReady` at the review chokepoint.

```mermaid
sequenceDiagram
    actor CI as CI runner (bearer token)
    participant EXT as /api/v1/ext route
    participant DB as Postgres
    participant ER as assertEvidenceReady

    CI->>EXT: POST .../runs/runId/gates/gateId/report — status + commitSha
    EXT->>EXT: verify token — prefix lookup + timingSafeEqual
    alt unrecognized token
        EXT-->>CI: 401 — no audit row (anonymous, unattributable)
    else identified token, expired or revoked
        EXT->>DB: INSERT token_audit_log result=error status=401
        EXT-->>CI: 401
    else cross-project resource
        EXT->>DB: INSERT token_audit_log result=error status=404
        EXT-->>CI: 404
    else exact authorized replay
        EXT->>DB: Read issuer-bound report receipt and audit the replay
        EXT-->>CI: 200 — original status and artifactId
    else non-external or unknown gate
        EXT->>DB: INSERT token_audit_log result=error status=404
        EXT-->>CI: 404
    else body invalid
        EXT->>DB: INSERT token_audit_log result=error status=422
        EXT-->>CI: 422
    else valid report
        Note over EXT,DB: ONE db.transaction — rollback-safe
        EXT->>DB: UPDATE gate_results SET status=passed/failed
        EXT->>DB: INSERT artifact_instances kind=test_report producer=gate
        EXT->>DB: Bind keyed operation to artifact and verdict when supplied
        EXT->>DB: INSERT token_audit_log result=ok scope=gates:report
        EXT->>DB: UPDATE project_tokens SET last_used_at = now()
        EXT-->>CI: 200 — gateId, status, artifactId
    end

    Note over DB,ER: Reviewer triggers terminal non-rework transition

    ER->>DB: SELECT gate_results WHERE run_id=? AND kind=external_check
    alt any blocking external_check is pending/failed/stale/skipped
        ER-->>DB: ready=false reasons=blocked gate ids
        Note over ER: review node CANNOT complete
    else all external_check gates passed or overridden
        ER-->>DB: continues with other evidence checks
    end
```

### MCP tool call via Streamable-HTTP transport

The MCP facade forwards the inbound bearer verbatim to `/api/v1/ext`. The server
holds no ambient token under the HTTP transport.

```mermaid
sequenceDiagram
    actor Agent as AI agent / tool caller
    participant MCP as maister/mcp Streamable-HTTP
    participant EXT as /api/v1/ext

    Agent->>MCP: tool call create_task — Bearer mai_... in header
    MCP->>MCP: extract inbound bearer from request headers
    alt no inbound bearer
        MCP-->>Agent: 401 — no ambient token under HTTP transport
    else bearer present
        MCP->>EXT: POST /api/v1/ext/projects/slug/tasks — Bearer forwarded
        EXT->>EXT: verify token — validate project ownership
        EXT->>EXT: shared service logic createTask
        EXT-->>MCP: 201 taskId
        Note over EXT: token_audit_log row written by REST layer
        MCP-->>Agent: tool result taskId
    end
```

For the stdio transport (local-only), the MCP server reads `MAISTER_PROJECT_TOKEN`
first and then `MAISTER_ACCESS_TOKEN` as a fallback. It forwards the first
non-empty value to every `/api/v1/ext` call. No per-request bearer extraction
occurs.

The assistant-facing activity routes are part of the same external trust
boundary, but their semantic reduction and liveness rules are owned by
[assistant-activity.md](assistant-activity.md). This domain owns only auth,
scope, audit, and MCP forwarding for that surface.

### Librarian turn token request (Designed — ADR-186 / ADR-187)

A librarian token is a global token like a personal one, but every request
re-proves the owner's authority live and every effect is recorded in the
operation ledger before it happens. The finalize rides
`recordRequiredTokenAudit` inside the route's own transaction, so a DB-only
effect and its operation result commit together or not at all.

```mermaid
sequenceDiagram
    participant F as maister MCP facade, stdio, one process per turn
    participant H as handleExt librarian arm
    participant DB as Postgres
    participant W as route work transaction

    F->>H: request, Bearer turn token, Idempotency-Key on effectful routes
    H->>DB: verifyToken: kind librarian, not revoked or expired
    H->>DB: owner active, no password change, turn status running
    alt any check fails
        H-->>F: 401 or 403, failure audit with librarian_turn_id
    else token live
        H->>DB: project from slug or resolveProjectId, requireProjectActionForUser owner
        alt no live role or scope not in the token scopes
            H-->>F: 404 existence-hidden or 403
        else effectful route
            H->>DB: upsert librarian_operations admitted by key and digest
            alt same key, other digest, or duplicate of a succeeded operation
                H-->>F: 409 CONFLICT with details.reason
            else same key and digest already settled
                H-->>F: the stored result
            else admitted
                H->>W: route work
                W->>DB: domain write + recordRequiredTokenAudit with operation id and result
                W-->>F: result
            end
        else read route
            H->>W: route work, filtered by the owner's visible projects
            W-->>F: result
        end
    end
```

## Librarian external surface (Designed — ADR-186 / ADR-187)

The personal librarian reaches MAIster only through the `maister` MCP server
attached to its turn session, over the ext routes below. Its token acts as its
owner, never as a separate principal; the owner comes only from the token, and
no route or tool accepts a user id. Behaviour contracts:
[librarian-authority.md](librarian-authority.md) (`LAU-*`) and
[librarian-operations.md](librarian-operations.md) (`LOP-*`).

- **Security scheme.** `docs/api/external/operations.openapi.yaml` gains a
  `librarianTurnToken` bearer scheme beside `projectToken`, listed on every
  route that admits the kind. An agent token is refused on every
  `/api/v1/ext/librarian/*` route.
- **Live admission.** `handleExt`'s two global-token gates (the slug path and
  the `resolveProjectId` path) admit the kind and then call
  `requireProjectActionForUser(owner, project, projectActionForScope(scope))`
  on every request, plus scope ∈ the token's scopes and the turn still
  `running`. The run routes the librarian uses gain `resolveProjectId` so the
  live check applies. Every list, search and count filters by the owner's
  visible projects before aggregation; a foreign project answers exactly like a
  missing one.
- **Scopes.** `LIBRARIAN_TOKEN_SCOPES` (explicit list in
  `web/types/token-scopes.ts`): tasks read/create/update/triage, comments,
  relations, `flows:read`, `runners:read`, runs
  read/launch/cancel/recover/rework/sync/reopen/message, HITL read (list and
  inbox) but never respond, `decisions:read`, `memory:read`, `projects:read`,
  `work:read`, `activity:read`, and `librarian:cards|memory|history`. Never:
  `hitl:respond`, `hitl:respond:human`, `runs:promote`, `runs:discard`,
  `runs:delegate`, `runs:collect`, token, settings, admin, package or flow
  authoring routes, `agent_memory:write`. An Explain turn gets
  `LIBRARIAN_READ_SCOPES`, the read-only subset. `AGENT_TOKEN_SCOPES` and
  `CROSS_PROJECT_AGENT_SCOPES` are untouched.
- **`Idempotency-Key`.** Required on every effectful route for the
  `librarianTurnToken` scheme (`handleExt` option `idempotency: "required"`);
  the MCP facade sends each effectful tool's `operationKey` argument as the
  header. Same key + same canonical digest returns the stored result; same key
  - different digest → `CONFLICT{reason:"idempotency_payload_mismatch"}`; a new
    key matching a succeeded operation's digest in the same segment →
    `CONFLICT{reason:"duplicate_of_operation"}` unless `allowDuplicate`. Read
    routes never carry an operation.
- **Human-only boundary.** Human HITL answers, promotion and discard are never
  reachable with the token; they appear in the librarian panel as confirmation
  cards whose click runs through a session route as `HitlActor{kind:"user"}`.

New and extended ext routes (every path is under `/api/v1/ext`):

| Method · path | Scope | Notes |
| --- | --- | --- |
| `GET /projects` | `projects:read` | the owner's visible projects |
| `GET /projects/{slug}/directory` | `projects:read` | purpose, launchable flows, default runner, triager configured, Brain enabled, `asOf` |
| `GET /tasks/search?q&cursor` | `tasks:read` | visible projects only, page 25, `truncated` flag |
| `GET /work` · `GET /activity/feed` · `GET /decisions` | `work:read` · `activity:read` · `decisions:read` | librarian and personal tokens; the decision queue is read, never answered |
| `POST /projects/{slug}/tasks` (+`statement`) · `PATCH …/tasks/{taskId}` (+`expectedRevision`) · `POST …/tasks/{taskId}/statement` | `tasks:create` · `tasks:update` | effectful; a stale `expectedRevision` → `CONFLICT{reason:"stale_revision"}` |
| `POST …/tasks/{taskId}/complete {expectedRevision?}` | `tasks:complete` | A global personal token can complete a task after its latest primary Run (or legacy Flow) delivers via merge or a verified merged PR. Non-code reports require human acceptance in the web session. |
| `POST …/tasks/{taskId}/send-to-triage {launchIntent}` | `tasks:triage` | effectful; see [triage.md](triage.md) |
| `POST …/tasks/{taskId}/clarifications` · `DELETE …/clarifications/{id}` · `POST …/clarifications/{id}/answer` | `hitl:request` · `hitl:request` · exact `hitl:respond:human` (global personal token only) | effectful; the answer is never reachable with a librarian or agent token |
| `POST /runs/{runId}/operator-message` | `runs:message` | effectful; outcome `delivered \| queued \| refused_requires_rework`; never `runs:delegate` |
| `POST /librarian/cards` · `POST /librarian/memory` · `GET /librarian/history/search?q` | `librarian:cards` · `librarian:memory` · `librarian:history` | librarian token only |
| Existing routes admitting the kind | as today | `runs` POST, `runs/{runId}` GET + `activity` / `readiness` / `hitl`, `runs/{cancel,rework}`, `runs/{runId}/recover`, `runs/{sync,reopen}`, `activity`, and the task, comment, relation, triage and memory reads |

MCP tools (`mcp/src/tools.ts`), each a thin client of the route above it:

| Tool | Status | Backing route |
| --- | --- | --- |
| `project_list` · `project_get` | new | `GET /projects` · `GET /projects/{slug}/directory` |
| `task_search` · `work_list` · `decisions_list` · `activity_feed` | new | `GET /tasks/search` · `GET /work` · `GET /decisions` · `GET /activity/feed` |
| `task_statement_accept` · `task_send_to_triage` | new | `POST …/statement` · `POST …/send-to-triage` |
| `task_complete` | new | `POST …/tasks/{taskId}/complete`; global personal token only |
| `task_publish_excerpt` | new | the ext comment route, as an explicit comment quoting the excerpt, plus a `mentioned` link |
| `clarification_request` · `clarification_cancel` | new | `POST …/clarifications` · `DELETE …/clarifications/{id}` |
| `run_operator_message` | new | `POST /runs/{runId}/operator-message` |
| `librarian_card_propose` · `librarian_memory_remember` · `librarian_history_search` | new | `POST /librarian/cards` · `POST /librarian/memory` · `GET /librarian/history/search` |
| `task_create` · `task_update` | extended | `+statement` · `+expectedRevision` |
| every effectful tool | extended | `+operationKey`, forwarded as `Idempotency-Key` |

`MAISTER_MCP_TOOLSET=librarian` makes the facade list only the librarian's
tools: the new tools above plus `task_list`, `task_get`, `task_create`,
`task_update`, `flow_list`, `runner_list`, `memory_recall`, `run_launch`,
`run_get`, `run_activity`, `readiness_get`, `run_cancel`, `run_recover`,
`run_rework`, `run_sync`, `run_reopen`, `hitl_list`, `hitl_inbox`,
`comment_list`, `comment_create`, `relation_list`, `relation_add` and
`relation_remove`. Excluded: `hitl_respond`, `run_promote`, `run_discard`,
`run_delegate`, `run_collect`, `run_message`, `run_plan`, `ask_human`,
`triage_set`, `gate_report`, `agent_memory_write`, `evaluation_*`,
`memory_propose` and `memory_retain`. Listing is a convenience, not the
enforcement: the ext route refuses an out-of-scope call whatever the facade
lists, and the supervisor's L1 allow-list denies any tool outside the same
toolset at the session seam. The toolset, the instructions and the L1
allow-list come from one source with a drift test
(`web/lib/librarian/instructions.ts`).

## Task external source operations (Implemented — ADR-206)

| Route (MCP tool) | Scope | Contract | Identifiers |
| --- | --- | --- | --- |
| `POST /projects/{slug}/tasks` (`task_create`) | `tasks:create` | optional strict `source {kind, instance, scope, externalId, externalKey?, url?}`; 201 receipt carries `source`; 409 `source_already_bound` (+ `existingTaskId`, `existingTaskKey`); 422 `CONFIG` invalid shape; 422 `source_not_allowed_for_token` for librarian tokens (legacy conversation replay). Designed public replay under ADR-249 resolves an authorized exact key first. Without a matching receipt a repeated create for a bound identity is the 409 above | slug `url-param`; actor `auth-context`; project `server-state`; `source.*` `body-controlled` (validated, identity scoped to the server-state project, never fetched) |
| `GET /projects/{slug}/tasks/by-source?kind=&instance=&externalId=` (`task_find_by_source`) | `tasks:read` | 200 `{task: TaskDTO \| null}` across all task statuses; 422 invalid query | slug `url-param`; query `body-controlled`; project `server-state` |
| `PUT /projects/{slug}/tasks/{taskId}/source` (`task_source_bind`) | `tasks:update` | bind an unbound task; same identity → 200 no-op; other identity on the task → 409 `source_conflict`; identity bound elsewhere → 409 `source_already_bound`; optional `expectedRevision` → 409 `stale_revision` | slug, taskId `url-param`; project/task `server-state`; body `body-controlled` |

`TaskDTO` (and MCP `task_get`/`task_list`) gains nullable
`source {kind, instance, scope, externalId, externalKey, url}`. No new scopes;
`CROSS_PROJECT_AGENT_SCOPES` is unchanged and identity is always project-scoped.
Detach is session-only (`DELETE /api/projects/{slug}/tasks/{number}/source`);
no token can detach. MCP `task_update` edits title, prompt or `executionTarget`.
Use `expectedRevision` and `expectedTargetRevision` from `task_get` for target
changes. Explicit target writes require a user-backed token with the exact
write scope. See [source binding](tasks.md#external-source-binding) and
[direct task assignment](direct-task-assignment.md).

## Human knowledge and vault integration

| Caller | Shared proposal review and human vault surface |
| --- | --- |
| Active web session | Current owner/action/source policies. Existing web-only memory commands retain their own authorization. |
| Global personal bearer token | Current owner/action/source policies plus operation admission. Queue requires `decisions:read` and the relevant content scope. Brain and vault decision require exact `decisions:review` plus the corresponding content scope. Vault disclosure requires explicit `agent_memory:read`. |
| Project token or agent/installation execution token | Personal routes refuse the caller. The current actor or session vault remains available through its existing scoped methods. |
| Librarian turn token | Personal routes refuse the caller. The token can use only its owner- and turn-bound methods with their existing authority checks. |

A request key is scoped to the resolved human identity across the browser and bearer adapters. Token activity and decision authority are rechecked at mutation and replay. Validate a continuation against its credential, operation and selected filters before honoring it. Audit only the admitted scope, caller, safe result class and correlation reference through the existing external audit owner. Operational logs exclude source text, paths, reasons, queries and tokens. The explicit personal MCP profile advertises the new operations. Direct calls check profile and the server still authorizes each request (K11, K12). See the [external contract](../api/external/operations.openapi.yaml) and [shared review sequence](company-brain.md#shared-human-review).

Proposal preview cursors bind the exact proposal snapshot and the issuing PAT. Applied vault outcomes return up to 20 revisions in operation order. Pass `revisionsNextCursor` as `outcomeCursor` on the same review GET or MCP `proposal_review_get`. The API rechecks all result sources and validates the continuation against the bound credential, proposal version, and operation.

Global personal tokens must include explicit `agent_memory:read` to read vault-dependent knowledge. Native search, records, revisions, evidence, conflicts, witnesses and proposal reads apply the grant to the complete current source graph before response metadata and pagination. Proposal inspection also requires the current owner review permission or originating-author propose permission as applicable. A missing or concealed exact reference returns `404`. Concealed members of a collection contribute no item or continuation. The personal MCP profile inherits these checks through the same HTTP routes.

### Personal Human decisions and run evidence (Implemented)

[Structured Ask](structured-ask.md) uses the exact global personal scope `hitl:respond:human`. A plain legacy form or permission still uses its established grant. All tagged v1 Human questions and forms use the exact human grant. Eligible ordinary human review uses the same transition and source/preflight guards as the session path. Assignment question response additionally requires `assignments:answer` and the live owner, claimant and source checks at both entry points. User-origin task clarification uses the addressed recipient action. Company questions use explicit Company and source grants. Space and personal Librarian questions remain native session operations. Existing machine tools do not gain these permissions.

The instance switch `MAISTER_HUMAN_HITL_SESSION_ONLY` rejects new personal Human answers when true. The switch leaves permitted reads available. Previously accepted answers finish through their native recovery. Credential kind, ID, label and owner derive from verification. The audit entry correlates the attempt and accepted decision without answer text, credentials or notes. Public attribution reports the actual first channel without inferring operator identity.

An external client opts in to company inbox items with `includeCompany=true`. Default items keep project identifiers. Cursor pages include complete authorized v1 declarations and applicable source links. Each item distinguishes displayable answer from safely replayable envelope.

**R1-05.** A current exact-scoped global personal credential must still pass domain and source entitlement before each eligible Human write. Wildcards or revocation must not confer a write.

**R1-08.** Exact `runs:changes:read` and live run/repository access must hold for changed paths and patches. Resolve the workspace from the run and require a selected authorized workspace if ambiguous. Compare exact source witnesses across list, patch and file reads. Build the dirty tree in a disposable index and object store with clean filters disabled.

A tagged declaration that exceeds the list budget yields a summary with `schemaTruncated: structured_ask_schema_too_large` and a `links.schema` detail URL for clients with `hitl:read`. Pagination advances past the item. The detail query requires current personal `hitl:read` and source authority and returns chunks of the authorized JSON declaration encoded as base64. Each chunk has at most 64 KiB before encoding. The continuation is valid only for the same token, request, and projected declaration. Clients decode and concatenate the bytes before parsing JSON. New declarations are capped at 64 KiB before publication.

**R1-09.** Exact `runs:artifacts:read` and current source disclosure must hold before returning allowlisted metadata or bounded text. Preserve every validity state and the actual revision bytes. Private conversation runtime payloads are excluded. A shared regular file can expose the bounded text preview captured when its attempt records the artifact. A retained file locator without that capture is metadata-only and returns `409 artifact_revision_unsealed` for text. Execution-object tombstones return `410 runtime_object_deleted`.

Worktree and artifact disclosure uses private/no-store caching and a 64 KiB text limit. Deny materialized agent settings, control directories (`.git`, `.maister`), dotenv secrets, key files and credential configuration, including both sides of renames. Reject symlink/submodule targets and binary previews. Apply protected-content screening before serializing excerpts or computing visible totals. When a preview cannot be safely screened within producer limits, refuse the content and retain only independently authorized metadata. Use the same policy for local and addressed hosts.


### External assistant authority and operation inventory

The [external operation matrix](external-api-mcp-traceability.md) links each action to its owning domain, task and primary test.

The [contract inventory](../../mcp/src/operation-manifest.ts) assigns each operation in [external v1](../api/external/operations.openapi.yaml) to a primary tool, a conditional dispatch or an exclusion. The registry has 256 tools over 249 distinct pairs. Three question origins, upload-item status, operation lookup and vault-note lookup raise coverage to 255 of 278. Both Librarian proposal redirects reuse the card endpoint. Thirteen external v1 operations belong to later specialist and stand work, six carry HTTP bytes or SSE and four serve native producers. The total includes the [absolute agent event](../api/web.openapi.yaml). Launch v2 uses the negotiated media type on the same operation. A tool in discovery confers no authority.

For `task_create`, `task_update` and `triage_set` a public caller may supply `operationKey` (8–128 ASCII letters, digits, dot, colon, dash or underscore). REST uses `Idempotency-Key`. Capture `X-Maister-Operation-Id` or MCP `_meta.operationId`. The canonical destination is the original external v1 path beginning with `/api/v1/ext/projects/`, including the project slug, task ID and `/triage` where applicable. Use `extCreateTask`, `extUpdateTask` or `extTriageTask` and version 1. The PATCH response reads today's authorized task. The operation receipt retains the applied revision.

The same key contract covers `comment_create` (`extCreateTaskComment`), `relation_add` (`extAddTaskRelation`), `relation_remove` (`extRemoveTaskRelation`) and `run_operator_message` (`extSendOperatorMessage`). Use the full path ending in `/comments` or `/operator-message`. For a directed edge append `?kind=requires&target=42` to the source task's `/relations` path, substituting the actual kind and target. Use the decimal number within the source project and the canonical task key such as `SIB-4` across projects. Both grants must remain valid. A retry reports the original change even if another operation subsequently reversed it.

Only P and U with a user owner may send operator messages. Scratch additionally requires the owner of that Run. Keep the operation ID while the outcome is `queued`. A stored message or pending transport does not prove delivery. A Flow returns HTTP 202 with `refused_requires_rework` and stores no message.

Use `task_creation_preview` before creating a task. A P or U caller with explicit `schedules:read` and project settings authority may see up to 100 candidate binding IDs. An empty list means unknown. A new binding, changed task or hidden rule can still trigger work.

For inbound webhooks use `agent_event_sources` followed by `agent_event_submit` with [one explicit variant](external-signals-and-subscriptions.md#event-intake). Each source has its own replay protocol.

Both public profiles expose `operation_get`. Call it with `operationId` for `GET /api/v1/ext/operations/{operationId}`. After a lost acknowledgement, supply the original `kind`, integer `version`, canonical `destination` and `key` for `POST /api/v1/ext/operations/lookup`. Use the same token. The response includes only the authorized locator and outcome. Unknown and inaccessible receipts return 404. A terminal receipt expires after 30 days and its key stays reserved. See [operation recovery](external-event-claims-and-idempotency.md).

The server verifies expiry, revocation, current owner and immutable row bindings before classifying a credential. P is an unbound user token with an owner, U a user token with an owner and a fixed project, S a project token with that project and no user. N covers native sessions and internal credentials. Any origin, bound Run, knowledge attempt, company or installation Run, turn, agent binding or legacy `agent-run:` or `orchestrator-run:` name excludes public use, even for a user or project row. Missing binding evidence fails closed. Scratch questions use native exact `hitl:scratch:request` only. The public picker and API cannot issue it. Private conversation, runtime publication and judge operations remain on their native paths.

The `personal-assistant` profile serves P and eligible U. The `project-integration` profile serves S and eligible U. Web resolves U against its bound project and current user permissions at resource access. A personal profile cannot promote U to P. An S credential never borrows a user. Native profiles keep their explicit owner contracts, including Flow, Scratch, vault, company, installation and both Librarians. The supervisor bundle, core and AIF consumers must exercise the same allowlists. Preserve the unconfigured legacy catalog separately. Reject unknown profiles before serving.

| Owner and primary proof | Actor, v1 operation and grant | Additional authority and protected result |
| --- | --- | --- |
| C1 · MCP contract | P/U/S discover, list and call within the selected profile | No credentials in discovery, errors or logs. Validate each transport and protocol version independently. |
| C2 · HITL integration | P inbox `hitl:inbox:read`, Run/detail/status `hitl:read`, lookup with applicable catalog grant, uploads `hitl:attachments:upload`, media `runs:media:read` | Author or recipient plus every source. Submit/retry requires the applicable Human, legacy or assignment grants. Keep the accepted identity and one continuation. |
| C2 · clarification integration | P decisions `decisions:read`, detail `tasks:read`, answer `hitl:respond:human` | Addressed recipient, live task and `answerHitl`. No synthetic Run. |
| C3 · task integration | N transfers through a bound private turn. P/U/S list/get with `tasks:read` and fetch bytes with additional `tasks:attachments:read` | Current task and repository access. Private locators never leave the source. |
| C4 · agent integration | U/S legacy `agents:trigger`, P assignment with `agents:trigger` and `assignments:submit` | Project binding and launch rights or explicit company/assignment authority. Return the scoped carrier or Run. |
| C5 · operation integration | P/U/S mutation or receipt lookup with original action grants | Recheck original principal, token, canonical target and current source rights on every replay. Never disclose an effect by key alone. |
| M1 · agent integration | P/U `agents:read`, `agents:configure`, `agents:launch`. S only for explicitly authorized discovery or native automation | Repository, settings and launch are independent. Apply recovery and activity rights to attempts. |
| M2 · schedule integration | P/U `schedules:read`, `schedules:manage`, `schedules:trigger` | Enforce each native kind's owner, assignment and dispatch policy. Require settings rights for agent bindings. |
| M3 · Scratch integration | P `scratch:read`, `scratch:start`, `scratch:message`, `scratch:control`, `scratch:share` | Author, project and source rights on each action, event and attachment. Shared visibility alone never grants control. |
| M4 · Space integration | P `spaces:read`, `spaces:manage`, `spaces:members`, `spaces:projects`, `spaces:relations` | Check role, scope generation, affected projects and relation endpoints independently. |
| M5 · initiative integration | P `spaces:discuss`, `initiatives:read`, `initiatives:propose`, `initiatives:confirm`, `initiatives:evidence`, `initiatives:review` | Participant, author, designated reviewer and current project authority by transition. No implicit task publication. |
| M6 · signal integration | S `waits:signal` or `gates:report`, P/U `spaces:release:observe` | Separate occurrence, head and observer lease. Only the issuer can inspect a closed wait receipt. |
| M6 · subscription integration | P `notifications:subscriptions` plus `notifications:events` for new families | Consent per destination. Recheck current source authority before delivery, catch-up and reference resolution. |

New grants require exact issuance. Existing grants retain [their wildcard policy](../../web/types/token-scopes.ts) and additional native checks. Personal Human consent remains a separate opt-in. For project routes use the **effective** scope after resolving the target and variant. Preserve the explicit [project actions](../../web/lib/tokens/ext-handler.ts) and require these additions for public variants.

| Effective project scope | Required project action |
| --- | --- |
| `projects:read` | `readBoard` plus directory policy |
| `agents:trigger`, `agents:launch`, `scratch:start` | `launchRun` plus `runs:launch` for task-bound agent work and `tasks:update` for accompanying edits |
| `agents:read`, `tasks:attachments:read`, `hitl:lookup:repo` | `readRepoFiles` |
| `agents:configure` | `editSettings` |
| `schedules:read` | `readBoard` plus native visibility |
| `schedules:trigger` | `manageSchedules` for task schedules, `editSettings` for agent rules, plus `launchRun` and conditional `launchUnattended` |
| `schedules:manage` | `manageSchedules` plus `launchRun` and applicable `launchUnattended`, or `editSettings` for agent bindings, selected by resolved kind |
| `scratch:read` | `readScratchRun` |
| `scratch:message`, `scratch:control`, `scratch:share` | `operateScratchRun` plus native transition policy |

Other owner routes resolve authority through their domain handler. Service-only signal and native coordinator routes require their bound authority. Unknown project actions are denied, never defaulted to `readBoard`. Refuse invalid credentials with 401, missing authority with 403, concealed objects with 404 and stale transitions with 409. Never reveal hidden names, counts or cursors. Log operation, profile, version, mapped count and bounded refusal only. Integration tests must cover a weaker scope hint, revoked membership, a mismatched U, and runtime rows that share each public token kind.

## Expectations

- `project_tokens.token_hash` MUST be `sha256_hex(fullTokenString)` — never bcrypt,
  never peppered — the plaintext MUST be returned exactly once at creation and
  never stored, logged, or re-derivable, and verification MUST use
  `timingSafeEqual(sha256_hex(presented), row.token_hash)` against the
  `prefix`-indexed row. (Implemented)
- A token whose `project_id` does not match the addressed resource's project MUST
  return 404 to existence-hide the resource, not 401. (Implemented)
- Every `/api/v1/ext` route MUST require its matching route scope (`tasks:create`,
  `tasks:read`, `tasks:update`, `runs:launch`, `runs:read`, `readiness:read`,
  `gates:report`, `hitl:read`, `hitl:respond`, `comments:read`, `comments:create`,
  `relations:read`, `relations:create`, `relations:delete`, …), returning 403
  `UNAUTHORIZED` with a failure `token_audit_log` row that MUST NOT reveal the
  token's held scopes; `*` is the full-project-automation compatibility path and
  MUST NOT satisfy `hitl:respond:human`, which MUST be granted explicitly.
  (Implemented)
- User-owned tokens MUST store `token_kind='user'` and `owner_user_id`, and
  external task creation or run launch through one MUST set
  `tasks.created_by_user_id` / `runs.created_by_user_id` to the owner while project
  tokens keep those fields null. (Implemented)
- A global personal token MUST store `project_id IS NULL`, MUST authorize each
  per-resource call by deriving the target project from URL/server state (body
  project ids MUST NOT expand authority) and checking the owner through
  `requireProjectActionForUser`, and MUST fail closed when its owner row is
  missing, inactive, or `must_change_password=true`. (Implemented)
- Every `/api/v1/ext` call presenting an **identified** token MUST write exactly
  one `token_audit_log` row — on success and on identified-token failures (expired
  / revoked / wrong-project / validation) — while an **unidentifiable** token (no
  `prefix` match or hash mismatch) returns 401 with NO audit row because
  `token_audit_log.token_id` is `NOT NULL`; those rows MUST cascade-delete with
  their `project_tokens` row and MAY carry `project_id IS NULL` for global personal
  calls. A durable personal answer whose delivery is pending records the acceptance as
  `202` in the owning transaction. A downstream `503` from that call does not add
  a second audit. A later delivery retry has its own call audit. (Implemented)
- The gate-report success path (gate UPDATE + `test_report` artifact INSERT +
  success `token_audit_log` INSERT) MUST execute in a single `db.transaction` that
  rolls back all three on any failure, MUST serialize concurrent reports for the
  same run with a `SELECT ... FOR UPDATE` on the run row so a double-delivered
  report for the SAME `commitSha` updates one row in place, and MUST return 409
  `CONFLICT` on a terminal run (`runs.status` ∈ `Done`/`Abandoned`/`Crashed`/
  `Failed`) without mutating gate or artifact state. (Implemented)
- A blocking `external_check` gate in `pending`, `failed`, `stale`, or `skipped`
  MUST make `assertEvidenceReady(runId, "review")` return `blocked` so the review
  node cannot complete its terminal non-rework transition unless the gate is
  `overridden`, and `staleOnNewCommit !== false` MUST flip a passed gate to `stale`
  when a report arrives with a different `commitSha` — event-driven, with NEVER a
  periodic sweeper. (Implemented)
- The Streamable-HTTP MCP transport MUST require a per-request inbound bearer
  forwarded verbatim to `/api/v1/ext` (no ambient token, 401 when absent), and
  because the per-tool `inputSchema` is advisory only — every tool is registered
  with a passthrough `z.record` — the facade MUST coerce any argument whose
  declared type is `number` or `integer` from a finite numeric string to a number
  while passing `null`, already-numeric values, and non-numeric strings through
  unchanged so genuinely invalid input still surfaces as `422 CONFIG`.
  (Implemented)
- `GET /api/v1/ext/activity` and `GET /api/v1/ext/runs/{runId}/activity` MUST
  stay thin external surfaces over the shared assistant-activity layer:
  project identity is derived from the token or run row, `runs:read` remains
  the scope gate, and the external payload MUST NOT expose raw ACP frames,
  absolute paths, or supervisor-private handles.
- Session-auth routes MUST NOT accept project tokens; `/api/v1/ext` routes MUST
  NOT accept session cookies. The two auth surfaces are mutually exclusive. (Implemented)
- The ext relations `opBodySchema` MUST offer the same five kinds as the internal
  route — `blocks | depends_on | parent_of | requires | duplicate_of` — on BOTH
  `POST` and `DELETE`, so every kind the orchestrator can mint is also removable
  over ext and MCP. (Implemented)
- `toNumber` and `toTaskKey` MUST be mutually exclusive on the relations body —
  exactly one present — with both-present or neither-present returning `CONFIG`
  (status 422 on this surface, per `httpStatusForExtCode`; the internal route
  returns 400). (Implemented)
- A project-bound ext token (`actor.projectId !== null`) whose `toTaskKey` resolves
  to a different project MUST be refused 403 `UNAUTHORIZED` with a failure
  `token_audit_log` row recording the target project — deliberately NOT the
  existence-hidden 404 used for URL-project scoping, because the caller supplied a
  globally-unique key and the refusal must be actionable. (Implemented)
- A NULL-project user token MUST pass
  `requireProjectActionForUser(ownerUserId, targetProjectId, "manageTaskRelations")`
  on the TARGET project before a cross-project relation is created or removed.
  (Implemented)
- An agent token MUST reach another project only when the route's scope is in
  `CROSS_PROJECT_AGENT_SCOPES`, the agent holds an enabled `agent_project_links`
  row in the target project with `cross_project_reach = true`, and
  `runs.agent_chain_depth < MAISTER_MAX_AGENT_CHAIN_DEPTH`; every denial MUST stay
  an existence-hidden 404 carrying a WARN with its `reason`. (Implemented)
- Every scope in `CROSS_PROJECT_AGENT_SCOPES` and every project route scope MUST
  have an explicit `PROJECT_ACTION_BY_SCOPE` entry; `projectActionForScope` fails
  closed (`undefined` → 403 `UNAUTHORIZED`), never falling back to `readBoard`,
  and live owner RBAC (`refusePublicProjectAction`) runs for all user-owned
  project-bound (`U`) and global (`P`) credentials whenever a target project is
  resolved. (Implemented)
- MCP `TOOL_SPECS` for `relation_add` / `relation_remove` MUST mirror the ext
  route's body schema — `toTaskKey` and the `requires` kind included — as asserted
  by `mcp/src/__tests__/tool-contract.test.ts` against
  `docs/api/external/operations.openapi.yaml`. (Implemented)

## Edge cases

- **Token expired** (`expires_at < now()`) → 401; failure `token_audit_log` row
  written after the verification attempt, outside any success transaction.
- **Token revoked** (`revoked_at IS NOT NULL`) → 401; same failure-audit path.
- **Cross-project resource** (token's `project_id` ≠ addressed slug/run/task) →
  404 (existence-hide); failure audit written; no resource mutation.
- **Non-external or unknown gate** (gate is not `kind: external_check`, or
  `gateId` does not exist) → 404; failure audit written; no gate or artifact
  mutation.
- **Body validation failure** → 422; failure audit written; no gate or artifact
  mutation.
- **Terminal run** (`runs.status` ∈ `Done`/`Abandoned`/`Crashed`/`Failed`) →
  409 `CONFLICT`; failure audit written; no gate or artifact mutation.
- **Gate already `overridden`** → gate-report on an overridden gate returns 404
  (gate is sealed); cannot reopen via the external surface. A concurrent
  override that seals the gate after the pre-check but before the transaction
  also returns 404 (`GateNotReportableError` → 404), never 500.
- **`staleOnNewCommit` re-report with same `commitSha`** → gate flips to
  `passed`/`failed` normally; no staleness triggered.
- **Concurrent gate-reports** → serialized by a run-row `FOR UPDATE` lock; two
  reports for the SAME new `commitSha` produce exactly one fresh superseding row
  (the second updates it in place), each still writing its own
  `token_audit_log` row.
- **MCP stdio transport** → reads `MAISTER_PROJECT_TOKEN` from env; ignores any
  inbound bearer header; local-only use. If unset, it reads
  `MAISTER_ACCESS_TOKEN`. Empty strings are ignored. (Implemented)
- **User token owner deleted** → new user-token rows require
  `owner_user_id NOT NULL`; operators must revoke/delete personal tokens before
  deleting the owner. Any legacy ownerless user-token row fails closed because no
  live owner can be authorized.
- **Personal token owner disabled or password-change required** → identified
  request returns 403 and writes a failure audit row without running route work.
- **Personal token targets inaccessible project** → route uses the existing
  family rule: existence-hide 404 where project/run/task visibility is hidden,
  otherwise 403. No body field can make another project visible.
- **Global personal HITL inbox** → `GET /api/v1/ext/hitl` writes audit with
  `project_id IS NULL`; project and agent tokens get 403.
- **HITL answer refusal (P0-4 — Implemented)** → `hitl_respond` preserves a
  valid upstream public JSON error body as JSON text in MCP `CallToolResult.content`
  and sets `isError: true`; the nested `details.reason` is the stable copy
  discriminator. Missing bearer, network and non-JSON upstream failures use
  plain-text tool errors. The cross-project inbox exposes only `answerState`; clients
  obtain a sanitized replay envelope through the authorized run-scoped read.
  The canonical reason/action and read-state contract is
  [HITL](hitl.md#respond-refusal-reasons-p0-4--implemented).
- **Relations body carries both `toNumber` and `toTaskKey`, or neither** → 422
  `CONFIG`; failure audit written; no relation mutation. (Designed)
- **`toTaskKey` malformed, unknown, or archived** (does not parse as `KEY-N`, no
  matching `projects.task_key`, no matching `tasks.number`, or the resolved project
  is archived) → 404; failure audit written; no relation mutation. The malformed
  case is a resolver `null`, never a throw. (Designed)
- **Project-bound token with a cross-project `toTaskKey`** → 403 `UNAUTHORIZED`
  with the audit row on the TARGET project. This is the one place the surface's
  existence-hiding rule is deliberately not applied — ADR-155 records the
  asymmetry, so a reviewer does not "fix" it back to 404. (Designed)
- **Agent reach denied** (`no_link | link_disabled | reach_off |
scope_not_in_subset | chain_depth_exhausted`) → existence-hidden 404 + failure
  audit on the target project + a WARN naming the reason; the five reasons MUST NOT
  be distinguishable from the response, and the agent MUST NOT be able to infer
  whether the project exists. (Designed)
- **Agent token holds a scope outside `CROSS_PROJECT_AGENT_SCOPES`** (e.g.
  `tasks:update`, `hitl:request`, `memory:read`) → the cross-project call is denied
  `scope_not_in_subset` even with an enabled reach-granted link; same-project use of
  that scope is unaffected. (Designed)
- **`requires` edge wedges a board** → no `MaisterError`; this is a stuck state,
  not a failure. `requires` never releases on `Abandoned`/`Failed`, so a wrongly
  minted edge blocks its dependent indefinitely. The mitigation is visibility plus
  removability: the `blocked` chip names the blocker's `KEY-N`, and the ext/MCP
  `DELETE` path made available by the kind-parity change is what lets a caller undo
  it at all. (Designed)
- **MCP facade forwards a stale schema** → `dispatchTool` accepts `toTaskKey` but
  drops it (unknown-key destructuring), or `mcp/dist` was not rebuilt after the
  `mcp/src` edit → the ext route sees neither locator and returns 422 `CONFIG`.
  `mcp/src/__tests__/tool-contract.test.ts` is the guard for both halves.
  (Designed)
- **Librarian token replayed after its turn ended** (revoked, expired, or the
  turn no longer `running`) → 401/403 with a failure audit row carrying
  `librarian_turn_id`; no route work runs. (Designed — ADR-186)
- **Owner loses membership, or is deactivated, mid-turn** → the next request of
  the same turn is refused (existence-hidden 404 for the project, 403 for the
  account) because admission re-reads the live role on every request.
  (Designed — ADR-186)
- **Librarian token on an excluded route** (`hitl_respond` of any kind,
  `run_promote`, `run_discard`, `run_delegate`, `run_collect`, token, settings
  or admin routes) → 403 `UNAUTHORIZED`; **agent token on
  `/api/v1/ext/librarian/*`** → 403. (Designed — ADR-186)
- **Effectful librarian request without `Idempotency-Key`** → 422 `CONFIG`,
  nothing admitted. **Same key, different body** → 409 `CONFLICT`
  `details.reason:"idempotency_payload_mismatch"`; **new key, digest of a
  succeeded operation** → 409 `CONFLICT` `details.reason:"duplicate_of_operation"`.
  (Designed — ADR-187)
- **Audit write fails on a librarian request** → the request fails and its
  route transaction rolls back; no effect exists without its audit row.
  (Designed — ADR-186)

## Agent clarification request (Implemented — ADR-136)

`POST /api/v1/ext/projects/{slug}/tasks/{taskId}/human-asks` requires the exact
agent `hitl:request` scope. The project comes from `slug`, the task is checked
against that project, and the source run/agent come only from the authenticated
agent token. The strict body takes `question` and `schema` (Structured Ask or
a legacy MAIster form with `schemaVersion: 1`). Identity fields come from the
route and token. Non-assigned callers retain `reTriggerMode: agent | triage`.

For [assigned primary Runs](hitl.md#assigned-task-agent-questions-implemented),
REST and MCP `ask_human` require a per-turn `requestKey` of 1–128 characters.
The versioned contract accepts `continuationVersion: 1`,
`continuationDisposition: resume | new_attempt | record_only | human_choice`
(default `resume`) and an optional untrusted `continuationInstruction` of
1–2,000 characters. A versioned ask also requires a key. An agent outside
the assigned primary role receives 422 `continuation_requires_assigned_primary`
if it supplies continuation fields. Assigned asks reject
`reTriggerMode: triage`. Scoped forms exclude task continuation fields.

An active question returns 201 on creation or 200 on an authorized replay.
A pending intent returns 202. If workspace verification fails with 503, retry
the same request while authorized. A changed payload on the same open question
returns 409. Answers require a session responder or a global personal token
with exact `hitl:respond:human`. A wildcard is insufficient. Choosing
`new_attempt` additionally requires an interactive project launch grant.

## Project signals and CI correlation (Implemented)

Require an exact waits:signal project-token grant and a project/run/occurrence match. Idempotency is scoped to the authenticated source and wait. Commit the receipt and audit before acceptance. Replay validates content, token and ownership first. A CI lookup returns only the exact callback address and refuses ambiguous generations. Project tokens cannot control waits, policy or finalization.

See [the governing contract](waits.md).

## Linked artifacts

- ADRs: [ADR-045](../decisions.md#adr-045) (external_check enforcement via review
  chokepoint), [ADR-046](../decisions.md#adr-046) (project API token model),
  [ADR-047](../decisions.md#adr-047) (thin MCP facade),
  [ADR-155](../decisions.md#adr-155-cross-project-task-relations) (cross-project
  task relations — `toTaskKey` addressing, kind parity, the deliberate
  403-vs-404 asymmetry; Implemented),
  [ADR-156](../decisions.md#adr-156-cross-project-agent-facade-reach)
  (cross-project agent facade reach — `CROSS_PROJECT_AGENT_SCOPES`, the
  attachment-as-grant model, `runs.agent_chain_depth`; Implemented),
  [ADR-186](../decisions.md#adr-186-librarian-delegated-authority-per-turn-owner-bound-tokens-with-live-rbac)
  (librarian turn tokens, live RBAC, scope policy; Implemented),
  [ADR-187](../decisions.md#adr-187-librarian-operation-ledger-confirmation-cards-and-launch-intent)
  (operation ledger, `Idempotency-Key`, new ext routes and MCP tools; Implemented),
  [ADR-247](../decisions/adr-247.md) (profile-scoped MCP transport; Implemented),
  [ADR-248](../decisions/adr-248.md) (scoped agent event claims; Implemented),
  [ADR-249](../decisions/adr-249.md) (external operation ledger and authority; Implemented),
  [ADR-250](../decisions/adr-250.md) (personal notification destinations and signed references; Implemented).
- External API & MCP domain contracts:
  [`external-mcp-transport.md`](external-mcp-transport.md),
  [`external-personal-hitl.md`](external-personal-hitl.md),
  [`librarian-task-attachments.md`](librarian-task-attachments.md),
  [`external-event-claims-and-idempotency.md`](external-event-claims-and-idempotency.md),
  [`external-agents-and-schedules.md`](external-agents-and-schedules.md),
  [`external-signals-and-subscriptions.md`](external-signals-and-subscriptions.md),
  [`external-personal-workspaces.md`](external-personal-workspaces.md),
  [`external-api-mcp-traceability.md`](external-api-mcp-traceability.md).
- Librarian contracts: [`librarian-authority.md`](librarian-authority.md),
  [`librarian-operations.md`](librarian-operations.md).
- DB ERD: [`../db/integrations-domain.md`](../db/integrations-domain.md),
  [`../db/erd.md`](../db/erd.md).
- DB narrative: [`../database-schema.md`](../database-schema.md)
  (`project_tokens`, `token_audit_log` sections).
- API (external surface): `docs/api/external/operations.openapi.yaml`.
- API (token management): [`../api/web.openapi.yaml`](../api/web.openapi.yaml)
  (`POST/GET /api/projects/{slug}/tokens`,
  `PATCH/DELETE /api/projects/{slug}/tokens/{tokenId}`,
  `GET/POST /api/account/tokens`,
  `PATCH/DELETE /api/account/tokens/{tokenId}`).
- Error taxonomy: [`../error-taxonomy.md`](../error-taxonomy.md)
  (Token / external-API auth: 401/403/404/422).
- Related domains: [`token-lifecycle.md`](token-lifecycle.md) (issue → edit →
  revoke/expire, the mutability matrix, the `token_lifecycle_events` ledger),
  [`flow-graph.md`](flow-graph.md) (gate_results,
  markDownstreamStale, markGateOverridden), [`artifacts.md`](artifacts.md)
  (test_report artifact, assertEvidenceReady),
  [`assistant-activity.md`](assistant-activity.md) (assistant pulse and
  per-run semantic activity feed),
  [`social-board.md`](social-board.md) (ADR-083 ext comment routes, actor
  mapping, Implemented).
- Configuration: [`../configuration.md`](../configuration.md)
  (`gates[].external` schema, `MAISTER_API_BASE_URL`, `MAISTER_PROJECT_TOKEN`,
  `MAISTER_ACCESS_TOKEN`).
- SDD: [`../../.ai-factory/specs/feature-user-access-tokens.md`](../../.ai-factory/specs/feature-user-access-tokens.md).
- Source files (Implemented): `web/lib/db/schema.ts` + migration
  `0020_m16_api_tokens.sql` + `0031_token_actor_scope_support.sql`,
  `web/lib/tokens/` (`issue.ts`, `verify.ts`,
  `secret.ts`, `audit.ts`, `revoke.ts`, `list.ts`, `ext-handler.ts` —
  `TokenAuthError`, `httpStatusForTokenAuth`, `verifyToken`, constant-time
  hash compare), `web/app/api/v1/ext/`, `web/app/api/projects/[slug]/tokens/`,
  `web/lib/flows/graph/evidence-readiness.ts` (extended for `external_check`),
  `mcp/` (`@maister/mcp` workspace package).

## Task-launch resource

New `/api/v1/ext/task-launch-intents` writes and the `task_launch*` MCP tools use
the common immutable admission service. Options are read-only; launch/replace
carry the displayed task revision/settings token and stable idempotency key.
Status returns source-free metadata, not protected task input. Cancellation,
replacement and uncertain replay retain their exact operation scope and current
authority checks. JSON fields cannot construct a human actor or server-source
capability; a user-owned bearer token still uses automatic or parent admission.
The shared execution-policy schema exposes the autonomous completion axis.
Admission requires a human session for a server-issued evidence-gated Flow
grant, including when a task or project default selects that axis. The engine
evaluates the resulting grant as the system actor.

The existing `/api/v1/ext/runs` compatibility adapter requires the same optimistic
witnesses and reports accepted pending work without inventing a Run ID. Existing
historical receipts remain readable; they do not grant new launch authority.
[Task launch admission](task-launch-admission.md) owns policy, scope, first dispatch
and source matrices; [external OpenAPI](../api/external/operations.openapi.yaml)
owns the exact request/response/error shapes and scopes. These paths use existing
audit/operation-ledger and attention invalidation; no client polling is added.

## Scheduled request privacy (Implemented)

Existing `runs:read` and MCP `run_get`/`run_collect` exclude raw scheduled input and snapshots. Implemented schedule management ([`external-agents-and-schedules.md`](external-agents-and-schedules.md)) uses independent exact grants (`schedules:read`, `schedules:manage`, `schedules:trigger`). The [owning request contract](scheduled-agent-requests.md) requires `readRepoFiles` for web history disclosure.

Personal clients map MCP tools to the matching REST operation and surface its JSON errors unchanged. `hitl_inbox` accepts `cursor`, `limit` and `includeCompany`. `hitl_list` accepts `runId`. `hitl_lookup_options` takes `runId`, `hitlRequestId`, `questionId` and optional `q`, `cursor`, `limit`. `hitl_review_preview` takes `runId`, `hitlRequestId` and `response`. `hitl_respond` accepts `additionalNote`, `reviewSourceFingerprint` and `reviewFeedbackFingerprint` where the Human subtype admits them. For assigned primary questions, use the [HITL disposition rules](hitl.md#hitl-over-mcp--hitl_list-hitl_inbox-and-hitl_respond) to derive `chosenDisposition` from the personal listing. Never send synthetic omitted keys.

| MCP tool | Selectors |
| --- | --- |
| `run_changes` | `runId`, optional `workspaceId`, `sourceWitness`, `cursor`, `limit` |
| `run_changed_file` | `runId`, `path`, `sourceWitness`, optional `workspaceId` |
| `run_diff` | `runId`, optional `workspaceId`, `path`, `sourceWitness` |
| `run_artifacts` | `runId`, optional `cursor`, `limit` |
| `run_artifact_text` | `runId`, `artifactId` |
