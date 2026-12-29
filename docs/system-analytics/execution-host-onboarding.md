# Native execution-host onboarding

**Status:** Implemented under [ADR-243](../decisions/adr-243.md). Native qualification and physical acceptance remain release gates.

## Purpose

An installed supervisor uses one command to connect to its MAIster instance and resume its identity on repeat starts. An authorized project can approve and explicitly select the personal execution host. Service health, authenticated connectivity, project readiness and a bound Run are separate observations.

[Personal browser authorization](execution-host-browser-authorization.md) defines the interactive first-start path where the instance permits it. The implemented invitation path below remains the supported administrator and headless path.

## Domain entities

The workload SQLite store owns the host key and store ID. The connector's protected state holds its private key, original attempt and committed credential receipt. Web owns the invitation, credential, delivery lease and project grant. A runner check claim fences an exact host, project, binding and runner profile. A Run assignment records the actual host and epoch. [Enrollment](execution-host-enrollment.md) · [Channel](execution-host-channel.md) · [Placement](execution-host-placement.md)

## State machine

Connection proves that Web can reach the connector. Project readiness also requires a current grant, Git access and evidence for the selected runner. A stale process or boot witness cannot establish a live connection.

```mermaid
stateDiagram-v2
    [*] --> Installed
    Installed --> AwaitingInvitation: workload identity ready
    AwaitingInvitation --> Pending: persist attempt and key
    Pending --> Enrolled: save exchange or recovered receipt
    Pending --> AwaitingInvitation: verified unused expiration or cancellation
    Enrolled --> Connected: active authenticated lease
    Connected --> Enrolled: disconnect or service stop
    Connected --> Refused: revoked credential or conflicting identity
```

Service transitions take the installation lock before the connector writer lock. Release both before waiting for the operator, then reacquire in the same order and reread state. A receipt or service status alone cannot establish a live lease. A local status witness includes connector process and boot, workload store and boot, and a short freshness deadline.

## Process flows

### Recover a committed exchange

Web consumes each verified challenge once. A signed business refusal rolls back changes inside a savepoint and commits consumption of the proof. Recovery requests a fresh challenge for the same attempt and key.

```mermaid
sequenceDiagram
    participant C as Connector
    participant W as Web
    participant P as PostgreSQL
    C->>W: Request recovery challenge for saved attempt
    W-->>C: One-use nonce
    C->>W: Signed proof of key, origin, attempt and store
    W->>P: Lock instance, challenge, invite, owner and credential
    P-->>W: Committed receipt or definitive state
    W-->>C: Original active receipt or typed refusal
```

A successful recovery has no host creation effect. An unused invitation still requires its token for initial redemption. An ambiguous failure retains the pending attempt.

### Check a runner and bind a Run

The probe scheduler skips active manual claims. It checks the claim again after I/O to fence earlier probes. The workload shares matching checks within a process and locks each exact profile separately across processes. Cache updates hold the shared lock briefly, outside provider calls.

```mermaid
sequenceDiagram
    participant A as Project administrator
    participant W as Web
    participant C as Connector
    participant H as Workload
    A->>W: Acknowledge provider check for host and runner
    W->>W: Claim scope, grant and profile
    W->>C: Deliver current profile over authenticated channel
    C->>H: Check named profile through private IPC
    H-->>C: Redacted profile evidence
    C-->>W: Reply over WSS or authenticated HTTPS polling
    W->>W: Validate current authority and publish readiness
```

Readiness requires the active binding, matching runner and current negotiated capability. An authorized board launcher chooses the host explicitly. The scheduler rechecks readiness at claim and persists the original host with the resulting assignment.

The administrator reads the selected runner through `GET /api/projects/{slug}/settings/execution-host/v2?runnerId=…`. The POST body contains `hostId`, `runnerId`, `runnerRevision` and `acknowledgeProviderCheck: true`. The request also carries the settings ETag in `If-Match`. A changed revision requires new consent. The server returns 202 during an existing check, 429 with `Retry-After` during cooldown, 409 on stale authority and 426 for a host missing the operation or capability. A 200 response carries the redacted check result, including unsuccessful provider checks.

The claim expires any current readiness witness. Web rejects background probes started before settlement or while the check remains active. Before checking the pause flag, the connector reads a private workload epoch. A successful stop probe rotates that epoch synchronously with checking for active runners. The workload rejects an outdated epoch before starting a provider request. The workload invalidates the exact smoke profile before provisioning credentials, tracks the process through retirement and refuses an unsafe stop. The project view updates through SSE after the next full probe. The owner refreshes the personal inventory separately. CLI status directs users to Web for project-scoped authority.

## Expectations

