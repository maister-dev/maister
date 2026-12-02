---
title: "Identity provider recipes"
description: "Step-by-step configuration recipes for local and production Keycloak, enterprise OIDC providers (Entra ID, Okta, Authentik, Authelia, Zitadel), Google OIDC, and GitHub OAuth2."
---

Use these recipes to connect MAIster to common self-hosted, enterprise, and
public identity providers. See [Single sign-on (OIDC & OAuth2)](/administration/oidc-and-sso)
for the complete field reference and troubleshooting guide.

## Prerequisites

- Decide the provider slug `<providerId>` (for example `keycloak`, `entra`,
  `okta`, `google`, or `github`).
- Register the redirect URI `<AUTH_URL>/api/auth/callback/<providerId>` in your
  identity provider.
- Keep `clientSecret` and `AUTH_SECRET` in your host secret store or
  environment file, never in Git.

## Local and development Keycloak

MAIster ships an optional Docker Compose overlay (`compose.keycloak.yml`) with
a pre-imported `maister` realm (`deploy/keycloak/realm-maister.json`) and
matching environment template (`deploy/keycloak/.env.keycloak.example`).

1. Start PostgreSQL together with the development Keycloak container:

   ```bash
   docker compose -f compose.yml -f compose.keycloak.yml up -d
   ```

2. Wait until Keycloak reports healthy on `http://localhost:8080`.
3. Copy the development SSO settings from `deploy/keycloak/.env.keycloak.example`
   into your local `.env` (it configures `MAISTER_AUTH_LOCAL_ENABLED=true`,
   `MAISTER_AUTH_PROVIDERS` with `id: "keycloak"`, `allowInsecureHttp: true`,
   `provisioningMode: "auto_active"`, `roleSyncMode: "sync_on_login"`, and
   `projectRolePattern`).
4. Start MAIster Web and open `http://localhost:3000/login`, then choose
   **Continue with Keycloak**.

The imported development realm contains four test users (development-only
credentials are documented in `deploy/keycloak/.env.keycloak.example`):

| Username | Realm role / group | Result in MAIster |
| --- | --- | --- |
| `kc-admin` (`kc-admin@maister.local`) | `maister-admin`, `/maister:project:demo:admin` | Auto-activated global `admin`, lands on `/`, synced as `admin` on project `demo` (if project exists) |
| `kc-member` (`kc-member@maister.local`) | `maister-member`, `/maister:project:demo:member` | Auto-activated global `member`, lands on `/work`, synced as `member` on project `demo` (if project exists) |
| `kc-viewer` (`kc-viewer@maister.local`) | `maister-viewer` | Auto-activated global `viewer`, lands on `/work` |
| `kc-unmapped` (`kc-unmapped@maister.local`) | No mapped realm roles | Falls back to `defaultRole` (or refused if `requireMappedRole: true`) |

## Production and custom self-hosted Keycloak

For production deployments behind HTTPS, configure your own Keycloak realm and
confidential OIDC client instead of using the development realm:

1. **Create a confidential client** (for example `maister-web`):
   - **Client authentication:** On (confidential client with client secret).
   - **Standard flow:** Enabled; **Direct access grants:** Disabled.
   - **PKCE Code Challenge Method:** `S256`.
   - **Valid redirect URIs:** `https://maister.example.com/api/auth/callback/keycloak`.
   - **Valid post logout redirect URIs:** `https://maister.example.com/login`.
   - **Backchannel logout URL:** `https://maister.example.com/api/auth/oidc/backchannel-logout/keycloak`.
   - **Backchannel logout session required:** On.
2. **Expose realm roles and groups in ID tokens:**
   - Ensure the `roles` client scope maps realm roles into `realm_access.roles`
     with **Add to ID token** and **Add to userinfo** enabled.
   - If you sync project memberships via groups, add a **Group Membership**
     protocol mapper emitting claim `groups` (full group path off, or match
     leading `/` in `projectRolePattern`).
