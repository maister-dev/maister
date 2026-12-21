# Attention domain ERD

Tables for the user-scoped attention plane: the per-user activity read cursor
([ADR-169](../decisions.md#adr-169)) and the notification subscription /
web-push tables ([ADR-173](../decisions.md#adr-173)).
See [`../system-analytics/attention.md`](../system-analytics/attention.md) and
[`../system-analytics/notifications.md`](../system-analytics/notifications.md)
for behavior, and [`../database-schema.md`](../database-schema.md) for the exact
DDL, constraint names and index names.

> **Status: Implemented.** Migration `01640` (`user_activity_cursors`) shipped in
> M51 Phase 4; `01650` added `push_subscriptions` and
> `notification_subscriptions`, and `01660` widened the ADR-077 tables (drawn in
> [`webhooks.md`](webhooks.md), not here — it also gives `webhook_deliveries` a
> `push_subscription_id` so one ledger carries both transports).

```mermaid
erDiagram
    USERS ||--o| USER_ACTIVITY_CURSORS : "one cursor, absent means never looked"
    USERS ||--o{ PUSH_SUBSCRIPTIONS : "one endpoint per browser (cascade)"
    USERS ||--o{ NOTIFICATION_SUBSCRIPTIONS : "browser intent or individual connections"
    NOTIFICATION_SUBSCRIPTIONS }o--o{ PUSH_SUBSCRIPTIONS : "web_push fans out by owner, no FK"

    USER_ACTIVITY_CURSORS {
        text user_id PK "-> users(id) ON DELETE CASCADE"
        timestamptz seen_through "NOT NULL; only ever moves forward"
        timestamptz updated_at "NOT NULL DEFAULT now()"
    }

    PUSH_SUBSCRIPTIONS {
        text id PK "server crypto.randomUUID()"
        text owner_user_id FK "NOT NULL -> users(id) ON DELETE CASCADE"
        text endpoint "NOT NULL; opaque, never parsed for routing"
        text p256dh "NOT NULL; opaque key material"
        text auth "NOT NULL; opaque key material"
        bigint expiration_time "NULL when the browser supplies none"
        timestamptz created_at "NOT NULL DEFAULT now()"
        timestamptz updated_at "NOT NULL DEFAULT now()"
    }

    NOTIFICATION_SUBSCRIPTIONS {
        text id PK "server crypto.randomUUID()"
        text owner_user_id FK "NOT NULL -> users(id) ON DELETE CASCADE"
        text transport "NOT NULL; web_push|webhook"
        text connection_id UK
        text webhook_subscription_id FK
        int intent_revision
        text purpose
        jsonb filters
        text issuer_token_id
        text held_reason
        jsonb event_types "NOT NULL; subset of the four attention.* types"
        boolean enabled "NOT NULL DEFAULT true"
        timestamptz created_at "NOT NULL DEFAULT now()"
        timestamptz updated_at "NOT NULL DEFAULT now()"
    }
```

## Keys and unique constraints

| Constraint | Table | Columns | Why |
| --- | --- | --- | --- |
| PK | `user_activity_cursors` | `user_id` | one cursor per user; the row's absence is meaningful |
| `push_subscriptions_owner_endpoint_key` | `push_subscriptions` | `(owner_user_id, endpoint)` | re-registering the same browser is idempotent |
| `notification_subscriptions_push_owner_uq` | `notification_subscriptions` | `(owner_user_id, transport) WHERE transport = 'web_push'` | one Web Push intent across browsers |

## Regular indexes

| Index | Table | Columns | Serves |
| --- | --- | --- | --- |
| `push_subscriptions_owner_idx` | `push_subscriptions` | `(owner_user_id)` | per-owner fan-out at send time |
| `notification_subscriptions_owner_idx` | `notification_subscriptions` | `(owner_user_id)` | resolving a reader's delivery intent |

## Cascade chain

Deleting a user removes their cursor, every push endpoint, and every
notification intent. No row here survives its owner, and none is referenced by
a run, a task or a project — the attention plane reads those, never the reverse.

## Why there is no FK from intent to transport

A `web_push` intent means "notify me on **every** browser I have registered".
Pointing it at one `push_subscriptions` row would silently stop notifying the
others as soon as a second browser appeared. The owner column is the join, and
it is indexed on both sides.

## Personal librarian additions (Designed — ADR-189, ADR-190)

The librarian adds no attention table. It adds one inbox kind and one decisions
population that the two counters already read, and keeps its own read cursor
beside the attention cursor rather than inside it.

```mermaid
erDiagram
    USERS ||--o| USER_ACTIVITY_CURSORS : "updates cursor"
    USERS ||--o| LIBRARIAN_CONVERSATIONS : "read_through_seq, the librarian's own cursor"
    TASK_CLARIFICATIONS ||--o{ INBOX_ITEMS : "clarification_requested for the recipient (source_ref, no FK)"
    TASK_CLARIFICATIONS ||--o{ TASK_ACTIVITY : "clarification_requested|answered|cancelled twins"

    INBOX_ITEMS {
        text event_kind "Designed 0188: + clarification_requested"
        jsonb source_ref "Designed: + kind clarification, taskId, clarificationId, activityId"
    }

    LIBRARIAN_CONVERSATIONS {
        bigint read_through_seq "Designed 0184: GREATEST only; drives the unread indicator, never a count"
    }
```

- **`decisions`** gains a fifth population read into the same array: open
  user-origin `task_clarifications` whose `recipient_user_id` is the reader, so
  the count still equals the list length.
- **`updates`** counts a clarification request once: the inbox row's
  `source_ref->>'activityId'` names its `task_activity` twin, and
  `task.clarification_answered` moves to the twinned kinds (ADR-169 D4 applied,
  not changed).
- **`read_through_seq`** is the librarian panel's cursor over
  `librarian_messages.seq`; it never moves `user_activity_cursors` and neither
  counter reads it. See [`librarian-domain.md`](librarian-domain.md) and
  [`../system-analytics/attention.md`](../system-analytics/attention.md).

## Connection-scoped notification intent (Implemented, M-NTF, 0536–0537)

The webhook binding uses nullable `webhook_subscription_id text REFERENCES webhook_subscriptions(id) ON DELETE RESTRICT`, immutable `connection_id text`, `intent_revision integer NOT NULL DEFAULT 1 CHECK (intent_revision >= 1)`, `purpose text` and validated filters on `notification_subscriptions`. Store personal attention or explicit reference purpose independently of assignment and project subscriptions. Only pair a legacy webhook intent when the active owner, transport, purpose and target identify a single provable personal pair. Hold unmatched or ambiguous intents and deliveries for reviewed repair. Leave assignment rows untouched.

Migration `0536` also adds `notification_destination_reviews` to hold short-lived consent previews (owner, connection/subscription, action, purpose, normalized filters, revisions, consent digest, and expiry) validated before any create, replace, disable, or delete mutation, plus the partial index `notification_subscriptions_reference_enabled_idx` on `(id) WHERE purpose = 'reference' AND enabled` for reference fan-out. `snapshot_notification_destinations()` and `notification_reference_target()` both require `u.account_status = 'active' AND NOT u.must_change_password` before admitting new deliveries.

Backfill connection IDs before enforcing uniqueness. Add a unique non-null connection index and unique live webhook target index. Require an active webhook intent to have a connection and target, and a push intent to have neither. Update every upsert to infer the correct index, drain old writers and replace `notification_subscriptions_owner_transport_key` with a unique `(owner_user_id, transport) WHERE transport = 'web_push'`. Match that predicate in the push conflict target. Do not enable multiple destinations while old owner-only readers or senders remain.

Lock the owner, intent, target and send claim in that order. Compare both revisions and destination consent before replace, disable or delete. Disable the original binding before unlinking. Competing replacements cannot migrate pending deliveries. Retain [delivery receipts](webhooks.md) independently of target deletion. Expired `notification_destination_reviews` rows are pruned by `sweepNotificationDeliveryRetention` in `system-sweeps.ts`.

## Linked artifacts

- [ADR-169](../decisions.md#adr-169) · [ADR-173](../decisions.md#adr-173)
- [`../system-analytics/attention.md`](../system-analytics/attention.md)
- [`../system-analytics/notifications.md`](../system-analytics/notifications.md)
- [`webhooks.md`](webhooks.md) — the widened ADR-077 tables
- [`../database-schema.md`](../database-schema.md) — exact DDL

## Operational agents

Operational acknowledgements are keyed by user, run, reason and revision. New cleanup failures reopen attention; acknowledging one reader never hides another reader item. See [operational persistence](operational-agents-domain.md).

## Designed activity extension

New activity/incident/attempt/retry fields are owned by [agent activity persistence](agent-activity-domain.md); qualification by [task qualification persistence](task-qualification-domain.md). Existing schema above remains authoritative until the additive migration lands.
