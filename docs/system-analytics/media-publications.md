# Media publications

**Status:** Designed. Release gates and primary evidence are tracked in [R3 traceability](r3-files-media-traceability.md).

## Purpose

A publication ties a source, producer and verified byte generation to an immutable ID. The selected supervisor owns writes to its persistent object volume. Shared storage later adds a verified read location.

## Domain entities

- **Publication and source use** use the [media data model](../db/media-domain.md).
- **Runtime objects and holds** reuse the [execution host object catalog](../db/execution-hosts-domain.md).
- **Storage locations** are versioned physical copies of the publication.

## State machine

Reserved → verified → available publishes the seal once. A lost effect response leaves the same intent recoverable. Cleanup claims a generation only after all valid holds clear. After logical owner deletion, a durable physical cleanup obligation remains until its receipt settles.

## Process flows

For a worktree capture, the selected host opens the witnessed side of a regular file, verifies that the selected bytes are stable and seals them. Web links the seal from the canonical host event. The shared store release copies and verifies the exact generation before moving the catalog pointer.

The filesystem capture binds an active assignment, the approved base commit,
the workspace generation and the selected repository side. The index has its
own witness. The host records the command before reading bytes, seals under
the reserved runtime object ID and writes the terminal receipt with the
available event. Web checks its reservation and the canonical event before
validating the representation and making the attachment addressable. Capture
replay returns the sealed generation after a restart or checkout cleanup.

A scoped Flow publisher resolves a named file against `output.produces` in
the Run's pinned package revision and exact node attempt. The producer grant
is independent of the Product HTML grant. A personal credential cannot use it.

## Expectations

- **MP-01:** Capture binds one exact workspace, witness, Git side and regular file. Added, deleted, renamed, modified and untracked selections yield the expected blob/bytes or an explicit stale/absent-side refusal.
- **MP-02:** Named producer output becomes addressable from the exact attempt or turn only after a matching seal event. A lost ACK recovers the same publication; changed bytes under its intent conflict.
- **MP-03:** A retained publication survives checkout removal. A currently authorized history reader gets the original generation/digest; source deletion or removal of the original grant withholds the reference while preserving the accepted decision.
- **MP-04:** Claim and GC serialize on the object generation. Abandoned staged bytes become collectible after grace; a winning answer hold prevents all cleanup paths from deleting them.
- **MP-05:** The selected named profile stays pinned per publication. A filesystem-only installation completes the F journey with Web and supervisor using disjoint filesystem roots.
- **MP-06:** A private shared generation is readable only after a verified write-once receipt. Reconciliation after interrupted upload or lost ACK cannot publish different bytes.
- **MP-07:** With producer A stopped, authorized Web reads and authorized materialization on B recover the same sealed bytes. A wrong receiving assignment refuses materialization.
- **MP-08:** A profile move switches the pointer only after destination verification. Retirement observes active holds; restoring the catalog and byte generation retrieves the same digest.

## Edge cases

- **EDGE-MP-01:** An additive rollout reads old rows and reconciles previously accepted new rows while new writers are disabled; no fabricated hash, dangling attachment or lost hold.

## Linked artifacts

[Runtime object lifecycle](execution-runtime-objects.md) · [Workspace owner](workspaces.md) · [Artifacts](artifacts.md) · [Supervisor](../api/supervisor.openapi.yaml) · [Traceability](r3-files-media-traceability.md) · [ADR-233](../decisions/adr-233.md)