3. **Configure MAIster Web environment variables:**

   ```bash
   AUTH_URL=https://maister.example.com
   MAISTER_AUTH_LOCAL_ENABLED=true
   MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED=false
   MAISTER_OIDC_TOKEN_ENCRYPTION_KEY=<32-byte-base64-key>
   MAISTER_AUTH_PROVIDERS='[
     {
       "id": "keycloak",
       "kind": "oidc",
       "name": "Keycloak",
       "issuer": "https://sso.example.com/realms/maister",
       "clientId": "maister-web",
       "clientSecret": "<KEYCLOAK_CLIENT_SECRET>",
       "provisioningMode": "auto_active",
       "linkByEmail": "verified_only",
       "roleSyncMode": "sync_on_login",
       "roleClaims": ["realm_access.roles"],
       "roleMap": {
         "admin": ["maister-admin"],
         "member": ["maister-member"],
         "viewer": ["maister-viewer"]
       },
       "defaultRole": "viewer",
       "projectRoleClaims": ["groups"],
       "projectRolePattern": "^/?maister:project:(?<slug>[a-z0-9-]+):(?<role>owner|admin|member|viewer)$",
       "federatedLogout": true,
       "backchannelLogout": true
     }
   ]'
   ```

4. **Internal CA certificates:** If your self-hosted Keycloak uses a private
   enterprise CA, pass the PEM bundle path to Node via `NODE_EXTRA_CA_CERTS` on
   the MAIster Web host rather than disabling TLS verification.

## Private and enterprise OIDC providers

### Microsoft Entra ID

Register a Web application in Entra ID with redirect URI
`<AUTH_URL>/api/auth/callback/entra`, enable App Roles (`maister.admin`,
`maister.member`, `maister.viewer`), and keep `backchannelLogout: false`
(Entra ID's App Registration Logout URL sends browser `GET` front-channel
requests rather than OIDC Back-Channel Logout 1.0 `POST` `logout_token` JWTs;
`federatedLogout: true` still performs RP-Initiated Logout):

```json
[
  {
    "id": "entra",
    "kind": "oidc",
    "name": "Microsoft Entra ID",
    "issuer": "https://login.microsoftonline.com/<TENANT_ID>/v2.0",
    "clientId": "<ENTRA_CLIENT_ID>",
    "clientSecret": "<ENTRA_CLIENT_SECRET>",
    "scopes": "openid email profile",
    "provisioningMode": "auto_active",
    "linkByEmail": "verified_only",
    "roleSyncMode": "sync_on_login",
    "roleClaims": ["roles"],
    "roleMap": {
      "admin": ["maister.admin"],
      "member": ["maister.member"],
      "viewer": ["maister.viewer"]
    },
    "defaultRole": "viewer",
    "federatedLogout": true,
    "backchannelLogout": false
  }
]
```

### Okta

Create an OIDC Web Application in Okta, configure a `groups` claim filter on
the authorization server, and register `<AUTH_URL>/api/auth/callback/okta` and
`<AUTH_URL>/login` (sign-out redirect URI):

```json
[
  {
    "id": "okta",
    "kind": "oidc",
    "name": "Okta",
    "issuer": "https://<YOUR_ORG>.okta.com/oauth2/default",
    "clientId": "<OKTA_CLIENT_ID>",
    "clientSecret": "<OKTA_CLIENT_SECRET>",
    "scopes": "openid email profile groups",
    "provisioningMode": "auto_active",
    "linkByEmail": "verified_only",
    "roleSyncMode": "sync_on_login",
    "roleClaims": ["groups"],
    "roleMap": {
      "admin": ["maister-admins"],
      "member": ["maister-engineers"],
      "viewer": ["maister-viewers"]
    },
    "requiredGroups": ["maister-admins", "maister-engineers", "maister-viewers"],
    "defaultRole": "viewer"
  }
]
```

### Authentik, Authelia, and Zitadel

Self-hosted OIDC providers such as Authentik, Authelia, and Zitadel follow the
standard discovery flow with `kind: "oidc"` and PKCE S256:

- **Authentik:** Use `issuer: "https://auth.example.com/application/o/maister/"`,
  scopes `openid email profile`, and `roleClaims: ["groups"]`.
- **Authelia:** Use `issuer: "https://auth.example.com"`, scopes
  `openid email profile groups`, and `roleClaims: ["groups"]`.
- **Zitadel:** Use `issuer: "https://auth.example.com"`. Because Zitadel's
  built-in `urn:zitadel:iam:org:project:roles` claim is a nested JSON object
  rather than a flat string array, emit a flat string-array claim (for example
  `"maister_roles": ["maister-admin"]`) via a Zitadel Action and point
  `roleClaims: ["maister_roles"]` to it.

### Custom generic OIDC with explicit endpoint overrides

If your IdP runs behind split internal/external DNS or does not expose standard
OIDC Discovery, supply explicit endpoint URLs alongside `issuer`:

