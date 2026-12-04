# Preview environments

**Status:** Implemented for the qualified profiles in [R3 traceability](r3-files-media-traceability.md).

## Purpose

MAIster displays a static document, sealed application bundle or reviewed live application with isolation appropriate to its content and lifecycle.

## Domain entities

- **Manifest** pins the entry point and digest of every member.
- **Preview session** binds the current reviewer to one scoped origin.
- **Workload lease** uses the [media data model](../db/media-domain.md) and a supervisor process incarnation.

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

### Managed application profile

An operator enables live applications only on a selected supervisor with an
isolated workload executor. A project administrator approves one canonical
profile revision with an image pinned by digest, a fixed executable and
arguments, a bounded environment, one container port and a relative
readiness path. The same profile declares CPU, memory, process, idle and
absolute limits. A change produces a new digest and needs new approval.
Viewing a live application or its ready-lease logs requires current Run
authorization and repository read access to the mounted checkout. Starting,
stopping and reading logs retained after failed startup require
`operateLivePreview`, available to project admins and owners. Startup also
requires the current assignment fence.

The control plane reserves an expiring lease before dispatch. The executor
uses the lease ID to name its container and starts the exact container ID
only after rechecking that lease. It records the immutable container ID
before declaring Ready. Docker disables the workload network and publishes
no port. The supervisor relays one connection at a time to the declared
loopback port inside the exact container. Every request belongs to the same
registered lease. Stop records a durable marker, waits for in-flight startup
to settle and confirms retirement before releasing the slot. The supervisor
sweeps expired leases and containers with an existing stop marker. An isolated
browser context owns the displayed page, input queue and viewport. The Web
broker independently reaps idle contexts and contexts whose lease or read
authority ended, including after a reviewer disconnects. The broker
routes HTTP and WebSocket traffic to the application through the selected
supervisor. The HTTP bridge forwards method, relative path, bounded body and
content type. It supports same-origin redirects and excludes `Cookie`,
`Set-Cookie` and `Authorization`. Applications that require cookie-backed
sessions do not qualify for this profile. Opaque frames are announced through
SSE and retrieved through authenticated HTTP. A click or scroll carries the
displayed frame ID. The broker compares the retained frame's main document,
route and viewport with the current capture, then checks the rendered pixels
within 24 CSS pixels on each side of the pointer. Changes elsewhere in the
same viewport leave a stable visible target usable. An expired frame, changed
geometry or changed picture around the pointer returns
`409 stale_live_preview_frame` and the current frame for a new action. A
capture uses the numbered frame already displayed by the reviewer. The
panel in an editable Scratch conversation can add the inspected frame to
its draft on confirmation. Standalone and Workbench viewers offer frame
inspection and dismissal. Scratch verifies a short-lived receipt against
the submitted PNG, Run and reviewer.
The native attachment row retains the frame, browser session, lease,
viewport and SHA-256 with the accepted message. The reader rechecks current
Scratch visibility and repository access before exposing capture metadata or
the exact PNG, and again after retrieving its bytes. A read grant for the
conversation alone does not expose capture entries.

## Expectations

- **PVE-01:** A historical standalone HTML revision preserves the sanitized 64 KiB profile and published element targets. Local raster assets require the explicitly supported profile and pinned dependency.
- **PVE-02:** A sealed multi-file report resolves only normalized manifest members of exact generations. Playwright report navigation loads its declared JS/CSS; missing, changed or escaping members refuse.
- **PVE-03:** A reviewer-bound one-use exchange grants a dedicated preview origin. Two sessions cannot see each other's storage or cookies; expiry or revocation denies subsequent member reads.
- **PVE-04:** Start/stop requires workload authority and the reviewed profile revision. Changing that profile invalidates approval. A reviewer with current repository read access may open a ready session without start or stop authority.
- **PVE-05:** Fenced admission consumes one host slot per lease and exposes Ready only after the declared health probe succeeds for the exact workload incarnation.
- **PVE-06:** HTTP and WebSocket requests stay bound to the registered service and reviewer session under current source access. Authority loss closes an open socket; reconnect cannot renew a revoked session.
- **PVE-07:** Clicking or scrolling a stable visible target works while an unrelated area of the page updates. An expired frame or a changed document, route, viewport or picture at the pointer is refused without applying the action. Confirming a numbered frame in an editable Scratch conversation attaches its exact PNG to the draft with matching session, frame and viewport. A dismissed or expired capture sends nothing and the typed draft survives.
- **PVE-08:** Expiry, terminal Run or explicit stop retires the owned process and route. An overlapping start cannot launch after a stopped receipt. A disconnected reviewer’s browser context is reaped without a subsequent open. Restart reconciles orphaned capacity without killing a replacement PID/port. Retained evidence still opens.

## Edge cases

- **EDGE-PVE-01:** A deployment with an absent or invalid isolated origin or missing host isolation does not advertise interactive access. Existing filesystem previews remain usable.

## Linked artifacts

[Product workspace](product-workspace.md) · [Execution hosts](execution-hosts.md) · [Workspace configuration](project-config-persistence.md) · [Supervisor](../api/supervisor.openapi.yaml) · [Traceability](r3-files-media-traceability.md) · [ADR-237](../decisions/adr-237.md)
