---
title: "Single sign-on (OIDC & OAuth2)"
description: "Configure OpenID Connect and GitHub OAuth2 identity providers, provisioning policies, role synchronization, and federated logout while preserving local database authentication."
---

MAIster supports local database authentication out of the box and optionally
connects to one or more OpenID Connect (OIDC) or GitHub OAuth2 identity
providers (IdPs). Local accounts remain active unless you explicitly turn them
off, so teams can run pure local sign-in, hybrid SSO with a break-glass local
administrator, or SSO-only deployments.

## Prerequisites

- A running MAIster Web instance reachable at its public origin (`AUTH_URL` in
  production behind HTTPS).
- A secret signing key in `AUTH_SECRET` (at least 32 random bytes).
- For OIDC/OAuth2 providers: client credentials registered at your identity
  provider with callback URI `<AUTH_URL>/api/auth/callback/<providerId>`.
- Optional: a dedicated 32-byte encryption key in
  `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY` for encrypting stored IdP tokens at rest.

## Authentication topologies

Choose the topology that fits your environment:

| Topology | Key environment variables | Behavior |
| --- | --- | --- |
| Local database only (default) | No OIDC variables set | Email/password sign-in and self-registration (pending admin approval) work identically with zero external dependencies. |
| Hybrid SSO + break-glass local admin | `MAISTER_AUTH_PROVIDERS` or `MAISTER_OIDC_*` + `MAISTER_AUTH_LOCAL_ENABLED=true` | Login screen displays SSO buttons alongside the email/password form. Local self-registration defaults to `false` once external providers are configured. |
| SSO-only | `MAISTER_AUTH_PROVIDERS` or `MAISTER_OIDC_*` + `MAISTER_AUTH_LOCAL_ENABLED=false` | Only external providers appear on login. Existing local sessions, password sign-in, and local registration are refused. Pending local password changes apply again when local sign-in resumes. |

If you set `MAISTER_AUTH_LOCAL_ENABLED=false` without at least one valid
external provider, MAIster fails fast at startup to prevent operator lockout.

Before switching to SSO-only, sign in through the external provider and verify
administrator access in a separate browser session. For initial setup, start
in hybrid mode with a local administrator, then verify the external account's
role and sign-in. If the external path becomes unavailable, restore hybrid
mode and use the retained local administrator credentials. Rotate any temporary
or reset password when prompted.

An OIDC provider ID is bound to its original issuer after accounts are linked.
For a different issuer, assign a new provider ID and register its callback URI.

## Environment configuration reference

### Global authentication variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `AUTH_SECRET` | Required | Session JWT signing key and fallback key material for token encryption. Never log or commit this value. |
| `AUTH_URL` | Inferred in dev | Public HTTPS origin of MAIster Web (for example `https://maister.example.com`). |
| `MAISTER_AUTH_LOCAL_ENABLED` | `true` | Enables or disables local email/password sign-in. |
| `MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED` | `true` when no external providers; `false` otherwise | Controls self-service local registration on `/login` and `POST /api/auth/register`. |
| `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY` | Derived from `AUTH_SECRET` | Optional 32-byte key (base64 or 64-char hex) used to encrypt stored provider access, refresh, and ID tokens with AES-256-GCM. |

### Single-provider OIDC shorthand (`MAISTER_OIDC_*`)

For a single standard OIDC provider, set the flat `MAISTER_OIDC_*` variables
instead of writing JSON:

