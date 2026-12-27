# Specialist assignments

Routes: `/specialist-assignments`, `/specialist-assignments/{assignmentId}`.
Status: Implemented.
Source: `web/app/(app)/specialist-assignments/` (backed by
`web/lib/specialist-assignments/detail-page-view.ts` and
`web/lib/execution-host/grant-eligibility-sql.ts`),
`web/components/specialist-assignments/`.

The work list links to the assignment’s work section on First and Next. Navigation remains available when a continued page has no visible items.

## JTBD

When I hand durable work to a company or project specialist, I want to find it
again by status and owner, see who is responsible, what it is waiting for and what
it produced, so I can answer, accept, stop or recover it without reading run logs.
When a stand restart is involved, I want to approve, inspect and recover the exact
operation with an explicit confirmation, so an external effect never happens by a
stray click.

## Roles & capabilities

| Authority (current, per assignment owner) | Visible surface and actions |
| --- | --- |
| `assignments:read` | List row, detail, working context, delegated work, delivery state |
| `assignments:submit` + an enabled specialist | **New assignment** form |
| `assignments:accept` | Accept the final result; accept or reject a ready delegated result |
| `assignments:cancel` | **Cancel assignment** (stops running work first) |
| `assignments:recover` | **Reopen assignment**; replay a delivered or dead result delivery |
| `targets:read` + access to the operation's retained input | Stand operations, receipts and **Verify** health |
| `targets:restart` | **Approve this restart** and successor authorization |
| `targets:recover` | **Check the original receipt**, **Inspect**, **Hold** |

Every control is a convenience; the route re-authorizes. An assignment the user
cannot read is absent from the list and its detail URL returns the same not-found
view as a missing ID.

## Navigation

Entry is the **Specialist assignments** link on [Work](work.md) and the
`?project=<slug>` filter from a project. Rows open the detail page; runs link to
[run detail](runs/flow-run.md); accepted findings link to the
[Company Brain](company-brain.md) result view.

```mermaid
flowchart TD
    Work["Work"] --> List["Assignment list"]
    List --> Detail["Assignment detail"]
    Detail --> Run["Run detail"]
    Detail --> Result["Exact result revision"]
    Detail --> Inbox["Inbox (pending question)"]
    Detail --> Confirm["Shared confirmation dialog"]
    Confirm --> Detail
```

## Layout & regions

**List.** Full-width page (header uses shared `PageHeader` with route `generateMetadata`). A collapsed **New assignment** section holds the
narrow submission form, including clipboard screenshot paste (`Ctrl+V` / `Cmd+V`), drag-and-drop, and **Attach image** picker (up to 6 PNG/JPEG images, 8 MiB each, 24 MiB combined) bound to the assignment's idempotency digest. C8 (Implemented): Status, owner, and Requested by me
apply immediately through the shared filter bar. Clear retains the project
scope and returns to the first page. A view-only table shows objective, coloured status,
owner and last update. **Next page** carries an opaque cursor (rendered via shared `CursorPager`); a cursor from other
filters or older authority shows **First page** instead of an error.

**Detail.** Header with objective, coloured status pill and live refresh;
identity grid (specialist, owner, revisions); a collapsed **Configuration**
block with package revision, definition digest and a readable authority summary
(submitter, execution policy, grant witnesses). Then, when present:

