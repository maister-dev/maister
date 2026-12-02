# Identity, access, and OIDC federation persistence

Entity-relationship view of identity, external accounts, project membership, and federated logout ([ADR-231](../decisions/adr-231.md)).

Status: **Implemented** (`0430_oidc_provider_support` adds federation columns and revocation tables, and `0431_oidc_logout_hints` adds per-session hints).

The diagram below shows foreign-key relationships, unique keys, and OIDC federation columns across the identity domain.

```mermaid
erDiagram
    users {
        text id PK
        text name
        text email UK
        timestamptz email_verified
        text image
        text password_hash
        text role
        text workspace_mode
        text account_status
        timestamptz account_status_updated_at
        text account_status_updated_by
        boolean must_change_password
        timestamptz last_login_at
        text role_managed_by_provider
        text last_auth_provider
        timestamptz created_at
        text created_by
        timestamptz updated_at
        text updated_by
    }

    accounts {
        text provider PK
        text provider_account_id PK
        text user_id FK
        text type
        text refresh_token
        text access_token
        integer expires_at
        text token_type
        text scope
        text id_token
        text session_state
        text issuer
        text provider_email
        text provider_username
        timestamptz last_synced_at
        jsonb synced_claims_summary
    }

    sessions {
        text session_token PK
        text user_id FK
        timestamptz expires
    }

    verification_tokens {
        text identifier PK
        text token PK
        timestamptz expires
    }

    project_members {
        text id PK
        text project_id FK
        text user_id FK
        text role
        text managed_by_provider
        timestamptz created_at
        text added_by
        timestamptz updated_at
        text updated_by
    }

    oidc_logout_revocations {
        text id PK
        text provider
        text provider_account_id
        text oidc_sid
        timestamptz revoked_before
        timestamptz expires_at
        timestamptz created_at
    }

    oidc_logout_jti_cache {
        text provider PK
        text jti PK
        timestamptz expires_at
    }

    oidc_logout_hints {
        uuid id PK
        text user_id
        text provider FK
        text provider_account_id FK
        text issuer
        text encrypted_id_token
        timestamptz expires_at
    }

    users ||--o{ accounts : "links external identities (cascade)"
    users ||--o{ sessions : "has sessions (cascade)"
    users ||--o{ project_members : "holds project roles (cascade)"
    accounts ||--o{ oidc_logout_hints : "owns encrypted session hints (cascade)"
```

## Constraints and indexes

- `users_email_unique`: `UNIQUE (email)` (application always normalizes lowercase).
- `users_account_status_idx`: index on `(account_status)`.
- `accounts_user_id_idx` *(Implemented — `0430`)*: index on `(user_id)` for `/account`, `/admin/users`, and the admin sign-in path check.
- `accounts.{access_token,refresh_token,id_token}` *(Implemented — `0430`)*: store AES-256-GCM ciphertext (`enc:v1:...`) with AAD `${provider}:${providerAccountId}:${field}`.
- `project_members_project_user_uq`: `UNIQUE (project_id, user_id)`.
- `project_members_managed_by_provider_idx` *(Implemented — `0430`)*: partial index on `(user_id, managed_by_provider) WHERE managed_by_provider IS NOT NULL`.
- `oidc_logout_revocations_target_check` *(Implemented — `0430`)*: `CHECK (provider_account_id IS NOT NULL OR oidc_sid IS NOT NULL)`.
- `oidc_logout_revocations_sid_idx`, `oidc_logout_revocations_sub_idx`, `oidc_logout_revocations_expires_idx` *(Implemented — `0430`)*: partial/TTL indexes for per-request checks and `system_sweep` cleanup.
- `oidc_logout_jti_cache_expires_idx` *(Implemented — `0430`)*: TTL index on `(expires_at)` for `system_sweep` cleanup.
- `oidc_logout_hints_account_idx` and `oidc_logout_hints_expires_idx` *(Implemented — `0431`)*: index the cascading account relation and bounded expiry cleanup.
