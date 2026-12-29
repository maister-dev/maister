# Structured Ask

**Status:** Implemented. [ADR-232](../decisions.md#adr-232-structured-ask-and-personal-human-answers); extended for assigned primary task runs by [ADR-256](../decisions/adr-256.md) (`continuationVersion: 1`, `continuationDisposition`, and bounded `continuationInstruction` on task-bound asks only, excluded from scoped/private schemas).

## Purpose

A Human request presents a flat, ordered form in the conversation where it was asked and, for run-owned requests, in Inbox and Run detail. A browser user or a personal client with the applicable grant can answer an eligible request. Each originating execution or conversation keeps its existing owner and delivery lifecycle.

## Domain entities

- **Declaration** — a versioned public form stored with the originating request.
- **Question** — a stable ID, ordered position, type, label and explicit required flag.
- **Catalog** — declared options or a server-selected source resolved against the responder's current access.
- **Context reference** — an authorized link to a file or hunk in the originating workspace, a task, or an exact Brain revision.
- **Draft** — browser-local values and touched fields, keyed by authenticated user, native request identity and a declaration fingerprint that excludes live references and dynamic suggestions.
- **Accepted answer** — canonical values, optional note and server-derived responder provenance.
- **Delivery receipt** — evidence recorded by the native owner after handing the answer to its consumer.

## State machine

```mermaid
stateDiagram-v2
    [*] --> Pending: Persist declaration and origin
    Pending --> Open: Establish native owner and checkpoint when required
    Pending --> Closed: Origin ends or checkpoint fails
    Open --> Accepted: Authorized first committed answer
    Open --> Closed: Supersession or invalidated source
    Accepted --> Accepted: Recover delivery or replay receipt
    Accepted --> Delivered: Native delivery receipt
    Accepted --> Closed: Native terminal refusal retains answer
```

## Process flows

```mermaid
sequenceDiagram
    participant P as Producer
    participant O as Native owner
    participant C as Browser or personal client
    participant S as Authorized source
    P->>O: Declare one independent round
    O->>O: Validate and persist the request
    O-->>C: Authorized question and stable request ID
    C->>O: Search a declared catalog
    O->>S: Resolve under current responder access
    S-->>C: Visible options through owner
    C->>O: Submit values and optional note
    O->>O: Recheck scope, source, revision and values
    O->>O: Commit first answer, attribution and intent
    O-->>C: Immutable accepted summary
    O->>P: Deliver once through native continuation
    P->>O: Ask the next independent round when needed
```

### Version 1 declaration and answer

The declaration is a strict object with `kind: "structured_ask"`, `version: 1`, one to eight ordered `sections`, and optional `contextRefs`. Newly published declarations have a 64 KiB serialized UTF-8 ceiling in addition to the native owner envelope limit. A section has `title`, optional `description` and one or more ordered `questions`. A declaration has at most 32 questions and 16 references. Question IDs are ASCII identifiers matching `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`, unique across the declaration. Labels are nonblank with at most 256 Unicode code points. Descriptions and consequences allow 1,000 code points. Option and lookup IDs are nonblank with at most 256 code points. A question has `id`, `type`, `label`, `required`, optional `description`, and optional type-specific `defaultValue` and `recommended`.

| Type | Declaration and answer |
| --- | --- |
| `single_select`, `multi_select` | One to 32 options with unique `value`, `label`, optional `description`, `recommended`, `pros`, `cons`, `consequence`. Each pros/cons list has up to eight descriptions. `allowCustom` defaults to false. A choice is exactly one of `{value}` or `{custom}`; custom text is nonblank with at most 256 code points. Multi-select value is a unique array. A single select allows at most one recommended option. |
| `text`, `textarea` | Optional `minLength`, `maxLength`, `placeholder` and `pattern`. The answer is a string, at most 4,096 code points. Patterns contain ASCII literals, character classes and optional bounded repetition of a single preceding atom, with at most 64 source characters and repetition at most 32. Match the whole value. Reject groups, alternation, backreferences, shorthand escapes, wildcards and unbounded quantifiers. |
| `number`, `range` | Finite JSON number, optional `min`, `max`, positive `step` and display `unit`. Use decimal arithmetic with at most six fractional places and safe scaled integers. Step origin is the minimum or zero. A range requires both bounds. |
| `date`, `time`, `datetime` | ISO Gregorian date `YYYY-MM-DD`, local 24-hour `HH:mm`, or RFC 3339 instant with seconds and explicit offset. Optional inclusive min/max. Validate the actual date and compare instants normalized to UTC. |
| `boolean` | JSON boolean, with optional `trueLabel` and `falseLabel`. False is a complete answer. |
| `ranking` | Two to 32 unique items with ID and label. Answer is the full ordered permutation of their IDs. |
| `lookup` | `mode: "single"` or `"multiple"`. Source is either `{kind:"static",options:[{id,label}]}` (up to 256 unique IDs) or `{kind:"server",catalog}`. The answer is one ID or a unique array of up to 32 IDs. Resolve dynamic choices against current access at submit. |

The answer is `{answers:{[questionId]:value}}` inside the native response field. Missing optional values are omitted. Required text and required selections cannot be empty. Unknown keys, invalid defaults, and conflicting bounds are errors. Set-valued arrays compare as sets, object keys by canonical serialization and ranking by order. A top-level `additionalNote` is bounded to 2,000 code points, with a whitespace-only note normalized to absent. Store nonblank notes verbatim. Preserve legacy payload shapes for their downstream consumers and carry the note alongside their response. Structured answer transports cap the entire UTF-8 body at 32 KiB. Scoped Flow/Librarian ask bodies cap at 64 KiB and specialist ask bodies cap at 32 KiB. The private Librarian applies 32 KiB to tagged answers and keeps its 64 KiB legacy answer budget.

A draft can show defaults immediately. Accept recommendations fills untouched fields using the question recommendation, then option recommendations, then defaults. It preserves intentional clears and requires a later submit. An accepted card renders one compact summary with an expandable full answer. An answer awaiting native delivery stays immutable. A browser retry for an ordinary run form reuses the stored response and note without retrieving withheld catalog IDs. Native queued owners recover their existing continuation.

### Catalogs and references

| Catalog | Current narrowing |
| --- | --- |
| `projects`, `users` | Visible projects and eligible visible project membership. External access additionally needs `projects:read`. |
| `tasks` | Visible task search inside the owner-authorized scope. External access additionally needs `tasks:read`. |
| `branches`, `repo_files` | Branches use the bound project repository. Repository files require a Run with one retained, authorized workspace allocation and its exact pinned Git base, including shared and addressed workspaces. Private Librarian and Space discussions cannot publish a repository-file question without that run context. External access additionally needs exact `hitl:lookup:repo` and current `readRepoFiles`. |
| `runners`, `flows` | Enabled or launchable catalog within the owner's scope. External access additionally needs `runners:read` or `flows:read`. |
| `brain_records` | Current record/revision and source authority. External access additionally needs `knowledge:read`. |

Search at most 128 code points per query, return at most 50 options, and bind continuation to question, reader, source and search. An exact lookup accepts up to 32 repeated `selectedId` values in place of search and paging. It resolves current labels under the same authority and omits unavailable IDs. Draft storage keeps selection IDs. Each accepted card restores readable labels from the current source. The server resolves `{kind:"file",path}`, `{kind:"hunk",path,startLine,endLine}`, `{kind:"task",key}`, and `{kind:"brain_record",recordId,revisionId}` within the request's scope. Before publishing a run question, the server pins the single eligible workspace and its Git source witness. Hunk lines are ordered positive integers on the new side. Readers with current repository access see a reference while the same witness and target are still available. The projection omits stale or hidden references and labels. A browser reference opens the exact request-owned workspace witness and hunk range. Navigation rechecks the witness and current source permission and reports unavailable context if either has changed. Resolve task keys within their project or an explicitly selected authorized source. A declaration cannot point at an arbitrary URL or nominate a host path.

### External assistant access

Use [the winning receipt](external-personal-hitl.md#delivery-recovery) to
recover delivery. The server preserves the canonical answers and note.

**Implemented.** Authorized Inbox, Run, chunk, lookup and answer reads use the stored v1 or v2 declaration. The 64 KiB limit applies at publication. A personal client discovers file fields by ID before reserving a draft. Hidden server lookup values and media IDs are removed before disclosure, including task clarification reads. An unrecognized declaration cannot authorize replay of structured answers.

Pending Scratch questions require the conversation author, a ready prompt and an active decision. Project sharing does not delegate the question. The token remains the disclosure recipient when the author reads Inbox or decisions. See [personal HITL](external-personal-hitl.md) for delivery and recovery.

## Expectations

- **R1-01.** A tagged request must validate under the strict v1 grammar before becoming actionable.
- **R1-02.** Every producer must preserve its private ownership envelope and expose the same authorized public declaration through its supported transports.
- **R1-03.** Every lookup result and dynamic selection must be authorized under the current responder and request scope.
- **R1-10.** Draft reload and recommendation acceptance must preserve the same user's intentional edits until first accepted answer, sign-out or observed access loss.
- **R1-11.** Each surface must retain the same request identity after reconnect and the actual native consumer must receive at most one logical continuation.

## Edge cases

- An invalid version, field, pattern or answer yields `CONFIG` or `NEEDS_INPUT` according to the damaged input boundary.
- A stale source, mismatched request key or different answer replay yields `CONFLICT`.
- An unauthorized source or responder yields `UNAUTHORIZED` or an existence-hidden refusal.
- A retired origin cannot adopt new answers and uses its native closed or terminal response.

## Linked artifacts

- [HITL lifecycle](hitl.md), [external operations](external-operations.md), [Space discussions](space-discussions.md), [Scratch runs](scratch-runs.md), [Librarian conversation](librarian-conversation.md), [specialist assignment ownership](specialist-assignments.md).
- [Session OpenAPI](../api/web.openapi.yaml), [external OpenAPI](../api/external/operations.openapi.yaml), [HITL data model](../db/hitl-domain.md).

## Media questions

Structured Ask v2 adds per-question references, author media and file answer fields for the supported native owners. The v1 publication and response contracts remain in force. [Media question contract](media-questions.md)
