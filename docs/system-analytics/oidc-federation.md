# OIDC and OAuth2 federation domain

## Purpose

The **OIDC and OAuth2 federation** domain governs external identity-provider configuration, just-in-time user provisioning, verified-email account linking, encrypted IdP token persistence, global and project role synchronization, RP-Initiated Logout, OIDC Back-Channel Logout 1.0 session revocation, and loop-free browser session invalidation. Local credentials lifecycle and personal API tokens remain in [`identity-access.md`](identity-access.md); manual project roster management remains in [`project-membership.md`](project-membership.md); company grants (`company_grants`) remain explicit administrator grants outside OIDC sync.

Status: **Implemented** ([ADR-231](../decisions/adr-231.md), migrations `0430_oidc_provider_support` and `0431_oidc_logout_hints`).

## Domain entities

- **Auth provider config** — env-validated (`MAISTER_AUTH_PROVIDERS` JSON or `MAISTER_OIDC_*` shorthand) entry of `kind: "oidc"` or `kind: "github"`, carrying `id`, `name`, provisioning policy (`auto_active | pending_approval | existing_only`), linking policy (`verified_only | never`), access filters (`allowedDomains`, `requiredGroups`, `requireMappedRole`), role mapping (`roleSyncMode`, `roleClaims`, `roleMap`, `defaultRole`, `projectRoleClaims`, `projectRolePattern`, `projectRoleMap`), and logout flags (`federatedLogout`, `backchannelLogout`). See [`../configuration.md`](../configuration.md).
- **External account (`accounts`)** — link between `(provider, provider_account_id)` and `users.id`, carrying `issuer`, `provider_email`, `provider_username`, `last_synced_at`, bounded `synced_claims_summary`, and AES-256-GCM encrypted `access_token`, `refresh_token`, and `id_token`. See [`../db/identity-access-domain.md`](../db/identity-access-domain.md).
- **Provider-managed role ownership (`users.role_managed_by_provider`, `project_members.managed_by_provider`)** — nullable provider ID recording whether a user's global role or a specific project membership is owned by an active `sync_on_login` provider (`NULL` = locally managed).
- **OIDC logout revocation (`oidc_logout_revocations`)** — durable revocation row keyed by `(provider, oidc_sid)` and/or `(provider, provider_account_id, revoked_before)` written by Back-Channel Logout and pruned by `system_sweep` past `expires_at`.
- **OIDC logout hint (`oidc_logout_hints`)** — encrypted per-login ID token for RP-Initiated Logout. A session carries an opaque handle. The logout action claims the matching unexpired hint by handle, issuer, user, provider and subject.
- **OIDC logout JTI cache (`oidc_logout_jti_cache`)** — single-use `(provider, jti)` replay-protection ledger pruned by `system_sweep` past `expires_at`.

## State machine

The diagram below shows external-account lifecycle and federated session transitions (`OIDC-T01`–`OIDC-T08`).

```mermaid
stateDiagram-v2
    [*] --> PendingOidc: OIDC-T02 pending_approval first login<br/>users(pending, last_login_at=NULL)
    [*] --> ActiveOidc: OIDC-T01 auto_active first login<br/>users(active, password_hash=NULL)
    ActiveLocalUser --> HybridUser: OIDC-T03 verified_only email link<br/>password_hash preserved + accounts linked
    PendingLocalUser --> ActiveOidc: OIDC-T03b verified link (auto_active)<br/>pending local password_hash wiped
    PendingLocalUser --> PendingOidc: OIDC-T03c verified link (pending_approval)<br/>pending local password_hash wiped
    PendingOidc --> ActiveOidc: admin activates in /admin/users
    PendingOidc --> [*]: admin hard-delete (last_login_at IS NULL)
    ActiveOidc --> ActiveOidc: OIDC-T04 repeat login<br/>reconcile profile + global/project roles
    HybridUser --> HybridUser: OIDC-T04 repeat login<br/>reconcile linked provider
    ActiveOidc --> SignedOut: OIDC-T06 RP-Initiated Logout<br/>local cookie cleared -> end_session_endpoint
    ActiveOidc --> SessionRevoked: OIDC-T05 Back-Channel Logout 1.0<br/>oidc_logout_revocations inserted
    SessionRevoked --> SignedOut: GET /api/auth/session-invalidated<br/>cookies cleared -> /login?error=session_revoked
    ActiveOidc --> Disabled: OIDC-T07 admin disables user<br/>clarifications cancelled, spaces frozen
    Disabled --> ActiveOidc: admin re-enables user
```

