export const TOKEN_SCOPE_ALL = "*";

export const TOKEN_SCOPES = [
  "tasks:create",
  "tasks:read",
  "tasks:update",
  // Explicit terminal transition after delivery evidence has been verified.
  // Deliberately absent from agent/librarian grants: completing a task releases
  // downstream work and remains an owner/member decision.
  "tasks:complete",
  // Triage and scoped execution target discovery (ADR-112, ADR-255):
  // `GET /api/v1/ext/projects/{slug}/task-targets` requires exact `tasks:triage`
  // (never wildcard `*` alone) plus current project authority, and for `agent`
  // tokens additionally verifies an active project-bound operational qualifier
  // Run without granting global `agents:read`.
  "tasks:triage",
  "runs:launch",
  "runs:read",
  "runs:changes:read",
  "runs:artifacts:read",
  "readiness:read",
  "gates:report",
  "hitl:read",
  "hitl:lookup:repo",
  "hitl:request",
  "hitl:respond",
  "hitl:inbox:read",
  // M51 (ADR-169): the reader's own cross-project decision queue. Deliberately
  // absent from AGENT_TOKEN_SCOPES and CROSS_PROJECT_AGENT_SCOPES — an agent
  // must not read a human's decision queue, and a `*` grant DOES satisfy it
  // (it is not an EXACT_ONLY scope; the exact-only list guards responding, not
  // reading).
  "decisions:read",
  "decisions:review",
  // M51 (ADR-173 D10): CRUD over the caller's OWN notification subscriptions.
  // Deliberately absent from AGENT_TOKEN_SCOPES and CROSS_PROJECT_AGENT_SCOPES —
  // an agent must not edit where a human gets notified. The owner always comes
  // from `auth-context`, never from the request body (D9), so holding the scope
  // grants reach over one's own rows and nobody else's.
  "notifications:subscriptions",
  "hitl:respond:human",
  "hitl:attachments:upload",
  "runs:media:read",
  "comments:read",
  "comments:create",
  "relations:read",
  "relations:create",
  "relations:delete",
  // M-triager (ADR-112): read-only discovery of the project's launchable flows
  // and the enabled platform ACP runners a triage verdict may assign.
  "flows:read",
  "runners:read",
  "agents:trigger",
  "runs:delegate",
  "runs:collect",
  "runs:cancel",
  // M37 (ADR-100): the orchestrator's promote-a-reviewed-child privilege.
  "runs:promote",
  // ADR-141: branch sync + reopen (promote-class ops). Maps to the `promoteRun`
  // project action, NOT the `readBoard` fallback (see PROJECT_ACTION_BY_SCOPE).
  "runs:sync",
  // ADR-034 amendment: crashed-run Recover AND Discard. ONE scope for both,
  // because ADR-034 designed them as a single RBAC pair under the `recoverRun`
  // project action — two scopes onto one action are two mappings free to drift.
  // Deliberately NOT in AGENT_TOKEN_SCOPES or CROSS_PROJECT_AGENT_SCOPES: no
  // `runs:*` scope is, and an agent must neither spend another project's
  // execution budget nor terminate its runs.
  "runs:recover",
  "waits:signal",
  // ADR-122 (Project Brain): recall / retain over the project-memory substrate.
  // Access is additionally gated by projects.brain_enabled and, for agent
  // tokens, the can_read_brain / can_write_brain link axes.
  "memory:read",
  "memory:write",
  // Native structured knowledge has separate current owner/source policies.
  "knowledge:read",
  "knowledge:propose",
  "knowledge:review",
  "knowledge:confirm",
  "knowledge:manage",
  "specialists:read",
  // Assignment clients use current owner/source authority; context mutation requires read and update.
  "assignments:read",
  "assignments:submit",
  "assignments:update",
  "assignments:accept",
  // Human answers are never granted to agent, coordinator or librarian credentials.
  "assignments:answer",
  // Human delivery recovery is excluded from every machine grant set.
  "assignments:recover",
  // Cancellation stops owned agents; like recovery it is never in a machine grant set.
  "assignments:cancel",
  "targets:read",
  "targets:logs",
  "targets:restart",
  "targets:recover",
  "spaces:release:observe",
  // ADR-152 (agent memory): the agent's OWN per-attachment memory.md. A SEPARATE
  // store from Project Brain — reusing `memory:write` would make one grant open
  // two stores, re-coupling exactly the axes ADR-152 separates. Access is
  // additionally gated by agent_project_links.memory_enabled; neither the scope
  // nor the flag alone authorizes a write.
  "agent_memory:read",
  "agent_memory:propose",
  "agent_memory:write",
  // ADR-145 (Evaluation Lab) D10/D12: attempt-bound evaluator judge scopes. These
  // are minted ONLY on a judge attempt's ephemeral agent token
  // (EVALUATION_JUDGE_TOKEN_SCOPES in lib/agents/tokens.ts) — deliberately NOT in
  // AGENT_TOKEN_SCOPES. A judge reads ONLY its token-bound evidence snapshot and
  // submits exactly one result; it can browse nothing and mutate no task/comment/
  // relation. The token binds the execution/attempt, so no tool accepts a study /
  // run / snapshot / item-owning id from the client.
  "evaluations:context:read",
  "evaluations:evidence:read",
  "evaluations:objective:read",
  "evaluations:result:submit",
  // ADR-186 (personal librarian): cross-project discovery and read surfaces.
  // Every list/search/count filters by the caller's visible projects first.
  "projects:read",
  "work:read",
  "activity:read",
  // ADR-187 D10b: an operator message to an existing run, as its human owner.
  // Never `runs:delegate` — the librarian does not impersonate a coordinator.
  "runs:message",
  // ADR-187 / ADR-190: the librarian's own personal surfaces. The routes behind
  // them admit ONLY a librarian token.
  "librarian:cards",
  "librarian:memory",
  "librarian:history",
  "schedules:read",
  "agents:read",
  "agents:configure",
  "agents:launch",
  "schedules:manage",
  "schedules:trigger",
  "notifications:events",
  "scratch:read",
  "scratch:start",
  "scratch:message",
  "scratch:control",
  "scratch:share",
  "spaces:read",
  "spaces:manage",
  "spaces:members",
  "spaces:projects",
  "spaces:relations",
  "spaces:discuss",
  "initiatives:read",
  "initiatives:propose",
  "initiatives:confirm",
  "initiatives:evidence",
  "initiatives:review",
] as const;

