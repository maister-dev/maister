# Implementation Plan: Full OIDC & OAuth2 Provider Support (SDD + TDD)

Branch: `oidc_provider_support_plan`
Created: 2026-11-30
Refined: 2026-12-01 (SDD traceability, API/DB/Analytics completeness, logical-hole fixes, inline RED → GREEN → REFACTOR TDD, SOLID/KISS/DRY architecture)

## Settings

- Testing: yes (inline TDD RED → GREEN → REFACTOR: unit + real-Postgres integration + focused Playwright E2E + optional live Keycloak smoke)
- Logging: verbose (DEBUG/INFO/WARN/ERROR via `pino`, strictly zero secret/token material logged)
- Docs: yes (mandatory docs checkpoint; Phase 0 SDD specs + Phase 6 EN/RU public Mintlify guides + `pnpm validate:docs:all` / `pnpm validate:contracts` / `pnpm site-docs:validate`)

## Roadmap Linkage

- Milestone: `"none"`
- Rationale: Skipped by user — `.ai-factory/ROADMAP.md` currently tracks Stage C/D execution-host milestones and has no existing OIDC/SSO milestone entry.

---

## SDD Requirement, Expectation, Transition & Edge-Case Catalog

Every implementation task (`T06`–`T25`) and primary test traces directly to one or more IDs below. Phase 0 freezes these IDs into `docs/system-analytics/oidc-federation.md` and `docs/system-analytics/oidc-federation-traceability.md`, gated mechanically by `scripts/validate-requirement-coverage.mjs --group oidc-federation`.

### Normative Expectations (`OIDC-X01`–`OIDC-X12`, R5a cap ≤ 12)
- **`OIDC-X01`**: Leaving `MAISTER_AUTH_PROVIDERS` and `MAISTER_OIDC_ISSUER` unset preserves the simple local DB setup (`localLoginEnabled=true`, `localRegistrationEnabled=true`, zero extra DB queries on auth hot paths).
- **`OIDC-X02`**: Invalid, conflicting (`MAISTER_AUTH_PROVIDERS` + `MAISTER_OIDC_*`), duplicate-id, reserved-id (`credentials`), or zero-method (`localLoginEnabled=false` with 0 external providers) auth configuration fails closed with `MaisterError("CONFIG")` before serving requests.
- **`OIDC-X03`**: OIDC/OAuth2 `access_token`, `refresh_token`, and `id_token` persisted in `accounts` MUST be AES-256-GCM encrypted (`enc:v1:...`) with row+field AAD (`${provider}:${providerAccountId}:${field}`); zero plaintext tokens ever land in Postgres, browser JWTs, API responses, or logs.
- **`OIDC-X04`**: External identity resolution MUST match immutable `(accounts.provider, accounts.provider_account_id)` before email; email linking obeys per-provider `linkByEmail` (`verified_only` requires IdP `email_verified=true` and non-disabled target; `never` refuses with `link_conflict`).
- **`OIDC-X05`**: Per-provider `provisioningMode` (`auto_active` | `pending_approval` | `existing_only`), `allowedDomains`, `requiredGroups`, and `requireMappedRole` execute BEFORE any DB mutation; locally `disabled` accounts always stay refused regardless of IdP claims.
- **`OIDC-X06`**: Global role resolution extracts configured dot-paths safely (`Object.hasOwn`, rejecting `__proto__`/`constructor`/`prototype`), applies highest-privilege wins (`admin > member > viewer`), and enforces `pg_advisory_xact_lock('admin-user-active-admin')` so OIDC sync NEVER demotes the last active global admin.
- **`OIDC-X07`**: Project membership sync mutates ONLY `project_members` rows with `managed_by_provider = providerId`, leaves manual rows (`managed_by_provider IS NULL`) untouched, and cancels pending clarifications on removal or downgrade to `viewer` inside the same transaction.
- **`OIDC-X08`**: `reconcileOidcSignIn` is the sole transactional writer for external-auth `users`/`accounts`/`project_members` (Auth.js runs in pure JWT mode without `DrizzleAdapter` double-writes), serialized per normalized email via `pg_advisory_xact_lock` to prevent concurrent first-login duplicates.
- **`OIDC-X09`**: OIDC Back-Channel Logout (`POST /api/auth/oidc/backchannel-logout/{providerId}`) verifies asymmetric JWKS signatures (`jose` allow-list), strict OIDC BCL 1.0 §2.4 claims (`iss`, `aud`, `iat`, `jti`, `events`, no `nonce`, `sub|sid`), enforces `jti` single-use in `oidc_logout_jti_cache`, and persists `oidc_logout_revocations` atomically.
- **`OIDC-X10`**: Every authenticated server request (`auth.ts` `jwt` callback and `getSessionUser()`) checks `oidc_logout_revocations` (per-render memoized via React `cache`, direct DB outside render, millisecond `sessionIssuedAtMs` comparison) and invalidates revoked/inactive sessions cleanly via cookie-clearing `/api/auth/session-invalidated` with zero redirect loops.
- **`OIDC-X11`**: RP-Initiated Logout clears MAIster's Auth.js session cookie FIRST (fail-closed), then redirects to the validated `end_session_endpoint` with decrypted `id_token_hint` and same-origin `post_logout_redirect_uri=/login` (falling back safely to `/login` on discovery/decrypt failure).
- **`OIDC-X12`**: OIDC-only accounts (`password_hash IS NULL`) refuse self-service and admin password mutations; active `sync_on_login` global/project roles refuse manual role edits (`409 PRECONDITION`) while keeping admin Activate/Disable always available and preserving `NAV-02` role-based post-login landing.

### Functional Requirements (`OIDC-R01`–`OIDC-R16`)
- **`OIDC-R01`**: Env config parser supporting `1..N` providers (`MAISTER_AUTH_PROVIDERS` JSON) + single-provider `MAISTER_OIDC_*` shorthand + independent `MAISTER_AUTH_LOCAL_ENABLED` / `MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED` toggles (`web/lib/auth/config.ts`).
- **`OIDC-R02`**: Generic `kind: "oidc"` (Discovery + explicit endpoint overrides + PKCE/state/nonce) and built-in `kind: "github"` OAuth 2.0 (verified primary email) provider builders (`web/lib/auth/providers.ts`).
- **`OIDC-R03`**: Additive DB migration `0430_oidc_provider_support` (`users`, `accounts`, `project_members`, `oidc_logout_revocations`, `oidc_logout_jti_cache`) preserving existing live rows with full Drizzle triple + regenerated `docs/db/erd.dbml`.
- **`OIDC-R04`**: AES-256-GCM authenticated encryption at rest (`enc:v1:...` + row/field AAD + HKDF from `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY` or `AUTH_SECRET`) for `accounts.{access_token,refresh_token,id_token}` (`web/lib/auth/token-crypto.ts`).
- **`OIDC-R05`**: Safe dot-path claim extraction (`realm_access.roles`, `resource_access.<client>.roles`, `groups`, `roles`) + global highest-privilege role resolution + project role pattern/map extraction (`web/lib/auth/oidc-claims.ts`).
- **`OIDC-R06`**: Transactional JIT provisioning (`auto_active` | `pending_approval` | `existing_only`), access filters (`allowedDomains`, `requiredGroups`, `requireMappedRole`), and verified-email account linking (`web/lib/auth/oidc-sync.ts`).
- **`OIDC-R07`**: Global role sync (`sync_on_login` | `initial_only` | `manual`) with multi-provider `role_managed_by_provider` ownership isolation and last-active-admin lock guard (`web/lib/auth/oidc-sync.ts`).
- **`OIDC-R08`**: Isolated project membership sync (`project_members.managed_by_provider`) with add/update/remove, manual-row preservation, and clarification cancellation (`web/lib/auth/oidc-sync.ts`).
- **`OIDC-R09`**: Pure-JWT Auth.js integration (no `DrizzleAdapter` double-writes), `GET /api/auth/post-login` (`NAV-02` role landing), and `GET /api/auth/session-invalidated` (loop-free cookie clearing + `proxy.ts` error pass-through).
- **`OIDC-R10`**: OIDC discovery metadata cache (`jwks_uri`, `end_session_endpoint`, `issuer`) with singleflight dedup, 15m TTL, 5s timeout, and HTTPS/dev-host scheme guard (`web/lib/auth/oidc-discovery.ts`).
- **`OIDC-R11`**: OIDC Back-Channel Logout 1.0 endpoint (`POST /api/auth/oidc/backchannel-logout/[providerId]`) with JWKS verify, `jti` replay cache, revocation insert, per-request `isOidcSessionRevokedCached`, and bounded `system_sweep` TTL cleanup.
- **`OIDC-R12`**: RP-Initiated Federated Logout (`web/lib/auth/federated-logout.ts`, `signOutUser`) clearing local session first, then redirecting to IdP `end_session_endpoint` with decrypted `id_token_hint`.
- **`OIDC-R13`**: Login UI (`AuthCard`) rendering configured SSO buttons, local login/register toggles, and localized EN/RU OIDC error banners, plus `POST /api/auth/register` `403 UNAUTHORIZED` (`local_registration_disabled`) gate.
- **`OIDC-R14`**: Account & chrome UI (`/account`, `/account/password`, `UserMenu`) displaying linked IdP metadata and blocking password mutations for OIDC-only users (preserving local & hybrid password management).
- **`OIDC-R15`**: Admin Users (`/admin/users`, `PATCH /api/admin/users/[userId]`) and Project Members (`GET/PATCH/DELETE /api/projects/[slug]/members*`, `ProjectMembersPanel`) provider badges, IdP-managed locks, unified allow-listed `details.reason` responses, and EN/RU i18n (`CLIENT_NAMESPACES` compliant).
- **`OIDC-R16`**: Separate dev-mode Keycloak Docker Compose overlay (`compose.keycloak.yml`, `deploy/keycloak/realm-maister.json`, `deploy/keycloak/.env.keycloak.example`), env templates (`.env.example`, `deploy/maister.env.example`), and EN + RU public Mintlify guides (`site-docs/administration/oidc-and-sso.md`, `oidc-providers.md`, updated `users-tokens-and-access.md`).

