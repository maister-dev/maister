# Event claims and operation recovery

**Status:** C4 and C5 implemented. See [public token issuance](identity-access.md#public-token-issuance) for migration and credential classes. See the [external operations contract](external-operations.md).

## Purpose

Distinguish the native trigger winner from public request replay. Preserve each credential’s authority through retries, failures and rotation.

## Domain entities

The [event claim](../db/agents-domain.md) identifies an initial carrier. The [operation ledger](../db/integrations-domain.md) retains the authorized effect or a tombstone.

## State machine

The state transitions below describe how an authorized external event or keyed operation moves from claim acquisition to settlement.

```mermaid
stateDiagram-v2
    [*] --> Authorized
    Authorized --> Claimed
    Claimed --> Recorded
    Recorded --> Settled
    Authorized --> Refused
    Settled --> [*]
    Refused --> [*]
```

## Process flows

The flow below traces authority verification, identity qualification, deduplication comparison, atomic commit, and receipt reconciliation.

```mermaid
flowchart LR
    A["Verify source and destination"] --> B["Qualify identity"] --> C["Compare existing claim"] --> D["Commit effect or intent"] --> E["Resolve native receipt"]
```

Legacy webhooks use [scoped claims](../db/agents-domain.md#m-evt).
Each call verifies the project token and current user launch authority.
A new delivery returns 202. An exact repeat returns 409 with `duplicate`
and the original Run ID. Changed content returns `mismatch`. A missing or
ambiguous receipt returns `unknown` without a locator. Changing the token
starts an independent namespace. Unkeyed submissions have no replay guarantee.

[Operation lookup](../../web/lib/tokens/external-operation-http.ts) accepts an operation ID or a complete versioned tuple under the original public credential. The stored fingerprint separates tokens, including tokens of the same person. Recheck the original action before disclosing any locator. Terminal projections expire after 30 days. Pending and unknown dispositions remain recoverable.

Comment and relation receipts commit with their native effects. Comment replay reads write-time mention metadata. Edge replay requires both current project grants and leaves later edits intact. Public operator messages reserve a token-qualified `ext:` identity inside the Scratch append or Agent turn transaction. This keeps the `scratch-ask:` namespace private. Recheck the native command on replay and lookup. A pending steer remains queued until confirmed. Flow rework refusal writes only the receipt and audit.

Compare the semantic digest before checking mutable preconditions on a retry. Reconcile a lost acknowledgement through the existing owner. Keep a tombstone after sensitive projection expiry.

## Error codes and reasons

| HTTP | Code | `details.reason` | When |
| --- | --- | --- | --- |
| 401 | `UNAUTHENTICATED` | — | Missing, invalid, expired, or revoked bearer credential. |
| 403 | `UNAUTHORIZED` | `public_credential_required` | Missing scope, revoked live owner membership, or non-public credential class. |
| 404 | `PRECONDITION` | — | Unknown or inaccessible operation receipt, project, or target resource. |
| 409 | `CONFLICT` / `PRECONDITION` | `idempotency_payload_mismatch`, `external_key_expired`, `agent_event_identity_unknown` | Idempotency key reused with changed canonical payload, expired tombstone reused, or pre-cutover ambiguous agent event quarantined. |
| 422 | `CONFIG` | `external_scope_selection_required` | Missing/invalid `Idempotency-Key`, invalid scope selection, or malformed operation lookup selector. |
| 503 | `EXECUTOR_UNAVAILABLE` | `external_write_paused` | External write family is paused under operator drain. |

## Expectations

- **EXTI-01:** Reusing a positive event number across projects, sources or issuers admits independent initial effects.
- **EXTI-02:** Concurrent exact duplicates recover the original carrier and at most one initial Run.
- **EXTI-03:** Event submission verifies the live project launch grant and preserves native assignment replay semantics.
- **EXTI-04:** One qualified tuple owns a durable effect across crashes. Two credentials of one owner keep distinct namespaces.
- **EXTI-05:** Task create, edit and triage return the original authorized receipt before checking fresh-write revisions.
- **EXTI-06:** Duplicate comments, relations and messages never repeat mention fan-out, directed changes or dispatch.
- **EXTI-07:** Issuance distinguishes P, U and S. Omitted edit fields preserve the existing grants.

## Edge cases

- **EDGE-EXTI-01:** Historical effects lacking proven source and issuer cannot be adopted or executed again during migration.
- **EDGE-EXTI-02:** The compatibility fence rejects a stale writer before either legacy arbiter disappears.
- **EDGE-EXTI-04:** The canonical request digest distinguishes omitted, cleared and explicitly supplied fields. An expired key cannot acquire a new effect.
- **EDGE-EXTI-07:** Removing the last ordinary scope disables submission and never silently adds the wildcard.

## Linked artifacts

- [Primary tests and delivery tasks](external-api-mcp-traceability.md)
- [HTTP contract](../api/external/operations.openapi.yaml)
- [Native owner](../../web/lib/tokens/ext-handler.ts)
- [Related contract](../decisions/adr-249.md)