## Process flows

### OIDC / GitHub sign-in, JIT provisioning, linking and role sync (`OIDC-T01`–`T04`) (Implemented)

`reconcileOidcSignIn` executes inside one PostgreSQL transaction as the sole writer for external sign-ins (Auth.js operates in pure JWT mode without `DrizzleAdapter` double-writes).

```mermaid
sequenceDiagram
    actor U as User
    participant L as /login (AuthCard)
    participant A as Auth.js (/api/auth/*)
    participant S as reconcileOidcSignIn
    participant DB as Postgres
    participant PL as GET /api/auth/post-login

    U->>L: Click Continue with Provider
    L->>A: signIn(providerId, redirectTo=/api/auth/post-login?next=...)
    A-->>U: 302 IdP authorize (PKCE + state + nonce)
    U->>A: Callback with code + state
    A->>S: callbacks.signIn({account, profile})
    S->>S: Check email_missing, allowedDomains+emailVerified, requiredGroups, requireMappedRole
    alt access gate refused
        S-->>A: /login?error=<reason>
    else allowed
        S->>DB: BEGIN -> lock admin-user-active-admin (if demoting) -> oidc-sub -> oidc-email
        S->>DB: Lookup accounts by (provider, sub) [verify email_verified on change & collision], else users by email (FOR UPDATE)
        alt disabled, link_conflict, email_unverified, email_conflict, or existing_only
            S-->>A: ROLLBACK -> /login?error=<reason>
        else active or pending_approval created
            S->>DB: Protect the last admin with a configured sign-in path and wipe unapproved pending local credentials
            S->>DB: Upsert users, AES-256-GCM encrypted accounts, managed_by_provider project_members
            S->>DB: COMMIT
            alt account_status = pending
                S-->>A: /login?error=pending
            else account_status = active
                A-->>U: Set JWT cookie (id, authProvider, oidcSub, oidcSid, sessionIssuedAtMs) -> 302 /api/auth/post-login
                U->>PL: GET /api/auth/post-login?next=...
                PL-->>U: 302 resolveLandingRoute(safeNext, liveRole)
            end
        end
    end
```

[Connect computer](../screens/connect-computer.md) uses this existing provider callback. Its narrow return path keeps the browser flow reference while MAIster checks account eligibility after sign-in. Approval remains a separate action in the active MAIster session.

### OIDC Back-Channel Logout 1.0 and loop-free invalidation (`OIDC-T05`, `OIDC-T08`) (Implemented)

The IdP posts a signed `logout_token` directly to MAIster; subsequent browser requests detect the revocation on the live DB lookup and clear stale cookies cleanly before landing on `/login`.

