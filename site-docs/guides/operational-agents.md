---
title: "Run an operational agent"
description: "Run external or MAIster operations with structured results, normal human approvals, and automatic execution-workspace cleanup."
---

Operational agents execute an operation and record verifiable evidence.
An operational agent can import, qualify or route work. It cannot serve as
the task's primary execution target. Choose an eligible
[project agent](/administration/project-platform-agents) of kind `code_delivery`
for repository changes or an explicitly accepted report. Set the agent kind
in its package definition. Workspace access and tool approvals are separate
settings.

## Configure the definition

You need MAIster engine `3.9.0` or later and a trusted, project-attached package
whose manifest declares `compat.engine_min: "3.9.0"`. In the agent definition:

```yaml
kind: operational
completion:
  contract: operational_v1
mode: session
workspace: worktree
```

Flow Studio displays the agent kind and completion contract. Omitting `kind`
keeps code-delivery behavior. Operational agents require finite standalone
sessions; MAIster rejects persistent sessions, subagent execution, Flow
bindings, conflicting result profiles, and shared writable workspaces before
execution begins.

Both GitHub Issue Intake variants use `operational_v1`. Choose **gh** if the
execution host provides the GitHub CLI, or **MCP** if the project binds the
required GitHub connection. Set repository and batch-size options per project
attachment. Selecting `operational` grants no automatic tool approvals: standard
permissions, isolation, budgets, and human approvals remain in effect.

Specialist packages can declare `operational_evidence_v2` with
`compat.engine_min: "3.12.0"` to report structured findings. Operation and
verification IDs require platform-backed evidence. A report can also document
missing evidence and open uncertainty.

## Read the result

The completing turn must emit one `json maister:output` object using the
platform's frozen instructions. MAIster checks counts, coverage, references,
actionable diagnostics, and source integrity.

- **Success** finishes as **Done**. A full scan with zero new tasks succeeds.
- **Partial**, **blocked**, and **failed** outcomes finish as **Failed**.
  Confirmed actions and unresolved effects stay visible with remediation steps.
- Missing or malformed output never establishes success. Cancellation stays
  **Abandoned**; lost execution stays **Crashed**.

If setup or a tool call fails before scanning the first item, report
`coverage.state: not_started` with zero in all work-item counts. Record the
failure in diagnostics and put the known count of pending items in
`coverage.remainingKnown` (or `null` if unknown).

A GitHub `403` signals an authorization failure, even when zero items return.
Unknown task or comment writes require reconciliation before retrying; a lost
response does not authorize repeating a write.

Checking imported tasks does not turn a blocked import into partial success. If
every pending import still needs reconciliation and no new work finished, report
**Blocked**, even after a full scan. Invalid outputs show safe validation
details and the next step; older Runs may retain only a generic validation code.

The Run page displays operation results, diagnostics, references, integrity
checks, and cleanup status. Operational Runs have no review, promotion, merge,
or branch-publishing actions. Unexpected source edits fail validation and stay
on disk for diagnosis. MAIster refuses to attribute edits in a shared source
repository to the agent without verification or delete them as a disposable
working copy.

## Handle failures and cleanup

Automation history lists dispatch status apart from the resulting Run's actual
status. Failed operations and exhausted cleanup retries surface in your
attention queue. Open the Run, follow its remediation steps, and acknowledge the
exact failure revision once reviewed. Acknowledgement clears only your attention
queue.

Completed operations leave active working copies right away. MAIster stores
execution evidence before removing owned resources. Crashed execution workspaces
remain on disk for the configured diagnostic window (14 days by default).
Evidence retention follows its own schedule without shortening when workspace
removal runs; existing evidence and session holds still apply. Downloading
evidence requires project repository-read permission.

Cleanup retries have a fixed cap. After resolving the cause of an exhausted
cleanup failure, click **Retry workspace cleanup** to re-arm disposal without
repeating the external operation. Starting the operation again is a separate
attempt. Upgrading a package affects future launches while existing Runs retain
their original kind, contract, and instructions. Historical code-delivery Runs
keep their original review rules.

