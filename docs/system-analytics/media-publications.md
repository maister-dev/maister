# Media publications

**Status:** Implemented for the filesystem and shared-storage profiles in [R3 traceability](r3-files-media-traceability.md). Deployment qualification is recorded separately.

## Purpose

A publication ties a source, producer and verified byte generation to an immutable ID. The selected supervisor owns writes to its persistent object volume. Shared storage later adds a verified read location.

## Domain entities

- **Publication and source use** use the [media data model](../db/media-domain.md).
- **Runtime objects and holds** reuse the [execution host object catalog](../db/execution-hosts-domain.md).
- **Storage locations** are versioned physical copies of the publication.

## State machine

Reserved → verified → available publishes the seal once. A lost effect response leaves the same intent recoverable. Cleanup claims a generation only after all valid holds clear. After logical owner deletion, a durable physical cleanup obligation remains until its receipt settles.

## Process flows

For an addressed worktree capture, the selected host opens the witnessed side of a regular file, verifies that the selected bytes are stable and seals them. For a legacy shared worktree, Web reads the witnessed Git blob from its isolated index and hands the exact bytes to the assigned host through the runtime-object ledger. Web links the seal from the canonical host event. The shared store copies and verifies the exact generation before moving the catalog pointer.

The filesystem capture binds an active assignment, the approved base commit,
the workspace generation and the selected repository side. The index has its
own witness. The host records the command before reading bytes, seals under
the reserved runtime object ID and writes the terminal receipt with the
available event. Web checks its reservation and the canonical event before
validating the representation and making the attachment addressable. Capture
replay returns the sealed generation after a restart or checkout cleanup.

A same-host resume can inherit the prepared workspace handle. New captures
check the current Run, host, handle, assignment epoch, and workspace generation.
The workspace keeps its original preparation assignment for provenance. The
publication and host event bind to the assignment that captured the bytes.

Project Scratch publications follow the current conversation visibility and
require repository and retained-source read authority. A teammate can inspect
shared evidence after worktree cleanup. Hiding the conversation or removing
the repository grant withholds the evidence, including the backing runtime
object's digest and size. The native question owner controls who can answer.

### Shared storage profile

`host-filesystem` is the default and remains readable after a configuration
change. A named S3 profile has a private endpoint, bucket, prefix and region.
The location fingerprint covers these fields and addressing style. Credentials
are resolved by role from service configuration and never appear in the
catalog or a browser URL. Rotating credentials preserves the fingerprint.
Moving a bucket or prefix introduces a new profile identity.

The host accepts a shared publication only for a cataloged object with the
exact generation, digest and size. It derives the object key from its identity
and the object generation under the configured prefix. The bucket must have
versioning enabled and support conditional creation. Recovering an interrupted
effect verifies the existing object at that key instead of overwriting it.
The terminal receipt contains the profile and location fingerprint, version ID,
size and SHA-256. Before recording that receipt in Web, verify the exact
provider version with a separately authorized reader. An unavailable shared
profile can delay its own publication while local profiles continue to work.

An authorized reader uses the catalog's immutable version, even if the
producing supervisor is offline. Attachment metadata and bytes remain gated by
their original source and destination owner. A destination assignment receives
an independently verified local materialization through its normal Run fence.
Profile migration preserves the original digest, holds the source until an
explicit pointer change and records an exact-version retirement receipt.
An error reading the host's local copy changes the health of that copy. A
healthy verified shared primary remains readable and keeps its retention holds.
The copy worker pins and verifies that shared primary directly before writing
with the destination's manager write credential. A shared-to-shared move
requires a distinct bucket or prefix. Reconciliation refuses to adopt a
provider version held by another location under an aliased profile. Retirement
leaves that exact version with the remaining location's holds and ownership.
A later move may select a fully retired destination again. Reconciliation
requires a newly verified provider version before it switches the primary.

For the initial storage profile, publications up to 8 MiB use a conditional
PUT. Larger objects up to 25 MiB upload verified parts, then commit with
conditional completion. An interrupted multipart upload leaves no visible
object. A reconciliation sweep can abort an expired upload under its exact
key. Each Web representation still obeys the original 8 MiB response cap.
The larger media release owns independently verifiable chunk reads.
Each Web worker checks for due shared locations every five seconds. One
drain handles up to 64 jobs with at most two active jobs per Web process,
matching the supervisor's two verified-read slots.
Provider and supervisor I/O happen after the claim transaction commits. The
catalog pointer switches only after the independently authenticated manager
reader verifies SHA-256 and length for the exact provider version. Settlement
checks that the claim, generation and source profile still match. A failed
copy remains queued with bounded retry delays and the primary stays readable.
A bounded reader pins the chosen provider version through its transfer
window. Retirement waits until the 45-second hold ends. Web acquires a
verification slot before opening a provider read. The provider read has a
30-second budget.

A scoped Flow publisher resolves a named file against `output.produces` in
the Run's pinned package revision and exact node attempt. The producer grant
is independent of the Product HTML grant. An explicitly declared output can
name a regular file in a Git-ignored output directory. Arbitrary worktree
captures still select a Git blob. The publisher's `run_attachment_sources`
returns the current `sourceWitness` for base and worktree reads and
`indexWitness` for staged bytes. `run_attachment_status` returns the state
of an accepted publication intent while its producing turn is active.
Qualified Scratch facades can capture their own workspace with the same Run
grant. A personal credential can request the index witness in the authorized
changes inventory with `includeIndexWitness=true`.

## Expectations

- **MP-01:** Capture binds one exact workspace, witness, Git side and regular file. Added, deleted, renamed, modified and untracked selections yield the expected blob/bytes or an explicit stale/absent-side refusal.
- **MP-02:** Named producer output becomes addressable from the exact attempt or turn only after a matching seal event. A lost ACK recovers the same publication; changed bytes under its intent conflict.
- **MP-03:** A retained publication survives checkout removal. A currently authorized history reader gets the original generation/digest; source deletion or removal of the original grant withholds the reference while preserving the accepted decision.
- **MP-04:** Claim and GC serialize on the object generation. Abandoned staged bytes become collectible after grace; a winning answer hold prevents all cleanup paths from deleting them.
- **MP-05:** The selected named profile stays pinned per publication. A filesystem-only installation completes the F journey with Web and supervisor using disjoint filesystem roots.
- **MP-06:** A private shared generation is readable only after a verified write-once receipt. Reconciliation after interrupted upload or lost ACK cannot publish different bytes.
- **MP-07:** With producer A stopped, authorized Web reads and authorized materialization on B recover the same sealed bytes. A wrong receiving assignment refuses materialization.
- **MP-08:** A profile move switches the pointer only after destination verification. With the local replica missing and its supervisor offline, an opt-in shared destination can copy from the verified shared primary. An alias cannot move the pointer or retire another location's exact provider version. Retirement observes active holds, and restoring the catalog and byte generation retrieves the same digest.

## Edge cases

- **EDGE-MP-01:** An additive rollout reads old rows and reconciles previously accepted new rows while new writers are disabled; no fabricated hash, dangling attachment or lost hold.

## Linked artifacts

[Runtime object lifecycle](execution-runtime-objects.md) · [Workspace owner](workspaces.md) · [Artifacts](artifacts.md) · [Supervisor](../api/supervisor.openapi.yaml) · [Traceability](r3-files-media-traceability.md) · [ADR-237](../decisions/adr-237.md)