```mermaid
sequenceDiagram
    participant IdP as OIDC Provider
    participant BCL as POST /api/auth/oidc/backchannel-logout/{providerId}
    participant DB as Postgres
    actor U as Browser
    participant App as (app) Layout / authz
    participant Inv as GET /api/auth/session-invalidated

    IdP->>BCL: form-urlencoded logout_token (<= 16 KiB)
    alt unknown or BCL-disabled provider
        BCL-->>IdP: 404 not_found (Cache-Control no-store)
    else provider enabled
        BCL->>BCL: Verify Content-Type, 16 KiB cap, JWKS asymmetric signature, typ, BCL 1.0 claims
        alt invalid or replayed jti
            BCL-->>IdP: 400 invalid_request (Cache-Control no-store)
        else unexpected error
            BCL-->>IdP: 500 server_error (Cache-Control no-store)
        else valid
            BCL->>DB: BEGIN then INSERT oidc_logout_jti_cache and oidc_logout_revocations then COMMIT
            BCL-->>IdP: 200 (Cache-Control no-store)
        end
    end
    U->>App: Navigate with existing JWT cookie
    App->>DB: loadUserCached + isOidcSessionRevokedCached(sessionIssuedAtMs)
    DB-->>App: revoked = true
    App-->>U: 302 /api/auth/session-invalidated?reason=session_revoked
    U->>Inv: GET /api/auth/session-invalidated
    Inv-->>U: Expire Auth.js cookies + 302 /login?error=session_revoked
```

### RP-Initiated Federated Logout (`OIDC-T06`) (Implemented)

Local session termination always commits before redirecting to the external IdP, ensuring fail-closed logout even when discovery or token decryption fails.

```mermaid
sequenceDiagram
    actor U as User
    participant SA as signOutUser()
    participant A as Auth.js signOut
    participant FL as resolveFederatedLogoutUrl
    participant DB as Postgres
    participant IdP as IdP end_session_endpoint

    U->>SA: Click Sign out
    SA->>A: Read current session identity and opaque logout hint handle
    SA->>A: signOut({redirect: false}) — clear local cookie first
    SA->>FL: Check provider kind=oidc, federatedLogout, and validated end_session_endpoint
    alt local user / github / disabled / invalid endpoint
        FL-->>SA: null (no DB query)
        SA-->>U: 302 /login
    else federatedLogout enabled & endpoint valid
        FL->>DB: Claim this session's unexpired encrypted hint by handle and owner
        alt decrypt succeeded or hint absent
            SA-->>U: Redirect to end_session_endpoint with client_id, optional id_token_hint and same-origin post_logout_redirect_uri
            U->>IdP: End IdP session
            IdP-->>U: 302 /login
        else decrypt failed
            SA-->>U: 302 /login
        end
    end
```

## Requirements catalog (Implemented)

