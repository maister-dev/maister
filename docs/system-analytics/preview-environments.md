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
