# Enrollment and project access

**Status:** Implemented under [ADR-238](../decisions/adr-238.md). Native installation and physical release evidence are tracked by [ADR-243](../decisions/adr-243.md).

## Purpose

An instance administrator invites a machine to this MAIster instance. Host authority and project access have separate lifetimes. Git credentials and adapter subscriptions stay with the host workload identity.

[Personal browser authorization](execution-host-browser-authorization.md) defines the primary interactive way to establish an outbound personal enrollment with this same credential and project access model.

The workload keeps an approved SCP-style SSH repository locator in its original Git form. A relative path remains relative to the remote account. The current grant and applied source revision authorize the selected repository. A named runner is ready only after its installed MCP façade completes a bounded, authenticated HTTPS check against the enrolled Web origin. The probe carries a purpose-limited proof for the current binding and lease. The connector key and workload credentials stay local.

The terminal, connector and Web share the issued invitation grammar. Both IDs are lowercase UUIDv4 values and the secret is the unpadded base64url encoding of 32 bytes. Reject malformed input before writing a pending attempt. Validate the protected state before replacing its previous contents.

A first, definitive `403 instance_mismatch` at challenge or `403 invitation_invalid` at redemption clears a newly created attempt. If an earlier exchange may have committed, preserve its key. Recovery first proves the original attempt and returns `409 enrollment_pending_redemption` when the token is still needed. The operator re-enters the original invitation only for an unused exchange.

On redemption or recovery, `409 invitation_already_used` means Web verified the signed challenge and found a complete committed receipt for the same invitation digest under a different attempt. Clear only the losing pending exchange and request a new invitation. Preserve the store and any pending conversion. A generic `409 enrollment_identity_conflict`, including a mismatched key for the same attempt, cannot authorize clearing local identity.

An expired or cancelled invitation is replaceable only after the instance proves it was never consumed. The connector clears that pending exchange and retains the local store and any pending conversion. An ambiguous reply retains its key and attempt. After a lost reply, the connector can prove possession of the original key and recover the committed receipt without resending the invitation. The installer pins the signed build for the host and uses an independently trusted verification key.

The installed controller and tokenless committed recovery are specified in [native execution-host onboarding](execution-host-onboarding.md).

## Domain entities

An invitation records the issuer, instance, owner, secret digest, expiry and redemption. A stable host row owns credential generations. A personal offer, project grant and approved repository revision own separate authority. A readiness observation names the host, runner, build, boot, applied revision and effective operations. [Consolidated ERD](../db/erd.dbml)

Migration [0457](../../web/lib/db/migrations/0457_stage_d_host_registry.sql) introduces the host enrollment, invitation and credential records. The migration leaves the historical registrar's row shape intact. Migration [0460](../../web/lib/db/migrations/0460_stage_d_invitation_authority.sql) adds the instance record and invitation revision. Migration [0461](../../web/lib/db/migrations/0461_stage_d_enrollment_challenges.sql) adds the one-use, bounded-lifetime challenge store. Outbound registry mutations declare both the selected-peer and the Stage D writer capabilities within the owning transaction. Direct-only registry writers continue to use the selected-peer capability. The host’s v24 SQLite store records a separate store identity. Key bytes are outside the store.

Migration [0480](../../web/lib/db/migrations/0480_stage_d_direct_host_conversion.sql)
allows an instance-owned invitation to carry a public same-store conversion
proof. The private workload socket reports its quiescent, acknowledged frontier.
The connector generates and protects the matching key on that machine. During
issuance and redemption, Web requires a drained direct descriptor, zero
outstanding slot debits and the same canonical outbox stream and acknowledgement.
Redemption verifies the prepared key and store, sets the existing registry row
to outbound and clears the old event consumer claim in the same transaction.
It preserves assignments, retained workspaces and event history. The converted
host remains drained and needs explicit project grants.

SQLite v25 adds `host_project_bindings`. The private workload service applies
each project and repository revision atomically. The same revision, action and
digest return a replay acknowledgement. Removal replaces its locator with a tombstone that
blocks an earlier or identical install. Direct TCP retains operator-managed
source configuration. The enrolled workload listener gets sources from the
SQLite registry and runs Git with its service account's native configuration.

PostgreSQL migration [0470](../../web/lib/db/migrations/0470_stage_d_binding_ack.sql)
records the last acknowledged action and delivery generation on each grant.
Both delivery modes rederive the source from current project authority.
Web compares the host's acknowledgement with the current grant, action, digest
and active delivery generation before updating the grant. Withdrawal retains
the earlier application timestamp and records when the current lease acknowledged
the removal through its generation and action.