| ID | Requirement | Enforcement point |
| --- | --- | --- |
| `OIDC-R01` | Env config supports `1..N` providers (`MAISTER_AUTH_PROVIDERS`), single-provider `MAISTER_OIDC_*` shorthand, and independent `MAISTER_AUTH_LOCAL_ENABLED` / `MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED` toggles. | `web/lib/auth/config.ts` Zod validator |
| `OIDC-R02` | Generic `kind: "oidc"` (Discovery + endpoint overrides + PKCE/state/nonce) and built-in `kind: "github"` (OAuth 2.0 verified primary email) provider factories. | `web/lib/auth/providers.ts` |
| `OIDC-R03` | Additive migration `0430_oidc_provider_support` adds federation columns, revocations and replay tracking. Migration `0431_oidc_logout_hints` adds session-bound logout hints. Both preserve live rows. | `web/lib/db/schema.ts`, migrations `0430` and `0431` |
| `OIDC-R04` | `accounts.{access_token,refresh_token,id_token}` persisted strictly as AES-256-GCM ciphertext (`enc:v1:...`) with row+field AAD and HKDF key derivation. | `web/lib/auth/token-crypto.ts` |
| `OIDC-R05` | Safe dot-path claim extractor (`Object.hasOwn`, prototype guard), highest-privilege global role mapping, and regex/explicit project membership mapping. | `web/lib/auth/oidc-claims.ts` |
| `OIDC-R06` | Transactional JIT provisioning (`auto_active` \| `pending_approval` \| `existing_only`), access filters (`allowedDomains`, `requiredGroups`, `requireMappedRole`), and verified-email linking (`verified_only` \| `never`). | `web/lib/auth/oidc-sync.ts` |
| `OIDC-R07` | Global role sync (`sync_on_login` \| `initial_only` \| `manual`) with multi-provider `role_managed_by_provider` isolation and `admin-user-active-admin` advisory lock guard. | `web/lib/auth/oidc-sync.ts` |
| `OIDC-R08` | Project membership sync mutates only `managed_by_provider = providerId` rows, preserves manual (`NULL`) rows, and cancels clarifications on removal or downgrade to `viewer`. | `web/lib/auth/oidc-sync.ts` |
| `OIDC-R09` | Pure-JWT Auth.js mode (no `DrizzleAdapter`), `GET /api/auth/post-login` (`NAV-02` role landing), and `GET /api/auth/session-invalidated` + `proxy.ts` error pass-through. | `web/auth.ts`, `web/proxy.ts`, `web/app/api/auth/{post-login,session-invalidated}/route.ts` |
| `OIDC-R10` | OIDC discovery cache with 15m TTL, singleflight dedup, 5s timeout, explicit overrides, and HTTPS/dev-host scheme guard. | `web/lib/auth/oidc-discovery.ts` |
| `OIDC-R11` | `POST /api/auth/oidc/backchannel-logout/{providerId}` verifies JWKS + BCL 1.0 claims, records `jti` + revocation atomically, checks per-request revocation (`sessionIssuedAtMs`), and prunes expired rows in `system_sweep`. | `web/lib/auth/oidc-backchannel-logout.ts`, `revocation.ts`, `system-sweeps.ts` |
| `OIDC-R12` | RP-Initiated Logout clears the local Auth.js cookie, then redirects to the validated `end_session_endpoint` with a same-origin `post_logout_redirect_uri` and the departing session's decrypted `id_token_hint` when available. | `web/lib/auth/federated-logout.ts`, `web/app/(app)/account/actions.ts` |
| `OIDC-R13` | `/login` (`AuthCard`) renders configured SSO buttons, honors local login/register toggles, displays localized OIDC errors, and `POST /api/auth/register` refuses disabled signup (`403 UNAUTHORIZED`). | `web/components/auth/auth-card.tsx`, `web/app/api/auth/register/route.ts` |
| `OIDC-R14` | `/account`, `/account/password`, and `UserMenu` display connected IdPs and block password writes for OIDC-only users while preserving local and hybrid password management. | `web/lib/users.ts`, `web/app/(app)/account/*`, `web/components/chrome/user-menu*` |
| `OIDC-R15` | `/admin/users` and Project Members surface provider badges, enforce IdP-managed locks (`409 PRECONDITION` + allow-listed `details.reason`), and keep EN/RU i18n (`CLIENT_NAMESPACES`) in parity. | `web/lib/users.ts`, `web/lib/project-members.ts`, `web/lib/project-member-error.ts`, UI + messages |
| `OIDC-R16` | Separate dev-mode Keycloak compose overlay (`compose.keycloak.yml`, `deploy/keycloak/realm-maister.json`, `.env.keycloak.example`), env templates, and EN + RU Mintlify guides. | `compose.keycloak.yml`, `deploy/keycloak/*`, `.env.example`, `site-docs/` |

## Refusal and precondition allow-list (Implemented)

