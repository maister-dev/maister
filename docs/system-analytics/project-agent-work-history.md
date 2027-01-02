# Project agent work history

**Status:** Implemented. See the [traceability matrix](project-agent-conversations-traceability.md) for qualification.

## Purpose

Show a project agent's work by task. A person can find an assignment before the first attempt, identify what the agent actually did and open the exact evidence behind a result. The reader never changes the task, reserves work or initiates delivery.

## Domain entities

The [activity model](../db/agent-activity-domain.md) gives each historical agent a project and qualified source ID. The live [attachment](../db/agents-domain.md) has its own link ID. A display name, a current configuration and a newly created link cannot establish an earlier identity.

[Task launch records](../db/task-launch-domain.md) and [Runs](../db/runs-domain.md) own the task, execution witness, primary attempt number and result. The only new history field is a versioned internal `task_activity.agent_target_witness` on agent target transitions. [Specialist links](../db/specialist-assignments-domain.md) prove narrower participation.

## State machine

These facts can coexist in a task group. A change to one leaves all other witnessed facts intact.

| Fact | Evidence to add it | When the task changes |
| --- | --- | --- |
| Current target | Same-project `tasks.assignedAgentLinkId` and target revision, even if disabled or waiting | Reassignment ends this role. Task ownership stays distinct from creator, question recipient and acceptance actors. |
| Former target | Witnessed change with actor, time and target revisions | For old rows accept only a unique corroborating link or immutable execution witness. Leave ambiguity unattributed. |
| Primary execution | Task, target, source, `executionRole=primary` and allocated `primaryAttemptNumber` agree | Keep gaps and retries. Highest stamped attempt wins even if a helper finished later. Preserve legacy unnumbered work as such. |
| Participation | Explicit helper role, qualification, Flow origin or revision-bound specialist input | Keep the actual role even if the helper later becomes primary. |
| Resolution | `task_completed.payload.runId` identifies a primary of this task | Preserve each dated closure. Show current resolution only while the task state and an unambiguous unsuperseded closure agree. |

The task model has no task-level human assignee. Return `humanAssigneeId: null` until a task assignment proves that relationship. The creator, a human question recipient and the person accepting a result have different responsibilities.

## Process flows

Apply current Run, ancestor and assignment input grants before the page budget.
Read distinct protected IDs in batches of 256 through the native disclosure
checks. Use the permitted set within the same database snapshot for grouping,
attempts and closures. The five batches of 100 limit visible candidates after
authorization. A large set of hidden children cannot turn a title search into
a truncation warning. Run and trigger history, attached summaries and detached
discovery use the same source policy. A Flow node actor can prove participation
without adding another launch.

| Operation | Authority and result |
| --- | --- |
| `searchProjectAgentWork` | Require current project access and `readBoard`. Apply visibility before search, grouping, ordering, facets and limits. Filter by task key, safe title, responsibility, outcome, delivery and witnessed event in a half-open UTC interval. Mark estimated dates. Undated assignments remain discoverable without a date filter. |
| Page and expand | Order by latest matching visible fact with task ID as tie-breaker. Bind the signed cursor to viewer, project, qualified agent, filters, window and high-water boundary. Read at most five batches of 100 candidates. If no continuation is safe, show a limitation and invite a narrower filter. Never derive totals or boundaries from hidden rows. |
| `getProjectAgentWork` | Require `readRepoFiles` for content and exact Runs, then enforce each source's access. Batch permitted assignment, attempt, result, review, check, artifact, branch and delivery reads. Page attempts and events independently. Distinguish failure, interruption, explicit rejection and return. Abandonment alone cannot establish rejection. |
| Inspect a return | Follow the retained handoff to the accepted successor intent and, once bound, its Run. Show historical and current identities separately. A question about an attempt opens a fresh [private conversation](project-agent-conversations.md). |

Flow initiation follows the Run's frozen source. A node participant requires a started attempt with that exact native knowledge actor. The Work date filter uses the node start time for that participation. Multiple occurrences still open one Run. Task detail links other participants separately from primary attempts and totals.

Specialist work uses the [linked assignment input](specialist-assignments.md), including its exact revision, role and transitive source restrictions. Only a retained same-project comment identifies its original task. Work shows a distinct carrier separately. A conflicting project or inaccessible revision excludes both, including their navigation links and detached discovery.

An existing-PR comparison uses [cross-Run branch continuation](cross-run-branch-continuation.md) evidence. The accepted return must bind the prior Run and the successor's numbered primary attempt. Work checks both witness digests, the local binding, promotion claim, repository, remote branch, prior head, observed new head and confirmed PR. A workspace receipt has no numeric generation. Only a matching observed `run_publications` row supplies that number. An old merge remains attached to its own closure. A missing, conflicting or unauthorized receipt suppresses the comparison. Inspection issues no Git or provider request.

## Expectations

- **AWH-01:** At create, patch, clear, qualification and detach, record both target sides and revisions under the writer lock before unlink. Bind each agent side to project, qualified ID and link. Reject new missing, duplicate or mutable witnesses. Leave legacy nulls and Flow-only package detach unchanged. Keep the internal field out of task timeline payloads.
  Integration must recover A and B after A → B → detach with zero Runs while a matching old event with no corroboration stays unknown.
- **AWH-02:** Search returns one row per visible task with independent roles, stable tied timestamps, bounded scans and detached discovery. Integration must page more than ten attempts beside a newer helper and mixed grants. Reject malformed, expired, changed-filter and foreign cursors with `400 invalid_cursor`. Offer First with filters retained.
- **AWH-03:** Bind completion, activity actor, acceptance actor and delivery independently. Both the delivery filter and the attempt detail use the recorded promotion mode after a Review override. A confirmed merge remains a merge even if the launch strategy requested a PR. For `non_code_acceptance` retain the exact revision and hash, for `pr_merged` allow a system actor and for `pr_reopened` retain prior closure. Integration must keep the original accepted report after return, successor binding, reassignment and a later helper without exposing restricted artifacts.
- **AWH-04:** Work defaults to Tasks. Runs and Trigger attempts retain separate cursors and legacy `tab=history` and `tab=attempts` links. Browser tests in English and Russian on desktop and mobile must open a detached agent's exact primary and restore filters, page, scroll and keyboard focus on Back. Keep search text out of telemetry.
- **AWH-05:** Derive specialist participation from `specialist_run_links`, `specialist_assignments` and the exact input revision. Separate carrier `projectTaskId` from comment origin and Flow initiator from node executor. Integration must exclude cross-project sources and same-name strangers even when the helper later receives the task.

## Edge cases

- **EDGE-AWH-01:** Matching an existing pull request requires the verified publication generation and responsible attempt. Integration must retain an old merge as a dated outcome after a later return, a late helper and revocation of feedback. Neither current closure nor hidden details can be inferred. This check requires the predecessor's cross-Run publication receipts.

An absent or inaccessible task detail returns `404 conversation_resource_not_found`. Missing retained bytes under a readable parent produce a limitation. Neither case licenses looking up a newer result.

## Linked artifacts

- [Activity history](agent-activity-history.md), [tasks](tasks.md), [direct assignment](direct-task-assignment.md), [continuation](direct-agent-continuation.md) and [specialists](specialist-assignments.md)
- [Run results](run-results.md), [Git evidence](workbench-git.md) and [retrospective evidence](project-agent-retrospectives.md)
- [Activity access](../../web/lib/agents/activity-access.ts), [link lifecycle](../../web/lib/agents/project-links.ts), [return owner](../../web/lib/tasks/return-for-corrections.ts) and [ADR-255](../decisions/adr-255.md)
