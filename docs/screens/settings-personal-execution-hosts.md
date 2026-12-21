# Settings → Personal execution hosts

- **Type:** Settings block.
- **Route:** `/settings`.
- **Status:** Implemented under [ADR-243](../decisions/adr-243.md). Platform qualification is tracked [separately](../system-analytics/execution-host-onboarding.md#linked-artifacts).
- **Source:** `web/app/(app)/settings/page.tsx` and [PersonalExecutionHosts](../../web/components/settings/personal-execution-hosts.tsx).

## JTBD

When I connect my computer to Web, I want to offer it to a project, check
whether its repository is approved and withdraw access when I stop sharing it.

## Roles & capabilities

| Role | Access |
| --- | --- |
| Active global viewer, member or admin | View only hosts they own. With project `readBoard` authority, offer one to that project. |
| Owner who has lost access to a project | Withdraw an outstanding offer by project ID. Project names and readiness details remain private. |
| Global admin | Also see the separate [instance host inventory](admin/execution-host.md) and [runner catalog](settings-acp-runners.md). Admin status does not confer ownership of another person's offer. |

## Navigation

After [connecting a computer](connect-computer.md), **Offer to a project** opens this block with the exact owned host selected. A missing or revoked host clears the selection and focuses the block heading.

Open **Settings** from the [left rail](chrome/left-rail.md). A project administrator
reviews the offer separately in [Project settings → Execution hosts](projects/project-settings-execution-hosts.md).
After approval and runner verification, select the host on the [project board](projects/project-board.md).

## Layout & regions

An eligible member or administrator with registration enabled on the configured HTTPS origin sees the personal start command in an empty inventory. Other users see invitation guidance.

The host list pairs each name with its Web connection and lists active offers.
A disconnected row gives the operator the start command when the configured
Web origin is available. Otherwise it directs them to the instance administrator.
Select the host and project to **Offer to project** or **Withdraw offer**.
Withdrawal requires confirmation naming the host and project.
When the signed-in owner belongs to a company, a separate **Company** offer row lets them **Offer to company** (`PUT /api/execution-hosts/{id}/company-offers/{companyId}`) or **Withdraw company offer** (`DELETE` with `If-Match`, confirmed via dialog), and shows whether company administrators have authorized the offered host.
**Refresh status** reloads the inventory and clears invalid selections.

## States

The owner follows each offer from submission to the host's confirmation of
the approved repository. Connection status is independent of this sequence.

```mermaid
stateDiagram-v2
    [*] --> Empty: No personal hosts
    Empty --> Available: Enroll and refresh
    Available --> Offered: Offer to project
    Offered --> Pending: Administrator approves access
    Pending --> Confirmed: Supervisor applies access
    Confirmed --> Pending: New connection awaiting acknowledgement
    Confirmed --> Changed: Repository changes
    Changed --> Pending: Administrator approves new source
    Offered --> Available: Withdraw
    Pending --> Available: Withdraw
    Confirmed --> Available: Withdraw
    Changed --> Available: Withdraw
```

The page shows a pending refresh while loading and alerts the owner if a
write fails. Review the refreshed offer before retrying. A confirmed repository
still needs a project runner check.

## Data & APIs

The Settings server page calls [readPersonalHostInventory](../../web/lib/execution-host/personal-inventory.ts).
`PUT` and `DELETE` on `/api/me/execution-hosts/{id}/offers/{projectId}`
carry the observed revision in `If-Match`, and `PUT`/`DELETE` on `/api/execution-hosts/{id}/company-offers/{companyId}` manage personal-host company offers with CAS revision checks (`expectedRevision` / `If-Match`). Both routes require an active
session and interactive origin. [Project offer operations](../../web/lib/execution-host/project-offers.ts) and [company offer operations](../../web/lib/execution-host/company-offers.ts)
check current ownership and authority. Refresh is explicit or follows a write.

## i18n

`settings.personalExecutionHosts` and the Settings page's `settings` namespace
in the EN and RU catalogs.

## Linked artifacts

[Onboarding](../system-analytics/execution-host-onboarding.md) ·
[Project placement](../system-analytics/execution-host-placement.md) ·
[Web API](../api/web.openapi.yaml) · [ADR-243](../decisions/adr-243.md)
