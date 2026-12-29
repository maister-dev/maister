# External signals and subscriptions

**Status:** Event intake, wait receipts, gate replay and observer evidence Implemented. Personal connections and signed references Implemented. Snapshot and stream recovery Implemented. Initiative hold producers Implemented. M6 in the [external operations contract](external-operations.md).

## Purpose

Send a bound event, signal or observation and recover signed notifications after a disconnect. Keep inbound authority separate from outbound consent.

## Domain entities

[Notification intents](../db/attention-domain.md) bind one owner to a revisioned destination. [Delivery receipts](../db/webhooks.md) retain each authorized attempt.

## State machine

The state diagram below tracks a personal notification delivery from eligibility capture through queueing, dispatch, retry, cancellation, or acknowledgement.

```mermaid
stateDiagram-v2
    [*] --> Eligible
    Eligible --> Queued
    Queued --> Cancelled: consent changed
    Queued --> Dispatched
    Dispatched --> Queued: retry with original target
    Dispatched --> Terminal: exhausted
    Terminal --> [*]
    Cancelled --> [*]
    Dispatched --> Acknowledged
    Eligible --> Refused
    Acknowledged --> [*]
    Refused --> [*]
```

## Process flows

The flow below shows atomic signal/outbox capture, pre-dispatch consent rechecks, signed reference delivery, and reauthorized reads.

```mermaid
flowchart LR
    A["Verify signal authority"] --> B["Commit fact, eligible recipients and outbox atomically"] --> C["Recheck consent before dispatch"] --> D["Send signed reference"] --> E["Reauthorize read"]
```

Compare both revisions at the last reversible claim. Replacing a destination cancels obsolete pending work. A dispatched delivery never follows a replacement URL.

## Destination review

Use a personal token with `notifications:subscriptions`. Call `notification_subscription_preview` with a new URL, a protected `env:NAME` reference and explicit event types. Show the destination and impact for confirmation. Send the same proposal and its five-minute `consentDigest` to `notification_subscription_create`. Repeating the confirmation recovers the same unchanged connection. A fresh review creates an independent one. The reference purpose also requires `notifications:events`.

Use `notification_subscription_list` to read the masked destination and both revisions. Pass the current record as `previous` to review a replacement, disable or deletion. Send the approved action to `notification_subscription_update` or `notification_subscription_delete`. HTTP DELETE carries a quoted intent revision in `If-Match` and the destination revision and consent digest in `X-Maister-Destination-Revision` and `X-Maister-Consent-Digest`. A stale or missing confirmation returns 409. Refresh and review again. Browser registrations retain the Web Push intent. A transport change requires a separate opt-in.

## Signed references

An explicit `reference` connection selects event types and optionally restricts project IDs. Invitations to read are scoped to the issuing personal credential. The source transaction checks active membership and the read grant for each type. A new connection cannot inherit earlier events.

| Event | Required source grant |
| --- | --- |
| `task.changed`, `clarification.changed` | `tasks:read` and any directed recipient check |
| `comment.created` | `comments:read` |
| `hitl.delivery_changed` | `hitl:read` and answering identity when recorded |
| `schedule.changed` | exact `schedules:read` |
| `launch.changed`, `result.changed` | `runs:read` |
| `initiative.hold_changed` | exact `initiatives:read`, active Space membership and participating project access. A return, withdrawal or invalidated release pin emits a pointer. A sweep locks up to 50 eligible initiatives per pass and deduplicates expiry against the same basis and pin. Task retention does not remove a project from the audience check. Sources requiring a separate knowledge or artifact resolver stay in Web. |

The [signed body](../api/async/outbound-webhooks.asyncapi.yaml) carries only version, event ID, time, type and an opaque reference. Verify the original bytes, accept reordered callbacks and deduplicate by event ID. Call `event_reference_resolve` under the original grant and read current state through the returned locator. Private Scratch pointers require the owner.

Read `notification_delivery_list` and `notification_delivery_get` for the original subscription ID. Only terminal failures marked `replayAllowed` can be resubmitted. Include both revisions, connection ID and a stable operation key with `notification_delivery_replay`. A replay preserves the public event ID and failed receipt, creating a separate delivery ID. An uncertain dispatch stays blocked pending reconciliation.

## Snapshot recovery