- **ONB-01:** `maister-supervisor start --web <origin>` validates/normalizes HTTPS origin (443), acquires installation lock before connector lock, starts/verifies workload and connector, reads invitation via no-echo TTY prompt or bounded `--invitation-stdin` only when needed (leaving stdin unread when enrolled), and exits `0` only after verified workload match and active authenticated lease. Ctrl-C cancels a pending read even if the pipe stays open. `start --help` and `--help` succeed unprivileged without network.
- **ONB-02:** `maister-supervisor status` reports redacted enrollment and lease freshness (`connecting`, `connected`, `disconnected`, `refused`). A current generation lock and matching workload boot and store are required for connected status. Service stop fences checks still in transit, waits for active work to retire and preserves any manual pause. On Windows with only the workload running, recover the connector with admission paused and require the same private stop evidence.
- **ONB-03:** `POST /api/execution-host/v1/challenge` accepts `action: "recoverEnrollment"` and `POST /api/execution-host/v1/enroll/recover` verifies fresh one-use Ed25519 proof bound to `(origin, instanceId, challengeId, nonce, attemptId, hostKey, storeId, invitationDigest, publicKey)` without raw invitation token, returning `200 Credential` only for a committed active credential whose `ownerUserId` is active.
- **ONB-04:** The connector stores the invitation digest, attempt and private key in protected local state. The token stays out of argv, shell history, environment, logs and telemetry. The connector opens the delivery channel. The workload owns its Git and runner credentials, processes and SQLite store.
- **ONB-05:** Native macOS (`darwin-arm64`, `darwin-x64`) and Linux (`linux-x64`, `linux-arm64`) packages install admin-owned immutable code with a pinned verified Node path available to packaged adapters, distinct restricted service accounts, connector-only `0600` Unix socket, and terminal-refusal non-restart policy. A stopped same-build reinstall repairs the CLI and service Node paths together. macOS resumes incomplete accounts only with installer reservations and matching record UUIDs. Linux keeps private temporary storage writable under `ProtectSystem=strict`.
- **ONB-06:** Native Windows (`win32-x64`, gated `win32-arm64`) packages pass Ed25519+SHA-256 verification, run under distinct least-privilege SCM accounts with service-specific ProgramData DACLs, reparse-point guards, `FILE_FLAG_FIRST_PIPE_INSTANCE` local-only named pipes with peer SID verification, and Job Object-backed process-tree ownership with positive retirement evidence (SQLite v27).
- **ONB-07:** The EN/RU invitation panel links to platform installation and signature verification instructions before issuance. The administrator explicitly selects an active personal owner or shared instance. The issued view separates the copyable `maister-supervisor start --web <origin>` command from the single-disclosure invitation and preserves conditional cancellation.
- **ONB-08:** The personal view separates connection, offer, approval, source change and pending acknowledgement. The project view uses SSE for the selected runner, scopes provider consent and results to the host and runner revision, clears expired progress and cooldown messages and superseded check results on a live refresh, and tells the owner, project administrator or workload operator what to do next.
- **ONB-09:** Project-admin `POST /api/projects/{slug}/settings/execution-host/v2/runner-checks` requires the project ETag, host, runner, displayed runner revision and provider acknowledgement. Migration 0501 serializes claims across Web replicas. The relay stores a reference and resolves the private runner descriptor only for delivery. The workload checks the exact profile under its local lock and returns redacted readiness, runner ID, digest and check time.
- **ONB-10:** `readProjectBindings` and `project-placement.ts` enforce identical readiness freshness predicates (`host_id`, `project_id`, `grant_revision`, `runner_id`, `observation_id`, `effective_profile_digest`, `projectRunnerRevision`, `expires_at > now`); older hosts lacking `checkProjectRunner` capability fail closed with `runner_check_unsupported` and actionable upgrade copy.
- **ONB-11:** The pinned board preview registers demand for the selected runners and identifies the runner that needs attention. Host-wide waits omit the runner ID. Versioned launch receipts preserve safe details during source verification and accepted waits. Migration 0502 keeps these observations separate from immutable replay. Migration 0503 restricts stored details to allowed wait reasons. A change to a pending Git wait emits a receipt even at the same `stateVersion`. Claim revalidates the selected host before binding. Physical acceptance correlates the resulting Run, actual host and workload result.
- **ONB-12:** Public EN/RU walkthroughs (`site-docs/`) match shipped CLI `--help`, UI copy, OS prerequisites, noninteractive POSIX/PowerShell stdin examples and workload credential procedures; `validate:docs:all`, `validate:contracts`, `site-docs:validate`, `site-docs links` and Stage D artifact/replica gates are green.

## Edge cases