Migration [0473](../../web/lib/db/migrations/0473_stage_d_repository_source_revision.sql)
gives each project a source revision that advances when its Git URL or main
branch changes. A runner profile change keeps the source approval and requires
fresh readiness evidence for the new runner. Before a Git read or workspace
preparation, Web checks the active host's acknowledgement and rederives the
approved binding. A supervisor branch cursor also binds the applied grant revision.

The enrolled connector sends the trusted installation origin to the private
workload service for façade creation. Web uses the same origin from the Run's
durable host assignment. The arguments and executable come from the installed
supervisor distribution. Migration [0471](../../web/lib/db/migrations/0471_stage_d_run_token_grant.sql)
binds a scoped project Run token to the granted revision under which it was
issued. Revocation or replacement refuses that credential on its next use.
Existing local and direct credentials continue to use their Run ownership checks.

## State machine

An invitation moves from issued to redeemed, expired or cancelled. Only the original redemption key can recover a committed exchange. A credential moves from active to revoked through an optional pending successor. An offered host becomes usable after project approval, host acknowledgement and scoped runner verification.

The first invitation persists an installation UUID and the configured HTTPS origin in the singleton instance record. Subsequent issuance must match that origin. The opaque invitation carries a version, instance UUID, invitation UUID and 256 bits of randomness. Postgres stores its digest. The issuance response discloses the token once and returns the invitation revision as its ETag. An administrator cancelling an invitation supplies that revision in `If-Match`. Repeating a committed cancellation with the same revision returns the resulting revision. A cancellation cannot change a redeemed or expired invitation.

An enrollment challenge expires after 60 seconds and binds one attempt at the configured origin. The signed proof includes the durable workload store identity and the digest of the invitation. Once Web verifies the signature, a refused exchange consumes the challenge too. Web rolls back the refused operation to a savepoint and commits the challenge deletion. Retry with a new challenge bound to the same attempt. Successful redemption consumes the challenge and binds the invitation, host, store and credential in one Postgres transaction. A retry with fresh proof can recover the committed credential even after the invitation's expiry while the original credential remains active and the owner's authority remains current.

Revocation locks the enrolled host revision, revokes active and pending keys, closes the persisted delivery lease, and emits a Postgres notification on commit. The host row and the closed lease retain their identities and last observation. Assignments and accepted work remain available for reconciliation. Gateway closure and transfer admission must also fence against the committed credential state.

Rotation accepts a successor generated and stored under the connector UID. The predecessor signs the begin request. The successor signs confirmation within five minutes. Confirmation atomically activates the successor, revokes the predecessor and fences its delivery lease. Fresh proof with the same successor recovers a lost confirmation. If the pending successor expires before activation, the predecessor remains active and a new attempt can start.

The local operator can run `maister-supervisor unpair` with the active credential. The connector clears its private keys from local state after Web acknowledges the revocation and retains the host identity for status. A fresh signed retry recovers the acknowledgement after a lost reply.

## Process flows

The native installer configures separate connector and workload identities and deploys the MCP façade. After installation the shared `start --web` controller asks for an invitation only when recovery and credential reuse cannot proceed. Web commits redemption and host identity together after proof of possession. The connector owns the key outside the release and opens WSS or authenticated HTTPS. An active project administrator approves the offered host and credential-free source, then may request a named runner check. The workload verifies Git, model access and the MCP façade under its own account. A failed or interrupted administrator check supersedes older success for that host, project, grant, runner and profile. The administrator repeats the check after correcting the failure. Web uses the current witnesses with the active lease, grant and runner revision to assign the pinned Run. Revocation closes the credential and active delivery while preserving accepted receipts.

## Expectations

- **HEN-01:** Only an active instance administrator issues an expiring invitation for this instance and owner. Atomic redemption binds one stable host key to one proven key pair. D-A.
- **HEN-02:** Clean headless installation launches the pinned service, preserves its store and runs its bundled stdio façade against the authorized HTTPS origin. A real workload cannot access the connector credential. D-A/F.
- **HEN-03:** A personal owner offers a project, its administrator approves a reviewed source, and the target host acknowledges the revision. The workload account verifies Git, runner, local credentials and required capabilities, including sibling inputs. D-A/B.

## Edge cases

- **EDGE-HEN-01:** Race two keys and lose the winner’s reply. Only the original key recovers the committed redemption. Foreign, expired and revoked invitations cannot activate a host.
- **EDGE-HEN-02:** Withdraw an offer after preview or disable its owner. Stale grants, tombstoned bindings and previously issued façade tokens cannot authorize a new effect or disclose retained inputs.

## Linked artifacts

- [Host identity and configuration](execution-hosts.md)
- [Installed onboarding and native state boundaries](../supervisor.md#installed-onboarding)
- [Shared controller and release evidence](execution-host-onboarding.md)
- [Runner readiness](acp-runners.md)
- [Current supervisor](../../supervisor/src/main.ts)
- [Stage D traceability](execution-host-stage-d-traceability.md)
