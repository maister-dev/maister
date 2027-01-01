# Incoming request qualification

**Current admission boundary — ADR-200:** [explicit task launch](task-launch-admission.md) owns implemented manual authorization, qualified automatic launch and derived-child admission. This page owns assessment content, evidence, publication and automatic readiness; an assessment never substitutes for a human Launch decision.

**Implemented — ADR-196–198.**

## Purpose

A current `ready` assessment admits an incoming request to the backlog automatically.
A project editor can also choose **Add to backlog** on the task. This takes one
click, including for `needs_information`, `needs_review`, `not_actionable` and
unassessed requests. The editor can leave the task in the backlog indefinitely
or choose **Launch Flow**, select an enabled project Flow and launch it.

### Manual backlog admission

The interactive session submits the displayed input and assessment revisions.
The server checks current `editTask` access and locks the task before recording
a `backlog_admitted` activity with the user and both revisions. Repeat clicks
for the same input produce one entry. A stale submission returns a conflict.
The task leaves Incoming and appears in the board, work table and portfolio
backlog count even when its Flow is unset. A new semantic input revision needs
its own decision. Earlier admissions remain in the activity history.

The original assessment, clarification history and triage flag remain visible.
This action creates neither an automatic arm nor a Run. Launching requires a
separate human decision and the [existing launch checks](task-launch-admission.md).
An editor can still open the full assessment form to publish new findings.

## Domain entities

- Incoming task, policy and server-owned input revision.
- Immutable assessment candidate and publication receipt.
- Frozen repository evidence and delivery admission; [schema](../db/task-qualification-domain.md).
- Existing task Human ask, parent execution plan and operational result.

## State machine

This diagram follows qualification and automatic delivery. Manual execution is independent of these assessment states and retains all assessment evidence.

```mermaid
stateDiagram-v2
  [*] --> Incoming
  Incoming --> Candidate
  Candidate --> Incoming: Rejected or stale
  Candidate --> NeedsInformation: Accepted hold
  Candidate --> NeedsReview: Accepted unknown
  Candidate --> NotActionable: Accepted disposition
  Candidate --> Ready: Clean validated publication
  NeedsInformation --> Incoming: Answer
  NeedsReview --> Incoming: New evidence
  Ready --> Incoming: Input or target changes
  Ready --> Delivery: Qualified automatic intent
```

## Process flows

The owning transaction commits durable state before its wake-up signal.

```mermaid
sequenceDiagram
  participant I as Importer or task creator
  participant T as Operational qualifier
  participant D as PostgreSQL
  participant F as Finalizer
  I->>D: Create Incoming task and provenance
  T->>D: Submit candidate with input/pointer CAS
  D-->>T: 202 candidate and no enqueue
  T->>F: Operational result references candidate
  F->>D: Clean result plus publication plus queue transaction
  D-->>I: Existing SSE and admission wake
```

### Contract 10

The canonical definitions ship in `maister-plugins/packages/core`.
Platform mirrors the exact intake/triager definitions and both shared skills under
`web/test-support/fixtures/operational-core`. The current core package requires engine
3.19.0 for agent routing. The previous Flow-only pin in
`web/test-support/fixtures/operational-core-prev` retains its 3.10.0 minimum.
Triager declares operational/operational_v1, repo_read/task_target and the qualifier
role; both GitHub variants declare the intake role. Project required policy is an
explicit activation precondition. The delivery Flow runner remains independently
selected from the catalog; operational execution grants no automatic tool approval.

Operational clarification uses the `agent` continuation mode.
Ask → park → human answer → **same run** resume → reread confirmed task
clarifications → continue. Do not emit final success while parked. Keep explicit
`task.triage_requeued` binding for deliberate requeue only. Verify no duplicate spawn
from answer events (`agent-question.ts:471-486`, `hitl.ts` requeue branch and
`triggers.ts:580-587`). Max-round behavior and human-triage flag remain intact.

Define one work item as the triggering task, not each MCP call. Confirmed verdict,
confirmed duplicate/human-triage flag and an already-flagged no-op are valid success
with zero created tasks. Failure to persist a required mutation is failed/blocked;
confirmed earlier relations/comments plus an incomplete remaining operation can be
partial. Respect strict count equations, confirmed/unresolved references and fixed
operational-v1 top-level fields; do not add verdict/flowId/enqueue/needs_human fields.
Absent/malformed result fails, never inferred from prose. Package update affects
new launches only; historical legacy triagers retain old completion semantics and
are covered by UX-D08's generic failure projection.

Update the canonical package, README/compatibility/release notes, platform fixture
and synthesized fixture manifest floors in triager package/wire suites together.
UX-D11 adds shared qualification guidance to triager and both GitHub intake
variants. Linked-PR filtering, credentials and automatic failover remain outside scope. Qualify exact
package revision through normal install/trust/attach/launch, not only fixture parse.
Platform (including same-run continuation and new surfaces) first, then the updated
core release and explicit attachment pin upgrades. No tag/push/publication in the
implementation session without separate authorization.

### Contract 11