| Gate | Allow-list condition | Refusal outcome | Enforcement point |
| --- | --- | --- | --- |
| Auth config boot | Non-conflicting env, unique non-`credentials` IDs, `localLoginEnabled \|\| providers.length > 0`, `!(!localLoginEnabled && localRegistrationEnabled)`, `github` has no BCL/RP logout, valid token encryption key when `providers.length > 0` | `MaisterError("CONFIG")` | `parseAuthConfig`, `instrumentation-node.ts` |
| Local registration | `isLocalLoginEnabled() && isLocalRegistrationEnabled()` | Route: `403 UNAUTHORIZED` (`details.reason: "local_registration_disabled"`); Action: `{ ok: false, error: "registration_disabled" }` | `POST /api/auth/register`, `register()` action |
| OIDC email presence & domain verification | Trimmed non-empty email; when `allowedDomains` is non-empty, `email_verified === true` | `/login?error=email_missing \| email_unverified` | `reconcileOidcSignIn` |
| OIDC access filters | Domain in `allowedDomains` (if set), group in `requiredGroups` (if set), mapped role present (if `requireMappedRole`) | `/login?error=domain_not_allowed \| group_required \| role_required` | `evaluateAccessFilters`, `resolveGlobalRole` |
| OIDC email change (existing sub) | Email change on existing `(provider, sub)` requires `email_verified === true` and no other user holding that email | `/login?error=email_unverified \| email_conflict` | `reconcileOidcSignIn` |
| OIDC account linking | New `(provider, sub)` matching existing email requires `linkByEmail === "verified_only"`, `email_verified === true`, target not an unverified external account (`email_verified IS NULL` + existing `accounts` link), and `account_status !== "disabled"` | `/login?error=link_conflict \| email_unverified \| disabled` | `reconcileOidcSignIn` |
| OIDC provisioning | Unknown identity requires `provisioningMode ∈ {"auto_active","pending_approval"}` | `existing_only` → `/login?error=account_not_provisioned`; `pending_approval` → `/login?error=pending` | `reconcileOidcSignIn` |
| Admin user edit | `role` edit requires `role_managed_by_provider` not actively `sync_on_login`; `password` or `mustChangePassword=true` edit requires `password_hash IS NOT NULL` | `409 PRECONDITION` (`admin_user_role_idp_managed` \| `admin_user_password_idp_managed`) | `updateAdminUser` |
| Project member edit/remove | Row `managed_by_provider` is `NULL` or not actively `sync_on_login` | `409 PRECONDITION` (`project_member_idp_managed`) | `changeProjectMemberRole`, `removeProjectMember` |
| Back-Channel Logout | Provider configured as `oidc` with `backchannelLogout: true`, `Content-Type: application/x-www-form-urlencoded`, body ≤ 16 KiB, valid asymmetric JWKS JWT, `typ ∈ {"jwt","logout+jwt","application/logout+jwt"}` (case-insensitive, if present), valid BCL 1.0 claims including `exp`, unseen `(provider, jti)` | Unknown/disabled → `404`; invalid/replayed → `400`; dependency or unexpected failure → `500` (all `Cache-Control: no-store`) | `POST /api/auth/oidc/backchannel-logout/[providerId]`, `handleBackchannelLogout` |

## Expectations