// M34 (ADR-089): the fixed scope set issued to per-launch ephemeral agent
// tokens — task/comment/triage/relations ops only.
export const AGENT_TOKEN_SCOPES = [
  "tasks:read",
  // ADR-156 D6b: agents may create tasks. This is a SAME-PROJECT privilege
  // expansion as much as a cross-project one — every agent in every project
  // gains it the moment this grant lands, which is what forced the
  // `runs.agent_chain_depth` cap to cover same-project A↔B loops too. The other
  // two legs of the agent-gains-an-op triple already exist: the route
  // `POST /api/v1/ext/projects/[slug]/tasks` declares `scopeLabel:
  // "tasks:create"` and `PROJECT_ACTION_BY_SCOPE` maps it to `createTask`.
  // A task created with no flowId is a flowless simple-intent task —
  // `unconfigured` until triage fills the flow (the existing ADR-112 path).
  "tasks:create",
  // M-triager (ADR-112 §6.2): clarify mode sharpens the task title/prompt via
  // `task_update` before recording the verdict.
  "tasks:update",
  "tasks:triage",
  "hitl:request",
  "comments:read",
  "comments:create",
  "relations:read",
  "relations:create",
  "relations:delete",
  // M-triager (ADR-112): the triager's ephemeral token reads the launchable
  // flow + enabled-runner catalogs before stamping a verdict.
  "flows:read",
  "runners:read",
  // ADR-122: memory scopes are in the fixed agent-token set; actual access is
  // still gated by can_read_brain / can_write_brain on the agent-project link.
  "memory:read",
  "memory:write",
  // Read/propose only. Work acceptance never grants factual confirmation authority.
  "knowledge:read",
  "knowledge:propose",
  // Context reads require an exact native assignment/input appointment and complete source capture.
  // This scope alone grants no assignment browsing, Brain read or cross-project reach.
  "assignments:read",
  "assignments:update",
  // ADR-152: in the fixed agent-token set; the per-link memory_enabled axis
  // still gates the actual write.
  "agent_memory:read",
  "agent_memory:propose",
  "agent_memory:write",
] as const satisfies readonly (typeof TOKEN_SCOPES)[number][];