### Edge Cases (`OIDC-E01`–`OIDC-E14`)
- **`OIDC-E01`**: Simultaneous `MAISTER_AUTH_PROVIDERS` + `MAISTER_OIDC_*` shorthand, duplicate/reserved provider ID, or `localLoginEnabled=false` with 0 providers → `MaisterError("CONFIG")`.
- **`OIDC-E02`**: `kind: "github"` configured with `federatedLogout: true` or `backchannelLogout: true`, or malformed `projectRolePattern` missing `slug`/`role` named groups → `MaisterError("CONFIG")`.
- **`OIDC-E03`**: Tampered ciphertext, wrong key, or cross-row/cross-field AAD substitution in `accounts` tokens → `decryptAccountToken` fails closed with `MaisterError("CONFIG")` without leaking bytes.
- **`OIDC-E04`**: Prototype-pollution claim paths (`__proto__.x`, `constructor.prototype`) → rejected with `WARN` and empty extraction.
- **`OIDC-E05`**: Missing/blank IdP email (`email_missing`), unverified email on `verified_only` link (`email_unverified`), or `linkByEmail: "never"` collision (`link_conflict`) → sign-in refused before DB mutation.
- **`OIDC-E06`**: IdP email change for existing `(provider, sub)` colliding with another user's email → fail closed with `email_conflict`; disabled local user → always refused with `disabled`.
- **`OIDC-E07`**: Concurrent first-time OIDC sign-ins for same email/sub → serialized by `pg_advisory_xact_lock('oidc-email:...')`, zero duplicate users or unhandled `23505`.
- **`OIDC-E08`**: Concurrent OIDC role demotion (`admin → member`) racing `updateAdminUser` on the other admin → serialized by `pg_advisory_xact_lock('admin-user-active-admin')`, last active admin preserved + `ERROR` logged.
- **`OIDC-E09`**: Multi-provider isolation: user linked to `keycloak` (`sync_on_login`) + `github` (`manual`) signing in via `github` does NOT clear `role_managed_by_provider = "keycloak"`; removing/switching `keycloak` off `sync_on_login` lets admins reclaim role & project rows.
- **`OIDC-E10`**: Pending OIDC user (`pending_approval`) has `last_login_at IS NULL` and remains eligible for `hardDeleteAdminUser` until activated and signed in; active OIDC user cannot be hard-deleted.
- **`OIDC-E11`**: Back-Channel Logout invalid inputs: body > 16 KiB, non-form content-type, unknown/disabled `providerId` (`404`), `alg: none` / HS256 / bad signature, wrong `iss`/`aud`, stale/future `iat`, present `nonce`, missing `events` key, missing both `sub` and `sid`, or replayed `jti` → `400` (`Cache-Control: no-store`), zero revocation written.
- **`OIDC-E12`**: Sub-second re-login after `sub`-wide Back-Channel Logout: millisecond `sessionIssuedAtMs > revoked_before` remains valid while older `sessionIssuedAtMs <= revoked_before` is immediately revoked.
- **`OIDC-E13`**: Revoked or admin-disabled browser session navigating to `(app)` route → redirected via `GET /api/auth/session-invalidated` (clears Auth.js cookie) to `/login?error=session_revoked|disabled`, never entering a `/login ↔ /` redirect loop; open-redirect `next`/`callbackUrl` (`https://evil.test`, `//evil.test`) rejected to safe relative landing route.
- **`OIDC-E14`**: RP-Initiated Logout discovery timeout/HTTP error or undecryptable `id_token` → local MAIster session is ALREADY cleared; redirects safely to `/login` with `WARN` log; personal API tokens remain governed by `users.account_status` and token revocation (not interactive OIDC BCL).

### State Transitions (`OIDC-T01`–`OIDC-T08`)
- **`OIDC-T01`**: Unauthenticated → `auto_active` first OIDC login → `users(active, password_hash=NULL)` + encrypted `accounts` + synced global/project roles → `GET /api/auth/post-login` (`NAV-02`).
- **`OIDC-T02`**: Unauthenticated → `pending_approval` first OIDC login → `users(pending, last_login_at=NULL)` + encrypted `accounts` → refused `/login?error=pending` → admin activates → next OIDC login succeeds.
- **`OIDC-T03`**: Existing local `active`/`pending` user → verified-email OIDC login → hybrid user (`password_hash` preserved + linked `accounts`, activated if `auto_active`).
- **`OIDC-T04`**: Existing active OIDC user → repeat login with changed IdP claims (`sync_on_login`) → global role + `managed_by_provider` project memberships reconciled atomically.
- **`OIDC-T05`**: Active OIDC user → `POST /api/auth/oidc/backchannel-logout/{providerId}` (`sid` or `sub`) → `oidc_logout_revocations` + `oidc_logout_jti_cache` persisted → next request invalidates session → `/api/auth/session-invalidated` → `/login?error=session_revoked`.
- **`OIDC-T06`**: Active OIDC user → Sign out (`signOutUser`) → local Auth.js session cleared → `302` to validated IdP `end_session_endpoint` with `id_token_hint` → returns to `/login`.
- **`OIDC-T07`**: Active OIDC user → admin disables (`PATCH /api/admin/users/{userId}` `status: "disabled"`) → clarifications cancelled, orphaned spaces frozen, live session invalidated, repeat OIDC login refused with `disabled`.
- **`OIDC-T08`**: Expired revocation/JTI rows → `system_sweep` (`oidcLogoutCleanup`) → pruned in bounded batches (`LIMIT 500`).

---

## Architecture, SOLID / KISS / DRY Boundaries & Frozen Decisions

### Module Structure (`web/lib/auth/`) — Single Responsibility & Pure-vs-IO Split
Every module has ONE clear responsibility, zero circular imports, strict TypeScript (zero `any`), and explicit dependency injection for deterministic testing:

| Module | Layer | Single Responsibility |
| --- | --- | --- |
| `web/lib/auth/config.ts` | Pure (injectable `env`) | Parse & validate `MAISTER_AUTH_*` / `MAISTER_OIDC_*`, expose `loadAuthConfig()`, `getPublicAuthConfig()`, `isLocalLoginEnabled()`, `isLocalRegistrationEnabled()`. |
| `web/lib/auth/token-crypto.ts` | Pure (`node:crypto`) | HKDF key derivation + AES-256-GCM `encryptAccountToken` / `decryptAccountToken` with row+field AAD (`enc:v1:...`). |
| `web/lib/auth/oidc-claims.ts` | Pure | Prototype-safe dot-path extraction, access filter evaluation, highest-privilege global/project role mapping, bounded claims summary. |
| `web/lib/auth/oidc-discovery.ts` | IO (HTTP + cache) | 15m TTL singleflight OIDC Discovery fetcher with 5s timeout, explicit endpoint overrides, and HTTPS/dev-host scheme guard. |
| `web/lib/auth/oidc-sync.ts` | IO (Postgres tx) | Sole transactional owner of `reconcileOidcSignIn` (`users` + encrypted `accounts` + `project_members`), `getDecryptedIdTokenForLogout`, email & last-admin advisory locks. |
| `web/lib/auth/revocation.ts` | IO (Postgres + `cache`) | `isOidcSessionRevoked` / `isOidcSessionRevokedCached` (millisecond `sessionIssuedAtMs`) and bounded `pruneExpiredOidcLogoutRows`. |
| `web/lib/auth/oidc-backchannel-logout.ts` | IO (`jose` + Postgres tx) | OIDC Back-Channel Logout 1.0 JWKS verification (pinned asymmetric algs) + atomic `jti` replay check & revocation insert. |
| `web/lib/auth/federated-logout.ts` | IO (discovery + crypto) | Build validated RP-Initiated Logout URL (`end_session_endpoint`, `id_token_hint`, `client_id`, `post_logout_redirect_uri`). |
| `web/lib/auth/providers.ts` | Composition | Build Auth.js v5 providers (`Credentials` when local enabled, generic `oidc`, built-in `github`) from `loadAuthConfig()`. |
| `web/lib/auth/safe-redirect.ts` | Pure | Validate same-origin relative redirect paths (rejects scheme-relative `//`, absolute external URLs, control chars). Shared by `post-login`, `actions.ts`, and `AuthCard` (DRY). |
| `web/lib/project-member-error.ts` | Pure | Allow-listed `ProjectMemberErrorReason` (`project_member_idp_managed`) + `isProjectMemberErrorReason`, reusing `adminErrorResponse` (renamed/aliased shared `typedErrorResponse` in `web/lib/api/admin-error-response.ts`, DRY). |

### Key Frozen Design Decisions (Fixes from Deep Audit)
1. **Pure JWT Mode in `web/auth.ts` (No `DrizzleAdapter` Double-Writes):** `NextAuth` omits `adapter` (keeping `session: { strategy: "jwt", maxAge: 30d }`). `Credentials` never used the adapter; for external providers, `callbacks.signIn` calls `reconcileOidcSignIn` once inside a single Postgres transaction, stamps reconciled `{ id, role, mustChangePassword, authProvider, oidcSub, oidcSid, sessionIssuedAtMs }` onto the `user` object forwarded into `callbacks.jwt`, and writes ONLY AES-256-GCM encrypted tokens into `accounts`. Zero `OAuthAccountNotLinked` fights, zero plaintext token writes, zero double-writes!
2. **Loop-Free Session Invalidation (`GET /api/auth/session-invalidated`):** Because `web/proxy.ts` runs edge-safe `authConfig` (no DB), an expired/revoked/disabled session still passes `proxy.ts` with a syntactically valid JWT cookie. When `AppLayout` sees `sessionUser === null` or `accountStatus !== "active"`, it redirects to `/api/auth/session-invalidated?reason=revoked|inactive`, which clears the Auth.js session cookies (`Set-Cookie` expire) and redirects `302` to `/login?error=<reason>`. Additionally, `proxy.ts` does NOT redirect `/login` → `/` when `searchParams.has("error")`.
3. **Post-Login Role Landing (`NAV-02` via `GET /api/auth/post-login`):** External SSO initiation passes `redirectTo: "/api/auth/post-login?next=<encodedSafeRelativeNext>"` to `signIn(providerId)`. After Auth.js sets the JWT cookie, `GET /api/auth/post-login` reads `getSessionUser()`, applies `resolveLandingRoute(safeNext, user.role)` (`admin → /`, `member|viewer → /work`, explicit deep links preserved), and issues a `302` redirect.
4. **Canonical Error Status Mapping (`docs/error-taxonomy.md`):** Zero new `MaisterError` codes. `POST /api/auth/register` when disabled returns `403` with `MaisterError("UNAUTHORIZED", ..., { details: { reason: "local_registration_disabled" } })`. Admin & project member IdP-managed refusals return `409` with `MaisterError("PRECONDITION", ..., { details: { reason: "admin_user_role_idp_managed" | "admin_user_password_idp_managed" | "project_member_idp_managed" } })`.
5. **Multi-Provider Role Ownership Isolation:** `users.role_managed_by_provider` is set ONLY when signing in via a provider configured with `roleSyncMode: "sync_on_login"`. Signing in via a different provider whose `roleSyncMode` is `"manual"` or `"initial_only"` leaves `users.role_managed_by_provider` untouched; signing in via the *owning* provider after it was switched off `sync_on_login` clears `role_managed_by_provider = NULL`. Both `updateAdminUser` and `changeProjectMemberRole`/`removeProjectMember` enforce the IdP-managed lock ONLY while the recorded provider is actively configured with `roleSyncMode === "sync_on_login"` (preventing stranded rows if a provider is later decommissioned).
6. **Personal API Tokens Boundary:** Back-Channel Logout revokes interactive OIDC browser sessions (`oidc_logout_revocations`). Personal API tokens (`mai_*`) remain governed by `users.account_status === "active"` and explicit token revocation/expiry.

### Identifier Trust-Boundary Table (Every New / Modified HTTP Route)