- **OIDC-01:** Unset `MAISTER_AUTH_PROVIDERS` and `MAISTER_OIDC_ISSUER` MUST preserve default local-DB auth (`localLoginEnabled=true`, `localRegistrationEnabled=true`) with zero extra revocation queries on `"credentials"` sessions (enforced by `parseAuthConfig` and `authz-session-memo.test.ts`). `(Implemented)`
- **OIDC-02:** Conflicting shorthand+JSON env, duplicate/reserved provider IDs, `github` federated/backchannel flags, or zero enabled auth methods MUST fail closed with `MaisterError("CONFIG")` (enforced by `parseAuthConfig`). `(Implemented)`
- **OIDC-03:** Persisted `accounts.{access_token,refresh_token,id_token}` MUST be AES-256-GCM encrypted (`enc:v1:...`) with row+field AAD; plaintext IdP tokens MUST NEVER appear in Postgres, JWT cookies, API responses, or logs (enforced by `token-crypto.ts` and `oidc-sync.ts`). `(Implemented)`
- **OIDC-04:** External sign-in MUST resolve immutable `(accounts.provider, accounts.provider_account_id)` before email and refuse a configured provider ID with a different stored issuer or account type. Email linking MUST obey `linkByEmail` (`verified_only` requiring `email_verified=true` and a non-disabled target, or `never` refusing `link_conflict`). `reconcileOidcSignIn` enforces these checks. `(Implemented)`
- **OIDC-05:** Access filters (`allowedDomains`, `requiredGroups`, `requireMappedRole`), `provisioningMode`, and the local `account_status='disabled'` block MUST refuse unauthorized sign-ins before mutating active authority (enforced by `reconcileOidcSignIn`). `(Implemented)`
- **OIDC-06:** Global role extraction MUST reject prototype-pollution segments (`__proto__`, `constructor`, `prototype`) and choose the highest mapped role (`admin > member > viewer`). OIDC and manual admin demotion MUST serialize on `admin-user-active-admin` and preserve an active admin with an enabled local password or an identity binding for a configured provider. `oidc-claims.ts` and `identity-policy.ts` enforce the rules. `(Implemented)`
- **OIDC-07:** Project membership sync MUST mutate only rows with `project_members.managed_by_provider = providerId`, leave manual (`NULL`) rows untouched, and cancel pending clarifications on removal or downgrade to `viewer` in the same transaction (enforced by `oidc-sync.ts`). `(Implemented)`
- **OIDC-08:** `reconcileOidcSignIn` MUST be the sole transactional writer for external sign-ins (Auth.js omits `DrizzleAdapter`), serializing concurrent first-time sign-ins per normalized email via `pg_advisory_xact_lock` (enforced by `web/auth.ts` and `oidc-sync.ts`). `(Implemented)`
- **OIDC-09:** `POST /api/auth/oidc/backchannel-logout/{providerId}` MUST enforce a 16 KiB form body cap, verify asymmetric JWKS signatures (`RS*/PS*/ES*/EdDSA`) and BCL 1.0 §2.4 claims, reject replayed `(provider, jti)` with `400`, and persist `oidc_logout_revocations` + `oidc_logout_jti_cache` atomically with `Cache-Control: no-store` (enforced by `oidc-backchannel-logout.ts` and route handler). `(Implemented)`
- **OIDC-10:** Live session checks (`auth.ts` `jwt` callback and `getSessionUser()`) MUST enforce `oidc_logout_revocations` using millisecond `sessionIssuedAtMs` (memoized per render via React `cache`) and route revoked/inactive browser sessions through cookie-clearing `GET /api/auth/session-invalidated` with zero redirect loops (enforced by `revocation.ts`, `authz.ts`, `proxy.ts`, and `AppLayout`). `(Implemented)`
- **OIDC-11:** RP-Initiated Logout MUST clear the local Auth.js session cookie before redirecting to a validated `end_session_endpoint`. It MUST use the departing session's own hint when available and return to `/login` on discovery or decrypt error (enforced by `signOutUser` and `federated-logout.ts`). `(Implemented)`
- **OIDC-12:** OIDC-only accounts (`password_hash IS NULL`) MUST refuse self-service and admin password writes; active `sync_on_login` global/project roles MUST refuse manual edits (`409 PRECONDITION`) while keeping admin Activate/Disable available and honoring `NAV-02` role landing via `GET /api/auth/post-login` (enforced by `updateAccountPassword`, `updateAdminUser`, `project-members.ts`, and `post-login` route). `(Implemented)`

## Edge cases

