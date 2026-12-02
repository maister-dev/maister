# User management

Route `/admin/users` · Implemented · `web/components/admin/users-table.tsx`

## JTBD

When managing access to MAIster, an administrator can find accounts, grant or
revoke access, and remove unused invitations.

## Roles & capabilities

| Role | Access |
| --- | --- |
| Global administrator | View, create, and edit accounts. Delete eligible unused invitations. |
| Viewer or member | Access denied by `requireGlobalRole("admin")`. |

## Navigation

Open **Users** from [the left rail](chrome/left-rail.md). Open **New user** or
choose **Edit** on an account row.

## Layout & regions

Search by name or email and filter by role, status, and project. C16 (Implemented):
the shared filter bar applies selections immediately and debounces name or
email searches by 300 ms. Changes preserve the page size and start at the first
page. Clear filters appears when a filter is active, resets all filters, and
keeps the page size. An out-of-range page shows the last matching page. Account
creation displays the temporary password once and offers a copy action in
local and hybrid mode. SSO-only mode creates the user without a password. Edit
shows identity, role, status, optional password reset, and project membership.
For externally federated accounts (Implemented — [ADR-231](../decisions/adr-231.md)),
rows display linked provider chips and a "Synced by `<Provider>`" indicator;
the global role selector is locked while managed by an active `sync_on_login`
provider, and password reset controls are hidden for OIDC-only accounts
(`password_hash IS NULL`), while Activate/Disable controls remain available.

## States

```mermaid
stateDiagram-v2
    [*] --> List
    List --> Edit: open an account
    Edit --> ConfirmDelete: request deletion of an unused pending account
    ConfirmDelete --> Edit: cancel and restore Delete focus
    ConfirmDelete --> List: confirmed deletion succeeds
    ConfirmDelete --> Edit: account is in use and disable is available
```

Delete is disabled for accounts already known to be ineligible. A pending
account with content references can be disabled after the server refuses
deletion. The dialogs show localized refusals for duplicate email and protected
administrator actions. Copy failure keeps the temporary password available for
manual copying.

## Data & APIs

The server renders the filtered list. The dialogs use the Admin Users POST,
PATCH, and DELETE operations in [the Web API contract](../api/web.openapi.yaml).
Account rules are documented under [identity and access](../system-analytics/identity-access.md).

## i18n

`adminUsers` and `apiErrors` provide English and Russian copy.

## Linked artifacts

- [Shared UI components](components.md)
- [Users table](../../web/components/admin/users-table.tsx)
