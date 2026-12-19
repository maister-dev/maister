# Remote project channel parity

**Status:** Implemented locally ([ADR-246](../decisions/adr-246.md)). Profile intersection, assignment-based recovery, receipt routing and negotiated command fault isolation are implemented locally; the [acceptance matrix](remote-project-execution-traceability.md) tracks remaining installed and physical qualification.

## Purpose

An enrolled workload must be able to carry the operations its assigned graph requires. Web decides admission. The connector owns delivery on one authenticated WSS or HTTPS polling lease. The workload accepts commands, reports physical evidence and stores private runtime bytes. Direct transport remains available for its existing scope.

## Domain entities

A delivery generation identifies a live channel. An assignment epoch identifies the Run owner. A workspace handle and generation identify a physical allocation. A command ID, kind, owner and request digest identify one effect. A retained claim is an independent, short-lived authorization against that allocation. See the [current ERDs](../db/README.md) and [storage contract](../database-schema.md#remote-project-execution).

## State machine

These are logical transitions. The persisted owners retain their own states.

```mermaid
stateDiagram-v2
    [*] --> Reserved
    Reserved --> Refused: missing mandatory operation
    Reserved --> Issued: authority checked
    Issued --> Uncertain: reply lost
    Issued --> Accepted: durable receipt
    Issued --> Rejected: definitive refusal or 409 FENCED
    Uncertain --> Accepted: owner confirms
    Uncertain --> Issued: proven unsent and still eligible
    Uncertain --> Rejected: receipt lookup confirms rejection or fencing
    Accepted --> Applied: project exact terminal evidence
    Accepted --> Quarantined: turn_lost or terminal refusal before application
    Applied --> Retired: two-sided acknowledgement
    Refused --> [*]
    Rejected --> [*]
    Quarantined --> [*]
    Retired --> [*]
```

## Process flows

This sequence shows the decision and evidence at each boundary.

```mermaid
sequenceDiagram
    participant W as Web owner
    participant D as Delivering replica
    participant H as Workload via connector
    W->>W: Commit command and immutable inputs
    W->>D: Lease and command ID
    D->>D: Recheck assignment or retained claim
    D->>H: Validated variant with digest
    H->>H: Record acceptance before effect
    alt Reply lost
        D->>H: Look up original receipt
    else Confirmed
        H-->>D: Correlated outcome
    end
    H-->>W: Replay ordered terminal evidence
    W->>W: Apply once and retain dependent holds
    W-->>H: Acknowledge then retire
```

### Negotiation

The [operation catalog](../../runtime/execution-host-operations.json) links each workload token to its method. The connector and workload must share a wire version. An unknown token cannot grant a method. For example, HTTPS polling needs the ledger and upload subprofiles plus `uploadRuntimeObject` before either side can use multi-window upload. An older supervisor with only single-window upload keeps that operation. Web rechecks the offer at activation because a different build can own the second request. The connector also checks the reply against its offer before handing commands to the workload.

### Admission and re-entry

Web derives mandatory operations from the accepted Flow revision, including retries, rework targets, mutation checks, form consumers, required MCP distribution and publication or wait nodes. Match each named session and runner-bearing consensus slot to its resolved runner. Only a single implicit default can omit the mapping. A missing review action such as log reading affects that action alone. A missing checkpoint method or version excludes the host before the first effect.

Admission locks the enrollment before the host row to serialize with handover and disconnect. It rechecks the applied grant, active profile, observation, runner revision and successful smoke digest under the scheduler lock. Selection records the demand and runner digests. A replacement session must independently qualify the same demand. A retained Run uses its pinned revision and recorded sessions, including when it has no task reservation. Failure leaves the existing owner and command history intact. Already attempted deliveries follow receipt reconciliation.

### Ownership while disconnected

Choose the receipt family from the validated command. Ordinary session commands, Flow publication, parked HEAD observation and unclaimed handle release use `/commands/{id}`. Stage C Git, preparation and claimed workspace operations use `/v1/commands/{id}`. The project-only owner has its own lookup. Receipt discovery never grants permission to resend. Expiry and a failed local IPC reply leave an outstanding effect unresolved until the original store proves its state.

Peers that negotiate `delivery.command-outcome.v1` can report a correlated 503 on either channel. Web verifies session, operation, correlation and command identity. A local admission refusal before dispatch carries `not_sent` and `workload_admission_refused`. A lost reply after possible dispatch carries `unknown` and `effect_unconfirmed`. Web retains the original holds and checks the original receipt before another delivery. Invalid framing and lost channel authority remain fatal. Peers without the capability keep the prior disconnect semantics.

Freeze mandatory operations from the pinned graph, named runners and protected inputs. Optional steering can remain unavailable. Validate a new method and its variant on both sides of each mode. The control cap includes framing. Count connector and workload offers, including Scratch’s `delivery.object-upload.multi-window.v2`, against the 128-token limit. Large Run uploads use negotiated host windows, while reads pin generation, representation digest and ETag across sequential ranges of at most 8 MiB. Recheck the reader before every disclosure. Project and registration transfers use the separate [project window contract](../api/remote-project-execution.schema.yaml) on either channel. Keep their bytes out of Run relays. Resolve recovery by the assignment host even if the default transport does not implement its methods.

The `sendWorkspaceGitCommand` ledger relay requires `workspace.git.v1` and an active driver on the original assignment. Store only the command identifier in the relay. Web reconstructs the request with the recorded handle and generation. The supervisor pins the exact Git commit in the private SQLite receipt before publishing its ref. Reconciliation checks that commit as well as the tree. A matching tree with a different parent cannot authorize a reset. A legacy checkpoint without a commit witness remains readable as historical evidence and cannot authorize a restore. The private commit stays outside the wire result.

Placement and traversal use the same checkpoint targets. A mutation gate additionally needs `getWorkspaceDiff`. Before any action the leased driver records the checkpoint once on the pending attempt. A late terminal result wakes the original attempt even when no session has started. Gates-only returns inherit the last executable visit's verified checkpoint. A missing or substituted witness blocks the policy. Rewind restores captured changes, while `fresh-attempt` requires the original parent tree and verifies the cleaned result against it. `must_touch` uses the node range and `must_not_touch` uses cumulative restrictions at the same worktree tree.

The workspace reader binds the historical preparation assignment, host and store, Run and project, generation, base, source revision and current outbound grant. A released assignment can identify a retained checkout for reads. Diff and summary use the same prior review and last-node range selectors. A checkpoint range requires a successful matching command for that handle and generation. Check the owner again on receipt and after fetching sealed bytes. Discard results after a source change. Review fingerprints and summaries are optional negotiated reads on WSS and HTTPS-poll.

WSS and HTTPS-poll carry an object reference for a witnessed file of up to 25 MiB. The host seals a private preview for five minutes. Web checks the owner and the viewer before each range and again before disclosure. Expired previews enter the normal object sweep. Direct peers keep their single digest-verified response up to 8 MiB.

A new attachment requires the original pending intent, assignment epoch, current producer authority and an applied binding at outbound dispatch. Only its reserved object ID travels between replicas. The control plane rechecks the original user, the Run-bound publisher token and turn, or the Flow driver lease and running attempt. The pending source records the token identifier and owner or the driver token digest. These fields stay in the control plane. A missing or superseded producer cannot issue a delayed capture. Replaying an available publication reads the existing seal under current viewer policy. After release, only an authorized user can initiate a capture with an independent retained claim. A producer token or an old driver lease cannot authorize it.

For CLI and check nodes with nonvisual file outputs, placement requires `workspace.artifacts.v1`. Each workload declaration freezes the IDs and paths. The attempt command carries only their ordered keys. The Supervisor exposes the attempt directory through `dirname "$MAISTER_OUTPUT_FILE"`, isolates package assets from that directory and waits for process retirement. It verifies each regular file by handle and directory entry before sealing its bytes. A receipt accommodates thirteen files alongside stdout, stderr and structured JSON. Missing, linked or changed files cannot become current. Web matches every seal to its original command and assignment, retains safe failure diagnostics and uses the same execution-object locator for injection, preview and review. An earlier attempt cannot satisfy a new declaration.

Checkpoint and restore without `recovery` require an active driver. A recovery claim additionally requires negotiation of `workspace.git.recovery.v1`. Compare its actor, action, original owner, checkpoint and expected tree under the [M4 guard](../database-schema.md#remote-project-execution). Refuse mismatched variants before dispatch. A verified absent remote ref is explicit null in the required prior-head field. A failed lookup cannot authorize the first push.

WSS and HTTPS-poll negotiate `sendRetainedWorkspaceCommand` with `workspace.retained.v1`. The originating Web replica relays a command UUID. The delivering replica verifies the current physical owner, released assignment, claim and fence before reconstructing a sync, publication, preservation or paired release. An old receipt remains readable after fresh delivery loses authority. An ordinary handle release keeps its session receipt.

Web reads Git status and the exact publication target on the owning Supervisor between two short database transactions. The second transaction checks the same released assignment, handle, workspace generation, source and base, publication policy, user authority and target before reserving the sync command. The Supervisor fetches the pinned target, rechecks the remote before applying the candidate and guards pushes with the observed destination tip.

A conflict resolver owns a separate session assignment on that Supervisor. Outbound admission and recovery require current capability evidence for the active delivery lease, an applied source binding and readiness for the selected runner. The agent must leave a clean verified result. If verification fails, the original preparation receipt identifies the checkout and commit to restore.

Migration 0510 gives retained capture the [same physical fence](../database-schema.md#remote-project-execution) and an object hold. An expired or uncertain claim cannot authorize a new effect and still excludes competing operations. The Supervisor checks the physical owner, store, fence and quiescence before it reads the selected file. The durable receipt pins the complete capture request. Web releases the hold on a matching durable rejection or a proven canonical seal. New publication requires live publisher authority and byte verification. If the publisher loses access after the capture, the worker checks the original object, event and assignment identity, marks the claim failed and leaves the bytes unpublished. Revocation alone never releases the hold. A lost acknowledgement leaves the publication recoverable by its original intent key. Once the delivery window closes, the command worker verifies the canonical sealed object or requests the original outcome with `receiptOnly`. This flag is outside the immutable capture digest. Receipt queries use the pinned physical owner independently of the publisher’s current membership. The host replays a matching receipt or records a durable rejection before any workspace read. A missing reply preserves the hold. Stop fences active producers. A released operator-owned checkout still permits a newly authorized retained capture. Preparation, cleanup and pending captures exclude replacement assignments until the original owner settles them.

After Stop, a late preparation handle goes to cleanup under its original owner. A claimed release consumes the exact preserve result, matching preserve command UUID, claim, quiescence, proof digest and fence. Match verified archive commit and ref or require a null archived commit with positive clean or empty evidence. Verify removal of the owned directory and Git registration. Accept `never_registered` only for a positively identified allocation with no registration. A child can release its own reference only.

## Expectations

- **RPC-01:** Workload profile (`.max(128)`), connector channel, mode (`W`/`H`), and Web lease intersect only implemented operations and subprofiles. Narrow/old peers stay compatible and never advertise unimplemented variants.
- **RPC-02:** One variant-specific authority decision governs issuance, `ledger-control.ts` rehydration (via `execution_command_requests` for redacted kinds), `wss-gateway.recoverLedgerReply` routing (`/commands/{id}` vs `/v1/commands/{id}`), and two-sided receipt retirement.
- **RPC-03:** `recovery.ts` and `workspace-input-authority.ts` run on bound outbound hosts regardless of `configuredSelectedExecutionEndpoint()`. Connector `read-dispatch.ts` preserves post-send uncertainty while isolating negotiated per-operation IPC faults across W/H.
- **RPC-04:** The shared demand compiler and Scratch capability decision compile exact mandatory operations (including Git checkpoints, `sessionRunners`, consensus, publication, waits) once and enforce the identical predicate across preview, Auto, pin, claim, first effect, and `assignments.ts` re-entry.
- **RPC-05:** `sendWorkspaceGitCommand` delivers `workspace.checkpoint`/`workspace.restore` across W/H under driver/epoch/generation/tree verification with `/v1` receipts and projector CAS.
- **RPC-06:** Retry rewind, non-keep rework targets, `fresh-attempt`, and `must_touch`/`must_not_touch` gates consume verified host checkpoint proof with zero implicit keep on missing evidence.
- **RPC-07:** One scoped reader serves status, diff, log, review fingerprint, and change summary across active and retained host workspaces, rechecking owner and source on reply.
- **RPC-08:** Bounded worktree file listing, change previews, media reads, and idempotent sealed attachment capture enforce viewer/capture authority and bounded verified transfers.
- **RPC-09:** Nonvisual `produces.path` declarations seal directly from B's attempt output root with regular-file, symlink, race, size, and SHA-256 verification without Web `stat`.
- **RPC-10:** RSC, browser, REST, and MCP readers enforce live source/destination grants, canonical event span completeness, and retained object holds past workspace disposal.
- **RPC-11:** Retained `workspace.sync`/`publish`/`preserve`/claimed `release` enforce monotonic cross-kind fences (`guard_retained_workspace_*`). `workspace-stop.ts` and `guard_addressed_stop_*` fence project Flows, Scratch and delivery agents, including children. The urgent `stopWorkspacePreparation` control reuses the exact prepare or materialize request. The supervisor records cancellation before replying, returns an existing checkout for cleanup, and removes only the recorded staging directory. The original terminal event resolves transport uncertainty in `workspace-prepare-projector.ts`. Scratch retains its dialog settlement.
- **RPC-12:** Retained sync/resolver and archival/clean/empty/read-only disposal require verified quiescence, positive host removal + Git registration proof, and single-owner recovery.

## Edge cases

- **EDGE-RPC-01:** An old workload behind an upgraded connector or a missing polling subprofile fails required demand with `PRECONDITION` before allocation.
- **EDGE-RPC-02:** On a lost receipt, return `effect_unconfirmed` and let the next Web owner reconcile the original digest. Disallow replay of a changed request.
- **EDGE-RPC-03:** After a downgrade, recheck the pin inside admission and release only the losing reservation. Return `PRECONDITION`.
- **EDGE-RPC-04:** An absent or forged Git checkpoint blocks restore and mutation checks with `PRECONDITION`. Query the original command for a dropped reply.
- **EDGE-RPC-05:** A generation change or access revocation during a range read terminates disclosure with `source_access_revoked` and discards the partial result.
- **EDGE-RPC-06:** A missing, symlinked or changed declared output fails verification with `PRECONDITION`. An earlier attempt's file cannot satisfy it.
- **EDGE-RPC-07:** Stop after accepted preparation must still reconcile the handle. Reject a competing publication using a preservation fence with `CONFLICT`.
- **EDGE-RPC-08:** A missing directory, remaining Git registration or live child hold prevents a positive removal verdict. Keep cleanup pending with `effect_unconfirmed`.

## Linked artifacts

[Lease](execution-host-channel.md) · [Events](execution-event-plane.md) · [Objects](execution-runtime-objects.md) · [AI output verification](ai-output-verification.md) · [Assignment client](../../web/lib/execution-host/client.ts) · [Gateway](../../web/lib/execution-host/transports/wss-gateway.ts) · [Error taxonomy](../error-taxonomy.md) · [Channel](../api/execution-host-channel.openapi.yaml) · [Web](../api/web.openapi.yaml)
