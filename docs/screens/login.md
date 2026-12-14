# Login and registration

- **Route:** `/login`.
- **Status:** Implemented (local credentials, registration, OIDC/OAuth2 SSO buttons, and local-mode toggles; [ADR-231](../decisions/adr-231.md)).
- **Source:** `web/app/(auth)/login/page.tsx`, `web/app/(auth)/actions.ts`, `web/components/auth/auth-card.tsx`, `web/components/auth/side-panel.tsx`.

## JTBD

When accessing a MAIster instance, I want to sign in with my organization's identity provider or local credentials (or register a pending local account when local self-registration is enabled) and land on my role-appropriate workspace (`/` for admins, `/work` for members/viewers).

## Roles & capabilities

| Visitor | Can see | Can do |
| --- | --- | --- |
| Unauthenticated visitor | Configured SSO buttons (`providers[]`), local credentials form (when `localLoginEnabled`), Register tab (when `localLoginEnabled && localRegistrationEnabled`), localized auth error banners | Initiate OIDC/GitHub sign-in, sign in with local credentials, register a pending local account |
| Authenticated active user (no `?error=`) | Redirected away from `/login` to `/` by `web/proxy.ts` | N/A |
| Revoked or inactive user (`?error=...`) | Renders `/login` with localized error banner (no bounce loop in `proxy.ts`) | Re-authenticate after session revocation or activation |

## Navigation

- **Entry:** direct `/login`, proxy redirect from unauthenticated `(app)` routes (`?callbackUrl=...`), `GET /api/auth/session-invalidated?reason=...`, or RP-Initiated Logout return.
- **Exit:** local login → `resolveLandingRoute(callbackUrl, role)`; external SSO → IdP authorize → Auth.js callback → `GET /api/auth/post-login?next=...` → `resolveLandingRoute(safeNext, role)`.
- **Retry:** An external sign-in refusal returns to the login error banner with the validated destination recovered from the Auth.js flow cookie. Retry keeps that destination, including its query and fragment. Invalid destinations fall back to the role landing page.
- [Connect computer](connect-computer.md) resumes through the existing sign-in flow. The return path carries at most an opaque flow reference. Enter or compare the confirmation code on the authorization screen after signing in.

## Layout & regions

- **AuthCard (left pane):** brand header, mode eyebrow/title, optional SSO provider buttons (`Continue with <Name>`), optional Login/Register tabs and forms governed by `getPublicAuthConfig()`, and localized error/status banner.
- **SidePanel (right pane, desktop):** live platform status visualization (`getPlatformStatus()`).

## States

```mermaid
stateDiagram-v2
    [*] --> LocalOnly: 0 external providers (default)
    [*] --> Hybrid: >= 1 external provider and localLoginEnabled=true
    [*] --> SsoOnly: >= 1 external provider and localLoginEnabled=false
    LocalOnly --> PendingNotice: local registration submitted
    Hybrid --> IdpRedirect: SSO button clicked
    SsoOnly --> IdpRedirect: SSO button clicked
    IdpRedirect --> ErrorBanner: /login?error=<reason>
```

## Data & APIs

- Public auth capabilities (no secrets): `getPublicAuthConfig()` in `web/lib/auth/config.ts`.
- Auth endpoints: `/api/auth/[...nextauth]`, `POST /api/auth/register`, `GET /api/auth/post-login`, `GET /api/auth/session-invalidated`.
- Behavior: [`../system-analytics/identity-access.md`](../system-analytics/identity-access.md), [`../system-analytics/oidc-federation.md`](../system-analytics/oidc-federation.md).

## i18n

Uses the `auth` namespace from `web/messages/{en,ru}.json` (listed in `CLIENT_NAMESPACES`).

## Linked artifacts

- [ADR-231](../decisions/adr-231.md)
- [`../system-analytics/oidc-federation.md`](../system-analytics/oidc-federation.md)
- [`../api/web.openapi.yaml`](../api/web.openapi.yaml)