- **EDGE-ONB-01:** Ctrl-C/ETX or EOF during prompt restores terminal echo/mode and discards input; Ctrl-C during exchange preserves durable pending attempt; oversized (>514B) or malformed input or noninteractive TTY mismatch fails cleanly with non-zero typed exit code.
- **EDGE-ONB-02:** Concurrent same-origin starts serialize on the installation lock and rejoin the existing attempt or report the existing active lease; concurrent cross-origin or wrong-store/wrong-origin starts fail closed without mutating active state.
- **EDGE-ONB-03:** Dropped `201` reply + connector crash before writing credential recovers the exact committed credential via `recoverEnrollment` even after invitation expiry, even if `issuedByUserId` was later deactivated; repeated recovery after a lost recovery reply succeeds while active and fails closed (`403 credential_revoked`) after revocation or rotation.
- **EDGE-ONB-04:** A pre-commit proof returns `409 enrollment_pending_redemption` and preserves the original attempt. Verified unused expiry, cancellation or `409 invitation_already_used` for a different committed attempt allows replacement. Preserve identity on generic conflicts. Only a new first exchange may discard an attempt on definitive `instance_mismatch` or `invitation_invalid`. Retain the store, pending conversion and any ambiguous exchange.
- **EDGE-ONB-05:** Stale `lease-status.json` left by a crashed/killed connector PID or mismatched workload `bootId`/`storeId` is never reported as `connected`; connection deadline returns actionable error while leaving an enrolled connector running to retry transient failures; terminal refusal (`401`/`403`/`426`/`workload_store_conflict`) exits with terminal code and does not spin-restart under launchd/systemd/SCM.
- **EDGE-ONB-06:** Workload account or unrelated local user attempting to read connector state/key or connect to connector-only IPC is refused (`EACCES`/Win32 `ACCESS_DENIED`); interrupted state replacement or tampered/wrong-platform release archive fails closed and preserves last good state.
- **EDGE-ONB-07:** Windows uses native environment and executable resolution, Git for Windows Bash and Job Object retirement. Recovery validates the boot ID, Windows namespace and Job token together. Without Bash the host withholds shell work. Git paths use native separators before physical identity checks. Windows verifies read-only asset bytes and manifest executable intent, then uses Git Bash for scripts. Manual Agent and compiled Flow placement both check protected inputs when enabled. Read-only checkouts, context repositories and shell form inputs require `workspace.protected-inputs.v1`, withheld on Windows.
- **EDGE-ONB-08:** Concurrent requests share one check per host, project, grant and runner. A changed runner revision invalidates consent. Cooldown returns 429 with Retry-After. Verify authority, profile and lease again at dispatch and settlement. Expire earlier evidence at claim and reject probes predating settlement. A failed or interrupted check blocks cached success for the same scope and profile until a successful recheck. Never persist provider output or secrets in relay or check records.
- **EDGE-ONB-09:** Offer withdrawal, project-admin demotion or source revision change after launch preview and before commit/claim refuses or holds launch with exact safe detail; unauthorized readers cannot view host/runner readiness or leak private host names across projects; legacy v1/v2 MCP/PAT requests remain backward-compatible.
- **EDGE-ONB-10:** Retrying Windows setup requires stopped services with the expected own-process type and account. Upgrading an already-enrolled host (legacy/prepared-conversion or prior release build) preserves host identity, store ID, credential and single inventory row; stopping and rerunning `maister-supervisor start --web <origin>` reconnects with a fresh lease and zero invitation prompt.

## Linked artifacts

The shared controller, disposable Web database and private workload fixture have local evidence. The [qualification record](../../.ai-factory/plans/feature-supervisor-onboarding.md#review-reconciliation-and-qualification) identifies the disposable Darwin arm64 build used for signature, checksum, CLI help and release identity checks. No provider request or service installation was part of this package check. The native Windows helper compiled for x64 and arm64. These checks establish source behavior or artifact identity. Each [native install matrix](../../.github/workflows/supervisor-native-install.yml) row needs an installed-service receipt. Physical acceptance begins with an installed Apple Silicon Mac against the designated Web environment. Record the build ID, archive digest, Web revision and timestamp, first host ID, explicit board selection, Run ID, assigned host and result observed on that workload. Stop and restart, verify the same single inventory row and an advanced lease without a prompt. Then exercise the identical command and identity recovery on native Linux and Windows. Record OS version and CPU for each target. A cross-build or a local TLS fixture alone cannot qualify a platform.

- [ADR-243](../decisions/adr-243.md)
- [Requirement traceability](execution-host-onboarding-traceability.md)
- [Machine HTTP contract](../api/execution-host-channel.openapi.yaml)
- [Project settings stream](../api/async/execution-host-project-settings.asyncapi.yaml)
- [Native onboarding implementation plan](../../.ai-factory/plans/feature-supervisor-onboarding.md)