The core triager uses the shared seven-check qualification skill at a pinned
repository SHA. Both GitHub intake variants capture the original issue as Incoming;
they do not route ambiguous or unverified requests directly to accepted backlog.
Routing confidence alone cannot establish qualification. Structured assessment,
current evidence, explicit launch intent and validated operational completion own
that decision together.

**Carrier and product boundary.** Reuse the task row, source identity, comments,
clarifications and task activity as the durable intake carrier. Add **Incoming
requests / Входящие задачи** as a distinct project view/read-model partition,
separate from accepted Backlog and the user's personal Inbox. No second issue store
or new TaskStatus/RunStatus. On projects with the new qualification policy enabled,
all newly created independent requests (UI, GitHub, MCP/API, librarian and
ordinary agent `task_create` requests)
start unqualified in Incoming; supplying a Flow does not bypass this. A persisted
KEY-N intake record is not accepted backlog work. The importer records source and
imports into Incoming; the triager can qualify it or a project editor can admit it manually. This meets
the product boundary without duplicating semantic judgments in each transport.

Use a project-owned versioned `taskQualificationPolicy` (`legacy | required`),
configured through existing project settings/config contracts with `editSettings`.
Existing projects/tasks migrate as explicit legacy, not fabricated qualified.
New projects default required; upgrading the core intake/triager attachment requires
required policy through the normal explicit project configuration change. Package
activation refuses incompatible policy with a remedy; the agent cannot enable it.
Existing in-flight/review work continues. An explicit existing-task requalification
opts that task in; once required, disabling project policy does not silently waive
its hold. No agent-ID special case: package capability requirements declare this
boundary. Existing generic code-delivery fixtures remain legacy unless testing the
new policy. This versioned cutover must be visible in settings and release docs.

**One quality contract, separate from execution outcome.** Add immutable,
versioned `task_qualifications` revisions and a task's current qualification pointer
plus server-owned qualification-input revision. The record contains task/project,
policy version, input revision/digest, author/run, evaluated repository target/SHA,
structured check results, evidence references, decision, reason codes and specific
next actions. Strict schema with bounded collections/text; no arbitrary dynamic
keys or credentials. Reuse statement concepts (`tasks/statement.ts:21-32`) rather
than a parallel freeform specification: context/goal/acceptance/constraints/scope/
links/open questions. Do not require librarian conversation ownership for ordinary
tasks; `statementRevision` alone is not a universal freshness token.

Required checks: clear goal and scope; sufficient acceptance criteria; internal
consistency; relevant constraints/dependencies; strong duplicates; current relevance.
Bug checks include expected vs actual behavior, environment/version, credible
reproduction or observed evidence and why behavior violates the intended contract.
Feature checks compare requested behavior with current implementation/docs/tests.
No mandatory ceremonial template for a small clear task. The strict value includes `requestType: bug | feature | maintenance | question`.
All seven dimensions occur exactly once. Only `bug_evidence` may be N/A, and
only for a non-bug request with an explicit rationale. Each check is
`pass | fail | unknown | not_applicable` with rationale and evidence; N/A requires
a justified request-type rule. The table shows the automatic outcome. A project editor may manually admit any held request for its current input revision.

