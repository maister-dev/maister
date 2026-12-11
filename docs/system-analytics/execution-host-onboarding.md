# Native execution-host onboarding

**Status:** Implemented under [ADR-242](../decisions/adr-242.md). Native qualification and physical acceptance remain release gates.

## Purpose

An installed supervisor uses one command to connect to its MAIster instance and resume its identity on repeat starts. An authorized project can approve and explicitly select the personal execution host. Service health, authenticated connectivity, project readiness and a bound Run are separate observations.

## Domain entities

The workload SQLite store owns the host key and store ID. The connector's protected state holds its private key, original attempt and committed credential receipt. Web owns the invitation, credential, delivery lease and project grant. A runner check claim fences an exact host, project, binding and runner profile. A Run assignment records the actual host and epoch. [Enrollment](execution-host-enrollment.md) · [Channel](execution-host-channel.md) · [Placement](execution-host-placement.md)

## State machine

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
    H-->>W: Redacted profile evidence
    W->>W: Validate current authority and publish readiness
```

Readiness requires the active binding, matching runner and current negotiated capability. An authorized board launcher chooses the host explicitly. The scheduler rechecks readiness at claim and persists the original host with the resulting assignment.

## Expectations

- **ONB-01:** `maister-supervisor start --web <origin>` validates/normalizes HTTPS origin (443), acquires installation lock before connector lock, starts/verifies workload and connector, reads invitation via no-echo TTY prompt or bounded `--invitation-stdin` only when needed (leaving stdin unread when enrolled), and exits `0` only after verified workload match and active authenticated lease. `start --help` and `--help` succeed unprivileged without network.
- **ONB-02:** `maister-supervisor status` reports bounded, redacted service, enrollment, workload identity match and live lease freshness (`connecting` / `connected` / `disconnected` / `refused`) backed by connector PID + bootId liveness; `service stop` pauses admission, enforces quiescence, preserves state and reports outstanding work on refusal.
- **ONB-03:** `POST /api/execution-host/v1/challenge` accepts `action: "recoverEnrollment"` and `POST /api/execution-host/v1/enroll/recover` verifies fresh one-use Ed25519 proof bound to `(origin, instanceId, challengeId, nonce, attemptId, hostKey, storeId, invitationDigest, publicKey)` without raw invitation token, returning `200 Credential` only for a committed active credential whose `ownerUserId` is active.
- **ONB-04:** Connector secret boundary: plaintext invitations never appear in argv, shell history, inherited env, diagnostics, logs or UI telemetry; only `invitationDigest` is persisted with pending enrollment; `connector` exclusively owns private keys and outbound WSS/HTTPS; `workload` exclusively owns Git, runner auth, processes and SQLite store.
- **ONB-05:** Native macOS (`darwin-arm64`, `darwin-x64`) and Linux (`linux-x64`, `linux-arm64`) packages install admin-owned immutable code with a pinned verified absolute Node path, distinct restricted service accounts, connector-only `0600` Unix socket, and terminal-refusal non-restart policy.
- **ONB-06:** Native Windows (`win32-x64`, gated `win32-arm64`) packages pass Ed25519+SHA-256 verification, run under distinct least-privilege SCM accounts with service-specific ProgramData DACLs, reparse-point guards, `FILE_FLAG_FIRST_PIPE_INSTANCE` local-only named pipes with peer SID verification, and Job Object-backed process-tree ownership with positive retirement evidence (SQLite v26).
- **ONB-07:** Admin invitation panel shows verified per-platform install links before issuance, renders `maister-supervisor start --web <origin>` in EN/RU with accessible copy feedback, and preserves single-disclosure token semantics, owner selection and `If-Match` cancellation.
- **ONB-08:** Personal execution hosts and Project Settings → Execution hosts expose separate connection, offer, approval, pending-ack and runner readiness states with explicit actor-scoped next steps (owner / project admin / workload operator) and live SSE updates for selected runners.
- **ONB-09:** Project-admin "Check runner" (`POST /api/projects/{slug}/settings/execution-host/v2/runner-checks`) requires explicit provider-check acknowledgement, serializes/dedupes and rate-limits across Web replicas via `0491`, conveys `runnerSupervisorInput` strictly in memory over the enrolled channel/private IPC (never persisted in Postgres `execution_host_read_relays`), executes in-process under `withSqliteFileLock`, and returns redacted reason, `runnerSmokeProfileDigest` and `checkedAt`.
- **ONB-10:** `readProjectBindings` and `project-placement.ts` enforce identical readiness freshness predicates (`host_id`, `project_id`, `grant_revision`, `runner_id`, `observation_id`, `effective_profile_digest`, `projectRunnerRevision`, `expires_at > now`); older hosts lacking `checkProjectRunner` capability fail closed with `runner_check_unsupported` and actionable upgrade copy.
- **ONB-11:** `TaskLaunchReceiptV2` (3-way schema parity) preserves specific safe Git/MCP/runner readiness details on `accepted` and `pendingSource` waits without dropping them; board launch popover gates runners against the selected enrolled host (noting interactive demand on preview), retains explicit pinned placement through claim/bind, and binds the terminal result to the actual assigned workload receipt.
- **ONB-12:** Public EN/RU walkthroughs (`site-docs/`) match shipped CLI `--help`, UI copy, OS prerequisites, noninteractive POSIX/PowerShell stdin examples and workload credential procedures; `validate:docs:all`, `validate:contracts`, `site-docs:validate`, `site-docs links` and Stage D artifact/replica gates are green.

## Edge cases

- **EDGE-ONB-01:** Ctrl-C/ETX or EOF during prompt restores terminal echo/mode and discards input; Ctrl-C during exchange preserves durable pending attempt; oversized (>514B) or malformed input or noninteractive TTY mismatch fails cleanly with non-zero typed exit code.
- **EDGE-ONB-02:** Concurrent same-origin starts serialize on the installation lock and rejoin the existing attempt or report the existing active lease; concurrent cross-origin or wrong-store/wrong-origin starts fail closed without mutating active state.
- **EDGE-ONB-03:** Dropped `201` reply + connector crash before writing credential recovers the exact committed credential via `recoverEnrollment` even after invitation expiry, even if `issuedByUserId` was later deactivated; repeated recovery after a lost recovery reply succeeds while active and fails closed (`403 credential_revoked`) after revocation or rotation.
- **EDGE-ONB-04:** Pre-commit recovery returns non-terminal `409 enrollment_pending_redemption` without mutating/consuming the invitation or clearing local state; unused expired/cancelled invitation returns definitive `403 invitation_expired` / `invitation_cancelled` (only after verifying `directConversion` identity when set), allowing the connector to clear `enrollment` while preserving `pendingConversion` and workload store; ambiguous network errors never clear pending state.
- **EDGE-ONB-05:** Stale `lease-status.json` left by a crashed/killed connector PID or mismatched workload `bootId`/`storeId` is never reported as `connected`; connection deadline returns actionable error while leaving an enrolled connector running to retry transient failures; terminal refusal (`401`/`403`/`426`/`workload_store_conflict`) exits with terminal code and does not spin-restart under launchd/systemd/SCM.
- **EDGE-ONB-06:** Workload account or unrelated local user attempting to read connector state/key or connect to connector-only IPC is refused (`EACCES`/Win32 `ACCESS_DENIED`); interrupted state replacement or tampered/wrong-platform release archive fails closed and preserves last good state.
- **EDGE-ONB-07:** Windows workload processes survive stripped POSIX defaults: required Win32 env vars, `PATHEXT` binary resolution, Windows-safe Git hooks isolation (no `/dev/null`), Job Object descendant teardown on cancel/crash/service stop, and explicit capability-negotiated boundary for read-only workspace isolation (`workspace-read-only-process.ts`).
- **EDGE-ONB-08:** Runner check invoked concurrently across two Web replicas for the same `(host, project, grant, runner, profileDigest)` executes at most once on the host; repeated calls inside cooldown return `429 runner_check_rate_limited` with `Retry-After`; revoked grant, changed runner revision, stale lease or mismatched profile digest before dispatch or before applying evidence fails closed without recording readiness; raw provider env/output never hits Postgres, SSE, logs or smoke cache errors.
- **EDGE-ONB-09:** Offer withdrawal, project-admin demotion or source revision change after launch preview and before commit/claim refuses or holds launch with exact safe detail; unauthorized readers cannot view host/runner readiness or leak private host names across projects; legacy v1/v2 MCP/PAT requests remain backward-compatible.
- **EDGE-ONB-10:** Upgrading an already-enrolled host (legacy/prepared-conversion or prior release build) preserves host identity, store ID, credential and single inventory row; stopping and rerunning `maister-supervisor start --web <origin>` reconnects with a fresh lease and zero invitation prompt.

## Linked artifacts

The shared controller, disposable Web database and private workload fixture have local evidence. The Darwin arm64 build from the installer-phase revision was signed with a fixture key and verified before running its CLI help and release identity. The native Windows helper compiled for x64 and arm64. These checks establish source behavior or artifact identity. Each [native install matrix](../../.github/workflows/ci.yml) row needs an installed-service receipt. Physical acceptance begins with Apple Silicon and needs approval to use the designated Web environment.

- [ADR-242](../decisions/adr-242.md)
- [Requirement traceability](execution-host-onboarding-traceability.md)
- [Machine HTTP contract](../api/execution-host-channel.openapi.yaml)
- [Project settings stream](../api/async/execution-host-project-settings.asyncapi.yaml)
- [Native onboarding implementation plan](../../.ai-factory/plans/feature-supervisor-onboarding.md)
