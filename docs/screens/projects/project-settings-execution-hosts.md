# Project settings → Execution hosts

- **Type:** Project Settings block.
- **Route:** `/projects/{slug}?tab=settings`.
- **Status:** Implemented under [ADR-243](../../decisions/adr-243.md). See [platform qualification](../../system-analytics/execution-host-onboarding.md#linked-artifacts).
- **Source:** [ProjectExecutionHostSettings](../../../web/components/board/panels/project-execution-host-settings.tsx) and [settings controller](../../../web/components/board/panels/use-project-execution-host-settings.ts).

## JTBD

When a host is offered to my project, I want to approve the exact repository
and check the selected runner so I can tell the team when the host can run work.

## Roles & capabilities

| Role | Access |
| --- | --- |
| Project admin or owner, or global admin with `editSettings` | Read bindings and live updates, approve or remove access, save default placement and authorize a provider check. |
| Project member with `launchRun` but without `editSettings` | Preview and choose an eligible host on the board. Cannot approve access or initiate a provider check. |
| Project viewer without `editSettings` | No host settings controls. Personal host ownership alone grants no administration rights. |

## Navigation

Open **Settings → Execution hosts** on the [project board](project-board.md).
An owner can first [offer a personal host](../settings-personal-execution-hosts.md).
If a source is missing, open [Git settings](project-settings-git.md). After
verification return to the [launch dialog](../chrome/launch-dialog.md#native-host-onboarding)
to select the host for a specific Run.

## Layout & regions

The placement selector offers the instance default, automatic placement
and a named host. **Save placement** changes the project preference. The
source section shows the repository, tracked ref and revision. Each host row
shows Web connection and binding state. Verify the source before choosing
**Approve repository access**. **Remove access** requires confirmation.

Select a runner, acknowledge the provider request on the intended host and
choose **Check runner**. Consent belongs to the displayed host, runner,
runner revision and settings ETag. Changing that selection invalidates it.
The host operator follows the workload setup link for Git or provider access.

## States

The check response and the later project verification are separate steps.
A successful provider response alone cannot authorize a Run.

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> Empty: No hosts
    Loading --> Offered: Personal offer or instance host
    Offered --> Pending: Approve repository
    Pending --> Applied: Supervisor acknowledges source
    Applied --> Checking: Confirm provider request
    Checking --> Setup: Runner check fails
    Setup --> Checking: Correct setup and retry
    Checking --> Probing: Runner responds
    Probing --> Ready: Git and Web checks pass
    Probing --> Setup: Access or configuration problem
    Ready --> Pending: Reconnect
    Ready --> Offered: New source needs approval
```

An expired observation can temporarily disappear after submission. The local
response remains visible until a new observation or another check supersedes
it. An in-progress response shows progress. A cooldown shows the local retry
time. The same stream updates these states when another administrator acts.
An unsupported host prompts an upgrade. After a persistent disconnect, use
**Reload execution hosts** to reconnect and fetch a fresh snapshot. Loss of
authority clears the snapshot.

## Data & APIs

Under `/api/projects/{slug}/settings/execution-host/v2`, the panel reads
`GET` with optional `runnerId` and page cursor, sends revision-checked `PATCH`
requests and posts acknowledged checks to `/runner-checks`. The selected
runner also scopes the [settings stream](../../api/async/execution-host-project-settings.asyncapi.yaml)
at `/stream`. A changed view revision triggers a fresh authorized read.
The [Web API](../../api/web.openapi.yaml) owns the request and response shapes.

## i18n

`board.executionHostSettings` in the EN and RU catalogs. Stored retry times
use the shared [LocalTime](../../../web/components/ui/local-time.tsx) component.

## Linked artifacts

[Onboarding](../../system-analytics/execution-host-onboarding.md) ·
[Project placement](../../system-analytics/execution-host-placement.md) ·
[Binding settings](../../../web/lib/execution-host/project-bindings.ts) ·
[Runner checks](../../../web/lib/execution-host/project-runner-check.ts) ·
[ADR-243](../../decisions/adr-243.md)