### Recover a stalled continuation

If a Run stays **Running** and asks for attention, open **Operation result**.
Read the original preparation failure and the reason MAIster still cannot
confirm how execution ended. After restoring the host or clearing that blocker,
click **Recheck execution** (requires recovery permission) to schedule one check
of the same execution. If evidence is still missing, the Run returns to
attention.

Click **Stop** to request cancellation. Once MAIster proves the pending
continuation never dispatched, the Run becomes **Abandoned** and releases its
execution slot. The checkout can stay on disk until MAIster confirms earlier
processes stopped. For a size, duration, or entry-count refusal, see
[workspace integrity limits](/operations/troubleshooting#a-workspace-integrity-check-reached-a-limit).

## Find activity and retry a failed runner

The sidebar rail lists every active agent execution, including queued and parked
Runs, in its own section; finished Runs leave the rail. Project **Agents** shows
retained Run counts and the latest status. Open an agent for paginated Run and
trigger-attempt history, its pinned definition, memory, and attachment settings.
History stays read-only after you detach the agent. Retained counts cover stored
history and exclude pruned lifetime runs. Reading definitions and memory
requires repository-read permission; memory edits use version checks. Edit a
prompt in its package and upgrade the attachment pin.

Inbox groups problems by project and agent. Repeated occurrences of the same
cause raise the occurrence count without creating another card or notifying you
again after acknowledgement. A new cause can raise attention. Human decisions
remain separate requests with their own actions.

**Run again…** previews a new attempt and selects the current configured runner
by default. A generic retry requires durable proof that the previous execution
did no work. A task qualifier (Triager) can offer a fresh assessment of the
current task instead; the preview notes when that also enables required
qualification for a legacy task. MAIster skips tasks that are assessed or
active. Review current inputs, pick a ready runner, and confirm the attempt. A
refusal explains what to fix; **Refresh data** rechecks eligibility and reports
the result. If a response drops, repeating the same request recovers its receipt
without authorizing a second successor Run. The original Run, delivery runner,
and future defaults stay untouched. Unknown effects require reconciliation;
cleanup retry removes resources without repeating the operation.

Task-bound code-delivery retries preview the current task and exact agent
settings, then record a fresh manual request. They preserve the failed Run and
its provenance without borrowing earlier authorization. Same-Run recovery uses
the existing Run and original admitted input and is a separate action.

Select failed rows in agent history to preview a batch with one runner and a
status per task. Multiple failures of one task produce a single new assessment.
After you change an enabled agent's runner, MAIster offers that batch preview
right away. Saving settings never launches retries: inspect the preview and
confirm in a separate step. Process large histories in successive batches. If a
response drops, recover that batch before starting another so accepted items do
not duplicate.

## Review project automation input

For a specialist's cron or event trigger, select **Review for specialist
assignments** before saving. MAIster checks the current pinned role and your
project settings authority, then records your review of the selector and
recurring request. The project agent API exposes this read-only witness as
`assignmentReview`. It identifies the reviewer and review timestamp without
claiming who wrote an older schedule or granting standing execution authority.
Older schedules remain unreviewed until an operator requests review. Mention
triggers rely on the comment author's current authority instead. Unchecking
approval clears the review so you can fix settings without approving work, even
if a pin is broken. Changing unrelated attachment settings keeps the review.
Over the API, request approval with `reviewForAssignments:true`; `false` or
omitting the field clears it. Callers cannot submit review metadata.

For a project specialist's cron source, enter a non-empty recurring request and
save settings as an authorized operator. Each fire records an assignment, the
original request, and its review, then passes through existing project admission
and scheduling. Independent fires queue separate work; redelivery reuses the
same Run. MAIster checks the reviewer's current launch authority again at
dispatch. Empty requests and unreviewed history create an actionable incident
without starting the specialist. Changing settings applies to future invocations
and preserves the original input of retained attempts.

You can inspect execution results and original scheduled inputs side by side. A
valid Run result still requires assignment acceptance. Qualification of the
installable stand-maintenance pilot package is still in progress.

For an event source, select matching event kinds and review the source. Only
events arriving after its observed enrollment point qualify. Saving an unchanged
selector keeps that enrollment point; changing the selector creates a new one.
Earlier reviews need fresh event review before native assignments can start.

Run-derived events also require **Share the producing run context**. That option
shares only the matching Run's classified evidence and assignment inputs with
the appointed specialist or coordinator roles. Each role still needs current
access to underlying records and private memory. Unchecking sharing withdraws
access even for admitted work; reapproving restores eligible access without
changing original inputs. A direct user-authored project fact with no producing
Run requires no run-context sharing. Missing or unclassified provenance triggers
a refusal.

Each matching specialist gets its own assignment. Repeated event delivery reuses
the same Run, MAIster suppresses self-authored facts, and chained events share a
bounded recursion budget even if a coordinator's completion is system-authored.
Inspect the source incident whenever review, sharing, or evidence is
unavailable.

## Address a specialist in a task comment

Enable **Mention summon** on the specialist's project attachment, then address
its qualified handle in a task comment, such as
`@operations:diagnostician Inspect this component without mutation.` The pinned
role must declare specialist responsibilities and its invocation trigger, plus
either an operational result contract or a coordinator's mandatory result
export.

For specialist roles, each stored human comment and addressed attachment creates
its own assignment with the original input. MAIster queues an independent
request even while another assignment is running. Redelivering the same comment
reuses its existing work. The author must still hold current project launch
authority at dispatch and admission; a mention never grants permission.

Keep stored comments within 8,000 characters for native assignment input. Longer
comments remain posted while invocation fails with
`project_comment_input_too_large`; post a shorter request or supply bounded
input references. The server preserves the source text, author, and evidence
identity without truncation. Agent-authored requests to specialists require
governed principal admission and never impersonate the human author.

Open agent history to inspect the retained Run and its required output. Every
new mention starts independent work. Assignment acceptance and Brain fact
confirmation remain separate decisions. Ordinary agent summons keep their
existing behavior.

## Submit a structured project assignment

For a declared specialist with an operational result contract or a coordinator
with a mandatory result export, the project launch endpoint accepts structured
work. Use an authenticated web session with launch permission in that project
and `Content-Type: application/json`, then send
`POST /api/projects/{slug}/agents/{agentId}/launch` with this closed JSON
envelope:

```json
{
  "schemaVersion": 1,
  "idempotencyKey": "manual-request-001",
  "assignment": {
    "objective": "Diagnose the requested component",
    "expectedOutcome": "A validated result with evidence and unresolved questions",
    "input": "Inspect the authorized target without mutation.",
    "targetIds": [],
    "inputRefs": [],
    "constraints": ["Read only"],
    "verification": [
      { "kind": "result", "referenceId": null, "required": true }
    ]
  }
}
```

The route determines project ownership and the specialist attachment; the server
supplies the result contract, requester, and authority. The envelope rejects
owner, attachment, runner, and workspace overrides. A new assignment returns
`201`; the same user, project, key, and original content return `200` with the
same assignment and Run. Keep the key after a lost response. Different content
under an existing key conflicts; start intentional independent work with a new
key.

Native manual assignment submission, including personal API clients, shares this
idempotency identity. Replaying completed work still requires current project and source access; new work checks execution readiness. Inspect the
retained Run and its structured output; accepting the assignment remains a
separate decision. Existing simple launch payloads retain their `202` contract.

## Qualify incoming requests

The updated core intake and triager package requires engine **3.10.0 or later**
and the **Required** project qualification policy, configured in project
Settings before activating the package. New projects use **Required**; existing
projects keep their creation baseline until changed. Clearing an override
restores that baseline. Turning the policy off leaves existing governed task
holds intact.

Both GitHub transports preserve original issue text and place tasks in
**Incoming requests** without accepting them for implementation. The project
triager runs one shared assessment procedure against a read-only checkout of the
server-resolved target SHA. It checks scope, acceptance criteria, consistency,
constraints and dependencies, duplicates, current relevance, and bug evidence.
Reading code does not reproduce a bug; missing runtime evidence requires review.

Triager receives the selected `task-qualification` instructions in its prompt.
It can read the procedure even if the runner blocks shell commands. For a
project-specific prompt, keep the same rule and call `task_list` with the
project `slug` alone. Review any prompt override after updating the package.
An override keeps its own text until you change it or restore the package default.

An accepted **Ready** assessment moves the task to the accepted backlog. **Needs
information**, **Needs review**, and **Not actionable** keep the task in
**Incoming requests** with concrete next actions until a project editor clicks
**Add to backlog**. That click accepts the current task revision for planning.
Check the task's execution target before launch. You can choose a Flow or
an eligible project agent. If the task already has an explicit target, review
the proposed reassignment before authorizing a change. A routing suggestion
alone cannot launch an agent. The Triager's assessment remains visible. A runner or API
failure is an execution problem, not proof that a request is invalid. Answering
a human question resumes the same agent Run; triggering a new triage pass is a
separate action.

Open a task to inspect the full structured assessment or record a reviewed human
assessment. Select task, file, or Run evidence; MAIster generates internal
evidence IDs and resolves repository identity so you never type IDs, enum codes,
or SHAs. Every check needs a rationale; **Ready** also requires repository
evidence of relevance. Editing task input or confirming clarifications
invalidates old acceptance. Automatic delivery requires the current accepted
assessment and matching evidence SHA. An authorized manual task launch is a
separate one-time decision: it skips this form, never invents a **Ready**
verdict, and leaves the Triager result intact. See
[confirm before launching](/product-tour/tasks-and-runs#confirm-before-launching).

Before model execution starts, MAIster owns checkout preparation, integrity
baseline capture, and session handoff. A preparation failure displays an
infrastructure cause and next step alongside technical details on the Run page.
It does not mean the model refused or rejected the request, and a missing
baseline never counts as success. If older history lacks the original cause, it
stays unknown.

An agent candidate stays held until a clean, validated terminal result publishes
it. Failed, partial, cancelled, and dirty Runs cannot publish an assessment.

## Run operational agents on remote execution hosts

Operational agents can run on any authorized remote execution host without a
repository checkout or workload credentials on Web. Placement follows the
project's execution-host policy (inherited default, automatic eligible host, or
explicitly pinned host) and validates the agent's declared workspace profile
before admitting a Run:

- **Repository-free (`workspace: none`):** Runs in an isolated host-owned
  directory with no Git checkout required, preserving package skills, scoped
  platform MCP access, attachments, structured results, human questions, and
  cleanup.
- **Pinned read-only repository (`workspace: repo_read`):** Requires an explicit
  `workspace_ref` (such as `task_target` on `core:triager`). The host resolves
  and freezes the exact commit SHA before launching the model and verifies the
  read-only checkout before every turn and before accepting the terminal result.
  Remote `repo_read` agents that omit `workspace_ref` are refused explicitly
  rather than substituting a mutable checkout.
- **Dedicated operational worktree (`workspace: worktree`):** Allocates an
  exclusive host-private branch for the Run and optional read-only sibling
  context repositories (each requiring its own project authorization on the
  host). Operational worktrees never publish or promote branches automatically.

During remote qualification (`core:triager`), answering a clarification question
resumes the original operational Run on its original host and workspace without
granting tool permissions implicitly. Once the qualification assessment passes
integrity verification and is accepted, any resulting delivery Flow receives its
own independent execution-host placement and can run on the same host or another
eligible host. Editing the task or advancing the target branch invalidates stale
assessments automatically.

If supervisor-side integrity checks confirm an unauthorized workspace change,
the Run fails, quarantines the agent, preserves a bounded diagnostic archive
locally on the host for authorized readers, and releases the workspace cleanly.
If an integrity check cannot complete (for example, a limit is exceeded or the
host is temporarily offline), the outcome is **indeterminate**: result
acceptance stays blocked, the agent is **not** quarantined, and operators can
inspect the reported limit or retry cleanup from the Run page once the host
recovers. See [Execution hosts](/operations/execution-hosts).
