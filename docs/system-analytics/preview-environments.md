# Preview environments

**Status:** Designed. Release gates and primary evidence are tracked in [R3 traceability](r3-files-media-traceability.md).

## Purpose

MAIster displays a static document, sealed application bundle or reviewed live application with isolation appropriate to its content and lifecycle.

## Domain entities

- **Manifest** pins the entry point and digest of every member.
- **Preview session** binds the current reviewer to one scoped origin.
- **Workload lease** uses the [designed data model](../db/media-domain.md) and a supervisor process incarnation.

## State machine

A live lease starts after an authorized reservation, becomes ready after its declared probe, and terminates after explicit stop, expiry or Run closure. An uncertain retirement holds capacity until the exact owned process is observed retired.

## Process flows

F reuses the 64 KiB passive Product HTML profile. B serves verified manifest entries under a reviewer-bound isolated origin. L supervises one allowlisted application service and binds requests to its lease. A capture reads the pinned frame already displayed to the reviewer and creates a draft.

### Bundle manifest and static asset profile

A bundle belongs to one Run and names one exact HTML entry. Its normalized
relative paths are case-sensitive ASCII, have no empty or dot segments and
have no encoded aliases. A member names an immutable publication in that Run
with its exact generation, SHA-256, approved content type and byte count.
Reject duplicate paths, absent entry points and any unpublished member before
declaring the bundle available. A static asset bundle uses the existing
sanitizer and 64 KiB HTML budget. A declared PNG or JPEG is decoded and
derives a bounded inline raster representation. External and undeclared
image sources are omitted. The fallback standalone profile keeps its
existing target numbering and content policy.

Active bundles require an isolated preview deployment and a destination
access check. They open through a one-use exchange bound to the requesting
reviewer and exact origin. Every member read verifies the short-lived grant
and the current source ownership. Relative assets resolve only inside the
manifest and original generations. The preview origin has no MAIster cookie
credentials. Each preview uses a separate browser site with its own local
storage and a secure host-only, partitioned access cookie. The active content
policy allows authorized bundle resources and blocks service workers and
outbound subresources and connections. The local Chromium qualifier uses
separate loopback hosts. Production requires a delegated public suffix, DNS,
TLS and an ingress that forwards only the preview content route.

## Expectations

- **PVE-01:** A historical standalone HTML revision preserves the sanitized 64 KiB profile and published element targets. Local raster assets require the explicitly supported profile and pinned dependency.
- **PVE-02:** A sealed multi-file report resolves only normalized manifest members of exact generations. Playwright report navigation loads its declared JS/CSS; missing, changed or escaping members refuse.
- **PVE-03:** A reviewer-bound one-use exchange grants a dedicated preview origin. Two sessions cannot see each other's storage or cookies; expiry or revocation denies subsequent member reads.
- **PVE-04:** Start/stop requires workload authority and the reviewed profile revision. Changing that profile invalidates approval; a read-only reviewer may open an already authorized ready session.
- **PVE-05:** Fenced admission consumes one host slot per lease and exposes Ready only after the declared health probe succeeds for the exact workload incarnation.
- **PVE-06:** HTTP and WebSocket requests stay bound to the registered service and reviewer session. Authority loss closes an open socket; reconnect cannot renew a revoked session.
- **PVE-07:** Confirming a numbered frame attaches its PNG to the current draft with matching session/frame and viewport. A dismissed or expired capture sends nothing; the typed draft survives.
- **PVE-08:** Expiry, terminal Run or explicit stop retires the owned process and route. Restart reconciles orphaned capacity without killing a replacement PID/port. Retained evidence still opens.

## Edge cases

- **EDGE-PVE-01:** A deployment missing the isolated origin or required host isolation does not advertise interactive access. Existing filesystem previews remain usable.

## Linked artifacts

[Product workspace](product-workspace.md) · [Execution hosts](execution-hosts.md) · [Workspace configuration](project-config-persistence.md) · [Supervisor](../api/supervisor.openapi.yaml) · [Traceability](r3-files-media-traceability.md) · [ADR-233](../decisions/adr-233.md)