| Route | Identifier / Field | Label | Validation & Enforcement |
| --- | --- | --- | --- |
| `POST /api/auth/oidc/backchannel-logout/[providerId]` | `providerId` | `url-param` | Allow-list lookup against server-configured `kind: "oidc"` providers with `backchannelLogout: true`; unknown/disabled → `404`. |
| `POST /api/auth/oidc/backchannel-logout/[providerId]` | `logout_token` | `body-controlled` | Content-Type `application/x-www-form-urlencoded`, body ≤ 16 KiB, `jose` JWKS signature verify (pinned asymmetric algs), strict BCL 1.0 §2.4 claims + atomic `jti` replay guard. |
| `GET /api/auth/post-login` | `next` | `url-param` (query) | Authenticated `getSessionUser()` (`auth-context`); `next` sanitized via `sanitizeRelativeRedirect` (rejects external/`//`/control chars); applies `resolveLandingRoute(safeNext, user.role)`. |
| `GET /api/auth/session-invalidated` | `reason` | `url-param` (query) | Allow-list `reason ∈ {"session_revoked","disabled","pending"}` (default `"session_revoked"`); clears Auth.js cookies and `302` → `/login?error=<reason>`. |
| `GET/POST /api/auth/[...nextauth]` | `provider`, `code`, `state`, `callbackUrl` | `url-param` / `body-controlled` | Auth.js PKCE + state + nonce verification; `callbackUrl` constrained to same-origin. |
| `POST /api/auth/register` | `name`, `email`, `password` | `body-controlled` | Checked against server-state `isLocalRegistrationEnabled()` FIRST → `403 UNAUTHORIZED` (`details.reason: "local_registration_disabled"`) before body parse/DB access. |
| `PATCH /api/admin/users/[userId]` | `userId` / patch fields | `url-param` / `body-controlled` | `requireGlobalRole("admin")` (`auth-context`); `FOR UPDATE` row lock (`server-state`); blocks `role` when active `sync_on_login` manages it (`admin_user_role_idp_managed`), blocks `password`/`mustChangePassword` when `passwordHash === null` (`admin_user_password_idp_managed`). |
| `GET /api/projects/[slug]/members` | `slug` | `url-param` | Auth-first `requireActiveSession()` → `projectId` (`server-state`) → `requireProjectRole(projectId, "viewer")`; projects `managedByProvider: string | null`. |
| `PATCH/DELETE /api/projects/[slug]/members/[memberId]` | `slug`, `memberId`, `role`, `expectedRole` | `url-param` / `body-controlled` | Auth-first → `projectId` (`server-state`) → `requireProjectAction(projectId, "manageMembers")`; blocks mutation when `managedByProvider` is an active `sync_on_login` provider (`409 PRECONDITION`, `details.reason: "project_member_idp_managed"`). |

---

## TDD Strategy & Test Responsibility Matrix (Minimum Overlap, Zero Trivial Tests)

### Strict Inline `RED → GREEN → REFACTOR` Protocol
Every code task in Phases 1–4 MUST execute in three explicit steps:
1. **RED:** Write ONLY the failing spec-traced test(s) for that task's owned `OIDC-R*` / `OIDC-E*` IDs first. Run the targeted Vitest/Playwright command and verify the test fails for the intended missing behavior (not a syntax/import typo).
2. **GREEN:** Write the minimal, clean, spec-compliant production code to turn those tests green.
3. **REFACTOR:** Inspect for SOLID / KISS / DRY compliance (no duplicated status mappers, no business logic in routes/components, no `any`, secret-free pino logs, clean naming) and re-run the targeted suite + affected existing suites to confirm zero regressions.

### Test Responsibility Matrix (One Primary Owner Per Requirement — No Redundant Layers)
- **No trivial tests:** Never write tests for TypeScript types, constant exports, trivial getters, or brittle full-DOM snapshots.
- **No duplicate DB coverage of pure logic:** Config parsing, token crypto, claim/role mapping, redirect sanitization, and logout URL assembly are tested exhaustively in fast **Unit** tests — integration tests exercise only one representative happy/refusal path through those collaborators and focus on real Postgres transactions, constraints, locks, JWKS HTTP, and Auth.js seams.

