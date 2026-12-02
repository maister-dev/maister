# Enrollment and project access

**Status:** Designed under [ADR-238](../decisions/adr-238.md).

## Purpose

An instance administrator invites a machine to this MAIster instance. Host authority and project access have separate lifetimes. Git credentials and adapter subscriptions stay with the host workload identity.

## Domain entities

An invitation records the issuer, instance, owner, secret digest, expiry and redemption. A stable host row owns credential generations. A personal offer, project grant and approved repository revision own separate authority. A readiness observation names the host, runner, build, boot, applied revision and effective operations. [Consolidated ERD](../db/erd.dbml)

Migration [0435](../../web/lib/db/migrations/0435_stage_d_host_registry.sql) introduces the host enrollment, invitation and credential records. The migration leaves the historical registrar's row shape intact. Applications declare the Stage D registry writer capability within the owning transaction. The host’s v24 SQLite store records a separate store identity. Key bytes are outside the store.

## State machine

An invitation moves from issued to redeemed, expired or cancelled. Only the original redemption key can recover a committed exchange. A credential moves from active to revoked through an optional pending successor. An offered host becomes usable after project approval, host acknowledgement and scoped runner verification.

## Process flows

The headless installer verifies the release, installs the workload account, service and MCP façade, and stores the key outside the immutable artifact. Web commits the redemption and host together after proof of possession. An active project administrator can approve an offered host and credential-free source. Host-local checks under the workload UID verify Git and the named runner. Web revokes active sessions and transfer tickets on credential revoke and preserves receipts already accepted.

## Expectations

- **HEN-01:** Only an active instance administrator issues an expiring invitation for this instance and owner. Atomic redemption binds one stable host key to one proven key pair. D-A.
- **HEN-02:** Clean headless installation launches the pinned service, preserves its store and runs its bundled stdio façade against the authorized HTTPS origin. A real workload cannot access the connector credential. D-A/F.
- **HEN-03:** A personal owner offers a project, its administrator approves a reviewed source, and the target host acknowledges the revision. The workload account verifies Git, runner, local credentials and required capabilities, including sibling inputs. D-A/B.

## Edge cases

- **EDGE-HEN-01:** Race two keys and lose the winner’s reply. Only the original key recovers the committed redemption. Foreign, expired and revoked invitations cannot activate a host.
- **EDGE-HEN-02:** Withdraw an offer after preview or disable its owner. Stale grants, tombstoned bindings and previously issued façade tokens cannot authorize a new effect or disclose retained inputs.

## Linked artifacts

- [Host identity and configuration](execution-hosts.md)
- [Runner readiness](acp-runners.md)
- [Current supervisor](../../supervisor/src/main.ts)
- [Stage D traceability](execution-host-stage-d-traceability.md)