// ADR-156 D6: the write-safe subset an agent token minted in ANOTHER project
// may exercise here, intersected with the token's own scopes at check time.
// This is an ALLOW-LIST, never a deny-list: a scope added to AGENT_TOKEN_SCOPES
// later is refused cross-project by default and must be added here on purpose.
//
// Deliberately excluded, and why:
//   runs:*             — never in AGENT_TOKEN_SCOPES anyway; an outside agent
//                        must not spend another project's execution budget.
//   tasks:update       — mutating a sibling's EXISTING task content from
//   tasks:triage         outside; creating a new task is additive, editing is
//                        not.
//   hitl:request       — would create human-input demand in a project whose
//                        humans never opted into this agent.
//   flows:read         — catalog disclosure about a project the agent is not
//   runners:read         attached to for execution.
//   memory:read        — project-scoped knowledge stores, each gated by its own
//   memory:write         per-link axis (can_read_brain / can_write_brain /
//   agent_memory:write   memory_enabled) that reach does not imply.
//
// Membership is necessary but not always sufficient: `relations:delete` is
// narrowed AT THE OPERATION to edges the calling agent authored (see
// removeTaskRelation's `onlyAuthoredBy`). Being on this list means "may be
// exercised across the boundary", not "unrestricted once across".
export const CROSS_PROJECT_AGENT_SCOPES = [
  "tasks:read",
  "tasks:create",
  "comments:read",
  "comments:create",
  "relations:read",
  "relations:create",
  "relations:delete",
] as const satisfies readonly (typeof TOKEN_SCOPES)[number][];

// ADR-186 D3: the explicit grant a librarian turn token carries — the owner's
// business-work surface. Deliberately absent: `hitl:respond`,
// `hitl:respond:human`, `runs:promote`, `runs:delegate`, `runs:collect`,
// `agent_memory:write`, `memory:write`, `notifications:subscriptions`,
// `agents:trigger` and every evaluation scope. Human-only decisions reach the
// owner as confirmation cards instead. The live project role is re-checked on
// every request, so holding a scope never exceeds what the owner may do.
export const LIBRARIAN_TOKEN_SCOPES = [
  "projects:read",
  "work:read",
  "activity:read",
  "decisions:read",
  "tasks:read",
  "tasks:create",
  "tasks:update",
  "tasks:triage",
  "comments:read",
  "comments:create",
  "relations:read",
  "relations:create",
  "relations:delete",
  "flows:read",
  "runners:read",
  "memory:read",
  "knowledge:read",
  "agent_memory:read",
  "runs:read",
  "runs:launch",
  "runs:cancel",
  "runs:recover",
  "runs:sync",
  "runs:message",
  "readiness:read",
  "hitl:read",
  "hitl:inbox:read",
  "hitl:request",
  "librarian:cards",
  "librarian:memory",
  "librarian:history",
] as const satisfies readonly (typeof TOKEN_SCOPES)[number][];

// ADR-186 D3: the read-only subset an Explain turn receives. Update text and
// teammate answers are data, never authority, so no scope here can effect.
export const LIBRARIAN_READ_SCOPES = [
  "projects:read",
  "work:read",
  "activity:read",
  "decisions:read",
  "tasks:read",
  "comments:read",
  "relations:read",
  "flows:read",
  "runners:read",
  "memory:read",
  "knowledge:read",
  "agent_memory:read",
  "runs:read",
  "readiness:read",
  "hitl:read",
  "hitl:inbox:read",
  "librarian:history",
] as const satisfies readonly (typeof LIBRARIAN_TOKEN_SCOPES)[number][];

// ADR-186: scopes whose routes admit ONLY a librarian turn token. They are
// machine-only — never offered in a personal token picker.
export const LIBRARIAN_ONLY_TOKEN_SCOPES = [
  "librarian:cards",
  "librarian:memory",
  "librarian:history",
] as const satisfies readonly (typeof LIBRARIAN_TOKEN_SCOPES)[number][];

export type LibrarianOnlyTokenScope =
  (typeof LIBRARIAN_ONLY_TOKEN_SCOPES)[number];