```json
[
  {
    "id": "corp-oidc",
    "kind": "oidc",
    "name": "Corporate SSO",
    "issuer": "https://sso.internal.example.com",
    "authorizationUrl": "https://sso.example.com/oauth2/authorize",
    "tokenUrl": "https://sso.internal.example.com/oauth2/token",
    "userinfoUrl": "https://sso.internal.example.com/oauth2/userinfo",
    "jwksUri": "https://sso.internal.example.com/oauth2/jwks",
    "endSessionUrl": "https://sso.example.com/oauth2/logout",
    "clientId": "<OIDC_CLIENT_ID>",
    "clientSecret": "<OIDC_CLIENT_SECRET>",
    "provisioningMode": "auto_active",
    "roleSyncMode": "sync_on_login",
    "roleClaims": ["roles"],
    "roleMap": {
      "admin": ["admin"],
      "member": ["member"]
    },
    "defaultRole": "viewer"
  }
]
```

For sign-in without discovery, set both `authorizationUrl` and `tokenUrl`.
When the token URL comes from discovery, the document must also advertise a
UserInfo URL unless you supply `userinfoUrl`. Setting `userinfoUrl` explicitly
fetches the profile from that endpoint after validating the ID token and
checks that both responses identify the same subject. An HTTPS issuer
requires HTTPS endpoints, including overrides.

## Public OIDC and OAuth2 providers

### Google (OIDC)

Google is an OIDC provider (`issuer: "https://accounts.google.com"`). Because
anyone on the internet can create a Google account, restrict sign-in with
`allowedDomains` (your Google Workspace domain) and/or `provisioningMode:
"pending_approval"`:

```json
[
  {
    "id": "google",
    "kind": "oidc",
    "name": "Google",
    "issuer": "https://accounts.google.com",
    "clientId": "<GOOGLE_CLIENT_ID>",
    "clientSecret": "<GOOGLE_CLIENT_SECRET>",
    "scopes": "openid email profile",
    "allowedDomains": ["example.com"],
    "provisioningMode": "pending_approval",
    "linkByEmail": "verified_only",
    "roleSyncMode": "manual",
    "defaultRole": "member",
    "federatedLogout": false,
    "backchannelLogout": false
  }
]
```

Google does not publish an OIDC `end_session_endpoint` or Back-Channel Logout
endpoint, so disable `federatedLogout` and `backchannelLogout`.

### GitHub (OAuth2)

GitHub is an OAuth2 provider (not OIDC). Use `kind: "github"`, set the
authorization callback URL in your GitHub OAuth App to
`<AUTH_URL>/api/auth/callback/github`, and keep `read:user user:email` scopes
with `provisioningMode: "pending_approval"` (and optional `allowedDomains`):

```json
[
  {
    "id": "github",
    "kind": "github",
    "name": "GitHub",
    "clientId": "<GITHUB_CLIENT_ID>",
    "clientSecret": "<GITHUB_CLIENT_SECRET>",
    "scopes": "read:user user:email",
    "allowedDomains": ["example.com"],
    "provisioningMode": "pending_approval",
    "linkByEmail": "verified_only",
    "roleSyncMode": "manual",
    "defaultRole": "member"
  }
]
```

> **Security warning:** Never configure a public GitHub or Google provider with
> `provisioningMode: "auto_active"` without strict `allowedDomains` restrictions
> (or manual admin approval via `pending_approval`). Unrestricted `auto_active`
> allows any public account on the internet to create an active MAIster account.

## Success criteria and failure signals

- **Redirect URI mismatch at the IdP:** Confirm the callback URI registered at
  the IdP matches `<AUTH_URL>/api/auth/callback/<providerId>` character for
  character, including scheme and port.
- **Roles always fall back to `defaultRole`:** Enable `LOG_LEVEL=debug` and
  inspect `auth-oidc-claims` logs to verify the IdP is including your role
  claim in the ID token or UserInfo response.
- **TLS handshake failure on self-hosted IdP:** Set `NODE_EXTRA_CA_CERTS` to
  your corporate CA bundle and verify `issuer` uses `https://` (or set
  `allowInsecureHttp: true` strictly for local development).

## Related guides

- [Single sign-on (OIDC & OAuth2)](/administration/oidc-and-sso)
- [Users, project access, and API tokens](/administration/users-tokens-and-access)
- [Deployment](/operations/deployment)