- **Input** (when text input or pasted screenshots were supplied): displays the initial input text and inline image thumbnails backed by `GET /api/specialist-assignments/{assignmentId}/attachments/{attachmentId}` with a `z-[200]` preview lightbox;
- pending-input notice linking to the Inbox, and blockers;
- working context with named authors;
- stand incidents and **operations**: each operation shows effect, verification
  and disposition, receipts, and the [stand operation controls](#stand-operation-controls);
- **Delegated work**: a table of child work with derived state, child run and
  result links, and **Accept** / **Reject** for a ready result;
- **Result delivery**: transport state, attempts, last response, **Replay delivery**;
- final acceptance form, knowledge write-back, coordinator recovery;
- **Execution summary** (read-only card shown to any viewer with assignment read access whenever an execution host assignment, workspace profile, company host grant state, or allowlisted placement refusal reason exists; never exposes unauthorized host names or raw unallowlisted error tokens — [remote operational company](../system-analytics/remote-operational-company.md));
- **Cancel assignment** or **Reopen assignment**; while work is running a note says
  cancelling stops it first. A run that only stops into Review keeps its diff for a
  human decision. A run the stop cannot end (a reviewer holds it) refuses the cancel
  with a localized error and restores keyboard focus;
- runs with kind, start time and status. Project Runs link to the Run inspector. Projectless company Runs have an inline isolation card with an authorized snapshot and a recovery action for operators. The live Run and any terminal Runs awaiting retirement share [one assignment stream](../api/async/web-runs.asyncapi.yaml). A late hold or confirmed retirement updates the open card even after work ends. On a change of stream anchor, each remaining card refreshes its snapshot. The connection indicator and manual reconnect remain available until the last live Run finishes and all pending scopes retire.

### Stand operation controls

Icon + label buttons. **Approve this restart** opens a confirmation showing the
exact request digest and requires a reason. **Hold** and successor authorization
also confirm with a reason. A successor is chosen from open assignments the user can
read that cite the same target, never typed as an ID. **Verify** appears only with
read authority and access to the operation's retained input, on a confirmed effect. Completion shows a green-check toast.

## States

```mermaid
stateDiagram-v2
    [*] --> Empty: no readable assignments
    [*] --> Listed
    Listed --> Filtered: filter applied
    Filtered --> Listed: clear filters
    Listed --> Expired: stale cursor
    Expired --> Listed: first page
    Listed --> Detail
    Detail --> Confirming: cancel / approve / decide
    Confirming --> Detail: success toast
    Confirming --> Confirming: refused, inline alert
```

## Data & APIs

Server reads use `listAccessibleSpecialistAssignments`,
`listSpecialistAssignmentWork` and `getSpecialistAssignmentDelivery`. Client
controls call `POST /api/specialist-assignments` (JSON or `multipart/form-data`),
`GET /api/specialist-assignments/{assignmentId}/attachments/{attachmentId}`,
`POST /api/specialist-assignments/{id}/cancel|continue`,
`POST …/work/{workId}/decisions`, `POST …/delivery/{deliveryId}/replay` and
`POST /api/stand-operations/{id}/approval|reconcile|recovery-inspections|recovery-decisions|verification`
([web OpenAPI](../api/web.openapi.yaml)). Behaviour is owned by
[specialist assignments](../system-analytics/specialist-assignments.md) and
[stand maintenance](../system-analytics/stand-maintenance.md).

## i18n

`specialistAssignments` (and `knowledge` for shared error copy).

## Linked artifacts

[#adr-203](../decisions.md#adr-203-durable-specialist-assignments-and-company-coordinator-flows),
[#adr-205](../decisions.md#adr-205-stand-operation-intents-and-independent-verification),
[#adr-253](../decisions.md#adr-253-bind-workload-isolation-to-the-assigned-execution-owner),
[specialist assignments](../system-analytics/specialist-assignments.md),
[specialist cooperation](../system-analytics/specialist-cooperation.md),
[stand maintenance](../system-analytics/stand-maintenance.md),
[execution isolation](../system-analytics/execution-isolation.md).

Assignment intake and filters use shared fields and action controls. Filters
keep the existing status, owner, and mine query names. A fixed project defines
the owner scope, so only the portfolio list applies the optional Owner filter.
Status, Requested by me, Clear, and First preserve the fixed project. Assignment
status uses the shared status colors. [Assignment browser coverage](../../web/e2e/specialist-assignments.spec.ts)
exercises project scope and nested work history.

Clipboard screenshot paste on the manual assignment form and the detail page Input & Attachments section follow [Clipboard image paste](../system-analytics/clipboard-image-paste.md).
