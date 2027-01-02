# Identity and access domain

## Purpose

The **identity and access** domain covers signed-in MAIster users, their
account settings, password lifecycle, Auth.js sessions, and role checks before
project or run actions. The domain boundary ends at project-specific
authorization decisions; per-project roster management lives in
[`project-membership.md`](project-membership.md).

Status: **Implemented** — credentials auth, admin-approved account
activation, DB-authoritative roles/status, forced password change, the signed-in
user menu, personal settings, normal password changes, admin password reset, and
sign-out are wired in `web/`.

## Domain entities

- **User** — authenticated person persisted in `users`; owns display name,
  email, password hash, global role, `account_status`, and
  `must_change_password`.
  See [`../database-schema.md#users`](../database-schema.md#users).
- **Account status** — `users.account_status` with lifecycle
  `pending -> active -> disabled`. Only `active` can sign in or pass protected
  API gates.
- **Auth session** — Auth.js JWT-backed browser session; server code treats
  the JWT as an identity pointer and re-reads the user row before authority
  decisions.
- **Global role** — `users.role` with order `viewer < member < admin`;
  checked by `requireGlobalRole()`.
- **Project membership** — per-project role row in `project_members`;
  checked by `requireProjectRole()` and `requireProjectAction()`.
- **Account settings** — `/account` page and `updateProfile` server action;
  edits `users.name` only.
- **Password settings** — `/account/password` page and
  `updateAccountPassword` server action; updates `users.password_hash`.
- **Personal API tokens** (Implemented) — `/account` token-management section plus
  `GET/POST/DELETE /api/account/tokens`; creates `project_tokens` rows with
  `token_kind='user'`, `owner_user_id=<current user>`, and `project_id IS NULL`.
  Verification reuses this domain's live owner-state checks before any external
  operation may run.
- **Agent tokens and the cross-project subset** (Implemented — ADR-156) —
  `project_tokens` rows with `token_kind='agent'` are minted per agent launch,
  bound to exactly ONE project, named `agent-run:<runId>`, and carry the fixed
  `AGENT_TOKEN_SCOPES` set ([`agents.md`](agents.md)).
  `CROSS_PROJECT_AGENT_SCOPES` (`web/types/token-scopes.ts`) is the strict
  subset of those scopes that MAY be exercised against a project the token is
  not bound to. It is an allow-list — anything outside it is refused by default,
  so a scope added to `TOKEN_SCOPES` or `AGENT_TOKEN_SCOPES` later never gains
  cross-project reach by omission.
- **User menu** — top-nav affordance that shows name, email, role, personal
  settings, password change, and sign-out.

## State machine

```mermaid
stateDiagram-v2
    [*] --> SignedOut
    SignedOut --> PendingApproval: public registration<br/>account_status=pending
    PendingApproval --> Active: admin activates account
    Active --> Disabled: admin disables account
    Disabled --> Active: admin re-enables account
    SignedOut --> PasswordChangeRequired: credentials sign-in<br/>active + must_change_password=true
    SignedOut --> Active: credentials sign-in<br/>active + must_change_password=false
    PasswordChangeRequired --> Active: POST /change-password<br/>sets password_hash<br/>must_change_password=false
    Active --> Active: POST /account<br/>updates users.name
    Active --> Active: POST /account/password<br/>updates password_hash
    Active --> PasswordChangeRequired: admin resets password<br/>must_change_password=true
    Active --> SignedOut: user menu sign out
    Active --> SignedOut: user row deleted<br/>JWT refresh returns null
```

## Process flows

### Public registration and admin activation (Implemented)

```mermaid
sequenceDiagram
    actor U as New user
    actor A as Admin
    participant UI as Register form
    participant API as POST /api/auth/register
    participant DB as Postgres
    participant AU as /admin/users

    U->>UI: submit name + email + password
    UI->>API: create account request
    API->>DB: INSERT users role=member, account_status=pending
    API-->>UI: 201 {status:"pending"}
    UI-->>U: waiting for admin approval
    A->>AU: open user management
    AU->>DB: SELECT users without password_hash
    A->>AU: activate user
    AU->>DB: UPDATE users SET account_status=active
    U->>UI: sign in with credentials
```

### Credentials sign-in and DB-authoritative session (Implemented)

```mermaid
sequenceDiagram
    actor U as User
    participant UI as Login page
    participant A as Auth.js credentials provider
    participant DB as Postgres
    participant L as App layout / authz

    U->>UI: submit email + password
    UI->>A: signIn("credentials")
    A->>DB: SELECT users WHERE email=lower(email)
    DB-->>A: user row
    A->>A: verify bcrypt password
    alt account_status=pending
        A-->>UI: reject with pending approval message
    else account_status=disabled
        A-->>UI: reject with disabled-account message
    else account_status=active
        A-->>UI: set session JWT {id, role, mustChangePassword}
        UI-->>U: redirect into app
        L->>DB: SELECT live users row by session.user.id
        alt must_change_password=true
            L-->>U: redirect /change-password
        else active account
            L-->>U: render app shell + user menu
        end
    end
```

[Personal host browser authorization](execution-host-browser-authorization.md) derives ownership from the same live session. PostgreSQL advances `account_security_revision` when status, global role or password security changes. Browser host authorization checks this revision before it can activate a host.

### Personal settings update (Implemented)

```mermaid
sequenceDiagram
    actor U as User
    participant M as User menu
    participant P as /account page
    participant SA as updateProfile server action
    participant AZ as requireActiveSession
    participant DB as Postgres

    U->>M: open menu
    M-->>U: settings + password + sign out
    U->>P: open Personal settings
    U->>SA: submit display name
    SA->>AZ: require active signed-in user
    AZ->>DB: SELECT live users row
    alt no session or must_change_password
        AZ-->>SA: MaisterError
        SA-->>U: auth gate response
    else active
        SA->>SA: zod trim/min/max validate name
        SA->>DB: UPDATE users SET name=...
        SA-->>U: saved state
    end
```

### Personal API token management (Implemented)

Personal tokens are account-owned credentials for user-operated agents. They are
created from `/account`, not from a project settings surface, and are valid only
while the owner remains an active MAIster user.

```mermaid
sequenceDiagram
    actor U as User
    participant P as /account page
    participant API as /api/account/tokens
    participant AZ as requireActiveSession
    participant DB as Postgres

    U->>P: open Personal API tokens section
    P->>API: GET /api/account/tokens
    API->>AZ: require active signed-in user
    API->>DB: SELECT project_tokens WHERE owner_user_id=user.id AND project_id IS NULL
    API-->>P: token rows without token_hash or plaintext token
    U->>P: create token (name, expiry, scopes, humanHitl)
    P->>API: POST /api/account/tokens
    API->>AZ: require active signed-in user
    API->>DB: INSERT project_tokens token_kind=user project_id=NULL owner_user_id=user.id
    API-->>P: 201 token metadata + plaintext token once
    U->>P: revoke token
    P->>API: DELETE /api/account/tokens/{tokenId}
    API->>DB: UPDATE matching owner token SET revoked_at=now()
    API-->>P: 204
```

### Cross-project token authority (Implemented — ADR-156)

`handleExt` refuses any project a bearer is not bound to, at two near-identical
sites (the URL-slug arm and the `resolveProjectId` arm). Three token classes meet
that seam and only two of them may ever cross. The agent arm's full predicate —
the ordered checks and their `reason` values — lives in [`agents.md`](agents.md)
flow (l) (R7 — not restated here).

```mermaid
flowchart TD
    R[ext request — addressed project ≠ the token's binding] --> K{token class}
    K -- user token with project_id NULL --> U[MAY cross — per-request RBAC re-check<br/>the owner must hold the mapped project action on the target project too]
    K -- user or project token with project_id set --> P[REFUSED — a project-bound token has no authority outside its project]
    K -- agent token --> A{canAgentReachProject}
    A -- allowed --> C[continue — audit projectId = TARGET, actor label agent:id]
    A -- denied --> D[existence-hidden 404 + WARN carrying the reason]
    P --> S[URL-addressed project: the same existence-hidden 404<br/>target named in the body, e.g. toTaskKey: UNAUTHORIZED 403 with its own audit row]
```

**`CROSS_PROJECT_AGENT_SCOPES` — the admitted subset (Implemented — ADR-156).**
Intersected with the token's actual scopes at check time; membership here is
necessary, never sufficient.

| Scope | Admitted cross-project? | Rationale |
| ----- | ----------------------- | --------- |
| `tasks:read` | yes | reading the sibling's board is the minimum a coordinating agent needs |
| `tasks:create` | yes | files the sibling-side task that a cross-repo decomposition requires; the new task is additive and never touches existing content |
| `comments:read` | yes | reads the sibling thread it is about to answer |
| `comments:create` | yes | the coordination channel itself — append-only, mutates nothing |
| `relations:read` | yes | reads the gating graph, which spans both ends after ADR-155 |
| `relations:create` | yes | mints the cross-project `blocks` / `depends_on` / `requires` edge |
| `relations:delete` | yes, **self-authored only** | removing an edge it minted must not need a human on the far side — but only edges it minted: the DELETE carries `actor_type='agent' AND actor_id=<caller>`, so a human- or other-agent-authored `blocks`/`requires` edge cannot be dropped from outside (a blocked delete returns the same `removed:false` as a missing one) |

**Deliberate exclusions (Implemented — ADR-156).** Every scope not in the table
above is refused by the allow-list; these are the ones whose exclusion is a
decision rather than an accident.

| Scope | Why it never crosses |
| ----- | -------------------- |
| `runs:launch`, `runs:read`, `runs:delegate`, `runs:collect`, `runs:cancel`, `runs:promote`, `runs:sync` | every run op — none is in `AGENT_TOKEN_SCOPES` at all, so an agent drives execution in no project, its own included |
| `tasks:update` | mutating a sibling's EXISTING task content from outside that project |
| `tasks:triage` | same, for the verdict — a sibling's routing decision stays with that project's triager |
| `hitl:request` | would create a HITL request in a project whose humans never opted into this agent |
| `flows:read` | catalog disclosure — the sibling's installed flows |
| `runners:read` | catalog disclosure — the sibling's enabled runners |
| `memory:read`, `memory:write` | Project Brain is a project-scoped knowledge store (ADR-122); its `can_read_brain` / `can_write_brain` link axes are grants inside ONE project |
| `agent_memory:write` | the agent's own per-attachment `memory.md` is per-project by construction (ADR-152) |

**`tasks:create` joins `AGENT_TOKEN_SCOPES` (Implemented — ADR-156).** This is a
SAME-project privilege expansion as well as a cross-project one: every agent in
every project gains task creation the moment the grant lands, not only agents
acting across projects. An *agent gains an op* change
moves three things together: the route's `scopeLabel`, that scope's
`PROJECT_ACTION_BY_SCOPE` entry, and the `AGENT_TOKEN_SCOPES` grant. Here only
the grant list changes — the route
(`POST /api/v1/ext/projects/[slug]/tasks`, `scopeLabel: "tasks:create"`) and the
mapping (`PROJECT_ACTION_BY_SCOPE["tasks:create"] = "createTask"`) already
exist. The mapping is load-bearing, not cosmetic: scope resolution ends in
`?? "readBoard"`, so an unmapped write scope silently resolves to the
viewer-level action.

**A flowless agent-created task is not a defect (Implemented — ADR-156).** A task an
agent creates with no `flowId` is a flowless simple-intent task, `unconfigured`
until a triage verdict fills the flow — the existing ADR-112 path
([`tasks.md`](tasks.md)), needing no new work.

### Password change from account settings (Implemented)

```mermaid
sequenceDiagram
    actor U as User
    participant P as /account/password page
    participant SA as updateAccountPassword server action
    participant AZ as requireActiveSession
    participant DB as Postgres

    U->>P: submit new password + confirmation
    SA->>AZ: require active signed-in user
    AZ->>DB: SELECT live users row
    SA->>SA: validate length >= 12 and confirmation match
    SA->>SA: bcrypt hash password
    SA->>DB: UPDATE users SET password_hash=..., must_change_password=false
    SA-->>U: saved state
```

### Forced password change (Implemented)

```mermaid
sequenceDiagram
    actor U as User
    participant L as (app) layout
    participant P as /change-password page
    participant SA as changePassword server action
    participant DB as Postgres

    L->>DB: load session user
    DB-->>L: must_change_password=true
    L-->>U: redirect /change-password
    U->>SA: submit new password + confirmation
    SA->>DB: UPDATE users SET password_hash=..., must_change_password=false
    SA-->>U: redirect /
```

### Admin user management — list and edit (Implemented)

The admin user list is a **server-rendered page** (`/admin/users`); there is
no `GET /api/admin/users` JSON endpoint. Edits go through the single
aggregating `PATCH /api/admin/users/{userId}` route — one request may carry
any subset of `{role, status, password, mustChangePassword, name, email}`.

```mermaid
sequenceDiagram
    actor A as Admin
    participant UI as /admin/users (SSR)
    participant API as PATCH /api/admin/users/{userId}
    participant AZ as requireGlobalRole(admin)
    participant DB as Postgres

    A->>UI: open user management (page load)
    UI->>DB: SELECT users without password_hash (SSR)
    DB-->>UI: user list
    UI-->>A: rendered user table
    A->>UI: activate/disable/role-change/password-reset (one or many fields)
    UI->>API: PATCH {role?, status?, password?, mustChangePassword?, name?, email?}
    API->>AZ: require active global admin
    AZ->>DB: SELECT live admin row
    API->>API: refuse self-disable or self-demotion
    API->>DB: serialize role/status edits and confirm another admin can sign in
    alt guard fails
        API-->>UI: 409 PRECONDITION
    end
    alt duplicate email
        API-->>UI: 409 CONFLICT
    end
    API->>DB: UPDATE users SET ...fields..., updated_by=adminId, updated_at=now()
    API-->>UI: 200
```

### Admin create user (Implemented)

The admin creates a user account without requiring public registration.
Local and hybrid deployments return an initial password once and require a
password change on first sign-in. SSO-only deployments pre-provision the
account without a local password and return `tempPassword: null`.

```mermaid
sequenceDiagram
    actor A as Admin
    participant UI as /admin/users
    participant API as POST /api/admin/users
    participant AZ as requireGlobalRole(admin)
    participant DB as Postgres

    A->>UI: fill create-user form (name, email, role, status, password?)
    UI->>API: POST {name, email, role, status, password?}
    API->>AZ: require active global admin
    AZ->>DB: SELECT live admin row
    alt local sign-in enabled
        API->>API: hash supplied password or generate and hash one
        API->>DB: INSERT user with password_hash and must_change_password=true
    else SSO-only
        API->>DB: INSERT user with password_hash=NULL and must_change_password=false
    end
    alt duplicate email
        API-->>UI: 409 CONFLICT
    else created
        API-->>UI: 201 {id, tempPassword}
        UI-->>A: show temporary password once when present, otherwise close the form
    end
```

### Admin edit identity — name and email (Implemented)

Email is normalized to lowercase before uniqueness check and storage.

```mermaid
sequenceDiagram
    actor A as Admin
    participant UI as /admin/users
    participant API as PATCH /api/admin/users/{userId}
    participant DB as Postgres

    A->>UI: edit name or email field
    UI->>API: PATCH {name?, email?}
    API->>API: lowercase-normalize email if present
    API->>DB: check unique email (excluding this userId)
    alt duplicate email
        API-->>UI: 409 CONFLICT
    end
    API->>DB: UPDATE users SET name?=..., email?=lowercase,<br/>updated_by=adminId, updated_at=now()
    API-->>UI: 200
```

### Admin hard-delete unused account (Implemented)

Hard-delete is permitted only for accounts that have never been used:
`account_status='pending'`, `last_login_at IS NULL`, and no rows in
`runs`, `scratch_runs`, `node_attempts`, `actor_identities`, `tasks`,
`project_tokens.created_by`, `project_tokens.owner_user_id`, or `workspaces`.
The UI confirms eligible deletions. It offers Disable instead after an
ineligible or referenced account refusal. Missing users and self-delete get
their own refusal messages. The 409 reason vocabulary is defined in the
[Admin Users API contract](../api/web.openapi.yaml).

```mermaid
flowchart TD
    Start["DELETE /api/admin/users/{userId}"] --> Self{"self-delete?"}
    Self -- yes --> Pre1["409 PRECONDITION"]
    Self -- no --> Pred{"account_status='pending' AND last_login_at IS NULL AND no linked rows?"}
    Pred -- no --> Pre2["409 PRECONDITION — offer disable instead"]
    Pred -- yes --> Cascade["DELETE users (cascade: project_members, sessions, accounts)"]
    Cascade --> Done["200 ok"]
```

## Per-render memoization (Implemented)

Server reads that every authenticated page repeats are memoized for one React
Server Components render with React `cache`. The memo scope is the render's
async context, not a timer: outside it (route handlers, server actions, workers
and scheduler jobs started outside a render) `cache` passes through, so every
call re-reads the database, and "deleting a user invalidates authority on the
next server request" is unchanged. Async work started inside a render,
including an `after()` callback registered there, stays in that render's
context after the response ends, so such work MUST NOT read through the
memoized readers below.

| Reader | Memo key | Bypass |
| ------ | -------- | ------ |
| `getDecisionsQueue` / `getDecisionsCount` (`web/lib/queries/decisions.ts`) | `(userId, role, projectId \|\| "", companyKey)` from `decisionsCacheKey`: `companyKey` is `"*"` for an absent `companyIds`, otherwise the JSON of the sorted unique ids (`[]` → `"[]"`) | explicit `client` argument |
| `getSessionUser` and the Auth.js `jwt` callback (`web/lib/authz.ts`, `web/auth.ts`, `web/lib/auth/revocation.ts`) | `getSessionUser` takes no argument, so its key is the render itself; the row lookup (`loadUserCached`) is keyed by the session user id and the OIDC Back-Channel Logout revocation check (`isOidcSessionRevokedCached`) is keyed by `(provider, oidcSub, oidcSid, sessionIssuedAtMs)` | none; outside a render each call reads |
| `getVisibleProjects` / `getActionableProjectIds` (`web/lib/queries/visible-projects.ts`) | the positional arguments on the default-client path | explicit `client` argument |

- **MEMO-01:** Calls whose scopes normalize to the same `decisionsCacheKey` MUST share one computation within a render.
- **MEMO-02:** `companyIds: []` MUST produce a different key from an absent `companyIds`, so a project-only read is never widened to every company.
- **MEMO-03:** A call that passes an explicit `client` MUST compute on every call.
- **MEMO-04:** A session user row MUST be read at most once per render across `getSessionUser()` and the `jwt` callback, and on every call outside a render.
- **MEMO-05:** A memoized list MUST be returned as a fresh array on every call, so a caller mutating its result cannot change another caller's result.

### External assistant access (Implemented)

A public caller is classified from immutable verified bindings under the [external authority rules](external-operations.md). Issue exact grants only to eligible classes. Opt into the new setup contract explicitly, reject missing or empty selections there, and preserve stored grants and the separate Human switch. Recheck active membership and effective project action on replay. Never infer continuity from a shared user after token replacement.

### Private project agent conversations

Private discussions require an active member with repository and board access, the original owner and every source grant. Administrators have no implicit private reader role. Launch, recovery and any deliberate export require their own current permissions. See the [turn lifecycle](project-agent-conversations.md#state-machine) and [ADR-258](../decisions/adr-258.md).

## Expectations

- Every protected app page and route handler MUST re-read the live `users` row before rendering; JWT claims (`role`, `mustChangePassword`) MUST NOT be treated as authority.
- Role-gated server actions and route handlers MUST call `requireActiveSession()` before reading protected resources; non-active accounts are rejected with `ACCOUNT_INACTIVE`.
- Public registration MUST be gated by `isLocalLoginEnabled() && isLocalRegistrationEnabled()` (`403 UNAUTHORIZED` `local_registration_disabled` when off); when enabled, it creates `users.role = 'member'` and `users.account_status = 'pending'`; credentials sign-in MUST reject `pending` and `disabled` accounts with a specific UI message.
- Admin create (POST `/api/admin/users`) MUST set `must_change_password=true` and generate a one-time `tempPassword` when local login is enabled (in SSO-only mode, `password_hash=NULL`, `must_change_password=false`, `tempPassword=null`); `tempPassword` MUST NEVER be logged or stored plain-text.
- `users.password_hash` MUST NEVER be returned by any API response.
- `users.email` MUST be stored lowercase; admin edit and public registration both normalize before uniqueness check and upsert.
- Admin mutations MUST reject self-disable, self-demotion, and removing the last active global admin with a configured sign-in path. They also refuse active IdP-managed role edits (`admin_user_role_idp_managed`), password or forced rotation for OIDC-only accounts (`admin_user_password_idp_managed`), and local password or rotation edits in SSO-only mode (`local_auth_disabled`). Each guard returns `PRECONDITION` (409).
- Admin hard-delete is permitted ONLY when `account_status='pending'` AND `last_login_at IS NULL` AND no rows reference the user in `runs`, `scratch_runs`, `node_attempts`, `actor_identities`, `tasks`, `project_tokens.created_by`, `project_tokens.owner_user_id`, or `workspaces`; otherwise return `PRECONDITION`. `(Implemented)`
- Every admin mutation (create/edit) MUST stamp `created_by` on insert and `updated_by` + `updated_at` on update. `(Implemented)`
- When local login is enabled (`MAISTER_AUTH_LOCAL_ENABLED=true`) and the user has a local password, `users.must_change_password = true` MUST redirect to `/change-password` from the app layout and `GET /api/auth/post-login` and block role-gated APIs with `PASSWORD_CHANGE_REQUIRED`. SSO-only mode rejects local session JWTs, allows external sessions through the interactive password gate, and preserves the stored rotation requirement so it applies again when local sign-in resumes.
- `/account/password` MUST update only the signed-in user's `users.password_hash` (refusing `local_auth_disabled` and `oidc_only_account` with `PRECONDITION`); `/account` MUST update only `users.name`.
- `GET/POST/DELETE /api/account/tokens` MUST operate only on the signed-in
  user's `project_tokens` rows where `project_id IS NULL`; project-bound tokens
  stay under project Integrations. (Implemented)
- A personal token MUST be usable only while its `owner_user_id` resolves to a
  live `users` row with `account_status='active'` and
  `must_change_password=false`. (Implemented)
- [External operation receipts](../decisions/adr-249.md) belong to the verified token ID. Receipt lookup requires the original scope and current project action, including any second project. A replacement PAT receives a separate namespace. Service tokens have no human owner. (Implemented)
- Deleting a user MUST invalidate authority on the next server request because `getSessionUser()` cannot resolve the live `users` row.
- A `project_tokens` row with a non-NULL `project_id` MUST NEVER be authorized
  against any other project; only NULL-`project_id` user tokens (RBAC re-checked
  per request on both ends) and reach-granted `token_kind='agent'` tokens may
  cross. *(Implemented — ADR-156.)*
- Every member of `CROSS_PROJECT_AGENT_SCOPES` MUST have a
  `PROJECT_ACTION_BY_SCOPE` entry. Unmapped scopes fail closed (`undefined` →
  403 `UNAUTHORIZED`), never falling back to `readBoard` (see
  [`external-operations.md`](external-operations.md)). *(Implemented — ADR-156 / ADR-249.)*
- `tasks:create` MUST be a member of `AGENT_TOKEN_SCOPES` and MUST map to
  `PROJECT_ACTION_BY_SCOPE["tasks:create"] = "createTask"`, and the grant MUST
  apply to every agent token in every project, not only to cross-project calls.
  *(Implemented — ADR-156.)*

## Edge cases

- **No valid session** -> `MaisterError("UNAUTHENTICATED", ...)`; the UI
  redirects to `/login`. See [`../error-taxonomy.md`](../error-taxonomy.md).
- **Valid credentials but `account_status=pending`** -> sign-in is rejected
  with a pending-approval message; no session is created.
- **Valid credentials but `account_status=disabled`** -> sign-in is rejected
  with a disabled-account message; no session is created.
- **Old session after account disable** -> role-gated APIs reject with
  `ACCOUNT_INACTIVE` before project/run data is read.
- **Valid session but insufficient global or project role** ->
  `MaisterError("UNAUTHORIZED", ...)`; do not reveal protected resource details.
- **`must_change_password=true` on a role-gated action** ->
  `MaisterError("PASSWORD_CHANGE_REQUIRED", ...)`; route to `/change-password`.
- **Deleted user referenced by an old session** -> `getSessionUser()` returns
  null after the DB lookup; Auth.js JWT refresh returns null and signs the
  browser out.
- **Profile name is blank or longer than 120 chars** -> `updateProfile`
  returns the profile validation error and does not update `users.name`.
- **Password shorter than 12 chars or confirmation mismatch** -> password
  actions return a form error and do not update `users.password_hash`.
- **User changes their password from `/account/password`** -> existing sessions
  are not explicitly revoked in the current target; future session-revocation
  policy belongs in a separate security decision.
- **Personal token owner is deleted** -> new personal token rows require
  `owner_user_id NOT NULL`; operators must revoke/delete personal tokens before
  deleting the owner. Legacy ownerless rows fail closed because no live owner can
  be authorized. (Implemented)
- **Personal token owner is disabled or must change password** -> external token
  calls return 403 before route work; the failure audit row does not reveal held
  scopes or token material. (Implemented)
- **Account token route receives a project id** -> request is invalid; project
  binding is not accepted on `/api/account/tokens`. (Implemented)
- **Duplicate email on admin create or edit** -> `MaisterError("CONFLICT", ...)`; 409. `(Implemented)`
- **Hard-delete of a user with protected content references (including Space authorship, owned discussions, recovery records, confirmations, and review decisions)** -> `MaisterError("PRECONDITION", ...)`; 409; admin is offered disable instead. `(Implemented)`
- **Self-delete, self-disable, or self-demotion** -> `MaisterError("PRECONDITION", ...)`; 409. `(Implemented)`
- **Admin removes last active global admin** -> `MaisterError("PRECONDITION", ...)`; 409. `(Implemented)`
- **Project-bound token addresses another project** -> existence-hidden 404 when
  the project is URL-addressed, or `MaisterError("UNAUTHORIZED", ...)` (403) with
  its own audit row when the cross-project target is named in the request body;
  neither response reveals which scopes the token holds. `(Implemented — ADR-156)`

## Public token issuance

Account creates a personal P token for the active user. Project Settings requires `editSettings` and issues U for the current user or S for the project. Both use the [same grant lists](../../web/types/token-scopes.ts) in the browser and at the write boundary. PATCH derives the credential class under the row lock. A rename leaves stored grants intact, including older wildcard grants. Replacing scopes drops the wildcard unless explicitly selected. Human response is a separate personal `humanHitl` choice.

For POST send a non-empty `scopes` array. Clients that previously omitted it receive `422 CONFIG` and must select grants, for example `["tasks:read"]`. The ordinary JSON format accepts a literal `"*"` as explicit consent. The assistant format `application/vnd.maister.assistant-token.v1+json` requires named grants, a name and an explicit project kind for project issuance. Only `broadConsent: true` adds the wildcard there. Neither format derives exact grants from a wildcard. Runtime issuance remains separate. See the [request schemas](../api/web.openapi.yaml).

## Linked artifacts

- DB schema: [`../database-schema.md#users`](../database-schema.md#users),
  [`../database-schema.md#sessions`](../database-schema.md#sessions),
  [`../database-schema.md#project_members`](../database-schema.md#project_members).
- Project membership management: [`project-membership.md`](project-membership.md).
- OIDC and OAuth2 federation (Implemented — [ADR-231](../decisions/adr-231.md)): [`oidc-federation.md`](oidc-federation.md).
- Personal token behavior:
  [`external-operations.md`](external-operations.md),
  [`hitl.md`](hitl.md),
  [`../screens/account.md`](../screens/account.md),
  [`../../.ai-factory/specs/feature-user-access-tokens.md`](../../.ai-factory/specs/feature-user-access-tokens.md).
- API: [`../api/web.openapi.yaml`](../api/web.openapi.yaml) §Auth.js routes
  and authentication notes, plus `GET/POST/DELETE /api/account/tokens`
  (Implemented).
- Error taxonomy: [`../error-taxonomy.md`](../error-taxonomy.md)
  (`UNAUTHENTICATED`, `UNAUTHORIZED`, `PASSWORD_CHANGE_REQUIRED`,
  `ACCOUNT_INACTIVE`).
- Cross-project agent reach (Implemented, ADR-156):
  [ADR-156](../decisions.md#adr-156-cross-project-agent-facade-reach),
  [`agents.md`](agents.md) (the reach predicate, the `runs.agent_chain_depth`
  budget, the attachment grant), [`external-operations.md`](external-operations.md)
  (the ext surface the subset is exercised through); source
  `web/types/token-scopes.ts` + `web/lib/tokens/ext-handler.ts`, planned
  `web/lib/agents/cross-project-reach.ts`.
- Source: `web/auth.ts`, `web/auth.config.ts`, `web/lib/authz.ts`,
  `web/lib/users.ts`, `web/app/api/admin/users/route.ts`,
  `web/app/(app)/layout.tsx`, `web/components/chrome/user-menu.tsx`,
  `web/app/(app)/account/actions.ts`,
  `web/app/change-password/actions.ts`,
  `web/app/api/account/tokens/route.ts`,
  `web/app/api/account/tokens/[tokenId]/route.ts`.