| Test File (Exact Runner Project & Glob) | Layer | Owned Requirements / Edges (Primary Owner) |
| --- | --- | --- |
| `web/lib/db/__tests__/migration-0430-oidc.integration.test.ts` (`integration`) | Real PG | `OIDC-R03` (additive migration over populated rows, CHECK constraint, partial indexes, zero `db:generate` drift) |
| `web/lib/auth/__tests__/config.test.ts` (`unit`) | Unit | `OIDC-R01`, `OIDC-X01`, `OIDC-X02`, `OIDC-E01`, `OIDC-E02` (JSON + shorthand + local toggles + lockout/conflict/github/regex refusals + secret-free `getPublicAuthConfig`) |
| `web/lib/auth/__tests__/token-crypto.test.ts` (`unit`) | Unit | `OIDC-R04`, `OIDC-X03`, `OIDC-E03` (AES-256-GCM round-trip, random IV, HKDF vs dedicated key, cross-row/field AAD tamper refusal) |
| `web/lib/auth/__tests__/oidc-claims.test.ts` (`unit`) | Unit | `OIDC-R05`, `OIDC-E04` (Keycloak nested + flat dot-path extraction, prototype pollution defense, highest-privilege global + project precedence, `allowedDomains`/`requiredGroups`/`requireMappedRole`) |
| `web/lib/auth/__tests__/safe-redirect.test.ts` (`unit`) | Unit | `OIDC-E13` (open-redirect refusal: `https://`, `//`, `\`, control chars; valid relative paths) |
| `web/lib/auth/__tests__/oidc-discovery.test.ts` (`unit`) | Unit | `OIDC-R10` (15m TTL cache, singleflight dedup, 5s timeout, explicit overrides, HTTPS/dev-host scheme guard) |
| `web/lib/auth/__tests__/oidc-sync.integration.test.ts` (`integration`) | Real PG | `OIDC-R06`, `OIDC-R07`, `OIDC-R08`, `OIDC-T01`–`T04`, `OIDC-E05`–`E10` (JIT modes, verified-email linking, disabled-wins, encrypted DB persistence, global/project sync, manual-row preservation + clarification cancellation, multi-provider ownership isolation, two-racer email & last-active-admin concurrency via `pg_stat_activity`) |
| `web/lib/auth/__tests__/providers.test.ts` (`unit`) | Unit | `OIDC-R02` (provider factory wiring: local-only, hybrid, SSO-only, generic OIDC checks `pkce/state/nonce`, GitHub verified-primary-email profile) |
| `web/app/api/auth/__tests__/post-login-and-invalidation.integration.test.ts` (`integration`) | Real PG | `OIDC-R09`, `OIDC-T05`, `OIDC-E13` (Auth.js JWT sign-in without adapter double-write, `GET /api/auth/post-login` `NAV-02` admin vs member vs deep link, `GET /api/auth/session-invalidated` cookie clear, `proxy.ts` `/login?error=...` loop-freedom) |
| `web/lib/auth/__tests__/oidc-logout.integration.test.ts` (`integration`) | Real PG + JWKS | `OIDC-R11`, `OIDC-T05`, `OIDC-T08`, `OIDC-E11`, `OIDC-E12` (Back-Channel Logout 1.0 JWKS verify, pinned asymmetric algs, 16 KiB body cap, `jti` replay `400`, `sid` & `sub` revocation, millisecond sub-second re-login precision, `system_sweep` `oidcLogoutCleanup` wiring-seam) |
| `web/lib/auth/__tests__/federated-logout.test.ts` (`unit`) | Unit | `OIDC-R12`, `OIDC-T06`, `OIDC-E14` (RP-Initiated Logout URL construction with decrypted `id_token_hint`, local/github bypass, discovery/decrypt fail-closed fallback) |
| `web/lib/__tests__/authz-session-memo.test.ts` (`unit`) | Unit | `OIDC-X01`, `OIDC-X10` (MEMO-04: zero extra revocation query for `credentials` sessions; per-render memoization for OIDC sessions) |
| `web/app/(auth)/__tests__/register.integration.test.ts` (`integration`) | Real PG | `OIDC-R13` (`POST /api/auth/register` `403 UNAUTHORIZED` `local_registration_disabled` vs default local-only `201`) |
| `web/components/auth/__tests__/auth-card.dom.test.ts` (`unit`) | DOM | `OIDC-R13` (local-only, hybrid, SSO-only states + OIDC error banners) |
| `web/app/api/admin/users/[userId]/__tests__/route.test.ts` + `web/lib/__tests__/users.integration.test.ts` (`unit` / `integration`) | Unit + PG | `OIDC-R14`, `OIDC-R15`, `OIDC-T07`, `OIDC-E10` (`admin_user_role_idp_managed`, `admin_user_password_idp_managed`, OIDC-only `/account/password` refusal, admin disable still allowed, `hardDeleteAdminUser` on pending OIDC user) |
| `web/app/api/projects/[slug]/members/[memberId]/__tests__/route.test.ts` + `web/lib/__tests__/project-members.integration.test.ts` (`unit` / `integration`) | Unit + PG | `OIDC-R15` (`GET` `managedByProvider`, `PATCH`/`DELETE` `409 PRECONDITION` `project_member_idp_managed`, reclaim after provider removal) |
| `web/components/admin/__tests__/users-table.dom.test.ts` + `web/components/project/__tests__/project-members-panel.dom.test.ts` (`unit`) | DOM | `OIDC-R15` (provider chips, IdP-managed badges, locked controls) |
| `web/lib/__tests__/i18n-client-namespaces.test.ts` (`unit`) | Unit | `OIDC-R15` (EN/RU client namespace allow-list enforcement) |
| `web/e2e/oidc-sso.spec.ts` + `web/e2e/auth.spec.ts` + `web/e2e/auth-lifecycle.spec.ts` (Playwright) | Browser E2E | `OIDC-R09`–`R16`, `OIDC-T01`–`T07`, `OIDC-E13` (full PKCE OIDC round-trip against hermetic `mock-oidc-idp.ts`, `NAV-02` landing, Back-Channel Logout immediate revocation without redirect loop, RP-Initiated Logout redirect, unmodified local-DB regression) |

---

## Contract Surface Traceability

| Surface | Change | Spec / Artifact File(s) |
| --- | --- | --- |
| Architectural decision (`R4`) | Reserve & author full record `ADR-231` + stub/index | `docs/decisions/adr-231.md`, `docs/decisions.md` |
| System analytics & traceability (`R5`/`R5a`) | New OIDC domain spec (≤ 12 expectations), SDD traceability matrix, README index, cross-links, coverage gate | `docs/system-analytics/oidc-federation.md`, `docs/system-analytics/oidc-federation-traceability.md`, `docs/system-analytics/README.md`, `docs/system-analytics/identity-access.md`, `docs/system-analytics/project-membership.md`, `scripts/validate-requirement-coverage.mjs`, `package.json` |
| DB schema & migration | `0430_oidc_provider_support.sql` + `_journal.json` + `0430_snapshot.json`; `users`, `accounts`, `project_members`, `oidc_logout_revocations`, `oidc_logout_jti_cache` | `web/lib/db/schema.ts`, `web/lib/db/migrations/`, `docs/database-schema.md`, `docs/db/identity-access-domain.md`, `docs/db/erd.dbml`, `docs/db/README.md` |
| HTTP OpenAPI 3.0.3 (`R3`) | `POST /api/auth/oidc/backchannel-logout/{providerId}`, `GET /api/auth/post-login`, `GET /api/auth/session-invalidated`, updated `/api/auth/{nextauth}`, `POST /api/auth/register`, `PATCH /api/admin/users/{userId}`, `GET /api/projects/{slug}/members`, `PATCH/DELETE /api/projects/{slug}/members/{memberId}` | `docs/api/web.openapi.yaml` |
| Screen references | New `login.md` + updated `account.md`, `admin-users.md`, `chrome/top-nav.md`, `README.md` | `docs/screens/` |
| Environment variables | `MAISTER_AUTH_LOCAL_ENABLED`, `MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED`, `MAISTER_AUTH_PROVIDERS`, `MAISTER_OIDC_*` shorthand, `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY` | `.env.example`, `deploy/maister.env.example`, `deploy/keycloak/.env.keycloak.example`, `docs/configuration.md` |
| Error taxonomy & structured reasons | Reuse existing codes (`CONFIG`, `PRECONDITION`, `UNAUTHORIZED`, `CONFLICT`) + structured `details.reason` allow-lists | `docs/error-taxonomy.md`, `web/lib/admin-user-error.ts`, `web/lib/project-member-error.ts` |
| Docker / Dev stack & deps | `compose.keycloak.yml` + `deploy/keycloak/realm-maister.json` + `jose` in `web/package.json` (`compose.yml`/`compose.production.yml` stay Postgres-only per ADR-023) | `compose.keycloak.yml`, `deploy/keycloak/realm-maister.json`, `deploy/keycloak/.env.keycloak.example`, `compose.yml`, `docs/getting-started.md`, `web/package.json`, `pnpm-lock.yaml` |
| Public Mintlify docs (EN + RU) | 2 new Administration pages + updated `users-tokens-and-access.md` + `docs.json` nav | `site-docs/administration/oidc-and-sso.md`, `site-docs/administration/oidc-providers.md`, `site-docs/ru/administration/oidc-and-sso.md`, `site-docs/ru/administration/oidc-providers.md`, `site-docs/administration/users-tokens-and-access.md`, `site-docs/ru/administration/users-tokens-and-access.md`, `site-docs/docs.json` |
| UI i18n | New keys in `auth`, `account`, `accountMenu`, `adminUsers`, `projectMembers`, `apiErrors` | `web/messages/en.json`, `web/messages/ru.json`, `web/i18n/client-namespaces.ts` |

---

## Commit Plan

- **Commit 1** (after Phase 0, `T01`–`T05`): `docs(auth): freeze Phase 0 SDD specs (ADR-231, analytics, traceability, ERD, OpenAPI, screens)`
- **Commit 2** (after Phase 1, `T06`–`T10`): `feat(auth): add migration 0430, OIDC config parser, token crypto, claim mapper, and discovery cache (TDD)`
- **Commit 3** (after Phase 2, `T11`–`T15`): `feat(auth): implement transactional OIDC sync, pure-JWT Auth.js, post-login/invalidation, and BCL/RP logout (TDD)`
- **Commit 4** (after Phase 3, `T16`–`T19`): `feat(auth): add OIDC login UI, account/admin/member guards, shared error reasons, and EN/RU i18n (TDD)`
- **Commit 5** (after Phase 4, `T20`–`T21`): `chore(deploy): add Keycloak dev compose overlay, realm seed, and env templates`
- **Commit 6** (after Phase 5, `T22`): `test(auth): add hermetic OIDC/Keycloak Playwright E2E suite and adversarial review fixes`
- **Commit 7** (after Phase 6, `T23`–`T25`): `docs(auth): add EN/RU Mintlify OIDC guides, flip specs to Implemented, and run renumber pass`

---

## Tasks

### Phase 0: SDD Specification Freeze (Docs-First — Zero Code Yet)

> **Exit criteria:** All Phase 0 specs are complete, mutually consistent, tagged `Designed`/`Planned` per `docs/CLAUDE.md` R6, and pass `pnpm validate:docs:all` + `pnpm validate:contracts` (including `validate:oidc-coverage` in `Planned` mode) before `T06` starts.

- [x] **T01. Author `ADR-231` (`docs/decisions/adr-231.md` + `docs/decisions.md`) and `docs/system-analytics/oidc-federation.md`**
  - **Deliverable:**
    - Create `docs/decisions/adr-231.md` from MAIster's ADR template (`Date`, `Status: Designed`, `Context`, `Decision`, `Consequences`, `Validation` linking to `oidc-federation-traceability.md`) and add the matching stub + index row in `docs/decisions.md` (R4 bijection).
    - Create `docs/system-analytics/oidc-federation.md` following `docs/CLAUDE.md` R5/R5a verbatim: Purpose, Domain entities, `stateDiagram-v2` (`OIDC-T01`–`T08`), Process flow `sequenceDiagram`s (OIDC sign-in/linking/sync, RP-Initiated Logout, Back-Channel Logout 1.0, Loop-free session invalidation), Refusal/Precondition allow-list table, numbered Requirements (`OIDC-R01`–`R16`), exactly 12 normative testable Expectations (`OIDC-X01`–`X12`, each naming its DB constraint/lock/guard), Edge cases (`OIDC-E01`–`E14` linked to `MaisterError` codes), and Linked artifacts.
    - Register `oidc-federation.md` in `docs/system-analytics/README.md`, add surgical cross-references in `docs/system-analytics/identity-access.md` and `docs/system-analytics/project-membership.md` (correcting the stale `added_by`/`updated_by` FK note in `project-membership.md` to match `schema.ts:9313`), and update `docs/error-taxonomy.md` with the structured `details.reason` values.
  - **Files:** `docs/decisions/adr-231.md`, `docs/decisions.md`, `docs/system-analytics/oidc-federation.md`, `docs/system-analytics/README.md`, `docs/system-analytics/identity-access.md`, `docs/system-analytics/project-membership.md`, `docs/error-taxonomy.md`.
  - **Logging requirements:** Freeze the pino logger names (`auth-config`, `auth-token-crypto`, `auth-oidc-claims`, `auth-oidc-discovery`, `auth-oidc-sync`, `auth-revocation`, `auth-backchannel-logout`, `auth-federated-logout`) and the non-negotiable redaction invariant (zero secrets/tokens/keys logged) inside `oidc-federation.md`.

- [x] **T02. Author SDD Traceability Matrix & wire `oidc-federation` bidirectional coverage gate** (depends on T01)
  - **Deliverable:**
    - Create `docs/system-analytics/oidc-federation-traceability.md` mapping every `OIDC-R01`–`R16`, `OIDC-E01`–`E14`, `OIDC-T01`–`T08`, and `OIDC-X01`–`X12` to its enforcing contract/mechanism, plan task ID (`T06`–`T25`), primary test ID + file, and initial status `Planned` (flipped to `Implemented` per phase).
    - Register `oidc-federation-traceability.md` in `docs/system-analytics/README.md`.
    - Add the `"oidc-federation"` coverage group to `scripts/validate-requirement-coverage.mjs` (`planPath: ".ai-factory/plans/oidc_provider_support_plan.md"`, `documents: ["oidc-federation.md"]`, `prefixes: ["OIDC"]`, `matrixPath: "docs/system-analytics/oidc-federation-traceability.md"`, `implementationPhases: /^T(?:0[6-9]|1\d|2[0-5])$/`) and wire `validate:oidc-coverage` into root `package.json` (`validate:contracts`).
  - **Files:** `docs/system-analytics/oidc-federation-traceability.md`, `docs/system-analytics/README.md`, `scripts/validate-requirement-coverage.mjs`, `package.json`.
  - **Logging requirements:** `node scripts/validate-requirement-coverage.mjs --group oidc-federation` must exit `0` with zero orphan requirements or orphan tasks.

- [x] **T03. Author `docs/db/identity-access-domain.md` ERD and update `docs/database-schema.md`** (depends on T01)
  - **Deliverable:**
    - Create `docs/db/identity-access-domain.md` with Mermaid `erDiagram` covering `users`, `accounts`, `sessions`, `verification_tokens`, `project_members`, `oidc_logout_revocations`, `oidc_logout_jti_cache` (columns, PKs, FKs, CHECKs, partial indexes, cascades).
    - Register `identity-access-domain.md` in `docs/db/README.md`.
    - Update `docs/database-schema.md` for all additive columns/indexes on `users`, `accounts`, `project_members` and the two new revocation/JTI tables (marked `Designed` until `T06` lands).
  - **Files:** `docs/db/identity-access-domain.md`, `docs/db/README.md`, `docs/database-schema.md`.
  - **Logging requirements:** Verify Mermaid diagram parses via `pnpm validate:docs:all` with zero errors.

- [x] **T04. Update `docs/api/web.openapi.yaml` and `docs/configuration.md` contracts** (depends on T01)
  - **Deliverable:**
    - Update `docs/api/web.openapi.yaml` (OpenAPI 3.0.3, validated via `pnpm validate:contracts`):
      - Update `/api/auth/{nextauth}` description (local credentials + configured OIDC/GitHub providers; pure JWT mode).
      - Add `POST /api/auth/oidc/backchannel-logout/{providerId}` (`application/x-www-form-urlencoded` `logout_token`, 16 KiB limit, `200`/`400`/`404`, `Cache-Control: no-store`).
      - Add `GET /api/auth/post-login` (`next` query param, `302` `NAV-02` role landing / `302` `/login` if unauthenticated).
      - Add `GET /api/auth/session-invalidated` (`reason` allow-list query param, clears Auth.js cookies, `302` → `/login?error=<reason>`).
      - Update `POST /api/auth/register`: add `403` `UNAUTHORIZED` (`details.reason: "local_registration_disabled"`).
      - Update `PATCH /api/admin/users/{userId}`: document `409` `PRECONDITION` reasons `admin_user_role_idp_managed`, `admin_user_password_idp_managed`.
      - Update `GET /api/projects/{slug}/members` (`ProjectMember` schema adds `managedByProvider: { type: string, nullable: true }`) and `PATCH`/`DELETE /api/projects/{slug}/members/{memberId}` (`409` `PRECONDITION` `details.reason: "project_member_idp_managed"`).
    - Update `docs/configuration.md`: add canonical env-vars table entries and full JSON schema documentation for `MAISTER_AUTH_LOCAL_ENABLED`, `MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED`, `MAISTER_AUTH_PROVIDERS`, `MAISTER_OIDC_*` shorthand, and `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY`, plus `NODE_EXTRA_CA_CERTS` guidance.
  - **Files:** `docs/api/web.openapi.yaml`, `docs/configuration.md`.
  - **Logging requirements:** Document in `docs/configuration.md` that boot-time auth config logging emits sanitized provider IDs/modes (`INFO`) and field-path-only validation failures (`ERROR`), never secrets.

- [x] **T05. Author / update Screen Reference specs (`docs/screens/`)** (depends on T01, T04)
  - **Deliverable:**
    - Create `docs/screens/login.md` following `docs/screens/README.md` template (local-only, hybrid, SSO-only states; OIDC error banners; i18n keys) and register it in `docs/screens/README.md`.
    - Update `docs/screens/account.md` (Connected Identity Providers card; OIDC-only hidden/blocked password flow), `docs/screens/admin-users.md` (provider chips, IdP-managed role lock, OIDC-only password-reset lock), and `docs/screens/chrome/top-nav.md` (UserMenu password link hidden for OIDC-only users).
  - **Files:** `docs/screens/login.md`, `docs/screens/README.md`, `docs/screens/account.md`, `docs/screens/admin-users.md`, `docs/screens/chrome/top-nav.md`.
  - **Logging requirements:** Run `pnpm validate:docs:all` and `pnpm validate:contracts` as the Phase 0 exit gate.

<!-- Commit checkpoint 1: tasks T01-T05 -->

---

### Phase 1: Schema Migration & Pure Core Modules (Inline TDD: RED → GREEN → REFACTOR)

> **Exit criteria:** Migration `0430` applies cleanly on empty and populated DBs (`db:generate` reports no changes; `db:erd --check` clean), all Phase 1 unit + migration integration tests pass under Vitest (`unit` and `integration`), zero `any`, zero regressions.

- [x] **T06. DB migration `0430_oidc_provider_support` & Drizzle schema (`OIDC-R03`)** (depends on T03)
  - **RED:** Write `web/lib/db/__tests__/migration-0430-oidc.integration.test.ts` (Vitest `integration`, `test-support/pg-container.ts`) asserting: (a) populated pre-`0430` `users`/`accounts`/`project_members` rows survive intact with default NULLs; (b) `oidc_logout_revocations_target_check` rejects a row where both `provider_account_id` and `oidc_sid` are NULL; (c) `oidc_logout_jti_cache` rejects duplicate `(provider, jti)`; (d) expected indexes (`accounts_user_id_idx`, `project_members_managed_by_provider_idx`, revocation & JTI indexes) exist in `pg_indexes`. Run and confirm RED.
  - **GREEN:**
    - Update `web/lib/db/schema.ts`:
      - `users`: `roleManagedByProvider: text("role_managed_by_provider")`, `lastAuthProvider: text("last_auth_provider")`.
      - `accounts`: `accounts_user_id_idx`, `issuer`, `providerEmail`, `providerUsername`, `lastSyncedAt`, `syncedClaimsSummary` (`jsonb` typed `OidcSyncedClaimsSummary | null`).
      - `projectMembers`: `managedByProvider: text("managed_by_provider")` + partial index `project_members_managed_by_provider_idx`.
      - `oidcLogoutRevocations` (`oidc_logout_revocations`) with CHECK `(provider_account_id IS NOT NULL OR oidc_sid IS NOT NULL)` and partial indexes.
      - `oidcLogoutJtiCache` (`oidc_logout_jti_cache`) with composite PK `(provider, jti)` and `(expires_at)` index.
    - Generate/commit Drizzle triple: `0430_oidc_provider_support.sql`, `meta/_journal.json`, `meta/0430_snapshot.json`; regenerate `docs/db/erd.dbml` (`pnpm --filter maister-web db:erd`).
  - **REFACTOR:** Confirm `pnpm --filter maister-web db:generate` reports "No schema changes", `db:erd --check` passes, and `migration-0430-oidc.integration.test.ts` is GREEN.
  - **Files:** `web/lib/db/schema.ts`, `web/lib/db/migrations/0430_oidc_provider_support.sql`, `web/lib/db/migrations/meta/_journal.json`, `web/lib/db/migrations/meta/0430_snapshot.json`, `docs/db/erd.dbml`, `web/lib/db/__tests__/migration-0430-oidc.integration.test.ts`.
  - **Logging requirements:** Drizzle migration runner logs applied tag `0430_oidc_provider_support` (`INFO`); verify clean apply with zero SQL warnings.

- [x] **T07. Env Auth & OIDC config parser (`OIDC-R01`, `OIDC-X01`, `OIDC-X02`, `OIDC-E01`, `OIDC-E02`)** (depends on T04)
  - **RED:** Write `web/lib/auth/__tests__/config.test.ts` (Vitest `unit`) covering: default empty env → local-only unchanged; `MAISTER_OIDC_*` shorthand defaults (`provisioningMode: "auto_active"`, `localRegistrationEnabled: false`); `MAISTER_AUTH_PROVIDERS` multi-provider JSON (`oidc` + `github`); explicit override of `MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED=true`; conflict error when both shorthand and JSON are set; duplicate/reserved `credentials` id refusal; `localLoginEnabled=false` with 0 providers lockout refusal; `github` rejecting `federatedLogout`/`backchannelLogout`; invalid `projectRolePattern` refusal; non-HTTPS issuer refusal (allowing localhost/127.0.0.1/host.docker.internal or `allowInsecureHttp: true`); `getPublicAuthConfig()` stripping `clientSecret`. Confirm RED.
  - **GREEN:** Implement `web/lib/auth/config.ts` with pure `parseAuthConfig(env)` + memoized runtime `loadAuthConfig()` + `getPublicAuthConfig()` + `isLocalLoginEnabled()` + `isLocalRegistrationEnabled()`.
  - **REFACTOR:** Ensure single Zod schema source of truth for shorthand normalization and JSON array items (DRY), clear `MaisterError("CONFIG")` messages naming only field paths (never values), and confirm GREEN.
  - **Files:** `web/lib/auth/config.ts`, `web/lib/auth/__tests__/config.test.ts`.
  - **Logging requirements:** `pino({ name: "auth-config" })`: `[auth-config.loadAuthConfig]` `INFO` sanitized summary (`localLoginEnabled`, `localRegistrationEnabled`, provider metadata without secrets), `DEBUG` shorthand vs JSON branch, `ERROR` Zod field paths ONLY — zero secret values logged.

- [x] **T08. AES-256-GCM OIDC token crypto at rest (`OIDC-R04`, `OIDC-X03`, `OIDC-E03`)** (depends on T04)
  - **RED:** Write `web/lib/auth/__tests__/token-crypto.test.ts` (Vitest `unit`) covering: encrypt/decrypt round-trip producing `enc:v1:...` prefix; unique IV across identical plaintexts; dedicated `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY` vs HKDF(`AUTH_SECRET`) derivation; cross-row (`provider`/`providerAccountId`) and cross-field (`id_token` vs `refresh_token`) AAD mismatch refusal; tampered ciphertext/tag refusal; missing both keys → `MaisterError("CONFIG")`; error messages never contain plaintext or ciphertext. Confirm RED.
  - **GREEN:** Implement `web/lib/auth/token-crypto.ts` (`server-only`) with `encryptAccountToken`, `decryptAccountToken`, and injectable key-env reader.
  - **REFACTOR:** Confirm zero mutable global key cache leaks across tests, strict constant-length validation on IV/tag, zero `any`, and confirm GREEN.
  - **Files:** `web/lib/auth/token-crypto.ts`, `web/lib/auth/__tests__/token-crypto.test.ts`.
  - **Logging requirements:** `pino({ name: "auth-token-crypto" })`: `DEBUG` key source (`dedicated_env` | `hkdf_auth_secret`), `WARN`/`ERROR` `{ provider, field, reason }` on decrypt failure — NEVER log keys, IVs, tags, ciphertexts, or plaintexts.

- [x] **T09. Safe OIDC claim extractor, role/project mapper & redirect sanitizer (`OIDC-R05`, `OIDC-E04`, `OIDC-E13`)** (depends on T07)
  - **RED:** Write `web/lib/auth/__tests__/oidc-claims.test.ts` and `web/lib/auth/__tests__/safe-redirect.test.ts` (Vitest `unit`) covering: Keycloak nested `realm_access.roles` + `resource_access.maister-web.roles`; Entra/Okta flat `roles`/`groups`; prototype-pollution paths (`__proto__.admin`, `constructor.prototype`) returning `[]`; highest-privilege global role resolution (`admin > member > viewer`), `defaultRole` fallback, and `requireMappedRole: true` refusal; project membership extraction via both `projectRolePattern` and `projectRoleMap` with highest `ProjectRole` per slug; `allowedDomains` & `requiredGroups` filters; bounded `buildSyncedClaimsSummary`; `sanitizeRelativeRedirect` rejecting `https://evil.test`, `//evil.test`, `/\evil`, control chars while preserving `/projects/demo?tab=board`. Confirm RED.
  - **GREEN:** Implement `web/lib/auth/oidc-claims.ts` and `web/lib/auth/safe-redirect.ts` (pure functions, zero DB/HTTP imports).
  - **REFACTOR:** Reuse `GLOBAL_ORDER`/`PROJECT_ORDER` rank logic cleanly without duplicating role order literals (DRY), keep functions small & pure (KISS/SOLID), and confirm GREEN.
  - **Files:** `web/lib/auth/oidc-claims.ts`, `web/lib/auth/safe-redirect.ts`, `web/lib/auth/__tests__/oidc-claims.test.ts`, `web/lib/auth/__tests__/safe-redirect.test.ts`.
  - **Logging requirements:** `pino({ name: "auth-oidc-claims" })`: `DEBUG` `{ providerId, matchedRolesCount, resolvedRole, usedDefault, resolvedProjectCount }`, `WARN` on forbidden prototype-pollution path segment.

- [x] **T10. OIDC discovery metadata cache (`OIDC-R10`)** (depends on T07)
  - **RED:** Write `web/lib/auth/__tests__/oidc-discovery.test.ts` (Vitest `unit` with mocked/injectable `fetch`) covering: discovery document fetch & 15m TTL caching; concurrent singleflight dedup (1 network call for N concurrent callers); 5s timeout abort; explicit provider endpoint overrides bypassing discovery; scheme validation rejecting `http:` non-dev / `javascript:` / `file:` URLs in discovery payload; issuer mismatch rejection. Confirm RED.
  - **GREEN:** Implement `web/lib/auth/oidc-discovery.ts` (`server-only`) with injectable `fetch` and `now()` for deterministic tests.
  - **REFACTOR:** Verify clean singleflight map cleanup on rejection (never cache failed promises!) and confirm GREEN.
  - **Files:** `web/lib/auth/oidc-discovery.ts`, `web/lib/auth/__tests__/oidc-discovery.test.ts`.
  - **Logging requirements:** `pino({ name: "auth-oidc-discovery" })`: `DEBUG` cache hit/miss `{ providerId, issuer }`, `INFO` discovery refreshed `{ providerId, hasEndSession, hasJwks }`, `WARN`/`ERROR` `{ providerId, reason }` on timeout/invalid metadata.

<!-- Commit checkpoint 2: tasks T06-T10 -->

---

### Phase 2: Transactional OIDC Sync, Pure-JWT Auth.js & Logout Lifecycle (Inline TDD: RED → GREEN → REFACTOR)

> **Exit criteria:** All Phase 2 unit and real-Postgres integration suites (`oidc-sync.integration.test.ts`, `post-login-and-invalidation.integration.test.ts`, `oidc-logout.integration.test.ts`, `providers.test.ts`, `federated-logout.test.ts`, `authz-session-memo.test.ts`, `system-sweeps.test.ts`) pass with zero regressions on existing auth suites.

- [x] **T11. Transactional OIDC provisioning, verified linking & global/project role sync (`OIDC-R06`, `OIDC-R07`, `OIDC-R08`, `OIDC-T01`–`T04`, `OIDC-E05`–`E10`)** (depends on T06, T07, T08, T09)
  - **RED:** Write `web/lib/auth/__tests__/oidc-sync.integration.test.ts` (Vitest `integration`, `test-support/pg-container.ts`) covering every requirement & edge case with real Postgres:
    - Positive grants: `auto_active` user passes `requireActiveSession`, mapped `admin` passes `requireGlobalRole("admin")`, mapped project `member` passes `requireProjectAction(projectId, "launchRun")`.
    - `pending_approval` creates `pending` user with `lastLoginAt = null` (eligible for `hardDeleteAdminUser` before login); `existing_only` refuses without inserting.
    - Access gates (`allowedDomains`, `requiredGroups`, `requireMappedRole`) and missing email (`email_missing`) fail before DB write; locally `disabled` user always stays blocked.
    - Linking: `(provider, sub)` lookup takes precedence over email change (and fails closed with `email_conflict` if new email collides); `verified_only` links existing local user ONLY when `email_verified=true` (preserving `passwordHash` → hybrid user; activating `pending` under `auto_active`); `never` refuses with `link_conflict`.
    - Encrypted tokens at rest: raw `accounts.{access_token,refresh_token,id_token}` start with `enc:v1:` and decrypt round-trip via `getDecryptedIdTokenForLogout`.
    - Role sync: `sync_on_login` updates global role & sets `role_managed_by_provider`; multi-provider isolation (`github` `manual` login does NOT wipe `role_managed_by_provider = "keycloak"`, while reconfigured `keycloak` clears it); project sync adds/updates/removes ONLY `managed_by_provider = providerId` rows, preserves `managed_by_provider IS NULL` manual rows, and cancels clarifications on removal/downgrade to `viewer`.
    - Two-racer concurrency tests (holding uncommitted winner tx, asserting loser parked via `pg_stat_activity`):
      1. Concurrent first-time logins for same email/sub → 1 user, 1 account, zero `23505`.
      2. Concurrent OIDC admin demotion racing `updateAdminUser` demoting the other admin → last active admin preserved!
    Confirm RED.
  - **GREEN:** Implement `web/lib/auth/oidc-sync.ts` (`server-only`) executing all steps inside ONE `db.transaction` with `pg_advisory_xact_lock('oidc-email:...')` and `pg_advisory_xact_lock('admin-user-active-admin')`, plus `getDecryptedIdTokenForLogout`.
  - **REFACTOR:** Split internal tx helpers cleanly (identity resolution, role reconciliation, project membership reconciliation, encrypted account upsert — SOLID/KISS), verify zero duplicate queries, and confirm GREEN.
  - **Files:** `web/lib/auth/oidc-sync.ts`, `web/lib/auth/__tests__/oidc-sync.integration.test.ts`.
  - **Logging requirements:** `pino({ name: "auth-oidc-sync" })`: `DEBUG` entry & project diff counts `{ added, updated, removed, skippedManual, unknownSlugs }`, `INFO` `{ userId, providerId, action, status, role, roleManagedByProvider }`, `WARN` rejected login `{ providerId, reason }`, `ERROR` last-active-admin demotion blocked `{ userId, providerId, requestedRole }`.

- [x] **T12. Pure-JWT Auth.js provider factory, `auth.ts` / `authz.ts` revocation check, and local-registration gate (`OIDC-R02`, `OIDC-R09`, `OIDC-X08`, `OIDC-X10`)** (depends on T07, T11)
  - **RED:**
    - Add `jose` to `web/package.json` + `pnpm-lock.yaml`.
    - Write `web/lib/auth/__tests__/providers.test.ts` (Vitest `unit`: local-only, hybrid, SSO-only, generic OIDC `checks: ["pkce","state","nonce"]`, GitHub verified-primary-email extraction).
    - Expand `web/lib/__tests__/authz-session-memo.test.ts` (Vitest `unit`: assert zero revocation DB query for `credentials` sessions, per-render memoization for OIDC sessions).
    - Expand `web/app/(auth)/__tests__/register.integration.test.ts` (Vitest `integration`: `403 UNAUTHORIZED` with `details.reason: "local_registration_disabled"` when registration disabled, unchanged `201` when local-only default).
    Confirm RED.
  - **GREEN:**
    - Implement `web/lib/auth/providers.ts` and `web/lib/auth/revocation.ts` (`isOidcSessionRevoked`, `isOidcSessionRevokedCached`, `pruneExpiredOidcLogoutRows`).
    - Update `web/types/next-auth.d.ts`, `web/auth.config.ts`, `web/auth.ts`:
      - Omit `DrizzleAdapter` from `NextAuth` (pure JWT mode — eliminates double-writes, `OAuthAccountNotLinked`, and plaintext token writes!).
      - In `callbacks.signIn`, for external providers call `reconcileOidcSignIn`, return `/login?error=${res.error}` on failure, or stamp reconciled `{ id, role, mustChangePassword, authProvider, oidcSub, oidcSid, sessionIssuedAtMs }` onto `user` for `callbacks.jwt`.
      - In `callbacks.jwt`, on refresh check `loadUserCached(token.id)` (invalidate on missing OR `accountStatus !== "active"`) AND for non-`"credentials"` `authProvider` check `isOidcSessionRevokedCached(authProvider, oidcSub, oidcSid, sessionIssuedAtMs)` → return `null` on revocation.
    - Update `web/lib/authz.ts` `getSessionUser()`: perform matching `isOidcSessionRevokedCached` check for OIDC sessions (defense-in-depth; zero extra DB call for local `"credentials"` sessions).
    - Update `web/lib/users.ts` `verifyCredentialAccount`: return `invalid` when `!isLocalLoginEnabled()` and stamp `lastAuthProvider: "credentials"`.
    - Update `web/app/api/auth/register/route.ts` and `web/app/(auth)/actions.ts`: gate with `isLocalRegistrationEnabled()` using shared allow-listed error responder (`403 UNAUTHORIZED`, `details.reason: "local_registration_disabled"`).
  - **REFACTOR:** Keep `auth.config.ts` strictly edge-safe (zero DB/Node imports), extract shared `typedErrorResponse` in `web/lib/api/admin-error-response.ts` (DRY), and confirm all unit + integration tests GREEN.
  - **Files:** `web/package.json`, `pnpm-lock.yaml`, `web/lib/auth/providers.ts`, `web/lib/auth/revocation.ts`, `web/types/next-auth.d.ts`, `web/auth.config.ts`, `web/auth.ts`, `web/lib/authz.ts`, `web/lib/users.ts`, `web/lib/api/admin-error-response.ts`, `web/app/api/auth/register/route.ts`, `web/app/(auth)/actions.ts`, `web/lib/auth/__tests__/providers.test.ts`, `web/lib/__tests__/authz-session-memo.test.ts`, `web/app/(auth)/__tests__/register.integration.test.ts`.
  - **Logging requirements:** `[auth.signIn]` `DEBUG`/`INFO` `{ providerId, ok, errorCode? }`; `[auth.jwt]` `WARN` `{ userId, authProvider, reason }` on invalidation; `[auth-revocation.isOidcSessionRevoked]` `DEBUG` `{ provider, hasSid, hasSub, revoked }`.

- [x] **T13. Post-login `NAV-02` landing handler & loop-free session-invalidation cookie clearer (`OIDC-R09`, `OIDC-E13`)** (depends on T09, T12)
  - **RED:** Write `web/app/api/auth/__tests__/post-login-and-invalidation.integration.test.ts` (Vitest `integration`) asserting:
    - `GET /api/auth/post-login` redirects active `admin` → `/`, active `member`/`viewer` → `/work`, explicit deep link `/projects/demo?tab=board` → `/projects/demo?tab=board`, external/malicious `?next=https://evil.test` → safe role landing route, unauthenticated → `/login`.
    - `GET /api/auth/session-invalidated?reason=session_revoked` expires Auth.js session cookies (`Max-Age=0` / `Expires=Thu, 01 Jan 1970`) and redirects `302` → `/login?error=session_revoked`; unknown `reason` normalizes to `session_revoked`.
    - `proxy.ts` allows `/login?error=session_revoked` to render even when a stale JWT cookie is still attached (zero redirect loop).
    Confirm RED.
  - **GREEN:**
    - Create `web/app/api/auth/post-login/route.ts` and `web/app/api/auth/session-invalidated/route.ts`.
    - Update `web/proxy.ts`: on `/login`, skip the `isLoggedIn → /` redirect when `nextUrl.searchParams.has("error")`.
    - Update `web/app/(app)/layout.tsx`: when `!sessionUser` (e.g., deleted or back-channel-revoked) or `sessionUser.accountStatus !== "active"`, redirect to `/api/auth/session-invalidated?reason=...` instead of bare `/login`.
  - **REFACTOR:** Share `sanitizeRelativeRedirect` from `web/lib/auth/safe-redirect.ts` (DRY), confirm zero redirect loops, and verify GREEN.
  - **Files:** `web/app/api/auth/post-login/route.ts`, `web/app/api/auth/session-invalidated/route.ts`, `web/proxy.ts`, `web/app/(app)/layout.tsx`, `web/app/api/auth/__tests__/post-login-and-invalidation.integration.test.ts`.
  - **Logging requirements:** `[api-auth-post-login]` `DEBUG` `{ userId, role, destination }`; `[api-auth-session-invalidated]` `INFO` `{ reason }`.

- [x] **T14. OIDC Back-Channel Logout 1.0 endpoint & bounded `system_sweep` cleanup (`OIDC-R11`, `OIDC-T05`, `OIDC-T08`, `OIDC-E11`, `OIDC-E12`)** (depends on T06, T10, T12)
  - **RED:**
    - Write `web/lib/auth/__tests__/oidc-logout.integration.test.ts` (Vitest `integration`, real Postgres + local ephemeral RS256 JWKS server via `jose`) covering:
      - Valid `logout_token` with `sid` → `200`, `Cache-Control: no-store`, revokes matching `sid` only.
      - Valid `logout_token` with `sub` only → `200`, revokes `sessionIssuedAtMs <= revokedBefore` while allowing a fresh post-logout session 50 ms later (`OIDC-E12`).
      - Replayed `jti` → `400`; unknown/disabled provider → `404`.
      - Hardening refusals (`400`): body > 16 KiB, wrong `Content-Type`, bad signature, `alg: none` / HS256, wrong `iss`, wrong `aud`, stale/future `iat`, present `nonce`, missing `events` claim, missing both `sub` and `sid`.
      - `pruneExpiredOidcLogoutRows` deletes expired rows in bounded batches while retaining active revocations.
    - Extend `web/lib/scheduler/__tests__/system-sweeps.test.ts` (wiring-seam test asserting the real `system_sweep` bundle invokes `pruneExpiredOidcLogoutRows` and reports `oidcLogoutCleanup`).
    Confirm RED.
  - **GREEN:**
    - Implement `web/lib/auth/oidc-backchannel-logout.ts` (`server-only`, pinned asymmetric `jose` algorithms `RS*/PS*/ES*/EdDSA`, single Postgres tx for JTI insert + revocation insert).
    - Create `web/app/api/auth/oidc/backchannel-logout/[providerId]/route.ts` (enforcing `application/x-www-form-urlencoded` + 16 KiB body limit + `Cache-Control: no-store`).
    - Wire `pruneExpiredOidcLogoutRows(500)` into `web/lib/scheduler/system-sweeps.ts`.
  - **REFACTOR:** Ensure route handler is a thin boundary delegating all verification/tx logic to `oidc-backchannel-logout.ts` (SOLID), zero raw JWTs in logs or error bodies, and confirm GREEN.
  - **Files:** `web/lib/auth/oidc-backchannel-logout.ts`, `web/app/api/auth/oidc/backchannel-logout/[providerId]/route.ts`, `web/lib/scheduler/system-sweeps.ts`, `web/lib/auth/__tests__/oidc-logout.integration.test.ts`, `web/lib/scheduler/__tests__/system-sweeps.test.ts`.
  - **Logging requirements:** `[auth-backchannel-logout]` `DEBUG` stage transitions, `INFO` `{ providerId, hasSub, hasSid, jtiPrefix }` on accepted revocation, `WARN` `{ providerId, reason }` on rejection (NEVER log raw `logout_token`); `[system-sweeps.oidcLogoutCleanup]` `DEBUG`/`INFO` `{ revocationsRemoved, jtisRemoved }`.

- [x] **T15. RP-Initiated Federated Logout (`OIDC-R12`, `OIDC-T06`, `OIDC-E14`)** (depends on T08, T10, T11, T12)
  - **RED:** Write `web/lib/auth/__tests__/federated-logout.test.ts` (Vitest `unit`) covering: `"credentials"` → `null` (`/login`); `kind: "github"` → `null`; `federatedLogout: false` → `null`; OIDC with discovered/explicit `end_session_endpoint` + decrypted `id_token_hint` → valid logout URL with `client_id` + `post_logout_redirect_uri=<origin>/login`; discovery error or undecryptable token → graceful fallback (still signs out locally without throwing). Confirm RED.
  - **GREEN:**
    - Implement `web/lib/auth/federated-logout.ts` (`server-only`).
    - Update `signOutUser()` in `web/app/(app)/account/actions.ts`: read `auth()` before clearing session, call `await signOut({ redirect: false })` FIRST (fail-closed), resolve federated logout URL, and `redirect(url ?? "/login")`.
  - **REFACTOR:** Validate `post_logout_redirect_uri` is derived solely from server canonical origin (`AUTH_URL` or request origin, never body-controlled), confirm zero `id_token_hint` in logs, and verify GREEN.
  - **Files:** `web/lib/auth/federated-logout.ts`, `web/app/(app)/account/actions.ts`, `web/lib/auth/__tests__/federated-logout.test.ts`.
  - **Logging requirements:** `[auth-federated-logout.resolve]` `DEBUG` `{ userId, authProvider, hasEndSessionEndpoint, hasIdTokenHint }`, `WARN` `{ userId, authProvider, reason }` on fallback — NEVER log `id_token` or full URL containing `id_token_hint`.

<!-- Commit checkpoint 3: tasks T11-T15 -->

---

### Phase 3: UI, Account/Admin/Member Guards & EN/RU i18n (Inline TDD: RED → GREEN → REFACTOR)

> **Exit criteria:** All Phase 3 DOM, route, real-Postgres integration, and `i18n-client-namespaces` tests pass; all migrated existing tests are green; EN + RU message parity is complete.

- [x] **T16. Login page & `AuthCard` multi-provider SSO UI (`OIDC-R13`)** (depends on T09, T12, T13)
  - **RED:** Migrate and expand `web/components/auth/__tests__/auth-card.dom.test.ts` (Vitest `unit`) covering: local-only default (no SSO buttons, Login + Register tabs); hybrid mode (SSO buttons + local Login form, Register hidden when `localRegistrationEnabled=false`); SSO-only mode (`localLoginEnabled=false` hides credentials form & Register tab); localized error alerts for all OIDC error codes (`pending`, `disabled`, `domain_not_allowed`, `group_required`, `role_required`, `account_not_provisioned`, `link_conflict`, `email_unverified`, `email_conflict`, `email_missing`, `session_revoked`, `oidc_error`, `registration_disabled`). Confirm RED.
  - **GREEN:**
    - Add `authenticateWithProvider(providerId, redirectTo)` in `web/app/(auth)/actions.ts`: validate `providerId` against configured external providers, sanitize `redirectTo` via `sanitizeRelativeRedirect`, invoke `signIn(providerId, { redirectTo: "/api/auth/post-login?next=..." })`.
    - Update `web/app/(auth)/login/page.tsx` and `web/components/auth/auth-card.tsx` (HeroUI v3 primitives only, EN/RU `useTranslations("auth")`).
  - **REFACTOR:** Keep `AuthCard` purely presentational over typed props from the RSC page, zero secrets passed across RSC boundary, and confirm GREEN.
  - **Files:** `web/app/(auth)/login/page.tsx`, `web/app/(auth)/actions.ts`, `web/components/auth/auth-card.tsx`, `web/components/auth/__tests__/auth-card.dom.test.ts`.
  - **Logging requirements:** `[action-auth.authenticateWithProvider]` `DEBUG`/`INFO` `{ providerId, safeNext }`, `WARN` on unknown `providerId`.

- [x] **T17. `/account`, `/account/password`, and `UserMenu` for OIDC-only vs hybrid accounts (`OIDC-R14`)** (depends on T11, T12, T15)
  - **RED:** Add integration test cases in `web/lib/__tests__/users.integration.test.ts` covering `getUserAuthSummary(userId)` (never returns `passwordHash` or encrypted tokens; accurately distinguishes local-only, OIDC-only, and hybrid accounts) and `updateAccountPassword` server guard refusing OIDC-only users (`passwordHash === null`) and `!localLoginEnabled`. Confirm RED.
  - **GREEN:**
    - Add `getUserAuthSummary(userId)` in `web/lib/users.ts`.
    - Update `web/app/(app)/layout.tsx`, `web/components/chrome/user-menu.tsx`, and `web/components/chrome/user-menu-popover.tsx`: hide "Change password" item when `!hasLocalPassword || !localLoginEnabled`.
    - Update `web/app/(app)/account/page.tsx`: render "Connected Identity Providers" card (provider name, `providerEmail`, `lastSyncedAt`, role-managed badge) and hide "Change password" header action for OIDC-only users.
    - Update `web/app/(app)/account/password/page.tsx` and `updateAccountPassword` in `web/app/(app)/account/actions.ts`: render provider-managed notice and enforce fail-closed server refusal.
  - **REFACTOR:** Confirm zero secret/token fields appear in any RSC prop or server action response, and verify GREEN.
  - **Files:** `web/lib/users.ts`, `web/app/(app)/layout.tsx`, `web/components/chrome/user-menu.tsx`, `web/components/chrome/user-menu-popover.tsx`, `web/app/(app)/account/page.tsx`, `web/app/(app)/account/password/page.tsx`, `web/app/(app)/account/actions.ts`, `web/lib/__tests__/users.integration.test.ts`.
  - **Logging requirements:** `[action-account.updateAccountPassword]` `WARN` `{ userId, reason: "oidc_only_account" | "local_auth_disabled" }` on refused password change.

- [x] **T18. `/admin/users` and Project Members IdP-managed guards, unified error reasons & UI (`OIDC-R15`, `OIDC-T07`)** (depends on T11, T12, T17)
  - **RED:**
    - Expand `web/app/api/admin/users/[userId]/__tests__/route.test.ts` and `web/lib/__tests__/users.integration.test.ts`: `409 PRECONDITION` `admin_user_role_idp_managed` when editing global role of active `sync_on_login` user; `409 PRECONDITION` `admin_user_password_idp_managed` when resetting password of OIDC-only user; admin Disable/Activate still succeeds; role becomes editable if provider is removed or switched off `sync_on_login`.
    - Expand `web/app/api/projects/[slug]/members/[memberId]/__tests__/route.test.ts` and `web/lib/__tests__/project-members.integration.test.ts`: `GET` returns `managedByProvider`; `PATCH`/`DELETE` returns `409 PRECONDITION` with `details.reason: "project_member_idp_managed"` while provider is active `sync_on_login`, and succeeds after provider removal/downgrade.
    - Migrate & expand `web/components/admin/__tests__/users-table.dom.test.ts` and `web/components/project/__tests__/project-members-panel.dom.test.ts` (provider chips, synced badges, disabled role/remove controls).
    Confirm RED.
  - **GREEN:**
    - Extend `web/lib/admin-user-error.ts` (`admin_user_role_idp_managed`, `admin_user_password_idp_managed`) and create `web/lib/project-member-error.ts` (`project_member_idp_managed`, `isProjectMemberErrorReason`).
    - Refactor `web/app/api/projects/[slug]/members/route.ts` and `[memberId]/route.ts` to use shared `typedErrorResponse` (eliminating duplicate `statusForCode`, surfacing allow-listed `details.reason`).
    - Update `web/lib/users.ts` (`listAdminUsers` batched single-query `accounts` projection; `updateAdminUser` guards), `web/app/(app)/admin/users/page.tsx`, `web/components/admin/users-table.tsx`, `web/components/admin/user-edit-modal.tsx`.
    - Update `web/lib/project-members.ts` (`listProjectMembers`, `changeProjectMemberRole`, `removeProjectMember` guards) and `web/components/project/project-members-panel.tsx`.
  - **REFACTOR:** Confirm zero N+1 queries in `listAdminUsers`, UI branches strictly on `code` + `details.reason` (never string matching), and confirm all 6 test files GREEN.
  - **Files:** `web/lib/admin-user-error.ts`, `web/lib/project-member-error.ts`, `web/lib/users.ts`, `web/app/(app)/admin/users/page.tsx`, `web/components/admin/users-table.tsx`, `web/components/admin/user-edit-modal.tsx`, `web/lib/project-members.ts`, `web/app/api/projects/[slug]/members/route.ts`, `web/app/api/projects/[slug]/members/[memberId]/route.ts`, `web/components/project/project-members-panel.tsx`, plus the 6 test files listed above.
  - **Logging requirements:** `[users.updateAdminUser]` `WARN` `{ adminUserId, targetUserId, reason }`; `[project-members.changeProjectMemberRole|removeProjectMember]` `WARN` `{ projectId, memberId, managedByProvider, reason }`.

- [x] **T19. EN + RU i18n message catalogs & `CLIENT_NAMESPACES` verification (`OIDC-R15`)** (depends on T16, T17, T18)
  - **RED:** Run `pnpm --filter maister-web test:unit lib/__tests__/i18n-client-namespaces.test.ts` and add a key-parity assertion check confirming every new EN key has a matching RU translation.
  - **GREEN:** Populate all new keys in `web/messages/en.json` and `web/messages/ru.json` across `auth`, `account`, `accountMenu`, `adminUsers`, `projectMembers`, and `apiErrors` (update `web/i18n/client-namespaces.ts` only if a new namespace was added).
  - **REFACTOR:** Verify zero hardcoded English UI strings in modified components and confirm GREEN.
  - **Files:** `web/messages/en.json`, `web/messages/ru.json`, `web/i18n/client-namespaces.ts` (if needed).
  - **Logging requirements:** N/A (static JSON catalogs; verified by `i18n-client-namespaces.test.ts`).

<!-- Commit checkpoint 4: tasks T16-T19 -->

---

### Phase 4: Keycloak Dev Docker Compose Overlay & Deployment Wiring

> **Exit criteria:** `docker compose -f compose.keycloak.yml config` and `docker compose -f compose.yml -f compose.keycloak.yml config` validate cleanly; `compose.yml` & `compose.production.yml` remain Postgres-only per ADR-023; all env templates stay in lockstep with `docs/configuration.md`.

- [x] **T20. Add `compose.keycloak.yml`, pre-seeded realm JSON, and `.env.keycloak.example` (`OIDC-R16`)** (depends on T07, T14)
  - **Deliverable:**
    - Create `compose.keycloak.yml` (repo root):
      - Service `keycloak` using pinned `quay.io/keycloak/keycloak:26.2.5` (verify latest 26.x stable tag at implementation time) in `start-dev --import-realm --health-enabled=true` mode (H2/file dev storage — no second Postgres container; explicit header noting local dev/testing only).
      - Binds `127.0.0.1:${KEYCLOAK_PORT:-8080}:8080`, mounts `./deploy/keycloak/realm-maister.json:/opt/keycloak/data/import/realm-maister.json:ro`, sets `extra_hosts: ["host.docker.internal:host-gateway"]` for Back-Channel Logout delivery to host-run MAIster, healthcheck on `:9000/health/ready`.
      - Works standalone and layered (`docker compose -f compose.yml -f compose.keycloak.yml up -d`).
    - Create `deploy/keycloak/realm-maister.json`:
      - Realm `maister`, confidential client `maister-web` (PKCE S256, redirect URIs `http://localhost:3000/api/auth/callback/keycloak` + `http://127.0.0.1:3000/api/auth/callback/keycloak`, post-logout redirect URIs `http://localhost:3000/*`, `backchannel.logout.url = http://host.docker.internal:3000/api/auth/oidc/backchannel-logout/keycloak`, `backchannel.logout.session.required = "true"`).
      - Realm roles `maister-admin`, `maister-member`, `maister-viewer`; groups `maister:project:demo:admin`, `maister:project:demo:member`; protocol mappers emitting `realm_access.roles` and `groups` (full path disabled so names match cleanly) in ID token & UserInfo.
      - Pre-seeded dev users (`emailVerified: true`): `kc-admin@maister.local`, `kc-member@maister.local`, `kc-viewer@maister.local`, `kc-unmapped@maister.local`.
    - Create `deploy/keycloak/.env.keycloak.example` with both shorthand and multi-provider JSON examples.
  - **Files:** `compose.keycloak.yml`, `deploy/keycloak/realm-maister.json`, `deploy/keycloak/.env.keycloak.example`.
  - **Logging requirements:** Validate `realm-maister.json` parses cleanly (unit/contract check) and `.env.keycloak.example` documents `LOG_LEVEL=debug` for tracing claims without echoing secrets.

- [x] **T21. Deployment wiring across `.env.example`, `deploy/maister.env.example`, `compose.yml`, and `docs/getting-started.md` (`OIDC-R16`)** (depends on T07, T20)
  - **Deliverable:**
    - Update `.env.example` and `deploy/maister.env.example` with all `MAISTER_AUTH_*`, `MAISTER_OIDC_*`, and `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY` variables, production HTTPS/`NODE_EXTRA_CA_CERTS` notes, and clear statement that leaving them unset preserves simple local DB auth.
    - Add a concise ADR-023 comment in `compose.yml` pointing operators to host env templates and `compose.keycloak.yml`.
    - Update `docs/getting-started.md` with an "Optional: Local Keycloak OIDC stack" subsection.
  - **Files:** `.env.example`, `deploy/maister.env.example`, `compose.yml`, `docs/getting-started.md`.
  - **Logging requirements:** Confirm env templates explicitly mark `MAISTER_OIDC_CLIENT_SECRET`, `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY`, and `AUTH_SECRET` as server-only and never logged.

<!-- Commit checkpoint 5: tasks T20-T21 -->

---

### Phase 5: End-to-End Browser Verification & Adversarial Security Review

> **Exit criteria:** Full hermetic OIDC E2E spec + unmodified local-DB E2E specs (`auth.spec.ts`, `auth-lifecycle.spec.ts`) are 100% green, live `compose.keycloak.yml` smoke procedure verified, and every item on the adversarial security checklist passes with zero findings.

- [x] **T22. Hermetic Playwright OIDC E2E (`web/e2e/oidc-sso.spec.ts`), local-DB regression & adversarial security pass (`OIDC-R09`–`R16`, `OIDC-T01`–`T07`, `OIDC-E13`)** (depends on T13, T14, T15, T16, T17, T18, T19, T20)
  - **RED:** Create hermetic local OIDC IdP fixture `web/e2e/_fixtures/mock-oidc-idp.ts` (Discovery, RS256 JWKS, Authorize, Token issuing signed `id_token` with `sid` + `realm_access.roles` + `groups`, UserInfo, `end_session_endpoint`, and helper to POST signed Back-Channel Logout) and write `web/e2e/oidc-sso.spec.ts` asserting:
    1. Hybrid `/login` renders SSO button + local credentials form (Register hidden by default).
    2. Full PKCE OIDC round-trip for `maister-admin` → auto-activates → `NAV-02` lands on Desk (`/`) → `/admin/users` displays provider chip + locked role selector.
    3. Non-admin (`maister-member`) OIDC login → `NAV-02` lands on `/work` (not `/`) → `/account` displays Connected Identity Provider, hides Change Password, and `/account/password` shows provider-managed notice.
    4. IdP fires signed Back-Channel Logout POST → next navigation clears cookie via `/api/auth/session-invalidated` and lands on `/login?error=session_revoked` with **zero redirect loops**.
    5. RP-Initiated Logout clears MAIster session and redirects browser to mock IdP `end_session_endpoint` with `id_token_hint` and `post_logout_redirect_uri`.
    6. Local DB regression: run unmodified `web/e2e/auth.spec.ts` and `web/e2e/auth-lifecycle.spec.ts` and confirm 100% green.
  - **GREEN / REFACTOR:** Fix any E2E seam or UX issue surfaced and execute the **Adversarial Security Review Checklist** over the full diff:
    - Unverified email account-takeover resistance (`verified_only` / `never`).
    - Cross-provider `sub` isolation (`(provider, provider_account_id)` PK).
    - Dot-path prototype pollution (`__proto__`/`constructor`/`prototype`).
    - Open-redirect resistance on `callbackUrl`, `next`, and `post_logout_redirect_uri`.
    - Back-Channel Logout: body cap, `alg: none`/HS256 confusion, forged/replayed `jti`, wrong `iss`/`aud`, present `nonce`, discovery SSRF schemes.
    - Ciphertext cross-row/cross-field substitution via AES-256-GCM AAD.
    - Last-active-admin lockout resistance under concurrent OIDC + admin edits.
    - Secret/token redaction check across all logs, RSC props, JWT payloads, and API responses.
  - **Files:** `web/e2e/_fixtures/mock-oidc-idp.ts`, `web/e2e/oidc-sso.spec.ts`.
  - **Logging requirements:** Inspect `[WebServer]` logs during E2E execution to confirm structured INFO/DEBUG lifecycle logs and zero leaked secrets/tokens.

<!-- Commit checkpoint 6: task T22 -->

---

### Phase 6: Public Mintlify Documentation (EN + RU), Spec Finalization & Pre-Merge Renumber Pass

> **Exit criteria:** EN + RU Mintlify docs pass `pnpm site-docs:validate`; all Phase 0 specs & traceability rows flipped to `Implemented`; `pnpm validate:docs:all`, `pnpm validate:contracts` (including `validate:oidc-coverage`), `typecheck`, `lint`, `test:unit`, `test:integration`, and `test:e2e` are all green.

- [x] **T23. Author EN + RU public Mintlify OIDC configuration & IdP recipe guides (`OIDC-R16`)** (depends on T20, T21, T22)
  - **Deliverable:**
    - Create `site-docs/administration/oidc-and-sso.md` + Russian parity `site-docs/ru/administration/oidc-and-sso.md`:
      - Topologies: Local DB only (default), Hybrid (SSO + break-glass local admin, self-signup off), OIDC-only.
      - Full env configuration reference (`MAISTER_OIDC_*` shorthand, `MAISTER_AUTH_PROVIDERS` JSON, `MAISTER_OIDC_TOKEN_ENCRYPTION_KEY`).
      - Provisioning & approval policies (`auto_active` for trusted private IdPs without manual admin approval, `pending_approval` for public providers, `existing_only`, `allowedDomains`, `requiredGroups`).
      - Account linking (`verified_only` vs `never`) and migrating existing local DB users.
      - Global & project role mapping (`roleClaims`, `roleMap`, `projectRolePattern`, `projectRoleMap`, `sync_on_login` vs `initial_only` vs `manual`, last-active-admin safety, preserving manual project memberships).
      - RP-Initiated Logout, Back-Channel Logout 1.0, and personal API token boundary.
    - Create `site-docs/administration/oidc-providers.md` + Russian parity `site-docs/ru/administration/oidc-providers.md`:
      - **Local / Dev Keycloak** (`compose.keycloak.yml`, `deploy/keycloak/realm-maister.json`, `.env.keycloak.example`, demo users).
      - **Production / Custom Self-Hosted Keycloak** (realm, confidential client, PKCE, redirect/post-logout URIs, role & group mappers, Back-Channel Logout URL, TLS + `NODE_EXTRA_CA_CERTS`).
      - **Private / Enterprise OIDC IdPs** (Microsoft Entra ID, Okta, Authentik / Authelia / Zitadel, custom generic OIDC with explicit endpoint overrides).
      - **Public OIDC / OAuth2 Providers** (Google OIDC with `allowedDomains` / `pending_approval`; GitHub `kind: "github"` OAuth2 with explicit security warning against unrestricted `auto_active`).
    - Update `site-docs/administration/users-tokens-and-access.md` + `site-docs/ru/administration/users-tokens-and-access.md` and register both new pages in `site-docs/docs.json` (EN + RU Administration groups).
  - **Files:** `site-docs/administration/oidc-and-sso.md`, `site-docs/ru/administration/oidc-and-sso.md`, `site-docs/administration/oidc-providers.md`, `site-docs/ru/administration/oidc-providers.md`, `site-docs/administration/users-tokens-and-access.md`, `site-docs/ru/administration/users-tokens-and-access.md`, `site-docs/docs.json`.
  - **Logging requirements:** Include a troubleshooting section showing how `LOG_LEVEL=debug` traces `auth-config`, `auth-oidc-claims`, `auth-oidc-sync`, and `auth-backchannel-logout` safely without exposing secrets.

- [x] **T24. Flip Phase 0 specs & traceability matrix to `Implemented` and run full validation suite (`OIDC-R01`–`R16`)** (depends on T22, T23)
  - **Deliverable:**
    - Flip `Designed` / `Planned` → `Implemented` in `docs/decisions/adr-231.md`, `docs/decisions.md`, `docs/system-analytics/oidc-federation.md`, `docs/system-analytics/oidc-federation-traceability.md` (ensuring every primary test title resolves verbatim!), `docs/database-schema.md`, `docs/db/identity-access-domain.md`, `docs/db/README.md`, `docs/screens/{login,account,admin-users,chrome/top-nav,README}.md`, `AGENTS.md`, and `web/CLAUDE.md`.
    - Run and record green outputs for all gates:
      - `pnpm validate:docs:all`
      - `pnpm validate:contracts` (including `validate:oidc-coverage`)
      - `pnpm site-docs:validate`
      - `pnpm --filter maister-web typecheck`
      - `pnpm --filter maister-web lint`
      - `pnpm --filter maister-web test:unit`
      - `pnpm --filter maister-web test:integration` (all auth/users/project-members/scheduler/migration integration suites)
      - From `web`, `node --import tsx e2e/run.ts auth.spec.ts auth-lifecycle.spec.ts oidc-sso.spec.ts --project=chromium`
  - Authentication, OIDC and both locale scenarios pass together. The comparison run against `104138bd1` reproduces seven browser failures in Company Brain, run costs, agent binding, Product Workspace, branch sync and run/task context. The full browser suite has no green recorded here.
  - **Files:** All Phase 0 spec docs listed above, `AGENTS.md`, `web/CLAUDE.md`.
  - **Logging requirements:** Confirm zero secret/token log leaks across test runs and zero ESLint errors.

- [x] **T25. Pre-merge rebase & ADR / migration renumber pass (`OIDC-R03`)** (depends on T24)
  - **Deliverable:**
    - Rebase onto latest `master` HEAD; inspect `max(### ADR-NNN)` in `master:docs/decisions.md` and `max(idx)` in `master:web/lib/db/migrations/meta/_journal.json`.
    - If `ADR-231` or `0430` collided with concurrent merges on `master`, renumber `docs/decisions/adr-<NNN>.md` + stub/index + all cross-references AND regenerate the migration triple (`SQL` + `_journal.json` + `<NNNN>_snapshot.json`) + `docs/db/erd.dbml`, then re-run `pnpm --filter maister-web db:generate` ("No schema changes"), `pnpm validate:docs:all`, and `pnpm validate:contracts`.
  - **Files:** `docs/decisions/adr-*.md`, `docs/decisions.md`, `web/lib/db/migrations/*`, `docs/db/erd.dbml`, and any doc referencing `ADR-231` or `0430`.
  - **Logging requirements:** Record final confirmed ADR and migration numbers in the verification summary.
  - Branch rebased onto `104138bd1` with both admin users filtering and OIDC assertions retained. ADR-231 and migrations `0430_oidc_provider_support` and `0431_oidc_logout_hints` do not collide with that base.

<!-- Commit checkpoint 7: tasks T23-T25 -->
