# Execution isolation on assigned hosts

**Partially implemented.** The [implementation plan](../../.ai-factory/plans/codex-multihost-agent-isolation.md)
defines the release checkpoints and the [traceability matrix](execution-isolation-traceability.md)
tracks the 8 Implemented and 16 Planned requirements. The [settings API](../api/web.openapi.yaml)
stores versioned restrictions on the platform, a runner or a project, while writes
that require protection return `409 isolation_settings_unavailable` until installed-host
qualification closes.

## Purpose

A board user can launch a coding Run with the process, filesystem and network
isolation required by the applicable policy. Only the selected supervisor
can launch the workload. The agent can edit the assigned checkout and use the
permitted network destinations. Authorized reviewers can see the applied boundary
and actual diff. Stop and restart keep the workspace unavailable until the host
proves that all descendants retired. A host that cannot enforce the required class
refuses the workload.

The first release target is the installed macOS service, starting with Darwin
ARM64. Each architecture, install identity, workload class and transport requires
its own evidence. Ubuntu 24.04 with a qualified Bubblewrap and cgroup v2 service
is a separate target. Legacy execution is allowed only when every applicable
owner permits it. Windows and unqualified topology or class combinations refuse
protected launch. The current [read-only process wrapper](../../supervisor/src/workspace-read-only-process.ts)
protects selected host-owned paths from writes. It starts with a permissive Darwin
profile or a Linux host-root mount with read-only overlays. Its guarantees continue
for applicable legacy workloads.

The configured Web manager, authenticated host installation and OS are trusted for
the qualified topology. Repository content, adapter, tools, package setup, MCP
children and generated commands execute within the workload boundary. The
supervisor may delegate a narrowly scoped service to a trusted façade. An
authenticated receipt attributes a statement to the host and assumes the named
installation is trustworthy. The installation's connector and manager credentials,
host state, raw Git authority, personal configuration and other owners' data stay
outside the workload. Current explicit runner and MCP authentication remains in
scope for existing clients. A credential intentionally supplied to a workload
may be readable within it. Vault, credential storage or rotation, key injection,
provider authentication proxying and credential migration are separate work.

## Domain entities

| Entity | Owner and identity | Durable authority |
| --- | --- | --- |
| Policy settings | Platform administrator owns the ceiling, a runner administrator owns the runner restriction and an authorized project editor owns the project override. Personal and company workloads use their existing authorities. Per-attachment `tool_authority_override` and `native_subagent_policy` (ADR-255 P6) may only tighten within existing ceilings and never relax restricted offline Codex admission. | A monotonic revision identifies each edit or clear. Scope, authority and the expected revision are checked in the owning mutation. |
| Admission decision | Web resolves each slot at task, standalone, Flow or non-Run operation admission under the existing owner transaction. | Version, requirement, effective grants, limits, setting and grant revisions and `policyDigest` are immutable. `task_launch_requests.request_witness` pins a source-pending request. The admitted task snapshot retains its per-slot decisions in `task_launch_intents.settings_snapshot.sessions`. |
| Delivery identity | Web owns the existing Run assignment, epoch and command. Non-Run operations retain their native project, company or installation scope. Host and store identify the recipient. | The command carries `isolationIntent` v1 and correlates its decision with the command or operation, assignment and epoch where applicable, observed boot, `capabilityDigest`, and opaque workspace identity and generation. For a protected single-session Flow whose author node uses a session-mode package agent, the frozen ACP slot uses the deterministic `bound-<32hex>` identifier derived from `(nodeId, agentId)`. |
| Scope and applied proof | The assigned supervisor owns native registration and the private process obligation. Web binds an ACP session under its current incarnation. | The host commits registration before releasing the launch gate. `isolationApplied` v1 correlates the policy digest with the physical execution, exact driver and target. The protected response, retained receipt and `session.created` event carry the same validated proof or its exact durable reference. |
| Retirement and hold | The host owns process and route teardown. The Web command recovery worker reconciles the original host and store. The operator can request verification of a held resource. | The physical process obligation survives timeout, crash, stop and receipt compaction. Only positive retirement settles it. Historical safe evidence survives compaction. |
| Result and disposition | The Run, Flow output reader, Git checkpoint and publication, or non-Run operation retain their existing owners. | Run status, result validity, sealed objects, Git publication, receipt acknowledgement and physical disposal are independently recorded facts. |

See the [execution-host ERD](../db/execution-hosts-domain.md), the
[consolidated ERD](../db/erd.dbml) and the
[isolation storage model](../db/execution-isolation.md) for the
relational keys, private host store and recovery queries.

## State machine

These stages describe a protected execution across both stores. They do not
add Run status values. The Run may finish while its physical resource remains
held. A definitive no-start refusal requires evidence that the accepted command
started no scope.