Check [which reads the MCP profile supports](external-mcp-transport.md#task-and-activity-reads-by-profile). Use `pagination=snapshot` on `task_list` with a public bearer or on `activity_feed` with a global personal bearer. Leave it out for the legacy response. Read `rows` or `tasks`. Follow `nextCursor` as `cursor` using the same credential, filters and limit. Activity uses exact timestamps with source and ID tie breakers. Tasks use descending task number and ID, with optional `status`. Each page compares the authorized population under repeatable read. Mutating a delivery or moving a task out of the selection can invalidate the snapshot. On 409 `external_resync_required` or expiry after 15 minutes, start a new snapshot.

For personal activity only, send `resumeCursor` as `Last-Event-ID` to `GET /api/v1/ext/activity/stream` with the original project and kind filters. A comment opens the connection even on a quiet project. The listener registers before the initial read. Data frames contain a new cursor and a stable change ID. Deduplicate repeated IDs, then read the current authorized state. The stream closes on access loss. MCP clients can use `activity_feed` with `resumeCursor` and `waitMs` from 1 to 25000 to wait once. The result includes `changed`. Release the listener on timeout, cancellation or disconnect.

## Event intake

Use `agent_event_sources` with the known agent ID and one variant. Source discovery checks the pinned webhook declaration and current authority. It returns only the owner, source ID and public payload schema. A project variant requires `projectId`. Company discovery forbids it.

| Variant | Credential and profile | Submission and recovery |
| --- | --- | --- |
| `legacy_project_webhook` | Project-bound U with launch rights or S, `project-integration` | Send `payload` with a stable positive safe integer `eventId`. The bearer selects the project. A matching 409 returns the original Run or carrier. A changed or unverified claim returns no locator. |
| `project_assignment` | P, `personal-assistant` | Copy the project owner and source ID into `payload.assignment.owner` and `specialistBindingId`. A coordinator may return a qualification wait or a task intent before binding a Run. |
| `company_assignment` | P, `personal-assistant` | Copy the company owner and source ID into the assignment. The binding and requester identify the company delivery without selecting a project. |

All three require `agents:trigger`. Both assignments require `assignments:submit`, current native permissions and `operationKey`. Retry the same body and key after a disconnect. A 200 replay returns the current authorized assignment and Run IDs even after personal token rotation. The MCP receipt omits the private objective. A 201 confirms intake. Check assignment status and any separate admission state before claiming execution. Send at most 32 KiB of UTF-8 JSON.

## Signal receipts

Use [wait status](waits.md#external-signals) for a signal, [gate reporting](external-operations.md#gate-report-gate-flip-test_report-artifact-review-refusal) for a CI verdict and [release observation](coordinated-release.md) for independent evidence. These credentials and effects are separate. A receipt alone never grants release authority.

## Error codes and reasons

| HTTP | Code | `details.reason` | When |
| --- | --- | --- | --- |
| 401 | `UNAUTHENTICATED` | — | Missing, invalid, expired, or revoked bearer credential. |
| 403 | `UNAUTHORIZED` | `public_credential_required` | Missing `notifications:subscriptions`, `notifications:events`, `agents:trigger`, `waits:signal`, `gates:report`, or `spaces:release:observe` grant. |
| 404 | `PRECONDITION` | — | Unknown or inaccessible subscription, delivery receipt, event reference, wait, gate, or release target. |
| 409 | `CONFLICT` | `destination_revision_changed`, `external_resync_required`, `stale_revision`, `idempotency_payload_mismatch` | Destination/intent revision or consent digest drifted, snapshot cursor expired, or replay key payload mismatch. |
| 422 | `CONFIG` | — | Blocked destination IP/URL (SSRF), invalid `env:NAME` secret reference, or invalid event filter/variant (including combining `initiative.hold_changed` with `projectIds`). |
| 503 | `EXECUTOR_UNAVAILABLE` | `external_write_paused`, `delivery_unavailable` | Signals write family is paused under drain or upstream dispatch is unavailable. |

## Expectations

- **EXSG-01:** Agent event variants validate the declared source and return the native Run, task or assignment receipt.
- **EXSG-02:** Wait signal, gate report and observer evidence use distinct authorities. A closed wait remains queryable by its issuer.
- **EXSG-03:** A connection binds one destination, consent and version without overwriting another client or a specialist endpoint.
- **EXSG-04:** Signed reference events reach only the eligible audience and require a new authorized read for content.
- **EXSG-05:** Snapshot pages and the subsequent stream resume from one exclusive cursor with stable event deduplication.

## Edge cases

- **EDGE-EXSG-01:** Mixed project and company envelopes are refused before delivery.
- **EDGE-EXSG-02:** Replaying a report cannot create a second artifact or apply an observation to a new lease.
- **EDGE-EXSG-03:** Changing a target invalidates a pending send without redirecting an already dispatched attempt.
- **EDGE-EXSG-05:** A cursor bound to a different filter, actor or expired retention range requires a new snapshot.

## Linked artifacts

- [Primary tests and delivery tasks](external-api-mcp-traceability.md)
- [HTTP contract](../api/external/operations.openapi.yaml)
- [Native owner](../../web/lib/webhooks/outbox.ts)
- [Related contract](../decisions/adr-250.md)