```bash
MAISTER_OIDC_ISSUER=https://idp.example.com/realms/maister
MAISTER_OIDC_CLIENT_ID=maister-web
MAISTER_OIDC_CLIENT_SECRET=<client-secret-from-idp>
MAISTER_OIDC_NAME="Company SSO"
MAISTER_OIDC_ID=oidc
MAISTER_OIDC_SCOPES="openid email profile"
MAISTER_OIDC_PROVISIONING_MODE=auto_active
MAISTER_OIDC_LINK_BY_EMAIL=verified_only
MAISTER_OIDC_ROLE_SYNC_MODE=sync_on_login
MAISTER_OIDC_ROLE_CLAIM=realm_access.roles,groups
MAISTER_OIDC_ROLE_MAP='{"admin":["maister-admin"],"member":["maister-member"],"viewer":["maister-viewer"]}'
MAISTER_OIDC_DEFAULT_ROLE=member
MAISTER_OIDC_GROUPS_CLAIM=groups
MAISTER_OIDC_ALLOWED_DOMAINS=example.com
MAISTER_OIDC_REQUIRED_GROUPS=engineering
MAISTER_OIDC_PROJECT_ROLE_CLAIM=groups,realm_access.roles
MAISTER_OIDC_PROJECT_ROLE_PATTERN=^maister:project:(?<slug>[a-z0-9-]+):(?<role>owner|admin|member|viewer)$
MAISTER_OIDC_FEDERATED_LOGOUT=true
MAISTER_OIDC_BACKCHANNEL_LOGOUT=true
```

### Multi-provider configuration (`MAISTER_AUTH_PROVIDERS`)

To configure multiple providers (for example Keycloak plus GitHub, or two
separate OIDC tenants), pass a JSON array in `MAISTER_AUTH_PROVIDERS`.
`MAISTER_AUTH_PROVIDERS` and `MAISTER_OIDC_*` shorthand variables are mutually
exclusive — setting both at the same time fails closed at startup so configuration
cannot silently conflict.

Each provider entry supports:

| Field | Applies to | Description |
| --- | --- | --- |
| `id` | All | URL-safe slug (`^[a-z0-9][a-z0-9_-]{0,31}$`). Cannot be `credentials`. Used in `/api/auth/callback/<id>`. |
| `kind` | All | `"oidc"` for OpenID Connect (PKCE S256) or `"github"` for GitHub OAuth2. |
| `name` | All | Display name rendered on the login button and user account cards. |
| `issuer` | `oidc` | HTTPS issuer URL for OIDC Discovery (`/.well-known/openid-configuration`). |
| `clientId`, `clientSecret` | All | Confidential client credentials from the provider. Keep `clientSecret` server-only. |
| `scopes` | All | Space-delimited scopes (default: `openid email profile` for OIDC; `read:user user:email` for GitHub). |
| `allowInsecureHttp` | `oidc` | Allows plain `http://` issuer URLs for local development only (default `false`). |
| `authorizationUrl`, `tokenUrl`, `userinfoUrl`, `jwksUri`, `endSessionUrl` | `oidc` | Optional explicit endpoint overrides when discovery is unavailable or uses split internal/external hostnames. |
| `provisioningMode` | All | `"auto_active"` (default for `oidc`), `"pending_approval"` (default for `github`), or `"existing_only"`. |
| `linkByEmail` | All | `"verified_only"` (default) or `"never"`. |
| `syncProfileOnLogin` | All | Whether to update `name` and avatar `image` from IdP claims on sign-in (default `true`). |
| `allowedDomains` | All | Optional list of permitted email domains (case-insensitive; requires IdP-verified email). |
| `groupsClaim` | `oidc` | Dot-path claim inspected for `requiredGroups` and default project-role lookup (default `"groups"`). |
| `requiredGroups` | `oidc` | Optional list of groups; the user must belong to at least one value in `groupsClaim`. |
| `roleSyncMode` | All | `"sync_on_login"` (default when any role or project mapping is configured), `"initial_only"`, or `"manual"` (default otherwise). |
| `roleClaims` | `oidc` | Dot-path list inspected for global roles (for example `["realm_access.roles", "groups"]`). |
| `roleMap` | `oidc` | Maps MAIster roles (`admin`, `member`, `viewer`) to IdP role or group names. |
| `requireMappedRole` | `oidc` | Refuses sign-in when no claim matches `roleMap` instead of falling back to `defaultRole` (default `false`). |
| `defaultRole` | All | Fallback global role when no IdP role matches (default `"member"`). |
| `projectRoleClaims` | `oidc` | Optional dot-path list for project role claims (defaults to `[groupsClaim, ...roleClaims]`). |
| `projectRolePattern` | `oidc` | Optional regex with named capture groups `slug` and `role` to map IdP groups to project memberships. |
| `projectRoleMap` | `oidc` | Optional explicit map from claim values to `{ "projectSlug": "...", "role": "..." }` (`owner`, `admin`, `member`, or `viewer`). |
| `federatedLogout` | `oidc` | Enables RP-Initiated Logout redirect to the IdP on Sign out (default `true`). |
| `backchannelLogout` | `oidc` | Enables the `POST /api/auth/oidc/backchannel-logout/<id>` endpoint (default `true`). |