| Decision            | Meaning / product result                                                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`             | All applicable blocking checks pass, no blocking contradiction/question; accepted backlog. Routing and launch intent still govern execution.                                                                           |
| `needs_information` | Missing requester facts or contradictory requirements; stay Incoming and use existing task Human ask.                                                                                                                  |
| `needs_review`      | Evidence inaccessible, insufficient, stale or uncertain; stay Incoming with explicit evidence gap and human/technical verification action.                                                                             |
| `not_actionable`    | Evidence supports duplicate, already satisfied, obsolete or invalid request; stay in Incoming's resolved/held filter with reason and evidence. No automatic deletion, GitHub closure or irreversible task abandonment. |

Task rejection/needs-information can be a **successful operational run**: the agent
completed qualification correctly. Provider/auth/tool/persistence failure is an
operational failure, leaves the task unaccepted and uses grouped agent attention.
Do not add these decisions as fields/statuses to fixed `operational_v1`; its
references point to the task/qualification record. Import success means captured
in Incoming, never “accepted for implementation”; UI counters distinguish these.

**Evidence capability.** Change the upgraded triager to operational `repo_read`
with a disposable detached checkout of a **server-resolved task target/project
default commit**, using the existing read-only checkout/integrity/cleanup owners.
Add explicit `workspace_ref: task_target` resolution, authorized only for a bound
project task, with target derived from server configuration, never issue text.
Current `workspace_ref: trigger` only accepts webhook/run.* sources
(`agents/launch.ts:747-823`), so it cannot be reused unchanged for task.created.
Freeze resolved SHA and target at launch, including recovery; do not inspect a
mutable dirty developer checkout. Keep read-only tools, permissions and isolation;
no implicit shell or automatic approvals. Qualify actual runner file-read support.
Brain recall, when authorized, is supporting context with provenance, not proof of
current code. Read-only inspection may support relevance but must never be labeled
“bug reproduced.” Runtime reproduction needed beyond read-only inspection requires human-supplied
evidence in this release (which may reference a separately authorized existing
run). A qualifier must not automatically launch a diagnostic task Flow from held intake:
that requires a separately authorized execution contract. A human may explicitly
launch the reviewed task through the normal manual admission boundary. Never execute issue-supplied commands
automatically. Insufficient runtime evidence remains unknown/needs_review,
not “invalid bug.” A good specification can therefore remain held for verification.

The task's current qualification pointer means **accepted** publication only.
A separate nullable latest candidate in read DTOs shows pending work without
confusing expectedQualificationRevision with a candidate revision. Allocate each
assessment revision from a task-locked high-water counter; input revision, current
accepted revision and candidate revision are distinct. A candidate records its
expected accepted pointer and uses it at terminal publication. Published content
is immutable; only its publication receipt changes candidate→accepted/rejected.
Human submission uses the same counter and pointer CAS. All constraints and states
are included in [qualification persistence](../db/task-qualification-domain.md).

**Freshness and launch enforcement.** Bind assessment to title/prompt/accepted
statement, source version, target and answered blocking clarifications through one
server-owned input revision/digest. Inventory every writer: UI/ext/MCP/librarian
updates, source refresh, clarification answer, target changes and explicit requeue.
Advance this revision and invalidate the active qualification transactionally;
ordinary comments/priority/queue pauses do not invalidate unless explicitly adopted
as requirements. A comment is discussion, not a silent amendment. Qualification
and verdict writes never invalidate their own input. Historical records remain
immutable. Explicit task requeue invalidates readiness and clears old enqueue;
answering a question resumes the same agent with freshly loaded input.
When a nonblocking `agent_question` uses `reTriggerMode: triage`, each answered
question advances the input revision once. A resumed qualifier can submit the
current revision only when its own answered questions account for every advance
and the current semantic input still produces the original digest at the launch
revision. The write rechecks this under the task lock. The launch snapshot stays
immutable. Under [ADR-255](../decisions/adr-255.md), a valid reassignment grant
advances only for this qualifier's own nonblocking answers. Publication verifies
the original input digest, every revision advance, the unchanged target and
round, and current actor authority. Other edits invalidate the grant.

Extend existing `triage_set` transaction with a typed qualification, expected input
revision and expected current qualification revision/pointer (null for first write).
Lock the task and CAS both: a late agent assessment must not overwrite a newer
human needs_review/not_actionable decision on unchanged input. Request-key replay
returns the original receipt; it never reapplies an obsolete assessment. For required tasks, only a current `ready` receipt can stamp launchable
routing/arm enqueue. Authorized human or project-token assessment submissions may publish qualification,
verdict/hold, enqueue intent, audit and event atomically. Agent-authored assessment
submission instead persists a **candidate** and proposed routing/enqueue, returning
202; it cannot make the task ready or arm its queue while its evidence run is still
executing. Current `services/triage.ts` arms immediately, before
`agents/finalization/{context-and-evidence,transaction-apply}.ts` (facade
`agents/finalization.ts`) validates result/integrity; preserve that legacy
behavior only for legacy tasks, not required qualification.

Keep immutable assessment content separate from its publication receipt
`candidate | accepted | rejected`; rejected here means unsafe/stale publication,
not the task decision `not_actionable`. A qualifier launch freezes the bound task and its qualification obligation from
the declared role, independently of operational_v1. A valid operational result with
no candidate is not sufficient: allow a no-op only when canonical current task
state proves a previously accepted assessment or an explicit human-owned hold;
otherwise finalize blocked/failed with `qualification_missing`. An intake-role run
has no per-task assessment obligation. No agent-ID inference. One candidate per
task/run/input revision,
request-key/payload replay and expected current-pointer CAS are mandatory. The
existing agent finalizer publishes a candidate only in the same transaction as its
canonical valid, clean successful operational result. Bind run/task/author and
repository SHA from token/snapshot, never client-supplied IDs; the final result must
reference the submitted qualification receipt. Failure, cancellation, missing or
malformed result, unexpected source changes, stale input/pointer or revoked scope
reject publication and leave the task held, with exact evidence/reason. A source
run that cannot publish its proposed qualification must not claim that operation
succeeded; terminalization maps it to the existing blocked/failed contract. Preserve the
reported result separately from the effective publication failure; do not rewrite
agent counts or turn a stored candidate into proof of accepted work. No
second asynchronous finalizer and no publication from an unowned sweep. Recovery
replays the existing finalizer transaction; duplicates never arm twice. Human
assessments supersede candidates via pointer CAS, so late completion cannot undo
them. A held assessment or normal clarification can be a clean successful outcome;
question creation itself continues through existing same-run HITL.

Inventory locks before implementation: candidate submit/finalizer acquire source
run then task, then incident advisory/episode locks where required; human task-only
writers never acquire a run lock afterward. No external calls while holding them.
Update conflicting existing owners together and test actual barriers. Stale writes
return CONFLICT without partial mutation. Legacy
callers can flag/ask but cannot ready a required task without the contract. Existing
`auto_enqueue=always` and `triage_only` may not bypass quality; always means enqueue
only after qualification, and triage_only holds unclear requests without asking.
A ready task needs a Flow or an eligible assigned project agent to launch.
With enqueue off it stays in the accepted backlog. Automatic agent launch
also requires project opt-in and automatic participation on the attachment
under the [routing contract](direct-agent-routing-automation.md).
Dependencies and permissions still gate work. Human correction or
assessment uses the same revisioned contract with existing task-edit/triage authority,
explicit rationale/evidence and audit; no generic force/checkbox bypass.

Independent automated roots from scheduler, schedules, bearer API/MCP and agents
require current accepted readiness through the shared launch contract before
allocation and first dispatch. Session-authenticated manual Launch records its own
one-shot intent and does not require this qualification predicate. No client force
flag or assessment-author attribution can establish that decision. Task-bound operational qualification/inspection agents must
remain able to inspect held intake; distinguish operation purpose from delivering
the task, without an agent-ID exception or an operational agent bypass into Flow
launch. Existing task-scope permissions still apply. Pending work rechecks its own accepted admission basis before dispatch; stale
automatic evidence holds automatic admission, while a manual request is governed
by its frozen input/settings and current technical/permission checks. Running/review work
is not silently canceled by an edit; expose new-input drift for ordinary rework.
Repository evidence is scoped to its checked target/SHA. Automatic acceptance and
first dispatch compare qualification with current local HEAD independently of any
selected historical execution commit. Manual execution freezes its selected
reachable commit without fabricating assessment evidence. Git resolution happens
outside admission transactions; the launch contract owns the exact fences.
No mutable branch-name checkout after the check. This is local registered-repository
revision evidence, not a claim of remote freshness. No per-commit event storm: stale
is detected at decision/admission or explicit requalification, using existing event
ownership; user-facing status must indicate when evidence needs rechecking.

Each newly admitted delivery Run freezes its versioned `taskAdmissionSnapshot`
and accepted input/settings. Manual, automatic and execution-child receipts have
distinct evidence and parent requirements, defined by the launch contract.
First-dispatch commitment records the exact Run/assignment epoch and accepted
digests; `taskAdmissionCheckedAt` alone is not proof of execution. Later edits do
not rewrite an already dispatched request or any historical assessment.

**Existing orchestrator decomposition.** Internal execution-plan carriers are not
independent intake requests. Preserve `run_plan`/task-mode `run_delegate` under an
already admitted governed parent using an explicit server-owned qualification
provenance `execution_child`: parent run/task, its frozen admission receipt (or
a complete frozen carrier witness), plan revision, child input digest and relation. Derive
this only inside the existing bound-parent-token transaction after parent activity,
project, delegation scope and child target checks; never accept a client field or
infer it from any `parent_of` relation. This authorizes work under the already
admitted parent contract, not a claim the child has passed independent triage. Keep
these carriers in the existing execution-plan view rather than Incoming/accepted
backlog. Ordinary `task_create` cannot obtain this exemption. A stopped/revoked
parent cannot launch new children. Independent reuse, detachment or edits outside
the owning plan invalidate inherited admission and require fresh manual or
automatic admission;
no permanent reusable pass. Existing parent/child constraints, requires edges and
cascade/cancel ownership remain authoritative. If a required parent lacks a valid
admission receipt, reject the plan/delegation before carrier creation, with a typed
prequalification remedy; do not create and immediately abandon an entire DAG via
existing launch-refusal compensation (`ext/runs/plan/route.ts:627-650`,
`delegate/route.ts:66-90`). No new durable parent waiting protocol is introduced.
Prove this narrow exception at real plan/delegate boundaries; legacy and previously
admitted code-delivery orchestrators retain their governed decomposition behavior.

**Importer and UX.** Both transports use one shared qualification guidance skill
with the triager. Importer handles source scope, provenance, identity and basic
structure; it neither invents missing facts nor repeats repository assessment.
Keep the original body and explicit gaps. Repeated scans link the same existing
source/task and do not issue repeated questions. Where existing source refresh is
available, a changed source version invalidates qualification atomically; otherwise
show that the recorded source is a snapshot and require explicit refresh. Do not
claim silent external synchronization. Additional GitHub qualification/clarification comments, labels or closure remain
excluded, as do credential changes and linked-PR filtering. Preserve the original
importer pending/completion receipt comments and their existing authorization;
this scope adds no new external message type. Clarification occurs
in MAIster using the durable task carrier, not an unauthorized GitHub mutation.
Board/work-table/project/portfolio use the same Incoming-vs-accepted predicates,
for manual admissions, including the portfolio backlog count. A configured Flow can also make work visible on the board before admission. Incoming has URL filters/counts for unassessed/needs info/needs review/not actionable,
links to source/assessment/run, specific fix actions and a separate accepted backlog
count. Task detail shows evidence SHA, freshness and route/launch intent separately.
EN/RU copy must distinguish “request already satisfied” from “runner failed.”

**Contracts, migration and compatibility.** Add additive task fields/policy and
qualification ledger, unique `(taskId, inputRevision, requestKey)` idempotency with
payload-conflict rejection, same-project FK/pointer validation, writer CAS and
bounded latest/history indexes, including immutable server-owned execution-child
provenance and current-assessment pointer CAS. Proposed migration 0207 after activity/retry/trigger attempts;
recheck names at T01. No history rewritten to pass. Protect qualification evidence
under existing task/run retention and grants, with tombstones for unavailable
references. Extend task/triage REST DTOs, ext OpenAPI, MCP `task_get/list/create` and
`triage_set`, board/work-stage projections, project config import/export and SSE
invalidation atomically with the policy. Use existing 403/404/409/422 semantics;
preserve the existing triage route
422 CONFIG validation contract (including invalid JSON/body), rather than changing
it to 400. New routes use their explicitly specified validation statuses;
version/capability incompatibility is an explicit precondition.
A reader cannot infer permission from an evidence URL. Specs must enumerate the
request/response fields, identifier trust, size bounds and all admission writers.
Engine 3.10.0 introduced task qualification and `task_target`. An installation
must also satisfy the selected package’s engine minimum. Engine 3.9.0 supports
only the original operational completion contract. Platform/schema/MCP/UI first, then qualified core, policy configuration
and attachment upgrade; rollback keeps required tasks held rather than allowing an
older writer to launch them. Stop incompatible old writers at the maintenance gate.

## Expectations

- **UX-10:** triager verdict, flagged no-op and human escalation complete as valid operational outcomes; authorization/partial/malformed-result failures are visible as failures; human answer resumes one run, explicit requeue remains distinct, downstream Flow runner choice remains distinct, qualification gates automatic launch under UX-D11 while manual Launch follows ADR-200, and pre-update runs keep their snapshots. Both original GitHub intake adopters remain qualified. Enforced by the owning services/constraints below and primary acceptance in [traceability](agent-activity-traceability.md).
- **UX-11:** unclear/contradictory/unverified or evidence-backed non-actionable requests from both GitHub variants and ordinary creation stay Incoming until assessed as ready or manually admitted. Automatic delivery still requires current accepted readiness; the read-only operational qualifier remains allowed to examine held intake. A current, evidenced ready decision admits exactly the existing task; launch still follows explicit intent/routing. Unknown is never converted into a false rejection. Missing/malformed assessments cannot authorize automatic delivery. Explicit manual launch remains available under the separate launch contract. Changes invalidate stale qualification; source/decision history and legacy active code work remain intact. Enforced by the owning services/constraints below and primary acceptance in [traceability](agent-activity-traceability.md).

## Edge cases

- **EDGE-UX-16:** AC10: real core parser/install/attach snapshots, verdict + enqueue, duplicate/human flag and flagged no-op, blocked/partial/missing/malformed result The owner returns typed `MaisterError` CONFIG/PRECONDITION/CONFLICT/UNAUTHORIZED or records a canonical operational failure; no silent fallback. Primary `IT-UX-16` (plan alias `UX-IT16`).
- **EDGE-UX-17:** AC10: ask→park→answer→same-run continuation, no task.triage_requeued duplicate; explicit requeue still launches once; old code-delivery source and task Flow runner unchanged The owner returns typed `MaisterError` CONFIG/PRECONDITION/CONFLICT/UNAUTHORIZED or records a canonical operational failure; no silent fallback. Primary `IT-UX-17` (plan alias `UX-IT17`).
- **EDGE-UX-18:** AC11: legacy/required project and task migration, input revision writers, idempotency/CAS, qualification pointer/policy constraints, no fabricated legacy pass, no source mutation The owner returns typed `MaisterError` CONFIG/PRECONDITION/CONFLICT/UNAUTHORIZED or records a canonical operational failure; no silent fallback. Primary `IT-UX-18` (plan alias `UX-IT18`).
- **EDGE-UX-19:** AC11: valid/unclear/contradictory/duplicate/already-satisfied/unknown bug, malformed bodies and exact HTTP/Zod/OpenAPI/MCP parity; actor and evidence grants; stale task/answer/SHA, same-input human-vs-agent assessment CAS, real run_plan/delegate inherited admission vs forged/invalid parent and no abandoned DAG, concurrent triage, exact checkout, every manual/force/schedule/MCP/admission path and stale Pending dispatch The owner returns typed `MaisterError` CONFIG/PRECONDITION/CONFLICT/UNAUTHORIZED or records a canonical operational failure; no silent fallback. Primary `IT-UX-19` (plan alias `UX-IT19`).
- **EDGE-UX-20:** AC11: both import transports capture Incoming with provenance, no-repeat import/questions, one shared qualification skill; capability/policy refusal; normal flag/clarification vs runner failure; exact core snapshots and no automatic GitHub mutation The owner returns typed `MaisterError` CONFIG/PRECONDITION/CONFLICT/UNAUTHORIZED or records a canonical operational failure; no silent fallback. Primary `IT-UX-20` (plan alias `UX-IT20`).
- **EDGE-UX-22:** AC11/10: candidate cannot launch before clean terminal result; valid operational result without required qualification fails; dirty/malformed/cancelled/partial/failed run never publishes; finalizer rollback and recovery replay, same-input human decision wins, accepted queue wakes once, authority loss; no source-body leakage The owner returns typed `MaisterError` CONFIG/PRECONDITION/CONFLICT/UNAUTHORIZED or records a canonical operational failure; no silent fallback. Primary `IT-UX-22` (plan alias `UX-IT22`).
- **EDGE-UX-26:** AC11: GitHub request→Incoming→specific local clarification→candidate still held→clean finalization→accepted Backlog→explicit enqueue; held/obsolete evidence view, stale edit, EN/RU/grants and counts; runner failure separate from request rejection The owner returns typed `MaisterError` CONFIG/PRECONDITION/CONFLICT/UNAUTHORIZED or records a canonical operational failure; no silent fallback. Primary `E2E-UX-04` (plan alias `UX-E2E04`).

- **EDGE-UX-27:** AC11: the frozen operational kind permits only registered canonical MAIster MCP to request ordinary control-plane permission; shell, native paths and external/unregistered/ambiguous tools remain denied, including recovery. UX-T31. Primary `IT-UX-20` (plan alias `UX-IT20`).
- **EDGE-UX-28:** AC11: a skills-only qualifier materializes only owned entry paths and reaches candidate publication; empty capability classes create no unowned directories. UX-T32. Primary `E2E-UX-04` (plan alias `UX-E2E04`).

## Linked artifacts

- [Traceability](agent-activity-traceability.md)
- [Web API](../api/web.openapi.yaml) and [external API](../api/external/operations.openapi.yaml)
- [Persistence](../db/agent-activity-domain.md) and [qualification persistence](../db/task-qualification-domain.md)
- [Implementation plan](../../.ai-factory/plans/feature-operational-agent-kind.md)

The server registration owner explicitly freezes new projects with a `required`
creation baseline. The additive SQL default remains `legacy` for existing data and
trusted internal legacy fixtures; public task creation cannot override its
project's effective policy. Database input guards cover every semantic task-row
writer, blocking clarification changes and project default-target changes. They
advance the server input revision and clear stale acceptance/enqueue atomically;
ordinary priority/pause edits do not. API and database assessment validation share
the closed seven-dimension vocabulary; publication and active-pointer scope have
deferred transaction constraints.

Held human assessments may explicitly have no repository SHA when evidence is
unavailable; they cannot qualify automatic delivery. They do not prevent an independently authorized manual Launch. Ready always requires a verified SHA and
repository evidence linked from the relevance check. An agent assessment binds its
source run's immutable qualifier snapshot and cannot invent a target/SHA from its
request body. New qualifier/intake snapshots are immutable beside task delivery
admission snapshots. Human publication remains separate from agent candidates.

Qualification input reads at most 1,000 blocking clarification records, ordered by
sequence. Exceeding that bound refuses assessment with `qualification_input_limit`;
no truncated evidence digest can be accepted.

Qualification execution boundaries: an explicit requeue under a required project
policy opts an existing legacy request into qualification. Automatic launch stores
accepted evidence and checks current local HEAD at admission and first dispatch.
Manual launch stores its independent one-shot basis; governed children derive
scoped parent authority. All consume the immutable execution input and write-once
first-dispatch witness owned by the launch contract; later edits affect future
requests without changing an already dispatched Run. A taskless
legacy parent has no fabricated board relation; a task-bound parent requires its
actual `parent_of` relation, whose deletion invalidates the child's proof.

The database writer floor requires `maister.task_qualification_writer=v1` for
qualification-governed task/run writes. Maintenance remains closed until every
writer supports this capability. Qualification publication owners resolve Git before opening
transactions and enforce source run → task → credential lock order. Launch
acceptance, dispatch and child commands follow their separately documented
reservation/parent/Run lock order. Human assessment
writers own only the task and credential locks.

### Operational control-plane permission boundary

For a project qualifier, the prompt includes the selected
`task-qualification/SKILL.md` itself. The local session reads the private
projection before publication. For a host-owned workspace, Web captures
`addressedQualificationSkill` in the project agent profile from the same
selected input tree and alias map as the host. The helper accepts a complete
UTF-8 entry up to 65,536 characters. It never takes instructions from the
task checkout. The host still verifies the skill tree. Companion files
remain available through authorized reads. Historical profiles without the
inline field retain their indexed skills.

The `core/v1.6.1` qualifier accepts that copy as the required skill read.
It uses [the Run list contract](external-mcp-transport.md#task-and-activity-reads-by-profile)
for duplicate checks. The qualifier still needs evidence from the pinned
checkout for a ready assessment.

An operational run snapshots its agent kind into session creation. For none/repo_read
sessions, native file writes and shell remain denied. The actually registered
built-in `maister` MCP can request ordinary tool permission when its canonical tool
identity is present, exactly one stdio facade carries the platform credential and API base, and no native path/execute operation is asserted. This is a
pass-through, not an allow decision: capability governance, existing execution
policy and request-scoped HITL still own the decision, and the facade token still
checks project/task/role scope. External, unregistered or ambiguous identities and
omitted/code-delivery kind retain the existing read-only refusal. Changing packages
cannot change a launched run's kind. Deploy Web and supervisor together at a version compatible with the selected
package. Qualification does not grant automatic approval.

Capability materialization creates destination parents only for an owned copied entry.
A skills-only package must not create an unowned empty agents directory. The strict
source-generation verifier still refuses every unexplained path change (UX-T32).

## Optional human authoring — LA11 (Implemented)

The task-detail assessment action is optional and independent of manual Launch.
The structured seven-check result and existing machine qualification endpoint stay
unchanged. A human chooses labeled request/decision/check states, writes rationales
and next steps, selects permitted task/run/file evidence, and links the selected
items using checkboxes. The UI never asks for evidence IDs, enum codes or commit
SHAs. Server-generated references preserve the complete result for inspection.
Closing and reopening the dialog retains its unsaved fields, selected evidence,
and any unresolved submission with its exact body and request key; reopening does
not silently fetch a replacement context. Confirmed save clears the draft. An
explicit context reload remains available after a known refusal. Validation
focuses the first marked invalid control in this form, or its issue summary when
the failure has no individual control, while retaining localized field messages.

The session-only `GET/POST /api/projects/{slug}/tasks/{taskId}/human-assessment`
adapter owns this workflow. GET returns current optimistic revisions and an
opaque semantic context token, plus bounded searchable project task/run choices.
`repository=1` additionally requires `readRepoFiles`, resolves the current target
commit and returns a repository token/ref for the existing project file browser.
File browsing uses the existing permission-checked `/projects/{slug}/files` API;
no arbitrary filesystem path or caller-selected repository SHA is trusted.

POST accepts a stable UUID request key, the displayed context/revision tokens,
32 bounded typed selectors at most, and per-check selection indexes. File paths
must be validated repository-relative paths (at most 180 characters so the final
machine reference remains within its existing bound). A selected tracked file
must exist at the server-resolved commit; task/run selectors must belong to the
same project. The server derives evidence IDs, references, repository SHA and
held-decision reason codes; a human still supplies every actual check result and
rationale. Ready requires passing applicable checks and repository relevance
linked to a selected file; a held decision requires an actionable next step.
Validation returns localized issue keys and precise form paths; unknown fields,
missing links, stale task/assessment/repository tokens and unauthorized sources
refuse without publishing an assessment.

The existing immutable `task_qualifications.payload_digest` stores a domain-
separated canonical human-authoring payload hash for this adapter. Existing
machine-request hashing is unchanged. Same author/task/key and identical human
payload returns the original receipt after current authority checks, including
after task/HEAD changes; it does not resolve old references against today's
repository. A changed payload or another author conflicts. The human wrapper
serializes the task/key under the launch reservation then task lock and rechecks
replay/freshness before the ordinary qualification transaction. Git/ref resolution
precedes DB application; source permission is rechecked at application. No new
assessment table, migration, fake evidence, automated author impersonation, auto
launch arm or mutation of historical rows is introduced.

The human authoring service uses existing qualification state/publication and does
not change the automatic/manual admission contract. Refusal owners are:

| Reason                                  | Response / remediation                                                                                           |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `human_assessment_invalid`              | 400, localized issue keys and exact form paths; complete the named fields.                                       |
| `human_assessment_evidence_unavailable` | 404, selected task/run/file is not available in the scoped project; select permitted evidence.                   |
| `qualification_stale`                   | 409, input/assessment/repository changed; reload and reassess.                                                   |
| `qualification_request_conflict`        | 409, the original key belongs to a different payload/author/adapter; preserve the original request for recovery. |
| Current grant/account/origin refusal    | 401/403; restore authorized session/access, never replace evidence with invented references.                     |

LA11 acceptance owns real-Postgres/Git controls for genuine ready and held results,
reference scope/access, task/assessment/HEAD drift, exact replay after drift,
key/payload conflict and field-specific validation. Component/browser controls
cover labeled selectors, automatic internal IDs, reference links, optional entry,
EN/RU copy, focus and async error announcements.

### Triage flag origin and explicit hold resolution (Implemented — 0223)

`triageStatus=flagged` carries `triageFlagOrigin`: `qualification` is an
assessment finding and permits an authorized manual Launch; `explicit` is a
human/triage hold; `dispatch_failure` is a technical dispatch hold; `unknown`
retains an upgraded flag whose origin cannot be established. The latter three
remain manual launch blockers. Missing origin on a historical read is treated
as `unknown`. Automation still requires current accepted qualification and an
auto arm. `queuePaused`, blockers and execution protections remain independent.

The additive migration marks existing flagged rows `unknown`; it never infers
provenance from a current assessment or rewrites qualification history. New
flag writers supply an origin; clearing the flag clears its origin. Applying a
qualification result preserves an existing explicit, unknown or dispatch hold.
Reasserting an explicit/dispatch hold increments task revision, including when
its origin is unchanged, so a previous human decision cannot clear a newer hold.

An authenticated human may resolve an explicit/dispatch/unknown hold using the
same-origin `POST /api/task-launch-holds/resolve` operation. Current `editTask`
permission, exact task revision and exact displayed origin are checked under
the task lock. The transaction clears the flag/origin and auto arm, increments
revision and records `triage_set` activity with the previous origin. It preserves
assessments, pause, settings and launch intents; it launches nothing and emits
no triage request. Stale or unauthorized resolution changes nothing. A later
Launch remains a separate explicit action, without a routine confirmation dialog.

Acceptance is owned by real PostgreSQL launch/hold-resolution integration and
populated 0222→0223 upgrade tests: qualification flags admit manual launch;
explicit/dispatch/unknown flags refuse; stale/revoked resolution refuses;
upgrade preserves existing evidence and refuses future unclassified flags.

### Failed qualifier source without an assessment

The optional summary `sourceFailure` identifies the latest operational qualifier
attempt for this task and project when it failed without publishing a current
accepted assessment. Immutable `taskQualificationSnapshot.role`
identifies the qualifier, including after catalog changes or deletion. Select the
latest attempt before inspecting its outcome; a newer Running or successful
attempt suppresses an older failure. A current accepted negative or ready decision
retains its existing meaning and suppresses this diagnostic.

The [immutable qualifier input binding](../db/task-qualification-domain.md#qualifier-source-input-binding)
must match the current input, allowing only the same verified answer advances
as a resumed qualifier submission. An edited/requalified task or a
digest mismatch suppresses the old failure. Historical snapshots without this
binding remain available in Run history and are not rewritten or represented as
a failure of the current input.

Eligibility requires Failed/Crashed. `modelStarted:false` additionally requires a
persisted infrastructure failure at workspace acquisition, checkout, baseline or
platform materialization, and no session.create/session.prompt command or retained
ACP/host session binding or incarnation. Otherwise `modelStarted:null` means the
summary makes no claim about model startup; stage and cause code are also null.
The UI shows the specific failed-Triager explanation and Run link in both cases,
and the before-model explanation only for literal false. The projection contains
only bounded run ID, recognized stage and safe native cause code when proven.
It never returns messages, paths, credential values or
assessment content, and never fabricates an assessment. Existing freshness,
blocked reason, candidate/history and access grants remain unchanged. Detailed
diagnostics stay on the privileged Run surface. Real PostgreSQL projection
controls own zero-command, command-present, accepted-decision and latest-attempt
suppression behavior; no schema migration is necessary.

### Structured target routing and proposed-vs-applied views (Implemented — ADR-255)

Structured qualification submissions (`triage_set` / `POST /api/v1/ext/projects/{slug}/tasks/{taskId}/triage`) accept an optional `expectedTargetRevision` and strict `routing` union (`flow` | `agent` | `none`) alongside the unchanged v1 `TaskQualificationValue` schema. Agent proposals carry `{ targetKind: "agent", attachmentId, expectedLinkRevision, enqueue? }` discovered via the scoped `task_target_list` (`GET /api/v1/ext/projects/{slug}/task-targets`) directory, forbid `runnerId`/`model` injection, and are mutually exclusive with legacy `flowId`/`runnerId`/`enqueue` fields.

A 202 qualifier candidate leaves the task target and runner unchanged. Clean operational publication rechecks the route under the owner lock order (`tryLockTaskLaunchReservation`). Replacing a protected target requires a one-use user-minted `reassignment_consent` matching the input revision, target revision and triage round. A target change advances both `revision` and `target_revision` once, preserves `current_qualification_id` and records `execution_target_changed`.

For structured Flow proposals, Web resolves the Flow reference or UUID before deciding which runner to use. Omitting `routing.runnerId` retains the task runner on the same Flow. A different Flow inherits no runner from the previous target. Web validates the selected runner at submission and again before publishing a qualifier candidate. Older v2 candidates with an omitted runner can retain only the runner recorded in their matching same-Flow expectation. A runner-only change advances `revision` once to fence stale edits and leaves `target_revision` and assignment history unchanged. Keeping the same target and runner advances neither revision.

`task_get`, `TaskQualificationControl`, `HumanAssessmentForm`, and `IncomingRequests` project `proposedRouting` and `routingStatus` (`applied` | `proposed` | `stale` | `none`) separately from the task's live `executionTarget`, emitting a structured `WARN` (`qualification-proposed-routing-stale`) when a proposed target is missing, disabled/ineligible (including a detached or untrusted provider package or a newly pinned definition that no longer supports direct assignment), link-revision-drifted, or target-revision-drifted without leaking hidden target counts or expanding `LIBRARIAN_TOOLSET` or `AGENT_TOKEN_SCOPES`. See [direct agent routing and automation](direct-agent-routing-automation.md) (`DAR-01..05`).
