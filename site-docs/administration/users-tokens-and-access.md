---
title: "Users, project access, and API tokens"
description: "Activate accounts, assign global and project roles, and issue scoped personal or project access tokens."
---

MAIster keeps a person's platform account, project membership, and external
tool credentials separate. Manage them as three independent grants.

## Prerequisites

- Global `admin` access for account lifecycle and global roles.
- Project `admin` or `owner` access for project membership and project tokens.
- Any active user can manage their own profile and personal API tokens.

## Account lifecycle

Public registration creates a `pending` account with the global `member` role.
A global administrator opens **Users** and activates that account before the
person can sign in. Each account stays in one of three states:

| Status | Effect |
| --- | --- |
| Pending | Credentials exist, and MAIster refuses sign-in until an administrator approves the account. |
| Active | The person can sign in and use granted global and project permissions. |
| Disabled | Existing browser sessions and personal tokens lose authority. |

On the **Users** screen, a global administrator can also create accounts,
change roles, reset passwords, activate accounts, and disable accounts. MAIster
blocks administrators from disabling or demoting themselves and stops removal
of the last active global administrator.

When single sign-on (OIDC or GitHub OAuth2) is configured, accounts created via
a trusted identity provider can activate automatically (`auto_active`) or land
in `pending` awaiting review (`pending_approval`). **Users** shows each user's
connected identity provider(s), locks global role changes when the role is
synced on login by the IdP, and hides local password reset for SSO-only
accounts without a local password. See [Single sign-on (OIDC & OAuth2)](/administration/oidc-and-sso)
for details.

## Global and project roles

Global roles are `viewer`, `member`, and `admin`. Project roles are `viewer`,
`member`, `admin`, and `owner`.

Open **Project → Members** to add an existing platform user, change a member's
project role, or remove them. Adding a project member never creates a platform
account. Global administrators hold owner-level access across all projects.

Assign the smallest role that fits a teammate's work. A viewer inspects Runs
and evidence. A member runs delivery work and answers human-in-the-loop
requests. Project administrators manage packages, agents, integrations, and
membership.

## Personal API tokens

The MCP `personal-assistant` profile accepts a personal user token.
The `project-integration` profile accepts a project service token. Both accept
a project-bound user token within that project and the owner's current role.
Grant `tasks:read` for `task_list`. Run and Librarian credentials are ineligible
for these profiles.

Open **Account → Personal API tokens** to connect a personal assistant or
user-owned automation.

1. Enter a descriptive name and an optional expiration date.
2. Pick only the capability groups the client needs.
3. Enable human HITL responses only if the client should submit decisions on a
   person's behalf.
4. Copy the token from the once-only reveal and store it in your client's secret
   store.

The plaintext starts with `mai_`, appears once, and never lands in MAIster
storage. A personal token acts only inside projects its active owner can reach.
Revoking the token or disabling the owner blocks later requests.

MAIster separates the `hitl:respond:human` scope from wildcard grants (`*`).
That boundary lets a personal assistant read the cross-project Inbox without
permission to answer decisions. Once you grant `hitl:respond:human`, the
assistant can relay an Inbox request into chat, return your decision, and close
the request in MAIster. The built-in Inbox stays the primary product surface,
and chat acts as an optional API client.

## Personal review and agent-memory integrations

Issue a global personal token from **Account → Personal API tokens** and grant
only the scopes your client needs.

| Operation | Token scopes |
| --- | --- |
| Read the human review queue | `decisions:read` and the content scope for the proposal kind |
| Read Brain, structured knowledge, or agent-memory proposals | `memory:read` for Project Brain, `knowledge:read` for structured knowledge, or `agent_memory:read` (selected on its own) for agent memory |
| Decide a specific Brain or vault proposal | `decisions:review` (selected on its own) and the matching content scope |
| Read the vault catalog, notes, or their revisions | `agent_memory:read` (selected on its own) |

For a personal MCP process, set `MAISTER_MCP_TOOLSET=personal-knowledge` and
pass the token in `MAISTER_ACCESS_TOKEN`. Fetch an item with
`proposal_review_get` before calling `proposal_review_decide`. Reuse the
original request key on retry after a lost response; pick a fresh version and
key after a conflict. The server rechecks current access on every read.

## Project API tokens

Open **Project → Integrations** to create a project-owned token. Use project
tokens for CI, webhooks, or services whose access must hold steady across team
membership changes.

Each project token stays bound to one project and opens chosen operations under
the versioned external API. MAIster writes the token, actor, scope, method,
endpoint, result, and target project to the audit log for each identified call,
without storing the plaintext secret.

## Edit an issued token

Choose **Edit** in the personal or project token list to update the name,
scopes, or expiration. Saving keeps the existing secret, so connected clients
need no new credential. Owners edit personal tokens; project administrators
edit project tokens. MAIster records every changed field in the lifecycle audit
log.

You can reactivate an expired token by extending or clearing its expiration.
Revoked tokens stay permanent and cannot return to service. Token identity,
owner, and project cannot change. MAIster locks machine-issued agent and
coordinator tokens against edits and reserves the `agent-run:` and
`orchestrator-run:` name prefixes.

## Platform-agent tokens

MAIster creates short-lived, project-bound tokens for platform-agent Runs at
launch, injects them into the session, applies the agent's fixed scope set and
project grants, and revokes them at terminal state or when you disable the
attachment. Operators never copy these tokens into package files.

Cross-project agent access stays off by default. Turning it on inside the
target project's agent attachment opens only the restricted cross-project
operation set and still enforces the agent-chain depth limit.

## Failure signals

- Pending or disabled account: MAIster refuses sign-in and names the account
  status.
- Forced password change: application actions stay blocked until you save a new
  password.
- `401`: the token is missing, expired, revoked, or tied to an inactive owner.
- `403`: the authenticated actor lacks the required global or project
  permission.
- Hidden `404` on cross-project agent calls: either the target does not exist
  or the target project has not granted access to that agent.

## Connect a personal notification destination

1. Use a global personal token with `notifications:subscriptions`. To receive references, also grant
   `notifications:events` and read access to the selected source, such as
   `tasks:read` for `task.changed`.
2. Use `notification_subscription_preview` with a destination URL, a server-side
   `env:NAME` signing reference and the events you want. Show the owner the
   destination and impact. After approval, send that proposal and its
   `consentDigest` to `notification_subscription_create` within five minutes.
3. Read `t` from `X-Maister-Signature` and `deliveryId` from
   `X-Maister-Delivery-Id`. Compute HMAC-SHA256 with the signing secret over
   `t.deliveryId.rawBody`, including both dots and the unmodified body bytes.
   Compare the hex digest in constant time with the `v1` values in
   `X-Maister-Signature`. Reject unmatched deliveries and deduplicate by event ID. Use `event_reference_resolve` with the original token. If access
   changes, stop processing inaccessible references.
4. Before changing or deleting a destination, get both current revisions with
   `notification_subscription_list`. Review the change with that record as
   `previous`. A 409 requires a new review.

For a fresh activity view, grant `activity:read` and use `activity_feed` with
`pagination: "snapshot"`. Keep the token, filters and page size fixed while
following `nextCursor`. Restart after 15 minutes or `external_resync_required`.
Use `resumeCursor` with `waitMs` up to 25000 to wait for a change, then read
the current records.

## Related guides

- [Single sign-on (OIDC & OAuth2)](/administration/oidc-and-sso)
- [Identity provider recipes](/administration/oidc-providers)
- [Project workspace](/product-tour/project-workspace)
- [MCP servers and secret references](/administration/mcp-and-secrets)
- [Human-in-the-loop](/guides/human-in-the-loop)