| Trigger and current stage | Actor and guard | Transition and durable effect | Refusal or recovery owner |
| --- | --- | --- | --- |
| Interactive, scheduled, token or recovery entry | Web resolves caller, source, settings token, required companions and host eligibility under their existing owners. | Preview is advisory. On acceptance freeze the policy at the correct admission owner. Source-pending and admitted states keep the same request witness through promotion. | A new refusal reserves and charges nothing. An accepted request settles under its original owner. |
| Admitted, preparing or resuming | Scheduler and current Web writer validate assignment, epoch, grant, source, host evidence and delivery lease immediately before effect. | Dispatch the owned command with its frozen intent. The host records command acceptance before any ambiguous effect. | Reconcile ambiguous delivery under the same command identity. An expired or superseded writer cannot act. |
| Accepted command | Supervisor validates the intent, target, generation, actual roots, executable and native capability. | Durably register a private scope with the launch gate closed. Apply the native boundary before adapter, helper or user code. Persist the applied proof once. | Record a definitive refusal on positive no-start evidence. Otherwise keep the original obligation and reconcile. |
| Protected create accepted, Stop before application | [Web Stop](../../web/lib/execution-host/stop-protected-create.ts) checks the original V2 receipt, reauthorizes the operator and locks the current assignment. | Send DELETE to the pending address on the original supervisor. Cancellation before gate authorization starts no ACP worker. Stop owns the Run outcome when the create is rejected. | An older peer may omit the address. Keep the hold until the original create proves retirement or a live session becomes available for normal teardown. A DELETE response alone cannot release the hold. |
| Applied, awaiting usable binding | Web validates the receipt, HTTP acknowledgement or event against the command, current assignment and incarnation under the binding owner. | Bind once. Matching duplicates return the retained incarnation and proof. A non-ACP command keeps its own operation receipt. | Malformed or contradictory evidence cannot authorize prompt, steer or input. Schedule reconciliation and retain ownership pending positive retirement. |
| Usable or applied, then Stop, expiry, revoked authority, cancellation or recovery | Host closes live routes and blocks new effects. The trusted control owner retains stop, receipt recovery and verification access. | Move toward retirement under the original scope. Persist the stop request and retain workspace, capacity, native owner and release fence during uncertainty. | Retry verification within the existing bounded recovery policy. After the deadline expose a physical hold. |
| Retiring or held | Host proves an empty native scope and closed routes, or an authoritative change of OS boot under the original store, along with closed routes. Web checks the positive retirement witness against the held generation. | Persist retirement once. Release only the matching resource. Keep safe terminal evidence and settle host-first compaction without recreating an active binding. | A surviving descendant, missing witness or mismatched storage identity keeps the hold. Request verification against its original owner. |

## Process flows

### Board launch and refusal

