# Personal HITL and delivery

**Status:** Implemented. C2 in the [external operations contract](external-operations.md).

## Purpose

Allow the authorized owner to discover, answer and reconcile native Human requests while keeping private conversations and protected reviews in Web.

## Domain entities

[HITL requests](../db/hitl-domain.md), [media claims](../db/media-domain.md) and addressed clarification rows retain their own winners.

## State machine

The state diagram below shows how an open HITL decision or addressed clarification progresses through acceptance, delivery, recovery, and continuation.

```mermaid
stateDiagram-v2
    [*] --> Open
    Open --> Accepted
    Accepted --> Delivering
    Delivering --> Delivered
    Delivering --> Unknown
    Unknown --> Delivering: recover by acceptedId
    Delivering --> Undelivered
    Undelivered --> Delivering: authorized retry
    Accepted --> Superseded
    Delivered --> Superseded
    Delivered --> Continued
    Delivered --> Terminal: refused or skipped
    Open --> Refused
    Continued --> [*]
    Terminal --> [*]
    Superseded --> [*]
    Refused --> [*]
```

## Process flows

The flow below outlines recipient authorization, declaration projection, answer validation, durable commit, and delivery reconciliation.

```mermaid
flowchart LR
    A["Authorize recipient"] --> B["Project declaration and visible references"] --> C["Validate selected answer"] --> D["Commit winning identity"] --> E["Reconcile delivery and continuation"]
```

Retry a stored answer through its accepted identity only. A failed delivery never reopens a closed question. Expose a successor only after current disclosure checks.

## Delivery recovery

Read `hitl_answer_get` after an uncertain submission. Only send `runId`,
`hitlRequestId` and `acceptedId` to `hitl_delivery_retry` when the receipt
permits it. Reuse the winning global personal token. The owner needs current
project answer rights, source access, `hitl:read` and exact `hitl:respond:human`.
Session-only installations keep recovery in the browser. A saved file also
requires current media read and upload grants.

Project Structured Ask delivery uses the stored response and note under the
original attempt. A waiting Flow can recover a missed wake from its committed
delivery. A live permission additionally requires `hitl:respond` and the original
host command, assignment and session. A closed permission, unknown legacy
answer, protected handoff or superseded attempt never issues another command.
Check file delivery and continuation independently from decision acceptance.

## Error codes and reasons

| HTTP | Code | `details.reason` | When |
| --- | --- | --- | --- |
| 401 | `UNAUTHENTICATED` | — | Missing, invalid, expired, or revoked bearer credential. |
| 403 | `UNAUTHORIZED` | `public_credential_required`, `human_hitl_session_only` | Missing `hitl:respond:human`, session-only human decision, or missing live project/company responder authority. |
| 404 | `PRECONDITION` | — | Unknown or inaccessible Run, HITL request, upload draft, or task clarification. |
| 409 | `CONFLICT` | `answer_identity_changed`, `stale_revision`, `idempotency_payload_mismatch` | Question already answered with a different identity, draft version drifted, or retry payload changed. |
| 422 | `CONFIG` | — | Invalid Structured Ask answer payload, upload metadata, or clarification input. |
| 503 | `EXECUTOR_UNAVAILABLE` | `delivery_unavailable`, `external_write_paused` | Answer was durably accepted (`202`) or blocked on host delivery; reconcile via `hitl_answer_get` and `hitl_delivery_retry`. |

## Expectations

- **EXTH-01:** Inbox and Run reads expose the same authorized Structured Ask v2 correction field, including chunked declarations.
- **EXTH-02:** A field-bound upload permits its owner to inspect and cancel the current draft or submit its sealed generation.
- **EXTH-03:** Closed receipt reads identify the winner, delivery outcome and authorized successor independently.
- **EXTH-04:** An addressed decision includes taskId and resolves only the intended clarification with the recipient’s current authority.
- **EXTH-05:** Browser and personal clients reconcile the same stored answer after a lost response. A permitted continuation runs exactly once. Refusal, skip and terminal outcomes create none. Supersession preserves the winner and forbids retry.
- **EXTH-08:** The author discovers a pending Scratch question through Inbox without knowing the Run ID.

## Edge cases

- **EDGE-EXTH-01:** Concealed references contribute no IDs, metadata or counts. A shared Scratch peer never receives an author-only question.
- **EDGE-EXTH-03:** A 503 after acceptance permits identity-bound delivery recovery. A closed undelivered permission never appears open.
- **EDGE-EXTH-04:** An identical attributed retry returns the original receipt. A changed answer or note conflicts without releasing another hold.

## Linked artifacts

- [Primary tests and delivery tasks](external-api-mcp-traceability.md)
- [HTTP contract](../api/external/operations.openapi.yaml)
- [Native owner](../../web/lib/services/hitl.ts)
- [Related contract](structured-ask.md)
