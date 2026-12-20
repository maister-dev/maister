# Librarian task attachments

**Status:** Implemented selection (LTA-01). Designed publication, reads and recipient delivery (LTA-02 through LTA-05). C3 in the [external operations contract](external-operations.md).

## Purpose

Transfer a selected private file into a project task with an independent retention policy. External callers have no Librarian conversation endpoint.

## Domain entities

A [private selection](../db/librarian-domain.md) links a turn to an ordered [media generation](../db/media-domain.md) and an authorized destination.

## State machine

The state diagram below shows how a private Librarian file selection moves from explicit owner review through staging and atomic commit to independent task retention.

```mermaid
stateDiagram-v2
    [*] --> Selected
    Selected --> Staged
    Staged --> Committed
    Committed --> Retained
    Selected --> Refused
    Retained --> [*]
    Refused --> [*]
```

## Process flows

The flow below traces source/audience review, retained copy staging, destination revalidation, manifest commit, and recipient digest verification.

```mermaid
flowchart LR
    A["Review source and audience"] --> B["Stage retained copy"] --> C["Revalidate owner and task"] --> D["Commit manifest and receipt"] --> E["Verify recipient digest"]
```

A `task_files` proposal on the active owner turn names one-based composer positions or accepted answer fields by question key. The answer path requires the file-question flag, claimed upload, answer use and the same available publication generation. A complete owner copy instruction can select directly. Ambiguity requires clarification and changed proposals require fresh confirmation. Selection currently supports the empty task manifest. Until the project attachment contract is available, native task edits and creation with a selection return `409 task_attachment_publication_unavailable` with no task write.

Clear or expiry invalidates pending private references. Reauthorize the destination before returning a committed receipt. Staging compensation cannot remove a retained copy.

## Error codes and reasons

| HTTP | Code | `details.reason` | When |
| --- | --- | --- | --- |
| 403 | `UNAUTHORIZED` | `public_credential_required` | Missing `tasks:attachments:read` or repository read authority on project task attachment download. |
| 404 | `PRECONDITION` | — | Unknown or inaccessible private selection, conversation turn, or target project task. |
| 409 | `CONFLICT` / `PRECONDITION` | `task_attachment_publication_unavailable`, `stale_revision`, `idempotency_payload_mismatch` | Project attachment publication contract unavailable, task/statement revision drifted, or conversation reset invalidated pending selection. |
| 422 | `CONFIG` | — | Ambiguous file position, invalid selection payload, or disallowed logical filename. |

## Expectations

- **LTA-01:** An explicit owner selection binds original turn, exact accepted files, audience and expiry. Only updates pin task and statement revisions, including revision zero and a null statement revision.
- **LTA-02:** A native transaction commits the ordered project references and receipt together after private source validation.
- **LTA-03:** Authorized task reads expose only retained project metadata. Bytes require exact tasks:attachments:read and repository authority. A changed ordered digest invalidates qualification exactly once.
- **LTA-04:** Agent and Flow recipients verify the selected file digest and the shared safe logical name.
- **LTA-05:** A controlled real-provider journey proves the file reached the recipient after private conversation cleanup.

## Edge cases

- **EDGE-LTA-02:** A racing reset or material edit invalidates pending publication. Compensate owned staging without deleting an existing copy.
- **EDGE-LTA-03:** An absent manifest preserves historical launch identity.

## Linked artifacts

- [Primary tests and delivery tasks](external-api-mcp-traceability.md)
- [HTTP contract](../api/external/operations.openapi.yaml)
- [Native owner](../../web/lib/tasks/statement.ts)
- [Related contract](task-launch-admission.md)
