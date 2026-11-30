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

Search by name or email and filter by role, status, and project. Applying a
filter preserves the other filters and starts at the first page. Account
creation displays the temporary password once and offers a copy action. Edit
shows identity, role, status, optional password reset, and project membership.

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