## Provisioning and approval policies

Control whether new users signing in through an external IdP gain immediate
access or require administrator approval:

- **`auto_active`** — Recommended for trusted private and enterprise IdPs
  (Keycloak, Entra ID, Okta, Authentik). First-time users are created in
  `active` status automatically without manual admin approval.
- **`pending_approval`** — Recommended for public identity providers (Google
  without strict domain/group gating, or GitHub). First-time users are created
  in `pending` status and redirected back to `/login` with an awaiting-approval
  notice until a global administrator activates them on **Users**.
- **`existing_only`** — Rejects unknown users. Only people who already have a
  MAIster account can sign in.

Pair `allowedDomains` and `requiredGroups` with `auto_active` whenever an IdP
directory includes contractors or external guests who should not automatically
enter MAIster.

## Account linking and migrating existing local users

External accounts are uniquely identified by `(provider, subject)`. When a
person signs in with an external provider for the first time:

- **`linkByEmail: "verified_only"` (default):** MAIster links the external
  identity to an existing MAIster user with the same email address **only when
  the IdP explicitly asserts a verified email** (`email_verified: true` for
  OIDC, or a verified primary email from GitHub). Unverified email claims never
  link to existing accounts.
- **`linkByEmail: "never"`:** MAIster never auto-links by email; if an account
  with that email already exists, sign-in is refused so an administrator can
  resolve the collision explicitly.

Existing active local users who migrate to SSO keep their user ID, local
password (for hybrid mode), project history, and personal API tokens. If a
verified external login matches an unapproved `pending` local registration,
MAIster clears the unverified local password hash so a pre-registrant cannot
take over the account. Users can view linked providers under **Account →
Connected identity providers**. Users who only sign in via SSO do not have a
local password; MAIster hides the **Change password** shortcut and displays a
provider-managed notice on `/account/password`.

## Global and project role mapping

MAIster evaluates claims from the ID token and UserInfo payload according to
`roleSyncMode`:

| Mode | Global role behavior | Admin UI behavior |
| --- | --- | --- |
| `sync_on_login` | Recomputes the user's global role on every external sign-in using `roleMap` (precedence: `admin` > `member` > `viewer`, falling back to `defaultRole`). | Role dropdown on **Users** is locked as IdP-managed so manual edits cannot drift from the IdP. |
| `initial_only` | Maps the global role once on first provisioning; subsequent logins leave manual admin changes intact. | Global administrators can change the user's role freely on **Users**. |
| `manual` | Assigns `defaultRole` on creation (unless `requireMappedRole: true` enforces a mapped role) and never overwrites roles on subsequent logins. | Global administrators manage roles exclusively in MAIster. |

Safety guarantees during role synchronization:

- **Last-active-admin protection:** If an IdP claim would demote the sole
  remaining active global administrator in MAIster, MAIster preserves `admin`
  access and logs an error so the instance cannot lock itself out.
- **Project memberships:** When `projectRolePattern` or `projectRoleMap` is
  configured with `roleSyncMode: "sync_on_login"`, MAIster grants, updates, and
  revokes only memberships that were synced by that provider. Manually added
  project members are never overwritten or removed, and claims referencing
  unknown project slugs are safely ignored.
- **Disabled users:** If an administrator disables a user in MAIster, external
  sign-in is refused even when the user is still active in the IdP.

## Federated logout and personal API tokens

### RP-Initiated Logout