- **EDGE-OIDC-01:** Simultaneous `MAISTER_AUTH_PROVIDERS` + `MAISTER_OIDC_*`, duplicate/reserved `"credentials"` ID, or `localLoginEnabled=false` with zero providers → `MaisterError("CONFIG")`.
- **EDGE-OIDC-02:** `kind: "github"` with `federatedLogout: true` or `backchannelLogout: true`, or invalid `projectRolePattern` missing `slug`/`role` named groups → `MaisterError("CONFIG")`.
- **EDGE-OIDC-03:** Tampered ciphertext, wrong encryption key, or cross-row/cross-field AAD substitution on `accounts` tokens → `decryptAccountToken` throws `MaisterError("CONFIG")` without logging or returning token bytes.
- **EDGE-OIDC-04:** Claim path containing `__proto__`, `constructor`, or `prototype` → rejected with `WARN` and empty claim result.
- **EDGE-OIDC-05:** Blank/missing email (`email_missing`), unverified email on `verified_only` link (`email_unverified`), or `linkByEmail: "never"` collision (`link_conflict`) → sign-in refused before DB mutation.
- **EDGE-OIDC-06:** IdP email change for existing `(provider, sub)` colliding with another user's email → `email_conflict`; locally `disabled` user → `disabled`.
- **EDGE-OIDC-07:** Concurrent first-time OIDC sign-ins for the same email/sub → serialized on `pg_advisory_xact_lock('oidc-email:...')`, producing exactly one `users` row and one `accounts` row with zero unhandled `23505`.
- **EDGE-OIDC-08:** Concurrent OIDC role demotion racing `updateAdminUser` on the other admin → serialized on `pg_advisory_xact_lock('admin-user-active-admin')`, preserving the last active admin and logging `ERROR`.
- **EDGE-OIDC-09:** Multi-provider ownership isolation: signing in via a `manual` secondary provider (e.g. `github`) does NOT clear `users.role_managed_by_provider` owned by a `sync_on_login` provider (e.g. `keycloak`); removing or switching the owning provider off `sync_on_login` releases both global and project locks.
- **EDGE-OIDC-10:** Pending OIDC account (`pending_approval`) keeps `last_login_at IS NULL` and stays eligible for `hardDeleteAdminUser` until activated and signed in; active OIDC accounts return `409 PRECONDITION` (`admin_user_delete_ineligible`).
- **EDGE-OIDC-11:** Back-Channel Logout rejects oversized bodies, wrong content types, invalid JWTs (including absent or expired `exp`), and replayed `jti` with `400`. Unknown or disabled providers return `404`. Discovery and JWKS dependency failures return `500` so the IdP can retry. Every result uses `Cache-Control: no-store`.
- **EDGE-OIDC-12:** Sub-second re-login after `sub`-wide Back-Channel Logout: millisecond `sessionIssuedAtMs > revoked_before` remains valid while older `sessionIssuedAtMs <= revoked_before` is immediately revoked.
- **EDGE-OIDC-13:** Revoked or disabled session hitting an `(app)` page redirects through `GET /api/auth/session-invalidated` (cookie expired) to `/login?error=...`, and `proxy.ts` never bounces `/login?error=...` back to `/`; open-redirect `next`/`callbackUrl` (`https://`, `//`, control chars) is sanitized to a safe relative landing route.
- **EDGE-OIDC-14:** RP-Initiated Logout discovery failure or undecryptable `id_token` still leaves the local session signed out and redirects safely to `/login` with `WARN`; personal API tokens (`mai_*`) remain governed by `users.account_status` and token revocation rather than interactive OIDC Back-Channel Logout.

## Linked artifacts

- ADR: [ADR-231](../decisions/adr-231.md) ([hub entry](../decisions.md#adr-231-oidc-and-oauth2-provider-federation-encrypted-token-persistence-role-synchronization-and-federated-logout)).
- Traceability matrix: [`oidc-federation-traceability.md`](oidc-federation-traceability.md).
- Related domains: [`identity-access.md`](identity-access.md), [`project-membership.md`](project-membership.md).
- ERD: [`../db/identity-access-domain.md`](../db/identity-access-domain.md), [`../database-schema.md`](../database-schema.md).
- API contract: [`../api/web.openapi.yaml`](../api/web.openapi.yaml).
- Configuration: [`../configuration.md`](../configuration.md).
- Error taxonomy: [`../error-taxonomy.md`](../error-taxonomy.md).
- Screens: [`../screens/login.md`](../screens/login.md), [`../screens/account.md`](../screens/account.md), [`../screens/admin-users.md`](../screens/admin-users.md), [`../screens/chrome/top-nav.md`](../screens/chrome/top-nav.md).
