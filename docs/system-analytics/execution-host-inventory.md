# Execution-host inventory and compatibility

**Status:** Implemented for the paths exercised in the [Stage D matrix](execution-host-stage-d-traceability.md). The remaining scenarios are Designed under [ADR-238](../decisions/adr-238.md) and require separate qualification.

## Purpose

Show administrators which machines are available and why. Project and owner surfaces see only the fields and counts authorized for their scope.

The [native onboarding contract](execution-host-onboarding.md) distinguishes a live authenticated lease from the current project binding and selected runner evidence. For a visible project the owner sees whether the current offer awaits approval, needs approval for a changed source, awaits installation on this delivery generation, or has been confirmed. Withdrawing a former offer does not expose the project's current readiness.

## Domain entities

The host identity owns a bounded descriptor and last-known observation time. Boot, delivery identity, software build, execution backend, daemon environment and workload environment are distinct fields. Current eligibility is a projection of live authority, negotiated operations, readiness and capacity. [Consolidated ERD](../db/erd.dbml)

## State machine

The inventory distinguishes offline, authenticated incompatible, reconciling and connected. Project-ready is derived for a particular workload. Revoked credentials close access and keep the last observation. A rebuilt or upgraded host preserving its store updates the descriptor under the same host key.

## Process flows

Successful [personal browser registration](execution-host-browser-authorization.md) creates one owned inventory record. It can appear as disconnected until the connector establishes its authenticated lease. The owner can open that host's project-offer controls from the authorization screen.

Read the release manifest from the installed artifact and negotiate wire and capabilities independently. Web timestamps each accepted observation. Page by stable key and use scoped SSE with replay authorization. EN and RU settings show mode, fallback reason, occupied and total slots, last contact and actionable readiness. Unknown legacy fields display as unknown, with the observation time that Web actually recorded.

The admin page now reads the authenticated descriptor and delivery lease next to the original registry row. The lease is connected while it is current, unexpired and backed by an active credential and owner. Last contact follows the newest manager, observation or lease timestamp. The descriptor keeps its own observation timestamp. Credential revocation retains both timestamps and the last observed descriptor. An active read-only transport shows that required Run operations are unavailable.

A lease that expires without a database write invalidates the open inventory when its effective presence changes. The signal leaves the observed descriptor, last observation and occupied debits intact. Reconnection refreshes the authorized snapshot. A failed stream handshake triggers a scoped snapshot request, which removes privileged details on 401 or 403. A temporary network failure labels the retained inventory with its last-observed status.

Project consent shows the credential-free Git locator, tracked ref and source revision before approval. A project with a manager-local or missing remote links to its Git settings. Approvals, removals and default policy writes compare one ETag that covers all project hosts. Signed paging binds the cursor to its project, viewer and settings or launch scope. The open settings panel follows project-scoped invalidations for offers, applied bindings and readiness.

The displayed enrolled capacity uses the lower of the owner limit and any admin ceiling. Occupancy combines assignment reservations that still hold execution risk with provisional launch reservations. The signed connector reports the daemon environment and the private workload reports the execution environment. The existing direct registry version remains available for older supervisors. The admin page subscribes to authorized inventory revisions after rendering the first page. On reconnect it refetches current rows, and on administrator demotion it clears the inventory and closes the subscription.

## Expectations

- **HIN-01:** One row distinguishes host/store, boot/session, release/build, backend/version, daemon/workload environments, supported/negotiated protocol and observed time. Upgrade changes build under the original host. D-D.
- **HIN-02:** EN/RU inventory shows occupied/total, mode, last contact and actionable workload reason. Offline and downlevel hosts retain dated known fields. Project and owner views expose only authorized rows, fields and counts. D-A/D.
- **HIN-03:** Release qualification binds the Web build to the candidate revision and each required successful Run to its installed artifact, real executor and network path. The mixed-version report correlates the original checkpoint and its recovered terminal receipt to the same Run, assignment, epoch and owner. Reject incomplete D-A–E CI or D-F physical receipts and preserve each gate’s actual status.

## Edge cases

- **EDGE-HIN-01:** Authenticated incompatible hosts appear with a reason and get no work. Reject forged observations. On live role demotion close the sensitive stream and clear stale details. D-D.

## Linked artifacts

- [Current inventory screen](../screens/admin/execution-host.md)
- [Existing collector](../../web/lib/execution-host/admin-status.ts)
- [Release qualification and acceptance](../../.ai-factory/plans/feature-stage-d-supervisor-enrollment-placement.md#acceptance-matrix)
- [Stage D traceability](execution-host-stage-d-traceability.md)