When `federatedLogout` is enabled on an OIDC provider, clicking **Sign out** in
MAIster clears the local session cookie and redirects the browser to the IdP's
`end_session_endpoint` with `client_id`, `post_logout_redirect_uri`
(`<AUTH_URL>/login`), and the decrypted `id_token_hint` for the departing
session when available. Each session has its own encrypted hint, kept for up to
31 days. The app returns to `/login` when it cannot resolve the IdP endpoint.

### Back-Channel Logout 1.0

When `backchannelLogout` is enabled, MAIster exposes:

```text
POST <AUTH_URL>/api/auth/oidc/backchannel-logout/<providerId>
```

Configure this URL in your IdP's client settings. MAIster validates the signed
`logout_token` JWT against the provider's JWKS (`iss`, `aud`, `events`,
`sub`/`sid`, `iat`, `exp`, `jti` replay protection, and absence of `nonce`), records
the revocation, and terminates matching browser sessions on their next request
with a notice on `/login`. Invalid tokens return `400`. A discovery or JWKS
outage returns `500` so the provider can retry.

### Personal API tokens boundary

External browser sign-out and Back-Channel Logout revoke **browser sessions**
only. User-issued personal API tokens (`mai_...`) keep their own explicit
lifecycle and remain active until revoked by the owner or until the user
account itself is disabled in **Users**.

## Success criteria

- Opening `/login` shows the configured provider button(s) and hides self-signup
  unless `MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED=true`.
- Completing sign-in provisions or links the user with the expected global role
  and lands administrators on `/` and non-administrators on `/work`.
- **Account → Connected identity providers** lists the active provider and
  verified subject email.
- **Users** displays the provider badge and locks IdP-managed roles when
  `roleSyncMode` is `sync_on_login`.
- Signing out redirects through the IdP `end_session_endpoint` and returns to
  `/login`.

## Troubleshooting and failure signals

Set `LOG_LEVEL=debug` on the MAIster Web process to trace the authentication
pipeline. MAIster emits structured logs under four logger names without ever
printing `clientSecret`, `id_token`, `access_token`, `refresh_token`, or
encryption keys:

- `auth-config` — Startup parsing of `MAISTER_AUTH_PROVIDERS` and
  `MAISTER_OIDC_*`, active provider summary, and startup validation errors.
- `auth-oidc-claims` — Role and project-role claim extraction counts and
  resolved roles.
- `auth-oidc-sync` — Provisioning decisions (`created`, `linked`, `updated`),
  policy refusals, and last-admin protection events.
- `auth-backchannel-logout` — Back-Channel Logout token verification outcomes
  and rejection reasons.

Common `/login?error=...` failure signals:

| Error code (`?error=...`) | Cause and remediation |
| --- | --- |
| `pending` | Account awaiting administrator approval (`pending_approval`). Activate the user in **Users** or switch a trusted private IdP to `auto_active`. |
| `disabled` | User was disabled in **Users**. Reactivate the user in MAIster before retrying. |
| `domain_not_allowed` / `group_required` | User's email failed `allowedDomains` or claims missed `requiredGroups`. Verify IdP group mappers and `groupsClaim`. |
| `role_required` | `requireMappedRole: true` is set and no IdP claim matched `roleMap`. Assign a mapped role/group in the IdP. |
| `account_not_provisioned` | Provider uses `provisioningMode: "existing_only"` and no matching MAIster user exists yet. Pre-create the user in **Users**. |
| `email_unverified` / `email_missing` / `email_conflict` | IdP omitted `email_verified: true`, returned no email, or attempted to change email to an address already owned by another MAIster account. |
| `link_conflict` | `linkByEmail: "never"` refused linking onto an existing email, or the target row already had an unverified external account link. |
| `session_revoked` | A Back-Channel Logout revoked the browser session. Sign in again to establish a fresh session. |
| `oidc_error` | Unexpected OIDC callback or reconciliation failure. Inspect `auth` / `auth-oidc-sync` server logs. |

## Related guides

- [Identity provider recipes (Keycloak, Entra ID, Okta, Google, GitHub)](/administration/oidc-providers)
- [Users, project access, and API tokens](/administration/users-tokens-and-access)
- [Deployment](/operations/deployment)