The following journey uses a private fixture repository on selected host B.
Web and primary host A have no copy. Host C is visible but ineligible.
The journey covers [policy, admission and workspace expectations](#expectations)
and the [installation and readiness refusals](#edge-cases).

| Step | Action and observable result |
| --- | --- |
| Resolve | A project editor with `editSettings` saves `isolation: { expectedRevision: 7, value: { required: true, network: "none" } }`. The authorized read shows revision 8. The board user with `launchRun` previews B, the required class and the limiting layer. The fixture's platform ceiling approves the `codex` tool reference and its pinned runner grants that reference. The project inherits the tool grant by omitting the field. |
| Compare | A concurrent edit expecting 7 receives 409. If a subsequent authorized edit invalidates the launch settings token, a new launch receives 409 `launch_settings_changed` before reservation, charge or host dispatch. Resubmission of an accepted key with identical input reauthorizes and returns the original decision. |
| Assign | With a current token and a managed writable checkout, the normal task launch intent, launch worker and admission service reserve the Run and compile placement demand. Local direct, addressed direct, WSS and HTTPS polling obey the same owner, target and evidence checks. B is selected. A and C observe zero workload effects. |
| Gate | B prepares the assigned generation and rechecks the required executable set. An unqualified required setup fails before its script runs. The pre-provisioned offline fixture passes. The gated session is registered, the driver applies the policy, and Web binds the incarnation after matching proof. |
| Observe | The adapter edits one expected file in B's checkout. A controlled endpoint receives zero connections from the offline workload. Authorized review reads the diff from B. Source and diff require `readRepoFiles`. |
| Stop | On Stop or revocation, B closes routes before teardown. A surviving descendant keeps the path and slot held. Empty-scope proof releases both once and the authorized Run view retains the safe status. |

### Lost reply, checkpoint and re-entry

The execution owner reconciles through the same path after transport interruption.
These actions are the examples for
[acknowledgement, correction and retirement](#edge-cases).

| Input | Guard and durable effect |
| --- | --- |
| `session.created` arrives before the 201, or the 201 is lost after acceptance. | Preserve outbox and replay positions. Resolve the original command and validate its original target and proof. If the event carries an exact validated witness, it can bind once. Otherwise await proof. A later receipt or duplicate acknowledgement converges on that incarnation without another start or prompt. |
| The proof has a wrong digest or target, or a late reply refers to an old assignment. | Reject current binding. An authenticated historical receipt for the exact original command can settle that history. It cannot attach to the current epoch. Keep ownership and block prompt, steer and input until the original effect is reconciled or retired. |
| A same-attempt correction chooses `live_reuse`. | Reauthorize the prompt and preserve the original frozen policy, applied scope, private HOME and workspace generation. Claim the next prompt ordinal under the existing owner. An uncertain reply recovers that prompt by its existing identity. |
| A checkpointed ACP session chooses `session_resume`. | Keep the handle, original host, workspace and continuing HOME. Require confirmed prior teardown and current host readiness. Start a new incarnation with new applied evidence. A new supervisor boot needs fresh readiness even when the OS boot is unchanged. |
| Correction explicitly allows `fresh_fallback`, or a Human Gate selects `fresh-attempt`. | Use fresh HOME and applied evidence after positive retirement. A corrective new session in the same attempt keeps the assigned workspace. A newly admitted attempt takes a new decision. Restore an authorized checkpoint only after the stale decision and verified retirement checks, then validate the resulting generation before launch. |
| Grant revoked while a route is active, or host loses contact. | New effects and disclosure require current authority. The local owner closes revoked connections, blocks new routes and stops the scope. If contact is lost, a finite host-enforced lease or deadline closes access locally. Hold the physical resource until verification against its original owner, including after daemon restart. |

### Commands and independent authorities

| Workload | Effect boundary |
| --- | --- |
| Flow CLI, check, command gate and requirement probe | Use the addressed host and its bounded project command profile under `workspace.run`. Verify every declared output through the assigned host before release of a sealed object. Partial results remain private. Timeout or cancellation retires the process tree. |
| Dependency or Flow setup, adapter smoke, MCP probe and package code | Give pre-Run execution an operation receipt under the installation, project or company that owns it. Use a bounded install directory and reviewed egress. An interrupted receipt is reconciled before another attempt. An unknown or unqualified effect leaves the existing owner or a refusal before the first untrusted script. |
| Remote operational agent | Independently require V3 integrity and positive retirement. Preserve capture(0), materialization and advance(1), and the original baseline on same-host resume. `pre_prompt` may verify an idle kept session. `pre_create`, `post_checkpoint`, `pre_resume`, `terminal` and `cleanup` require zero outstanding process obligations. Dirty disposal uses a verified `diagnostic_archive` receipt and persisted evidence before `stageCRelease`. |
| Company specialist or coordinator | Require an active company grant and applied binding, current readiness and an acknowledgement on the enrolled host's active delivery lease. Include a personal host owner offer when applicable. Use company `emptyDirectory` and scoped media. When Triager starts a successor Flow it places under that Flow's own authority. A Space source still requires its own read authorization. Stand operations retain their stand connector. |
| External REST, external MCP and Scratch | Bind isolation to the native Run or command while retaining the external operation identity, including version, issuer, operation kind, canonical target, normalized input and client key. Reauthorize repeat reads. An approved Scratch replacement can republish only its authorized inputs and verify readback under the new epoch. Live processes, ACP handles and operational continuations stay on their original host. Webhook delivery is a Web action with its own authorization. |

**Implemented developer controls.** The [Darwin driver](../../supervisor/scripts/isolation/darwin-workspace-command.ts)
runs a literal CLI, check, command gate or Bash requirement probe in an
assigned offline worktree. It requires a host-provided driver and a matching
current capability. An HTTP caller cannot select the driver. The
[addressed command test](../../supervisor/test/isolation/darwin-workspace-command.test.ts)
exercises `stageCRunWorkload` and Stop on the original command. A failed check
publishes no artifacts. The monitor reports exit and retirement separately.

The host reserves the physical worktree with the accepted receipt. A second
command on the same path is blocked while the first scope remains unresolved.
An exact replay returns the original receipt. On completion a single SQLite
transaction records the application digest, empty scope, sealed output events
and terminal receipt with its event. If the write fails, the catalogue sees
no partial output and the accepted owner remains held. An execution that
never entered the driver can prove `no_start`. A missing observation after
driver entry cannot prove this. The receipt read projects
`result.isolationApplied` and `isolationRetirement` independently. An
indeterminate effect remains indeterminate even if physical retirement is
confirmed.

Web can admit the offline Darwin developer profile for literal requirement
probes and a linear prefix of CLI and check nodes before one coding node.
Each prefix node may declare literal `command_check` gates in `blocking`
mode. The existing execution policy still controls evaluation and whether a
failure blocks progression. A skipped gate starts no process. An executed
gate must match its own running evaluation on the same node attempt.
Its command ID is derived from that evaluation, separate from the node.
The [Flow authority](../../web/lib/execution-isolation/flow-authority.ts)
checks every declaration before the first effect. Both the ACP session
and workspace command profiles are required. The command has a separate
project decision with no runner grants. It runs only on the selected direct
host in its own worktree. Templates, executable assets other than the
sealed setup entry, form answers,
gates declared as advisory, non-command gates and arbitrary branches stay
outside this Web path.

The [command owner](../../web/lib/execution-host/workspace-isolation.ts)
matches the Pending probe or current Running attempt, freezes the original
deadline, and commits the command and pending binding together. A protected
CLI or check needs an applied receipt, sealed stdout and stderr and a
successful exit. Each command uses a fresh private cache. Losing the owner
stops the command, and cleanup waits for retirement. Unknown delivery
requires reconciliation of the original receipt. An unsent command can
record local refusal only while its original delivery claim still matches.

An explicitly declared `setup: setup.sh` needs an installed, trusted, pinned
Flow revision with setup status `done`. The selected host runs its sealed
script under the original workspace command owner in a private installation
directory. The checkout remains reserved until positive retirement. Success
requires an exit code of zero and sealed completion with no output objects.
Only the original command can replay that outcome. A second command cannot
reuse a previous or interrupted installation. Verified release removes this
workspace generation’s private setup trees and locks. Retained command
receipts still own replay. Earlier flat directories without a generation
witness retain their duplicate-install fence. Consumers of prepared Flow
assets still require separate qualification.

A [project setup](../../supervisor/src/protected-project-setup.ts) uses an
independent operation receipt and install generation. Registration and
permission to start share the policy deadline. Late success is rejected even
when retirement is provable. The protected request digest covers the
normalized isolation intent. It remains distinct from the installation
material key and the ordinary request digest. Replaying an exact committed
operation returns its retained receipt through the Supervisor route.
The [Web authority](../../web/lib/execution-host/project-setup-authority.ts)
binds confirmed capability setup to the current administrator, dependency
generation, selected enrolled host, project grant, lease and policy. Its
operation and isolation binding commit together before any Run exists.
The manager checks policy before a local setup checkpoint and under the
dispatch lock. A protected dependency cannot execute through a local script.

An undelivered operation may close with `no_start` only with proof it was
never sent or a matching settlement at the original store. When the original
request reaches an empty store, the store atomically records the rejection
before replying. A delayed dispatch replays the rejection. Missing or
ambiguous evidence retains the owner. An explicit retry after proven
non-execution captures current settings. A policy change alone cannot
authorize a second execution of an attempted installation.
Both controls require a trusted developer driver. Other command classes,
unqualified probes and general protected setup remain unavailable.

An executable readiness probe needs an owner whose current policy permits
that probe. Web checks platform, project and selected runner settings before
dispatch. A company runner uses the platform and runner settings and an
applied company grant. When isolation is required, no ordinary probe can
supply the missing proof. Background selectors exclude these candidates
before limiting a batch. A change during diagnostics can still prevent a
direct MCP call. A delayed response from a revoked company grant cannot
publish readiness.

The [private cache fixture](../../supervisor/src/darwin-command-local-grants.ts)
pins host-selected binaries and allocates a fresh directory per execution.
It establishes no policy-selected tool grant. A [live preview relay](../../supervisor/src/live-preview-container.ts)
checks the container incarnation, lease, service port and deadline. Expiry
closes a live stream and an unused listener even when container cleanup is late.

For an interrupted operator Stop, Web [rechecks pending protected creates](../../web/lib/execution-host/stop-protected-create.ts)
in a separate bounded batch. Each worker scans back from the newest Stop
by request time and command ID, then wraps after reaching the oldest.
Flow and agent scans advance independently. A peer without a temporary
address keeps its hold and leaves the normal finalization batch available. Before the first
handshake, a Flow node or a resumed agent can have a rejected create and
no incarnation for the new assignment. The [Stop evidence check](../../web/lib/execution-host/stopped-create-evidence.ts)
requires a matching operator request and durable retirement of every
create in that assignment, with no applied binding, follow-up effect or
live incarnation. Web accepts either the original host's acknowledged
rejection or a proven unsent command whose stored `no_start` matches the
exact Web attempt, request and binding. A deferred inventory probe may
consume an attempt without sending the create. An earlier ambiguous
delivery still requires host evidence. Checkpointed handles from earlier
epochs remain historical evidence. The ordinary finalization rules still
apply outside operator Stop.

For a manual, one-off project [operational agent](../../web/lib/agents/operational-isolation.ts),
the direct Darwin fixture admits a repository-free directory, a pinned
read-only checkout or an exclusive worktree. Recheck the V3 primary resource,
original owner and generation after materialization and before creation.
Read-only modes retain ACP permission rejection as well as filesystem policy.
Stop waits for durable lifecycle observation after deleting the host session.
The [cleanup owner](../../web/lib/gc/operational-remote-disposition.ts)
folds the matching creation receipt before preservation and release.
Pending physical retirement holds the workspace regardless of Run status.
An exact retry while the original incarnation is live returns that incarnation.
After checkpoint the same command is fenced. Same-host operational resume
authorizes a successor assignment created by idle wake (`placementReason = "resume"`
with a strictly newer assignment epoch) only when the original baseline,
checkpointed ACP handle, matching host/store/workspace generation, confirmed
prior-scope retirement and a clean `pre_resume` V3 integrity verdict all agree;
a clean verdict alone cannot authorize an unrelated assignment or stale epoch.

On operational cleanup the [archive owner](../../supervisor/src/workspace-archive.ts)
uses the sealed archive's parent commit as the expected worktree head.
An intervening writer, a symbolic branch or missing attribution prevents
release. Recovery cannot adopt an observed replacement as the expected head.

### Standalone admission and replay

The [project agent launch](../../web/lib/agents/launch.ts) supports an
external manual request or a reserved cron invocation for a top-level
session with no task, parent or repository. The admission belongs to
the external operation or the matching trigger attempt. The transaction
that inserts the Run also freezes the project, selected runner, settings
revisions and invocation authority. A settings change during admission
rolls back the attempted bind. A completed request retains its original
Run when settings later change.

When placement is needed, take the scheduler lock before binding the
project. For cron, lock the reserved attempt and read its receipt again
before testing remaining capacity. If the initial placement lookup found
no slot, only an exact matching receipt can resolve that refusal. Concurrent
callers for the same reservation receive one Run and assignment. A different
reservation cannot claim an occupied slot.

In `prepare`, optional launches keep their historical representation.
In `active` and `drain`, an eligible optional launch carries a v1 decision
with `required: false`. Drain refuses new protected work. This standalone
path also refuses required protection in active mode until its own workload
class qualifies. Optional capture makes no assertion about applied isolation.

The [company path](../../web/lib/agents/company-agent-launch.ts) captures
an eligible projectless operational specialist with the exact execution
snapshot and selected runner. A reviewed standalone binding must match
the installed definition. A coordinator or installation grant cannot use
that path. A newly required policy blocks a fresh admission. If the
default runner changes between readiness and insertion, refuse the
reservation and leave no assignment or Run. An existing idempotent
receipt remains bound to its original owner.

### Connection ownership

The supervisor resolves each requested authority against the effective
policy and a host-owned catalogue. Review a hostname and port together.
Check all DNS answers again on each connection, pin one allowed address
and confirm its peer before exposing a stream. A named local service uses
its exact loopback address and port. A protected host endpoint, reserved
control port or infrastructure address always wins over a service rule.
An expired or revoked owner cannot finish a pending dial or keep using
an existing connection. Count by destination kind and opaque ID without
recording content, headers or resolved addresses.

The [host lease](../../supervisor/src/host-egress-lease.ts) owns the dial
and both stream directions after a trusted caller admits a client socket.
The caller supplies an existing execution, command, assignment epoch, host,
store and boot. Recheck the owner before dialing, after connecting and
before each write, including queued writes. Stop at the earlier of the
absolute expiry and the allowed elapsed time. Retire idle connections too.
The [socket checks](../../supervisor/src/__tests__/host-egress-lease.integration.test.ts)
exercise a delayed lookup, owner loss, a time jump and a live stream.

The [CONNECT listener](../../supervisor/src/host-egress-listener.ts) checks
the peer before resolving a destination. On Darwin the
[native verifier](../../supervisor/native/maister-darwin-egress-peer.c)
checks the original monitor's process generation and coalition and matches
the accepted socket to a current descendant. A listener port, shared account
or client-supplied identity is insufficient. Reject inconclusive ownership,
retired listeners and stale clients even when the port is reused. The
[pinned client test](../../supervisor/test/isolation/darwin-codex.test.ts)
uses a temporary launchd job per adapter and a controlled HTTPS origin.
A same-account sibling receives no tunnel for the approved authority.
Connection admission alone does not establish continued ownership after
descriptor transfer. The production host still withholds protected network
access pending installed qualification and a reviewed destination catalogue.

### Internal MCP ownership

The [ACP client](../../supervisor/src/acp-client.ts) passes stdio server
descriptors to the adapter. Its children inherit the adapter's restrictions.
The qualified direct Darwin driver can pair one project `code_delivery`
session with the MAIster `project-run` façade. The installed agent must
explicitly request `platform_mcp: true`. Admission requires the `maister`
grant within the platform and project ceilings and a matching
`projectRunMcp: true` capability on that particular worktree profile.
Omitting the field preserves ordinary offline eligibility only. The
[send check](../../web/lib/execution-host/session-isolation.ts) validates
the live token against the Run, project and agent. The Supervisor matches
the configured HTTPS origin and the exact project binding recorded at
workspace preparation, including source and grant revisions.

The supervisor owns a distinct façade process with the existing Web
authority and an IPC endpoint bound to one verified scope. It reserves
the child with the original command. The adapter receives only the
scoped stdio bridge. It cannot select a Web origin, supply an arbitrary
server command or open a general Web route. Other owners and toolsets
remain outside this admission path.

Allow initialization and tool discovery during setup. Require the exact
applied session, current project or company grant and matching Run or node
attempt for each tool call. Preserve the [façade's tool checks](../../mcp/src/main.ts),
Ask origin and version, media owner and attachment publisher. On Stop,
expiry, assignment change or either owner disappearing, refuse new work,
close the channel and verify retirement of both scopes before release.
An independently declared HTTP MCP server needs its own approved destination.

The [native IPC test](../../supervisor/test/isolation/darwin-protected-mcp.test.ts)
exercises the stdio bridge and the installed workspace façade on a developer
account. It checks Unix peer identity, direct Web denial and the permitted
tool set. Its detached façade is a test process. Product activation requires
the [durable companion owner](../db/execution-isolation.md#protected-mcp-companion-in-sqlite-v34)
and independent proof of retirement after interruption.

### Policy resolution and limits

Resolve the policy in Web using platform, pinned runner, current authority,
workspace and workload restrictions. `required: true` in any applicable layer
requires the native `isolated` class. `launchRun` authorizes the launch.
Only authorized policy writers can set the requirement. Preview and admission
use the same resolver with the class derived on the server.

Omitted fields inherit and a present empty list grants nothing in that field.
A revision-guarded `value: null` clears the local override and advances its
revision. Initial creation requires an expected revision of zero. Subsequent
edits compare the exact stored revision. At admission, capture the intersection
of allowed grants, the tightest limits and the server-derived workspace demand.
Preserve existing approval and tool restrictions. A required effect outside
the intersection refuses before dispatch. A later edit affects new admissions.
Revocation can narrow the authorized operations or stop the existing owner.
The frozen record stays immutable.

- Workspace modes are `none`, `repo_read` and `worktree` in order of
  increasing access. Derive demand from the admitted Run or operation. An
  absent policy workspace restriction inherits the corresponding existing
  owner and host ceiling. Flow `workspaceAccess` values `none`, `read` and
  `write` set the corresponding upper bounds. A workspace-free workload can
  access its private declared input, scratch and output only. A read-only
  checkout pins the intended revision. A writable run can change the assigned
  checkout and only its declared producer files. Context mounts, Git pointer
  and metadata, sealed input and output objects, private integrity manifests,
  unrelated roots and other owners' paths remain protected even if nested
  beneath a writable root. Logical and physical root identities and generation
  must both match at the effect.
- The supervisor retains Git metadata authority. Keep detached checkouts for
  code delivery and Flow work, and exclusive host-private operational branches
  for operational worktrees. Trusted checkpoint and publication owners retain
  separate intents. Git hooks and configuration from the workload cannot run
  in a trusted host operation. Any required project-controlled setup or probe
  must have its own qualified scope before its first effect.
- Begin with `platform?.network ?? "none"` for network and empty optional grant sets when the platform or owner provides no approved grant. Platform settings define an upper ceiling only and never synthesize optional `serviceIds` or `destinationIds` grants on their own: project workloads require explicit approval on the project's isolation policy (bounded by platform and runner ceilings), while projectless company workloads require explicit approval on the assigned runner's isolation policy (bounded by the platform ceiling). When no owner layer approves optional egress, workloads without explicit egress approval narrow to `network: "none"` with empty `serviceIds` and `destinationIds`. When Runner, Project, or lower restriction layers omit `network`, they inherit `platform.network` (defaulting to `"none"` only when `platform` is null or itself omits `network`); lower layers may only narrow the inherited ceiling along `public` → `allowlist` → `none`, and `limitingLayer` attributes the tightest ceiling layer (including `"platform"` when platform set the ceiling). Intersect the ordered network modes `none`, `allowlist` and `public` while keeping `destinationIds` and `serviceIds` strictly intersected across explicitly approved grants in each layer (inheriting `platform.network` never synthesizes destination or service IDs).
  A narrower `allowlist` under a `public` ceiling grants only reviewed
  destination IDs that satisfy every applicable ceiling. An empty destination
  list in `allowlist` prevents all general egress. Reviewed `serviceIds` can
  still grant specific local services. `public` uses no named destination list
  (`destinationIds` stays empty), preserves explicitly owner-approved
  `serviceIds` bounded by platform and runner ceilings, and still denies
  private, metadata, link-local and other reserved endpoints.
  A policy can narrow inherited `public` access with `allowlist` or `none`.
  `none` permits no destination or local service IDs. Deny direct paths.
  Resolve every connection to its actual destination
  and port at connect time and refuse mixed allowed and denied addresses. New
  redirect destinations receive new checks. Routes and active connections are
  bound to the execution, boot and finite expiry. A supported client uses a
  constrained route with end-to-end TLS and existing authentication.
  A client compatibility check uses a single test authority under
  `.invalid`, a private test CA and one fixed loopback HTTPS origin. Only
  the test listener is reachable by the client. Observe the CONNECT
  authority, the TLS request and the streamed ACP result independently.
  Refuse any other authority without opening a connection. Keep general
  network access disabled for this test. Client compatibility alone cannot
  prove that the listener belongs to one execution. A production route
  also needs owner separation, revocation of active streams and protection
  against stale listener reuse.
- Grant fields are `destinationIds`, `serviceIds`, `toolIds`, `mcpIds`,
  `readOnlyRootIds` and `writableRootIds`. Each permits up to 32 distinct
  approved refs of 1–128 characters. The first character is ASCII
  alphanumeric. Later characters may also include underscore, dot, colon or
  hyphen. Optional refs start empty and can be selected only from approved
  grants under the applicable ceilings. The trusted host resolves owner-scoped
  references. There are no implicit optional file roots, listeners or shared
  caches. Raw paths, raw
  Docker and extra or unsupported fields refuse. Test 32 and 33 entries, 128
  and 129 characters, zero entries and duplicate refs.
- Numerical limits use positive integer `timeoutMs`, `memoryBytes`,
  `processes` and `cpuMillicores`. The initial default ceilings are one
  hour, 1 GiB, 128 processes and 1,000 millicores. Encoding maxima are
  86,400,000 ms, 68,719,476,736 bytes, 4,096 processes and 64,000 millicores.
  Each field rejects zero and its maximum plus one. The ceiling defaults
  bound requested resources. `hardLimits` names the subset of `memoryBytes`,
  `processes` and `cpuMillicores` requiring hard enforcement in addition to
  the mandatory finite local deadline. Omission contributes no new hard limits.
  Union the applicable requirements and apply the tightest configured value
  for each named field. An unsupported required hard bound refuses before an
  effect.
- Limit each canonical restriction and effective policy to 16,384 UTF-8 bytes
  and the existing task
  settings snapshot to 128 KiB. Distinguish policy, Web create intent and host
  request digests from current delivery authorization. The exact control
  shapes and framing limits are owned by the
  [host contract](../api/execution-isolation.schema.yaml) and
  [existing operation catalog](../../runtime/execution-host-operations.json).

### Native application and public evidence

The macOS service qualifies an independent scope under its actual launchd
identity, a restrictive per-workload Seatbelt profile and a monitor that
observes descendants beyond the original process group. macOS can claim only
the process and filesystem boundaries it proves. PID and IPC namespace
separation or hard resource quotas require independent evidence. Linux
qualification uses the installed workload identity, verified cgroup v2
delegation and private user, mount, PID, IPC, UTS and network namespaces, with
private procfs, no privilege escalation, no nested user namespaces and dropped
capabilities. Trusted toolchains are read-only. Cache scope includes project,
tool family and trust level, with a clean per-Run cache when safe sharing cannot
be established. Owner-scoped listeners expire with their grants.

Negotiate the optional `execution.isolation.v1` capability only for a compatible
driver and operation. Keep the legacy operation variant available to eligible
legacy callers. For protected execution require matching store, boot, build, OS,
driver, declared workload support, and current direct evidence or active enrolled
delivery lease. Match the intent and applied proof against the negotiated
`capabilityDigest`. Compose output verification and operational capabilities
independently. A requested state can appear at admission. The verified state
requires checked applied proof. An authorized viewer sees a bounded class, OS,
workspace, status
(`requested`, `verified`, `unavailable` or `unverified`), limiting layer
and safe action. Retirement has its own state, including `held`. Use the
authorized Run snapshot and SSE replay and recheck disclosure on reconnect.
Keep private paths, process handles, policy bodies and snapshots out of public
payloads, logs and metrics. Existing authorized transcript and review
channels retain their own contracts.

The [Run snapshot](../../web/app/api/runs/[runId]/isolation/route.ts)
at `GET /api/runs/{runId}/isolation` uses the Run inspector's viewer checks
before and after reading the projection and returns a private, non-cacheable
response. Alongside `isolation`, `canRetryVerification` reports the viewer's
current recovery permission. The POST enforces this permission independently.
If a retry is refused, the inspector rechecks read access before showing proof.
Slot aliases are stable within a Run. A prior unretired assignment
continues to show a hold even when the current assignment changes. Missing
proof cannot turn a legacy slot into a verified one. When a held scope on
`/runs/{runId}` surfaces `action: "retry_verification"` (Flow and agent Runs;
`/scratch-runs/{runId}` does not mount the isolation inspector), an authorized
operator with recovery authority (`recoverRun` / `assignments:recover`) can
request an immediate bounded verification lookup against the original held host
and store via `POST /api/runs/{runId}/isolation/retry-verification`, receiving
the refreshed `{ isolation }` projection without acquiring contended Run locks
or deleting unverified scopes. Before lookup and again before returning the
result, Web checks read and recovery authority in separate transactions
with a 500 ms lock timeout. It holds no reader lock during host I/O.
A contended authority check returns 503 (`isolation_verification_busy`)
without the projection. A lost action grant requires a fresh authorized GET.

The inspector subscribes with `isolation=1` on the existing streams.
The manager appends `execution.isolation_changed` for binding transitions
and wakes the shared inspector after commit. Recovery that only holds a
binding lock sends the inspector wake without acquiring a contended Run
lock. Both paths invalidate the authorized snapshot. On reconnect read
again, ignore older reads that finish late, and remove displayed evidence
when access is refused. Returning to a hidden browser tab requires a new
authorized read before showing proof or recovery controls. A terminal Run
can still await native retirement. The [assignment card](../screens/specialist-assignments.md)
follows outstanding scopes on one stream and clears pending feedback when
an authorized update confirms retirement.

### Direct Darwin developer qualification

The [developer checks](../supervisor.md#offline-session-isolation-on-darwin)
use a deterministic ACP adapter, a pinned executable, a linked Git worktree
and a no-network Seatbelt profile. The [native session test](../../supervisor/test/isolation/darwin-offline-http.test.ts)
exercises admission, Stop during startup and checkpoint recovery across
supervisor boots. The [Web recovery test](../../web/test-support/darwin-isolation/owned-session.native.mts)
starts with an assigned Run, loses the create response and checks the
review diff through the selected host. The [board test](../../web/test-support/darwin-isolation/board.native.mts)
starts at the authenticated launch options and task routes. Archiving after
Review preserves the reviewed Git tree with the selected base as its parent.
The preservation receipt authorizes release of that checkout and its Git
registration. A replay must leave the archive, source refs and dirty sibling
worktree unchanged. A checkpoint that requires an active Run is refused in
Review. Local-only promotion is unavailable for this addressed workspace.
For a separate clean checkout with a precommitted source, manual merge
publication uses the reviewed head, fingerprint and old target commit.
After verified retirement the assigned supervisor updates the approved
target exactly once. The test uses a temporary local Git repository.
It does not authorize committing a dirty agent worktree.
Both Web tests require the original command receipt after the terminal event
acknowledgement to confirm retirement independently of the Run result.
The installed service, other transports and external network access need
independent qualification.

After native registration the [release gate](../../supervisor/src/darwin-owned-scope.ts)
rechecks the private configuration and approved skill contents. No asynchronous
work may separate the final check of the admitted assignment, materialization
and registered receipt from the release write. If the files change or the
assignment is withdrawn during verification, retire the scope without
starting the adapter. The [developer test](../../supervisor/test/isolation/darwin-owned-environment.test.ts)
uses an approved skill view. The current Web path still refuses package skills.

### Offline Flow repair qualification

The [repair check](../../web/test-support/darwin-isolation/repair.native.mts)
starts with a user-authorized task and a pinned
Flow containing one `ai_coding` node on the default Codex session. A retained
Run selects exactly one source authority by Run kind. The current assignment,
project, source revision, runner, policy and checkout must match at preparation
and delivery. A stale or missing source refuses the operation. The agent and
Flow authorities cannot substitute for each other.

The base repair fixture uses no network, provider reference, custom environment,
setup, commands, hooks, package skills or MCP. Separate tests cover probes,
setup, checks and CLI actions. A Flow without a capability bundle
receives no companion files. A supplied bundle must contain both immutable
capability files for its own node attempt. The child may read those two files
only. No parent listing, sibling access or write is granted. The
[producer test](../../supervisor/test/isolation/darwin-output-producers.test.ts)
uses one private linked checkout and two exact output paths. The same
native worker edits the checkout and writes the outputs. The host verifies
retirement before sealing each revision. A capability bundle and producer
outputs in the same protected ACP session remain unsupported.

The first turn leaves the declared worktree file absent. The normal output
reader must observe that failure before the corrective turn edits the file.
The reader then verifies the actual bytes in the same checkout and attempt.
Live reuse keeps the applied incarnation. Resume retains the handle and needs
a new applied incarnation. Only an explicit fresh-session policy can select
a new handle with an empty private home. Each mode requires distinct native
evidence and eventual retirement of every started scope.

The resume case also requires a repository change. Before the first session
starts, the host captures one Git checkpoint for the active node attempt.
Its private ref records the original base and tree. The host receipt must
match the Web command, owner and generation. Both `changes_missing` and
`file_missing` are present before correction. Resuming the ACP session
retains that Git checkpoint without restoring or replacing it.

Before issuing a successor create, Web checks the original supervisor's
receipt outside the Run transaction. It then rechecks the slot under the
current owner lock. A pending, leased or contradictory observation never
releases the slot. A refused resume can leave an exit record with no ACP
handle. That record cannot own an applied binding or receive a prompt.
The [checkpoint fixture](../../web/test-support/darwin-isolation/checkpoint.mts)
observes the actual receipt lookup before the next create. The
[restart fixture](../../web/test-support/darwin-isolation/compaction.mts)
checks the independent recovery of an acknowledged receipt after the
supervisor compacted it and the Web transaction failed.

### Linux workload view

The Linux developer harness targets an offline linked checkout in the
delegated workload service. It must refuse the host root, Git administration
directories, nested repositories, links to other objects and unsupported
grants. The trusted workspace owner supplies the checkout, generation,
read-only overlays and individual producer files. A private input and
producer cannot share an inode or expose their parent directories. The
launcher checks the physical view again after Bubblewrap has mounted it.
The workload cannot supply paths, mount options or its own environment.

The private worker sends readiness only after checking namespace separation,
effective privileges, the mounted identities and access modes. The service
verifies the assignment, current workspace generation and cgroup limits and
records the scope before acknowledging release. A failed check leaves no
permission to start. The cgroup must be empty before cleanup. Portable
filesystem and request tests cannot qualify the kernel or the installed
service. This harness advertises no runtime capability.

[ADR-258](../decisions/adr-258.md) defines a protected conversation workload. The supervisor enforces a fresh session, zero tools, no native delegation, an empty workspace and a provider-only network policy. Unmediated tool activity stops the session. Eligibility requires purpose-specific proof from an installed supervisor. The existing offline probes confer no conversation capability.

## Expectations

- **ISO-01:** Only the trusted host client may use protected manager and connector operations. A workload cannot inherit a usable control descriptor or access another owner.
- **ISO-02:** The resolver refuses a required grant above any applicable ceiling. A valid narrower revision changes the decision at the next admission.
- **ISO-03:** Fresh and populated upgrades preserve earlier identities and active owners in both stores. Historical execution lacking applied proof stays visibly unverified.
- **ISO-04:** A source-pending request and its promoted Run retain one authorized decision per protected slot across identical retries.
- **ISO-05:** The installed driver owns the registered scope before untrusted execution and enforces its declared process and file restrictions without interrupting siblings.
- **ISO-06:** Only the assigned checkout changes. The authorized diff, protected Git identities and exclusive operational branch match their respective intents.
- **ISO-07:** A permitted destination observes the expected request and a denied endpoint observes zero. The host closes active connections on expiry or revocation.
- **ISO-08:** A supported adapter completes a streamed turn and an authorized MCP action without general Web access. Stdio descendants inherit the same network boundary. A separate trusted façade may receive only its existing scoped Web access.
- **ISO-09:** An addressed Flow command publishes only its verified bounded result and sealed output. Cancellation retains the owner until its tree has retired.
- **ISO-10:** Pre-Run setup or probing has an operation owner. Retry, including after a lost reply, uses the retained request and cannot duplicate an accepted effect.
- **ISO-11:** An authorized board viewer can distinguish requested, applied, refused, held and historical legacy executions after reload and SSE replay.
- **ISO-12:** Tools, caches and local listeners honor the declared owner and lifetime. A sibling or expired lease gains no access.

## Edge cases

| Requirement | Condition and effect | Recovery owner |
| --- | --- | --- |
| **EDGE-ISO-13:** Detached descendant after stop or restart | Observe the exact native scope before outer cleanup. Exited leader, absent original group, closed pipe, expired lease or restarted supervisor is insufficient. A surviving or unverifiable scope keeps the resource held. | Supervisor recovery verifies positive retirement under the original store. Web retains the path and slot until settlement. |
| **EDGE-ISO-14:** Revision or preview race | Exactly one writer commits the expected revision. Clear advances the revision through a tombstone. Re-setting equal content cannot validate a stale token. Return conflict or `launch_settings_changed` with no new admission effect. | Authorized editor reloads committed settings. Launcher obtains a fresh preview. |
| **EDGE-ISO-15:** Receipt divergence or loss | Check event-first, ACK-first and lost-201 forms against one incarnation. A missing, contradictory, stale or wrong-target applied record authorizes zero prompts. | Reconcile the original command and retain physical ownership until proven retirement. |
| **EDGE-ISO-16:** Qualification changed before dispatch | Old boot, wrong store, incompatible driver, absent capability or expired lease refuses protection with the safe `isolation_unavailable` precondition or applicable executor-unavailable status. A permitted legacy control can still run. | Placement and delivery refresh current capability evidence. An accepted protected request keeps its required class. |
| **EDGE-ISO-17:** Required unguarded companion | Preflight all required processes before the first script and recheck at the actual effect. An unsupported required helper, probe, setup or command leaves its marker absent and starts no adapter. | The launch owner reports unavailable isolation. Qualification can enable that specific class. |
| **EDGE-ISO-18:** Physical workspace or Git identity drift | A replaced or aliased root, sibling runtime object or concurrent ref change cannot redirect writes or dispose another owner's resources. Refuse promotion from `refs/heads/maister-op/{runId}` with `operational_delivery_forbidden`. Trusted Git writers check expected old and new OIDs under existing lock order. | Host reconciles by observation. Remove only an attributable ref still at the expected head. Keep unexplained changes held for review. |
| **EDGE-ISO-19:** Correction, output verification or restore interrupted | Recover the existing prompt or verification owner. Confine producer access to assigned `MAISTER_PLAN_DOCUMENT_FILE` and `MAISTER_PLAN_REVIEW_FILE`. A missing required file under `report_all` may be repaired. Seal a new revision only after verification and preserve the prior object. Refuse stale restore and unapproved fresh-session substitution. | Prompt and output readers reconcile original ordinals and host receipts. Human Gate preserves the existing engine 3.18.0 compatibility rules for omitted `sessionPolicy`. |
| **EDGE-ISO-20:** Installation evidence mismatched | Rejected artifact, changed driver or wrong service identity forbids a positive installation claim. Install smoke leaves the physical two-machine journey open. | Qualification owner matches package digest, actual account, OS build, policy, observed diff and completed retirement for each supported target. |
| **EDGE-ISO-21:** External authority revoked, replaced or replayed | Reauthorize every receipt lookup and replay. An old epoch cannot reattach or disclose private evidence. A duplicate converges on its native effect. Continue refusing unmanaged external worktrees with `external_workspace_review_required`. | The external owner applies existing conflict and concealed denial rules. Native command recovery accounts for an accepted earlier effect. |
| **EDGE-ISO-22:** Integrity uncertain or retirement unknown | Indeterminate integrity blocks acceptance. Attributable modifications follow quarantine rules. Unproved retirement holds the physical resource. A disposal failure cannot rewrite an accepted result, and late authorized object events can still project. | The operational integrity and disposition owners reconcile V3 observations, diagnostic archive and disposal receipts independently. |
| **EDGE-ISO-23:** Missing company scope | A project-only grant, missing offer or binding, stale acknowledgement or revoked authority refuses a company workload before effect. Triager and its successor Flow place independently. | Company placement resolves the current company grant and lease. Project placement resolves any downstream project Flow. |
| **EDGE-ISO-24:** Old writer, compaction or rollback | An old writer cannot omit required protection. Disable new protected admissions for rollback while retaining a capable drain worker, the writer floor and existing obligations. A tombstone retains public history but cannot recreate a usable binding. | Storage and recovery owners reconcile the original epoch through restart and compaction and preserve unresolved holds. |

Use authorization and concealment statuses already owned by each route. Map a
refused required grant to `access_exceeds_ceiling` and the applicable safe
launch reason. Distinguish a definite precondition conflict from an ambiguous
executor failure after acceptance. Recovery of the latter is a receipt read
under the original owner, never an unguarded replacement.

## Linked artifacts

- [ADR-253, assigned execution ownership](../decisions/adr-253.md)

- [Traceability matrix](execution-isolation-traceability.md) and [plan tasks](../../.ai-factory/plans/codex-multihost-agent-isolation.md#tasks)
- [Execution hosts](execution-hosts.md), [outbound delivery](execution-host-channel.md), [placement](execution-host-placement.md) and [workspaces](workspaces.md)
- [Task launch admission](task-launch-admission.md), [execution prompt lifecycle](execution-prompt-lifecycle.md) and [runtime objects](execution-runtime-objects.md)
- [Remote project workloads](remote-project-workloads.md), [operational integrity](remote-operational-integrity.md) and [company execution authority](remote-operational-company.md)
- [AI output repair](ai-output-repair.md), [workspace output verification](ai-output-verification.md) and [rework session selection](rework-session-selection.md)
- [Web API](../api/web.openapi.yaml), [supervisor API](../api/supervisor.openapi.yaml), [host channel](../api/execution-host-channel.openapi.yaml) and [Web Run events](../api/async/web-runs.asyncapi.yaml)
- [Error taxonomy](../error-taxonomy.md) and [test infrastructure](test-infrastructure.md)
- [Task intent](../../web/lib/tasks/launch-intent.ts), [launch worker](../../web/lib/tasks/launch-worker.ts), [agent launch](../../web/lib/agents/launch.ts), [operation demand](../../web/lib/execution-host/operation-demand.ts), [owned create](../../web/lib/execution-host/owned-session-create.ts), [host spawn](../../supervisor/src/spawn.ts) and [process ownership](../../supervisor/src/session-process-ownership.ts)
