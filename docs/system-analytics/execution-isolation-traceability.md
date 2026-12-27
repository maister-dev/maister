# Execution isolation traceability

**Implemented 8 of 24 requirements.** This matrix connects the
[execution isolation design](execution-isolation.md) to the
[acceptance map](../../.ai-factory/plans/codex-multihost-agent-isolation.md#acceptance-map-for-the-specification),
[owning tasks](../../.ai-factory/plans/codex-multihost-agent-isolation.md#tasks)
and each primary test. Contract links lead to the requirement and its
worked example. Each test checks the observable effect at its authoritative
boundary. Retained receipts correlate effects with their owner and epoch.
Native qualification also requires independent observation. An implemented
Web contract does not enable a workload or qualify a host. Planned rows
may have partial evidence in the implementation plan.

| ID | Contract | Tasks | Primary test | Status |
| --- | --- | --- | --- | --- |
| ISO-01 | [Trusted control traffic](execution-isolation.md#expectations) · [example](execution-isolation.md#board-launch-and-refusal) | T01, T03, T13 | `IT-ISO-01` · Host. Positive trusted client and negative workload reachability for control sockets, state, inherited descriptors and other owners on each transport. | Planned |
| ISO-02 | [Ceiling and edits](execution-isolation.md#expectations) · [example](execution-isolation.md#policy-resolution-and-limits) | T02, T10, T12a | `IT-ISO-02` · Web. Resolve inherited, empty and narrower values in a real preview and admission. Refusal records no reservation or dispatch. | Implemented |
| ISO-03 | [Populated upgrade](execution-isolation.md#expectations) | T03a, T09, T11, T38 | `IT-ISO-03` · Stores. Fresh PostgreSQL and SQLite plus populated upgrades and reopen. Compare identities, outstanding obligations and unverified legacy projection. | Planned |
| ISO-04 | [Frozen request and slot](execution-isolation.md#expectations) · [example](execution-isolation.md#board-launch-and-refusal) | T15, T33 | `IT-ISO-04` · Web. Promote a source-pending request under racing settings, exercise duplicate keys and a standalone launch. Read the committed per-slot capture and count host effects. | Implemented |
| ISO-05 | [Native scope and file protection](execution-isolation.md#expectations) · [example](execution-isolation.md#native-application-and-public-evidence) | T05, T06, T14, T25, T26 | `IT-ISO-05` · Native Mac / Native Linux. Use a real process to edit the assigned checkout. Observe the installed identity, permitted tool, denied file and process access and surviving sibling independently. | Planned |
| ISO-06 | [Checkout and Git attribution](execution-isolation.md#expectations) · [example](execution-isolation.md#board-launch-and-refusal) | T07, T31 | `IT-ISO-06` · Host. Read the diff from the assigned host. Compare protected metadata and both fixture refs before and after. | Implemented |
| ISO-07 | [Destination and route lifetime](execution-isolation.md#expectations) · [example](execution-isolation.md#policy-resolution-and-limits) | T17, T20, T27 | `IT-ISO-07` · Native Mac / Native Linux. Controlled allowed and denied endpoints record connections for offline and permitted modes, DNS and redirect changes and closure during a live stream. | Planned |
| ISO-08 | [Streamed ACP and scoped MCP](execution-isolation.md#expectations) · [example](execution-isolation.md#commands-and-independent-authorities) | T18, T19 | `IT-ISO-08` · MCP. Run the real adapter with a controlled endpoint, permitted and denied MCP calls, a stdio descendant and a declared HTTP MCP route. Check which process can reach Web. | Planned |
| ISO-09 | [Addressed commands and sealed output](execution-isolation.md#expectations) · [example](execution-isolation.md#commands-and-independent-authorities) | T29 | `IT-ISO-09` · Host. Run a real project command. Verify exact output bytes, bounded streams and sealed objects at the host, then observe retirement after cancellation. | Implemented |
| ISO-10 | [Pre-Run receipt ownership](execution-isolation.md#expectations) · [example](execution-isolation.md#commands-and-independent-authorities) | T30 | `IT-ISO-10` · Stores. Drop a reply after a real fixture install commits. Reopen the store and count the install effect and receipt. Check that an ambiguous outcome retains its owner. | Planned |
| ISO-11 | [Authorized Run history and SSE](execution-isolation.md#expectations) · [example](execution-isolation.md#board-launch-and-refusal) | T21, T39 | `E2E-ISO-11` · UI. Use the authenticated board and Run inspector for requested, verified, refused, held and historical rows across reload, reconnect and role revocation. Check EN/RU, focus and bounded payload. | Implemented |
| ISO-12 | [Toolchain, cache and listener scope](execution-isolation.md#expectations) · [example](execution-isolation.md#native-application-and-public-evidence) | T32 | `IT-ISO-12` · Native Mac / Native Linux. Observe read-only tools, scoped cache and a permitted listener. Deny a sibling and an expired or revoked grant. Confirm teardown. | Planned |
| EDGE-ISO-13 | [Retirement with surviving descendants](execution-isolation.md#edge-cases) · [example](execution-isolation.md#lost-reply-checkpoint-and-re-entry) | T08, T27, T37 | `IT-EDGE-ISO-13` · Host. Observe a detached descendant before outer teardown under lost monitor, cancel and restart. Verify the hold and later positive retirement independently. | Planned |
| EDGE-ISO-14 | [Revision and stale preview races](execution-isolation.md#edge-cases) · [example](execution-isolation.md#board-launch-and-refusal) | T10, T12a, T15 | `IT-EDGE-ISO-14` · Stores. Race two SQL writers with controlled barriers. Clear and re-set the same value. An older token refuses with no new admission effect. | Implemented |
| EDGE-ISO-15 | [Proof divergence and lost reply](execution-isolation.md#edge-cases) · [example](execution-isolation.md#lost-reply-checkpoint-and-re-entry) | T03, T15, T37 | `IT-EDGE-ISO-15` · Web. Use event-first, ACK-first and lost-201 delivery through the projector and receipt reader. Compare incarnation counts and observed prompt effects. | Implemented |
| EDGE-ISO-16 | [Stale delivery or incompatible peer](execution-isolation.md#edge-cases) · [example](execution-isolation.md#board-launch-and-refusal) | T12, T23 | `IT-EDGE-ISO-16` · Matrix. Use local direct, addressed direct, WSS and HTTPS poll controls. Vary boot, driver, method token and lease between selection and effect. Observe zero protected creates and one permitted legacy create on the selected host. See [delivery evidence](#delivery-evidence) for the separate replay boundary. | Planned |
| EDGE-ISO-17 | [Unqualified companion refusal](execution-isolation.md#edge-cases) · [example](execution-isolation.md#commands-and-independent-authorities) | T14a, T29, T30 | `IT-EDGE-ISO-17` · Web. Real script and adapter markers show zero effects across unqualified helpers, probes, setup and commands. A pre-provisioned control reaches the gate. | Planned |
| EDGE-ISO-18 | [Physical roots and ref races](execution-isolation.md#edge-cases) · [example](execution-isolation.md#board-launch-and-refusal) | T07, T14, T26, T31 | `IT-EDGE-ISO-18` · Host. Race real Git and filesystem effects against root substitution, a sibling object and a concurrent legitimate ref update. Confirm the peer path, object and OIDs survive. | Planned |
| EDGE-ISO-19 | [Corrective execution and verification](execution-isolation.md#edge-cases) · [example](execution-isolation.md#lost-reply-checkpoint-and-re-entry) | T16, T20, T28, T37 | `IT-EDGE-ISO-19` · Web with real Host. Run each correction mode on a real supervisor. Drop a verification reply and compare prompt ordinal, HOME and workspace ownership and prior sealed-object readback. | Planned |
| EDGE-ISO-20 | [Exact installed and physical journey](execution-isolation.md#edge-cases) · [example](execution-isolation.md#board-launch-and-refusal) | T02a, T04, T22, T23, T24, T25, T28, T40 | `QL-EDGE-ISO-20` · Native Mac / Native Linux. Match artifact digest, build, service identity and OS. Require the two-machine journey with ineligible C, a reviewer-visible edit and positive retirement. Refuse wrong evidence. | Planned |
| EDGE-ISO-21 | [External replay and revoked access](execution-isolation.md#edge-cases) · [example](execution-isolation.md#commands-and-independent-authorities) | T21, T33, T34 | `IT-EDGE-ISO-21` · Web. Use REST and both external MCP modes with a native receipt, authority rotation and stale epoch. Compare lookup disclosure, replay charges and successor binding. | Planned |
| EDGE-ISO-22 | [Operational integrity and physical disposition](execution-isolation.md#edge-cases) · [example](execution-isolation.md#commands-and-independent-authorities) | T35 | `IT-EDGE-ISO-22` · Web. Direct Darwin exercises indeterminate integrity, attributable change and unknown retirement through V3, terminal result and disposal. Verify dirty archive before release and late evidence afterwards with `IT-ROI-11`. | Implemented |
| EDGE-ISO-23 | [Company and successor Flow authority](execution-isolation.md#edge-cases) · [example](execution-isolation.md#commands-and-independent-authorities) | T36 | `IT-EDGE-ISO-23` · Web. Use separate company and project grants. Place Triager and its downstream Flow independently. Refuse project-only authority, stale acknowledgement and revoked company grant. | Planned |
| EDGE-ISO-24 | [Old writer, compaction and rollback](execution-isolation.md#edge-cases) · [example](execution-isolation.md#lost-reply-checkpoint-and-re-entry) | T11, T37, T38 | `IT-EDGE-ISO-24` · Stores. Use old and current writers on populated stores. Interrupt after host retirement and before compaction. Roll back admission with an unresolved owner and verify public history. | Planned |

## Prerequisite evidence

- **Launch, ownership and delivery.** Reuse `RPC-02` and `RPC-03` for addressed
  receipts and uncertain IPC recovery, `RPC-04` for placement, `RPC-05` for
  checkpoints, and `RPC-12` for positive disposal. Reuse `RPW-02` for
  setup ownership. `RPW-05` is the scoped MCP dependency with an open gate.
  These cases inform ISO-01,
  ISO-04, ISO-08 through ISO-10, and EDGE-ISO-13, EDGE-ISO-15 and EDGE-ISO-16.
  [Remote project traceability](remote-project-execution-traceability.md)
- **Operational scope.** Reuse `ROI-02` and `ROI-07` for canonical locks
  and sibling protection, `ROI-06` for quiescence, `ROI-11` and `ROI-12`
  for dirty disposal and exclusive branches, `ROE-05` and `ROE-10` for
  terminal separation and same-host resume, and `ROC-04` through `ROC-07`
  for current company binding and placement. These inform ISO-03, ISO-06
  and EDGE-ISO-18, EDGE-ISO-22 through EDGE-ISO-24. `ROC-10` and
  `EDGE-ROC-06` retain independent physical and live-provider gates.
  [Operational traceability](remote-operational-agents-traceability.md)
- **External authority.** Reuse `EXTM-01` through `EXTM-04` for REST and
  MCP boundaries, `EXTI-01` through `EXTI-06` for native trigger and
  operation replay, and the Scratch input delivery cases for addressed
  republishing. These inform ISO-04 and EDGE-ISO-21. The planned external
  Librarian attachment cases retain their own acceptance.
  [External traceability](external-api-mcp-traceability.md) ·
  [Scratch input traceability](scratch-input-delivery-traceability.md)
- **Corrections, files and rework.** Reuse `AOR-06` and `AOR-07` for
  prompt ownership and reuse or resume, `AOV-01` through `AOV-03` for
  verification demand and addressed host reading, `AOV-05` through
  `AOV-08` for freshness and immutable output, and `RWS-02` through
  `RWS-05` for stale selection and rework. These inform ISO-05, ISO-09
  and EDGE-ISO-16, EDGE-ISO-19 and EDGE-ISO-24. Live ACP, physical verifier
  and Windows or remote refusal qualification stay with their `QL-*` gates.
  [Repair traceability](ai-output-repair-traceability.md)

## Delivery evidence

The [delivery matrix](../../web/lib/execution-host/transports/__tests__/isolation-delivery-matrix.integration.test.ts)
covers sixteen refusal cases across four transports. For WSS and HTTPS
polling, boot and driver changes invalidate the retained placement demand.
The test re-enters `createOwnedSession` with a queued protected command
owned by the task and observes `not_sent`, zero attempts, a retired
`no_start` binding and no create at the peer. The method-token and lease
cases claim delivery and call the outbound transport directly. Each
case also creates a legacy session on the same peer. Native protected
execution on outbound hosts remains unavailable.

EDGE-ISO-16 remains Planned while its owner T23 is open.
Four additional second-replica cases recover lost 201 and file verification
replies for legacy Runs with a null capture version. Protected lost-201
recovery through a second replica remains open. It requires a supported
transport, a protected admission, one effect at the assigned host and
matching applied and retirement evidence.

## Acceptance rules

Use the [qualification lanes](../../.ai-factory/plans/codex-multihost-agent-isolation.md#commands-and-evidence).
Keep each row Planned until its real test title resolves, the test passes
at the named boundary and the owning checkpoint accepts the evidence. For a
parameterized title, retain a separate result for each required OS, install
identity, transport or failure condition. Native receipts match the candidate
SHA, artifact and observed process identity. Unavailable fixtures leave an
open result. Windows and unqualified combinations have refusal coverage only.
The required [`execution-darwin-isolation` job](../../.github/workflows/ci.yml)
runs the Supervisor and Web `test:isolation:darwin` suites on Intel macOS
with Node 24 and a Docker runtime for PostgreSQL. Its 90-minute budget
includes cold provisioning, image pulls and both serial suites. Web waits
separately for workspace readiness and for the tested transition. For repair
it starts independent workers before launch and holds dispatch until the
fault is observed. The native session fixture remains bounded by the
earlier of its test deadline and the authorized isolation intent.
The [developer launchd check](../../supervisor/scripts/isolation/darwin-owned-recovery.ts)
requires the original plist path and a single run. If `launchctl print` omits
the entire resource coalition section, the [native verifier](../../supervisor/native/maister-darwin-service.h)
must confirm the original coalition ID and job name through launchd, including
after the monitor exits. Malformed, conflicting or unverifiable evidence
blocks authorization and retirement.

C2 separately requires
the installed system service under the workload identity. The two-machine
release qualification also requires an independent physical host.

The [historical crosswalk](../../.ai-factory/plans/codex-multihost-agent-isolation.md#what-survives-the-old-plan)
preserves the donor families. ISO-07 now covers destination enforcement and
route lifetime. ISO-08 covers adapter and scoped MCP interoperability.
Credential confinement, authentication proxying and their former acceptance
cases belong to the separate credential initiative.