// Scopes the `*` wildcard deliberately does NOT imply: they are a separate
// axis, granted only by naming them exactly. `normalizeTokenScopes` keeps them
// alongside `*` for that reason, so any scope picker must treat the two axes as
// independent — ticking `*` must not drop an exact grant, and vice versa.
// Defined here rather than in the server-only scopes module so the UI reads the
// same list instead of mirroring it.
export const EXACT_ONLY_TOKEN_SCOPES: ReadonlySet<string> = new Set([
  "decisions:review",
  "agent_memory:read",
  "hitl:respond:human",
  "hitl:scratch:request",
  "hitl:attachments:upload",
  "runs:media:read",
  "hitl:lookup:repo",
  "runs:changes:read",
  "runs:artifacts:read",
  "waits:signal",
  "targets:read",
  "targets:logs",
  "targets:restart",
  "targets:recover",
  "spaces:release:observe",
  "schedules:read",
  "agents:read",
  "agents:configure",
  "agents:launch",
  "schedules:manage",
  "schedules:trigger",
  "notifications:events",
  "scratch:read",
  "scratch:start",
  "scratch:message",
  "scratch:control",
  "scratch:share",
  "spaces:read",
  "spaces:manage",
  "spaces:members",
  "spaces:projects",
  "spaces:relations",
  "spaces:discuss",
  "initiatives:read",
  "initiatives:propose",
  "initiatives:confirm",
  "initiatives:evidence",
  "initiatives:review",
]);

export const TOKEN_SCOPE_VALUES = [TOKEN_SCOPE_ALL, ...TOKEN_SCOPES] as const;

export type TokenScope = (typeof TOKEN_SCOPE_VALUES)[number];

export const ASSISTANT_TOKEN_MEDIA =
  "application/vnd.maister.assistant-token.v1+json";

const sharedGrants = [
  "tasks:create",
  "tasks:read",
  "tasks:update",
  "tasks:triage",
  "runs:launch",
  "runs:read",
  "readiness:read",
  "comments:read",
  "comments:create",
  "relations:read",
  "relations:create",
  "relations:delete",
  "flows:read",
  "runners:read",
  "agents:trigger",
  "hitl:read",
  "hitl:respond",
] as const;

// Human consent and wildcard consent are separate from named grants.
// Register additional privileges only with their guarded live operations.
export const PUBLIC_TOKEN_GRANTS = {
  P: [
    ...sharedGrants,
    "tasks:complete",
    "runs:changes:read",
    "runs:artifacts:read",
    "hitl:lookup:repo",
    "hitl:request",
    "hitl:inbox:read",
    "decisions:read",
    "decisions:review",
    "notifications:subscriptions",
    "hitl:attachments:upload",
    "runs:media:read",
    "runs:cancel",
    "runs:promote",
    "runs:sync",
    "runs:recover",
    "memory:read",
    "memory:write",
    "knowledge:read",
    "knowledge:propose",
    "knowledge:review",
    "knowledge:confirm",
    "knowledge:manage",
    "specialists:read",
    "assignments:read",
    "assignments:submit",
    "assignments:update",
    "assignments:accept",
    "assignments:answer",
    "assignments:recover",
    "assignments:cancel",
    "targets:read",
    "targets:logs",
    "targets:restart",
    "targets:recover",
    "spaces:release:observe",
    "agent_memory:read",
    "projects:read",
    "work:read",
    "activity:read",
    "runs:message",
    "schedules:read",
    "agents:read",
    "agents:configure",
    "agents:launch",
    "schedules:manage",
    "schedules:trigger",
    "notifications:events",
    "scratch:read",
    "scratch:start",
    "scratch:message",
    "scratch:control",
    "scratch:share",
    "spaces:read",
    "spaces:manage",
    "spaces:members",
    "spaces:projects",
    "spaces:relations",
    "spaces:discuss",
    "initiatives:read",
    "initiatives:propose",
    "initiatives:confirm",
    "initiatives:evidence",
    "initiatives:review",
  ],
  U: [
    ...sharedGrants,
    "schedules:read",
    "runs:recover",
    "runs:message",
    "runs:cancel",
    "spaces:release:observe",
    "agents:read",
    "agents:configure",
    "agents:launch",
    "schedules:manage",
    "schedules:trigger",
  ],
  S: [...sharedGrants, "agents:read", "waits:signal", "gates:report"],
} as const satisfies Record<"P" | "U" | "S", readonly TokenScope[]>;

const KNOWN_SCOPES: ReadonlySet<string> = new Set(TOKEN_SCOPE_VALUES);

export function isTokenScope(value: string): value is TokenScope {
  return KNOWN_SCOPES.has(value);
}
