[← Database Schema](database-schema.md) · [Back to README](../README.md) · [Configuration →](configuration.md)

# Error Taxonomy

`MaisterError extends Error` with a discriminated `code` field. UI branches
on `code`, never on string matching. Source: `web/lib/errors.ts`.

```ts
import { MaisterError, isMaisterError } from "@/lib/errors";

throw new MaisterError("CONFIG", "DB_URL env is required");
```

## MCP response handling

The packaged client carries HTTP status in `_meta.httpStatus` and keeps the public
JSON result in text content. A successful refusal such as `refused_requires_rework`
or `launch_failed` remains a business outcome. Documented bodyless deletes return
`{"status":204}`. Error text includes bounded code, message and approved details
such as `reason` and `currentRevision`. Malformed or incomplete receipts use the
facade code `UPSTREAM`. A broken connection uses `NETWORK`. For an uncertain
write, `details.outcome=unknown` and `nextAction=reconcile` direct clients to
recover the original identity before attempting another effect.

## Why a typed taxonomy

- **UI rendering.** Components switch on `code` to pick the right action
  ("Recover" for `CRASH`, "Resolve manually" for a local promotion
  `CONFLICT`, "Reset config" for `CONFIG`).
- **Observability.** Codes are stable identifiers that survive message
  rewrites; logs and metrics can group by them.
- **Discipline.** No string-matching on `err.message` anywhere. If a new
  failure mode emerges, extend the union — do not invent a new ad-hoc
  `Error` class.

### UI completion rendering contract (Implemented)

The **UI action** column describes the operator recovery intent, not literal
error text. Action surfaces resolve known codes through their EN/RU message
namespace and use a generic localized fallback for malformed or unknown code
values. They never render a raw API message, HTTP status, or code as a button
label or toast. A route error boundary may show a recognized code only in an
explicitly labeled localized diagnostic field; it still must not show server
detail.

## Codes

Eighteen codes (the checkpoint/resume layer added `STEP_CHECKPOINTED`; the
auth layer added `UNAUTHENTICATED`, `UNAUTHORIZED`, `PASSWORD_CHANGE_REQUIRED`,
and `ACCOUNT_INACTIVE`; ADR-101 added `BUDGET_EXCEEDED`; ADR-122 added
`EMBEDDING_UNAVAILABLE`), all defined as a string union in
`web/lib/errors-core.ts` (re-exported by `web/lib/errors.ts`).

| Code                       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Where thrown                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | UI action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRECONDITION`             | A precondition for an action is not met (dirty repo, base branch missing, prompt empty, branch taken, worktree path occupied, global concurrency cap hit; or repo onboarding (ADR-025): `git clone` failed, target directory missing, or the clone `target` path already exists). Also (Implemented, ADR-034/175): a `POST /api/runs/{runId}/recover` whose workspace was already removed — archived history cannot be recovered (409, `details.reason = "workspace_removed"`); the run stays `Crashed` and only Discard is offered. Also (ADR-032): a `Running` node exceeded its declared `limits.maxDurationMinutes` and was terminated by the web-side time-limit watchdog — a declared-limit-exceeded policy kill, NOT a `HITL_TIMEOUT`. Also (declared-artifact contract): a node's required INPUT artifact (`input.requires`) is missing or stale → the node is set `Failed` **BEFORE** its action runs; a node's required OUTPUT artifact (`output.produces`) is missing → the node is set `Failed` **BEFORE** it finishes. The declared-artifact contract **reuses** this existing code — it adds NO new `MaisterError` code. Also (Implemented — promote-time gates, ADR-058/049): a PR-mode preflight fails (provider CLI `gh`/`glab` missing on the web-host PATH, or `GITEA_TOKEN`/`GITVERSE_TOKEN` unset for the gitea-family REST adapter, or the git remote is not configured, or push was rejected for a config reason); the run's `generic` provider does not support PR mode; the target branch is invalid or missing; the target branch advanced since the ReviewPanel rendered (target-drift, no `allowTargetDrift` override — Codex F6); readiness is not ready or stale at promote time (the second `assertEvidenceReady(runId,"review")` re-gate); or a legacy run predating the promotion gates lacks the branch metadata needed to promote and no fallback can be derived (Codex F4). All map to **HTTP 409**. The promotion surface **reuses** this existing code — it adds NO new `MaisterError` code. Also (ADR-181): a run workbench git operation refused — by the workbench git policy (`details.reason` = the policy's disabled reason in snake_case: `live_workbench`, `human_owned`, `missing_workspace`, `removed_workspace`, `worktree_missing`, `worktree_present`, `unsupported_status`, `unsupported_run`, `promoted`, `no_remote`, `not_published`, `no_reattach_source`, `pr_missing`, `pr_closed`), or by the operation itself: `clean_worktree` (discard of a clean tree), `dirty_worktree`, `public_name_fixed`, `published_remote_not_origin`, `publish_stale`, `target_branch_unknown`, `target_locked` (a scratch run's promote or PR target other than its locked branch), `provider_unsupported`, `agent_requires_review`, `base_branch_unknown`, `target_drift` (a finalize from `Review` through `promoteRun`), `merged_pr_behind` (a finalize or a `pull_request` promotion whose recorded PR the provider reports merged without the worktree's `HEAD`). An unknown run on the run workbench routes carries `details.reason: run_not_found` and maps to **HTTP 404**; every other ADR-181 `PRECONDITION` is **HTTP 409**. Also (Implemented — ADR-228): `POST /api/runs/{runId}/rework-claim/{claim,return,release}` eligibility/anchor/handoff/mode/produces/readiness refusals (HTTP 409; see [Failed and Crashed rework claim reasons](#failed-and-crashed-rework-claim-reasons-implemented--adr-228)) and `POST /takeover/return` refusing rework claims (`isReworkClaimDecision`). | `POST /api/runs` validation before spawn; scratch launch/message/diff gates; `POST /api/projects` source resolution (clone / existing-local — `resolveProjectSource`); `keepalive-sweeper` time-limit pass (`runTimeLimitPass`); the runner-graph per-node artifact precheck (input gate before action, output gate before finish); the shared `promoteRun` service — claim-tx readiness/target-drift/target-validity guards and PR-mode preflight before any side-effect. Also (ADR-126, Designed): the `auto_promote` sweep (`web/lib/scheduler/handlers/auto-promote.ts`) is a SYSTEM caller of that same `promoteRun` — a terminal `PRECONDITION` (stale/not-green readiness at promote time after an eligible evaluation) is its give-up signal: the sweep sets `runs.promotion_hold={source:'system'}` and posts exactly ONE system comment, never retrying; it reuses this code and adds none. Also (Designed) the reconcile classifier (ADR-033) records the crash reason on a `Running → Crashed` transition (`worktree-gone`, `agent-session-gone`, `cli-not-retry-safe`); the reason is observability, not a thrown 4xx from a route. Also (ADR-119, Implemented): a launch refused by the launchability classifier on `POST /api/runs` — the manual gate (`busy`/`blocked`/`flagged`) OR, with `allowConcurrent:true`, the force gate (`flagged`/`blocked` only; run status never refuses) — throws this same code; force-relaunch adds NO new `MaisterError` code. Also (ADR-062): `DELETE /api/admin/users/{userId}` hard-delete of a referenced or non-pending user; `POST /api/projects/{slug}/members` adding a user id that does not exist; `DELETE /api/projects/{slug}/members/{memberId}` self-delete attempt. All map to **HTTP 409**. Also (ADR-141, Implemented): the branch-sync service (`POST /api/runs/{runId}/sync` — `web/lib/runs/sync-target.ts`) eligibility / non-FF local-target divergence / dirty-worktree guards, and `POST /api/runs/{runId}/reopen` eligibility guards; both reuse this code (HTTP 409). Also (ADR-181): `web/lib/workbench-git/policy.ts` via `requireActionAllowed` (policy refusals), `web/lib/workbench-git/service.ts` (discard, open-PR, finalize and reattach guards), `web/lib/workbench-git/read-model.ts` and `web/lib/workbench-lifecycle/service.ts` (`run_not_found` from the shared loader; the publish name rule), and `web/lib/runs/sync-target.ts` (`onto` / `agent` guards). | Show the specific blocker, link to fix. For a duration-cap kill: the run is `Failed` with the node attempt recording `errorCode = PRECONDITION`. For a required-artifact miss: the run is `Failed` with the node attempt recording `errorCode = PRECONDITION` and naming the missing/stale artifact id. For a promote refusal the run stays `Review` (no claim taken) — surface the specific blocker (PR-mode prereq, invalid target, target-drift "re-review or override", readiness-not-ready, or "relaunch to promote" for a legacy run) and keep Promote retryable. (ADR-181) The git panel maps `details.reason` to EN/RU copy and re-reads `git-state`: `dirty_worktree` names Commit and Discard, `not_published` / `publish_stale` name Publish, `target_drift` offers Finalize anyway. |
| `SPAWN`                    | Subprocess could not be launched (binary not on PATH, exec perm denied, OOM).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `supervisor/` when spawning `claude-agent-acp` or `codex-acp`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | "Executor failed to start" with stderr tail.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `NEEDS_INPUT`              | The run paused for human input (ACP `session/request_permission`, scratch dialog permission card, or `needs-input.json` artifact).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Supervisor on ACP notification or artifact appearance; scratch event projection persists the permission card and sets `scratch_runs.dialog_status = NeedsInput`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Render HITL form / approve-deny prompt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `HITL_TIMEOUT` | A permission answer arrived on a live session whose request is no longer pending (answered, cancelled or never raised), or the checkpointed original permission rejected delivery during idle resume. A host `session_checkpointed` 410 is non-terminal and becomes web 202 (ADR-180); a host `session_ended` 410, a reason-less 410, or `permission_not_pending` over a dead incarnation becomes a web 409 `CONFLICT` `session_ended` (ADR-177 2026-09-26). | Supervisor permission input (410 `details.reason` = `session_checkpointed` \| `session_ended` \| `permission_not_pending`); web `respondToHitl` `permission_not_pending` arm, and its refusal of an identical retry of a permission row closed without delivery (`closedAnswerRefusal` over `response._closed`, 2026-09-27 review fix); `resumeRun` rejected original permission result during idle resume. | Web 410 names `permission_not_pending` (the HITL row and its response assignment are closed; the run is untouched — check the refreshed run) or `permission_delivery_rejected` (the idle resume failed the run `NeedsInputIdle → Failed`; relaunch it — flow and agent runs only, since a scratch run delivers its stored answer through its own idle resume). An identical retry of a row closed `permission_not_pending` or `delivery_rejected` answers the same 410 again (the latter with `terminal: true`), never 200. Neither the `permission_not_pending` 410 nor the dead-session 409 writes a run status; `agent_session_ended` is deprecated and has no producer since 2026-09-26. A checkpointed host session instead parks/resumes and keeps the saved answer read-only. |
| `CRASH`                    | Worker died mid-`Running` without a graceful checkpoint, or scratch dialog event projection could not persist a permission safely.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Supervisor heartbeat watcher; startup reconcile; scratch recovery/reconciliation. Also (ADR-141, Implemented): a branch-sync resolver session crashes or stops non-`end_turn` — the attempt aborts (pre-sync SHA restored), the session is deleted, and the run is CAS'd `Running → Review`. The same code covers two deliberate fail-closed throws in `lib/runs/sync-resolver.ts` AFTER a session exists (both tear it down first, per the deferred-release contract): its ACP handle could not be persisted (recovery could then never find or kill the process), and a permission HITL row could not be persisted (the run would park in `NeedsInput` with nothing to answer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | "Recover or discard" panel; the server reuses the stored ACP resume handle without exposing it to the browser.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `CONFLICT`                 | Local promotion could not auto-merge the run branch into the selected target branch, a scratch branch/worktree already exists, a scratch message arrives while the dialog is `NeedsInput` or terminal (a `Starting`/`Running` dialog steers or queues it instead — ADR-182), or scratch launch capacity is full. Also (Implemented — ADR-182): the execution host refuses a `session.steer` with `CONFLICT` and `details.reason` `steer_unsupported` (the connection did not advertise steering), `steer_no_active_turn` (the named parent is not the running prompt, or the adapter answered anything but `injected`) or `steer_timeout` (no adapter answer within 30 s); the manager never surfaces these to a caller — it converts the message into a queued one and answers `delivery: "queued"`. Also (Implemented, ADR-034): a `POST /api/runs/{runId}/recover` whose Phase-1 CAS `WHERE status='Crashed'` lost — the run is not `Crashed` or a concurrent Recover already flipped it `Running`/`Pending` (409, `details.reason = "recover_cas_lost"`), or whose plan resolved to `discard-only` (409, `details.reason = "discard_only"`); a permission answer whose agent session ended — host 410 `session_ended`, a reason-less 410, or `permission_not_pending` over a `crashed \| exited \| lost \| deleted` incarnation — keeps the answer, writes no run state and answers 409 `details.reason = "session_ended"` (Implemented — ADR-177 2026-09-26); an identical retry of a permission row a boundary closed without delivering it (`hitl_requests.response._closed`) answers its reason's refusal instead of 200 — 409 `session_ended` for `session_ended`, 409 `not_awaiting_input` for `request_changed` / `not_requested` — and so does an answer in flight when a boundary closed its row (2026-09-27 review fix); an answer to a row closed before anyone answered it answers 409 `not_awaiting_input`, never `already_delivered`, and a closed row's refusal comes before the assignment claim, whose cancelled-assignment refusal would hide it (2026-09-28 review fix); an answer to a PARKED (`NeedsInputIdle`) project-less local-package assistant permission whose launching user no longer holds the package's edit lock answers 409 `details.reason = "edit_lock_not_held"` before anything is stored (ADR-097, 2026-09-27 review fix); a `POST /api/scratch-runs/{runId}/recover` on a run that is not `Crashed` (past its pre-CAS answers: removed workspace or ended dialog → `PRECONDITION`, `Review` or a live host session → open) answers 409 `details.reason = "scratch_not_recoverable"` with `details.status` and, for `NeedsInputIdle`, `details.next = "respond"` (Implemented — ADR-175 2026-09-26); a `POST /api/runs/{runId}/discard` against a conflicting non-terminal state that is not discardable (409). Also (Implemented — flow-run promotion): a concurrent promote lost the durable-claim CAS (a fresh `claiming` is already present), or a slow promote's finalize was superseded by a same-user stale-claim reclaim that re-minted `promotion_attempt_id` (the superseded attempt writes nothing — Codex F5). Both map to **HTTP 409**. Also (ADR-181): a run workbench git operation found the worktree owned by another writer — a live lifecycle claim, a live promotion claim or a live shared-tree sibling, or a lifecycle claim lost to a racing operation — another claim, or a status change such as a recover committing after the operation's admission, which the claim reads under the run's row lock (`details.reason: busy`); a `POST /api/runs/{runId}/recover` (and its ext twin) or `POST /api/scratch-runs/{runId}/recover` whose worktree a live lifecycle or promotion claim owns — nothing moved, retryable (`details.reason: busy`); a directory already occupying the worktree path on reattach (`details.reason: worktree_path_occupied`, nothing removed); a publish whose public name is on the remote at another head (`pushRejected: non_fast_forward`, `canForce: true`, and the observed `remoteHead` + `remoteRef`; a forced retry leases exactly the confirmed `expectedHead`, and a remote that moved past it is the same classification naming the new head — the local branch is kept); an update's or a squashing PR promotion's force-push that would drop commits only the publication has (`details.reason: publication_diverged`, with `remoteHead`, `remoteRef`, `remoteOnlyCommits` on the update route), refused before anything moves — only the git panel may confirm exactly that head; or the loser of two concurrent finalizes. All **HTTP 409**. Also (Implemented — ADR-228): `POST /api/runs/{runId}/rework-claim/{claim,return,release}` refusals (`execution_host_not_quiescent`, `launch_recovery_conflict`, `empty_commits_confirmation_required`, `dirty_worktree`, `workspace_busy`, and Phase 2b CAS/owner fence lost; all HTTP 409). | `POST /api/runs/[id]/promote` when `promotion.mode = local_merge`; scratch launch/message/discard state gates; `POST /api/runs/{runId}/recover` and `POST /api/runs/{runId}/discard` state gates; the shared `promoteRun` service durable-claim CAS + finalize attempt-token guard for flow **and** scratch runs (§3.2 of the merge-enforcement plan). Also (ADR-126, Designed): when the `auto_promote` sweep calls `promoteRun` and hits a `local_merge` conflict, the `CONFLICT` is its terminal give-up — the run stays `Review`, the sweep CAS-sets `runs.promotion_hold={source:'system'}` and posts exactly ONE system comment (naming the failing target branch), and never retries; it reuses this code and adds none. Also (ADR-062): `POST /api/admin/users` duplicate email; `POST /api/projects/{slug}/members` duplicate member; `PATCH /api/projects/{slug}/members/{memberId}` and `DELETE /api/projects/{slug}/members/{memberId}` raced CAS on member role/remove. All map to **HTTP 409**. Also (ADR-141, Implemented): a branch-sync claim lost to a competing sync/promotion claim, the run-kind concurrency cap reached at `Review→Running` launch, or a force-with-lease push rejected because the branch moved remotely (the local rebase result is kept); all HTTP 409. Also (ADR-181): `web/lib/runs/publication-guard.ts` (`publication_diverged`, from the sync core and the squashing PR promotion), `claimLifecycleOperation` (`web/lib/workbench-lifecycle/service.ts`, which now also refuses a live promotion claim), `promoteRun`'s reverse fence (`web/lib/runs/promote.ts`, which now refuses any live lifecycle claim), and `web/lib/workbench-git/service.ts` (reattach path check, finalize claim). | "Resolve manually" with parent repo path, run branch, target branch, and failing command; for scratch capacity or prompt conflicts, keep the dialog/launcher retryable. For recover/discard 409, refresh the run row — another action already moved its state. For a concurrent/superseded promote 409, the in-flight (or reclaiming) attempt owns finalization — refresh and wait, do not re-fire. (ADR-181) The git panel shows the owning operation from `git-state.busy` and re-reads it; a non-fast-forward publish opens the force confirmation naming the ref, the head and an open PR. |
| `CONFIG`                   | A config file, env var, route body, or capability selection is missing or malformed (`maister.yaml`, `flow.yaml`, `form_schema`, `DB_URL`, unknown scratch MCP/skill/rule id, cross-project executor/task id). Also (ADR-032): an `ai_coding`/`judge` node declares `enforcement: strict` on a capability class the build cannot strictly enforce for ANY agent (with the all-`instructed` `ENFORCEABILITY_BY_AGENT` table, every `strict` class today) — internal over-declaration. Also (declared-artifact contract): manifest artifact violations rejected at load/validate time — duplicate `output.produces[].id` within a manifest, an `input.requires` ref to an unknown artifact id, an `input.requires` object whose declared `kind` mismatches the produced artifact's `kind`, an unsupported artifact `kind`, an invalid `path`/`ref`, or an `artifact_required` gate whose `inputArtifacts` reference unknown artifact ids. The declared-artifact contract **reuses** this existing code — it adds NO new `MaisterError` code. Also (ADR-181): the project's `public_branch_template` rendered no valid branch name — an unknown placeholder, an empty result, or a `branchNameSchema`-invalid name (`details.reason: public_branch_template_invalid`); an invalid template in `maister.yaml` refuses registration before any row is written; and a `POST /api/runs/{runId}/pr/finalize` body carrying `reviewedTargetCommit` / `allowTargetDrift` for a run that is not `Review` (`details.reason: review_only_field`). Body-shape errors on the run workbench routes are **HTTP 400** (their `route-utils` mapping); `sync` keeps its 422. | `lib/config.ts` validators; `lib/db/client.ts`; scratch route body and capability validators; `web/app/api/runs/route.ts` launch precondition + `web/lib/flows/graph/runner-graph.ts` per-node runtime gate (thrown by `assertNodeLaunchable` in `web/lib/flows/enforcement.ts`, before any ACP session / permission deferred is created); manifest artifact validation in `loadFlowManifest` / `validateGraphManifest`. Also (ADR-141, Implemented): Zod body-validation failure or an unknown `runnerId` on `POST /api/runs/{runId}/sync` and `POST /api/v1/ext/runs/sync` (HTTP **422**, distinct from the 409 domain PRECONDITION/CONFLICT surface). Also (ADR-062): Zod body-validation failure on `POST /api/admin/users`, `PATCH /api/admin/users/{userId}`, `POST /api/projects/{slug}/members`, and `PATCH /api/projects/{slug}/members/{memberId}` (body incl. `expectedRole`), plus a missing/invalid `expectedRole` query parameter on `DELETE /api/projects/{slug}/members/{memberId}`. Maps to **HTTP 422**. Also (ADR-181): `web/lib/workbench-git/public-branch-name.ts` (render and `validatePublicBranchTemplate`), `web/lib/config.schema.ts` (`project.public_branch_template`), and `web/lib/workbench-git/service.ts` (finalize body). | Show the offending field path; refuse to start. For a strict-enforcement refusal (HTTP 400, the existing `CONFIG` status mapping), name the node id + class + resolved agent; no worktree/run is created. For a manifest artifact violation, name the offending artifact id / ref / kind / path; the Flow does not enable. (ADR-181) The publish dialog falls back to an editable name pre-filled with the task key. |
| `EXECUTOR_UNAVAILABLE`     | The executor named in run launcher / project override / Flow recommendation / scratch launcher is not registered for this project, or the supervisor readiness check failed before launch side effects. Also: supervisor 5xx during the keep-alive sweeper checkpoint, supervisor 5xx / network failure during resume from the HITL respond idle branch, or scratch prompt delivery failure after the message is durably stored. Both callers treat the code as retryable — sweeper re-attempts on next tick, respond returns 503 `{terminal:false}` to the operator. Scratch message send keeps the dialog retryable. Also (ADR-032): an `ai_coding`/`judge` node declares `enforcement: strict` on a capability class that IS `enforced` for some agent but `unsupported`/`instructed` for the resolved executor's agent (unreachable with the all-`instructed` table; reachable once capability materialization flips cells). Also (Implemented, ADR-034/175): a transient supervisor failure (5xx / network / timeout), or a fenced assignment, during the `POST /api/runs/{runId}/recover` Phase-2 graph re-entry — the run is LEFT `Running` with `resume_started_at` still set (no rollback; an ack may have been lost), 503 returned, the reconciler re-enters it through the same crash-resume claim or re-crashes past grace; retryable. Also (Implemented — PR-mode transient failure, ADR-049, Codex F7): a `pull_request` promote whose `git push` is transiently rejected or whose provider PR API returns a 5xx — a **retryable** side-effect failure (distinct from the config-class PR preconditions, which are `PRECONDITION`/409). The run stays `Review` with **no `pr_url`** stored; the promote is idempotent on retry. Maps to **HTTP 503**. The promote path **reuses** this existing closed-union member — it adds NO new `MaisterError` code; the promote route's `httpStatusForCode` carries the `EXECUTOR_UNAVAILABLE → 503` case (the mapping is code-only, so `PRECONDITION` can map ONLY to 409 — a retryable status needs this distinct retryable code, which is already a union member). Also (Implemented — ADR-167 D5 amendment 2026-09-23): `details.reason = "prompt_incarnation_pending"` from the prompt-admission fence wait is a driver **yield**, never a run outcome — the flow attempt stays `Running` for the continuation worker, the agent run stays `Running` for the agent continuation worker, and scratch keeps the dialog `WaitingForUser` with the message persisted. Also (ADR-181): a transient git or provider failure inside a run workbench git operation — the publish push, an update's fetch or push, the open-PR provider call, the finalize's provider read of the recorded PR (unreadable, or no head reported), discard, or a reattach fetch / `git worktree add` — **HTTP 503**; the lifecycle claim stays `claiming` (retryable) and no after-side row is written. Also (Implemented — ADR-183): `details.reason = "host_pressured"` — the manager's own **state** token for execution-host outbox pressure, **non-terminal**: a driver yield (`details: {commandId, hostReason: "event_outbox_backpressure"}`) that parks the run instead of failing it (flow: a system `node_interrupt`; agent: the agent park; scratch: the retryable dialog), and the queue reason of a launch held `Pending`. Also (ADR-183): a HITL answer the host refused `event_outbox_backpressure` under the HARD bound answers **HTTP 503** with `details.reason = "event_outbox_backpressure"` and stays retryable (`respondedAt` NULL, delivery intent withdrawn, never reattached). | `POST /api/runs` executor resolution and `GET /health` preflight; `POST /api/scratch-runs` readiness/executor gates and `POST /api/scratch-runs/{runId}/messages`; `keepalive-sweeper` Pass 1; `resumeRun` from `/respond` idle branch; `POST /api/runs/{runId}/recover` Phase-2 graph re-entry; the shared `promoteRun` PR side-effect (`pushBranch` / `PrAdapter.createOrUpdatePr`) for transient push/PR-API 5xx failures; `web/app/api/runs/route.ts` launch precondition + `web/lib/flows/graph/runner-graph.ts` per-node runtime gate (thrown by `assertNodeLaunchable` in `web/lib/flows/enforcement.ts`, before any ACP session / permission deferred is created). Also (ADR-141, Implemented): a branch-sync resolver spawn failure / supervisor 5xx (`web/lib/runs/sync-target.ts` `createSession`) — the conflicted state is aborted first, the run stays `Review`, retryable (HTTP 503). Also (ADR-181): the `web/lib/worktree.ts` push/fetch primitives and `web/lib/runs/pr-adapter.ts`, reached through `web/lib/workbench-git/service.ts` and `web/lib/workbench-lifecycle/service.ts`. Also (Implemented — ADR-228): unreachable local execution host on `Crashed` rework claim preflight and Phase 2b Return transaction rollback (HTTP 503, retryable). | Disable launch while supervisor is unavailable; show "start/recover supervisor" guidance. "Pick a different executor" when the project executor is missing; silently retry next tick (sweeper); post-claim respond 503 with `details.reason = delivery_unavailable` and a saved answer (retry delivery); pre-claim 503 does not assert storage; keep scratch dialog input retryable when prompt delivery failed. For a wrong-agent strict-enforcement refusal (HTTP 503), name the node id + class + resolved agent and suggest an executor whose agent enforces the class. For a recover 503, keep the Recover action retryable — the run is still `Running`. For a PR-mode 503, keep the Promote action retryable — the run is still `Review`, no PR was recorded, and a retry resumes idempotently. (ADR-181) Keep the git panel action retryable — nothing was recorded. |
| `FLOW_INSTALL`             | A Flow package install/upgrade failed at any stage: clone, resolve-revision, validate-manifest, or finalize. The install pipeline (ADR-021) carries structured detail in the message — `{source, version, stage, command, exitStatus, output}` — and the two-phase install marks the `flow_revisions` row `Failed` (never left `Installing`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Flow loader and direct Flow installation routes (HTTP 502). After registration the worker records the failing declaration, stage and safe reason.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Show the failing source URL + tag + stage, link to the manifest/command error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ACP_PROTOCOL`             | Supervisor received an ACP message it cannot decode, or saw an unexpected state transition.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Supervisor ACP client.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | "Executor sent an unexpected message" with the raw payload.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `CHECKPOINT`               | Terminal resume failure. Supervisor 400 (spawn refused), 201 with empty `acpSessionId`, or 404 (unknown checkpoint) during `resumeRun` from the `/respond` idle branch. Also raised when `checkpointSession()` receives a malformed 200 response body. Also (Implemented, ADR-034/175): a `POST /api/runs/{runId}/recover` whose Phase-2 dispatch failed unrecoverably — returns 410; the run is `Crashed` again and the UI offers discard-only. A supervisor that merely refuses the retained `resumeSessionId` is NOT this case: the graph degrades observably to a fresh session (`session_fallback`, ADR-081) and the recover succeeds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Web `resumeRun`; web `supervisor-client.checkpointSession`; `POST /api/runs/{runId}/recover` Phase-2 dispatch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Run → `Failed` via `failResumedRun`; respond returns 410 `{terminal:true}`; UI surfaces "this run can't be resumed". For a recover 410, surface discard-only (the run remains `Crashed`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `STEP_CHECKPOINTED`        | Step paused mid-permission by a supervisor checkpoint (Codex review fix #1). The runner-agent observed `session.exited.reason === "checkpoint"` on the SSE stream and called `markCheckpointedFromExit`, transitioning the run to `NeedsInputIdle`. This is NOT a failure — the cancelled permission is journaled for replay on the next `session/resume`. Distinct from `CHECKPOINT` (terminal resume failure).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Web `runner-agent` in both `new-session` and `slash-in-existing` modes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Run is in `NeedsInputIdle`; UI surfaces the same Inbox panel as keepalive-driven idle. Step is replayed by the resume-driver on operator response.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `UNAUTHENTICATED`          | No valid session — request arrived without a cookie or with an expired/invalid session token. Maps to **HTTP 401**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `lib/authz.ts:requireSession()`. Also thrown by `requireGlobalRole()` and `requireProjectRole()` when no session exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Redirect to sign-in page. Never show partial data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `UNAUTHORIZED`             | Session is valid but the caller's role (global or project) is below the required minimum. Maps to **HTTP 403**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `lib/authz.ts:requireGlobalRole()`, `requireProjectRole()`, `requireProjectAction()`. Also (ADR-062): role gate on `POST /api/admin/users`, `PATCH /api/admin/users/{userId}`, `DELETE /api/admin/users/{userId}`, `GET /api/projects/{slug}/members`, `GET /api/projects/{slug}/members/candidates`, `POST /api/projects/{slug}/members`, `PATCH /api/projects/{slug}/members/{memberId}`, `DELETE /api/projects/{slug}/members/{memberId}`. Also (ADR-097, 2026-09-27 review fix): `assertParkedAssistantAnswerable` (`web/lib/scratch-runs/authorization.ts`) — the HITL respond route refuses an answer to a PARKED (`NeedsInputIdle`) project-less local-package assistant permission from anyone but its launching user, under the run lock and before the answer is stored; a live (`NeedsInput`) one stays answerable by any member (ADR-096).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Show "Access denied" with the required role; do not expose the project/resource name to the caller.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `PASSWORD_CHANGE_REQUIRED` | Session is valid but the account still has `users.must_change_password = true` (seeded admin / admin-forced reset). Maps to **HTTP 403**. Fails closed on every role-gated API.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `lib/authz.ts:requireActiveSession()` (called by `requireGlobalRole()` / `requireProjectRole()`). `requireSession()` / `getSessionUser()` stay permissive so the change-password flow itself works.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Route the user to `/change-password`; block all other actions until cleared.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ACCOUNT_INACTIVE`         | Session is valid but `users.account_status != 'active'` (pending approval or disabled after an old session was issued). Maps to **HTTP 403**. Credentials sign-in also rejects pending/disabled accounts before session creation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `lib/authz.ts:requireActiveSession()`; credentials preflight in `web/app/(auth)/actions.ts` and provider verification in `web/auth.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Show pending-approval or disabled-account guidance; block protected app/API actions until an admin activates or re-enables the account.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `EMBEDDING_UNAVAILABLE`    | **(ADR-122 — Implemented.)** A transient embedding-provider outage after bounded retry (timeout / 429 / 5xx / network / malformed response); a deterministic provider 4xx (400/401/403/404/422 — everything except 408/429) maps to `CONFIG` instead. The ONLY new code for the Project Brain; all Brain validation reuses `CONFIG` (bad settings / dimension mismatch / brain-not-enabled / deterministic provider 4xx), `PRECONDITION` (Brain migration lineage not provisioned), and `CONFLICT` (exact-dup race). Maps to **HTTP 503** (retryable). On the harvest path it is treated as **transient** — the consumer throws so the `domain_events` cursor holds and the window redelivers; no event is lost. Secrets are NEVER in the message or logs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `web/lib/brain/openai-compatible.ts` (`embed`/`complete` after retries exhausted); surfaced by the recall/retain ext routes + `memory_recall`/`memory_retain` MCP tools via the new `httpStatusForExtCode` `EMBEDDING_UNAVAILABLE → 503` arm; the `memory_harvest` consumer (throw-and-hold).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | "Embedding provider unavailable — retry, or check the platform embedding-provider configuration." Recall/retain stay retryable; the harvest cursor holds and retries next tick.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `BUDGET_EXCEEDED`          | **(ADR-101 — Implemented.)** The execution-policy `budget` axis hard-cap was breached: a run's token spend reached `hardMaxTokens` (= `maxTokens × MAISTER_BUDGET_HARD_MULTIPLIER` when unset) at `run`/`task` scope, or a `tree`-scope token/wall-clock breach cascade-terminated the run-tree. The budget watchdog calls `deleteSession`, then marks the run terminal `Failed` with this code — NEVER before the session is confirmed stopped/absent (a kill that returns `EXECUTOR_UNAVAILABLE` leaves the run live to retry next tick; a `404` proceeds). Not a thrown 4xx from a route — it is recorded as the run's terminal `errorCode`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The budget watchdog pass in `web/lib/runs/keepalive-sweeper.ts` (per `runs.run_kind`: flow `markNodeFailed` → `Failed`, agent `finalizeAgentRun` → `Failed`, scratch `markScratchCrashed(terminal:"failed")` → run `Failed` (+ `scratch_runs.dialog_status=Crashed`, the scratch dialog FSM has no `Failed` state)); a `tree` breach goes through `cascadeAbandonRunTree` first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Run is terminal `Failed` (NON-recoverable — Recover gates on `Crashed`) with `errorCode = BUDGET_EXCEEDED` — same Failed-run remediation surface. The task auto-returns to `Backlog` and the Launch button reappears; the operator may Raise the ceiling at the `budget_breach` escalate HITL (before hard-cap) or relaunch.                                                                                                                                                                                                                                                                                                                                                                         |

> **ADR-139 Project Automations adds NO new `MaisterError` code** (Implemented).
> It reuses the existing closed union with these exact route and dispatcher
> meanings:
>
> - **`CONFIG` → HTTP 400:** malformed one-time body or `If-Match`, invalid
>   IANA timezone/local time, nonexistent spring-forward wall time,
>   ambiguous fall-back wall time without `earlier`/`later`, invalid opaque
>   cursor, or a stored launch request which can no longer be normalized.
> - **`PRECONDITION` → HTTP 409:** archived project, deleted/terminal/busy/
>   flagged/blocked/unconfigured task, package/Flow/runner incompatibility,
>   or repository/branch/worktree preflight refusal at due dispatch. These are
>   terminal intent outcomes; the dispatch may return its safe DTO instead of
>   treating the completed decision as a transport failure.
> - **`CONFLICT` → HTTP 409:** same idempotency key with a different canonical
>   request, stale/missing/malformed ETag revision, cancel/edit after claim,
>   tick-versus-Run-now winner loss, or stale agent-schedules revision. UI
>   refreshes the safe DTO; it never string-matches the stored message.
> - **`EXECUTOR_UNAVAILABLE` → HTTP 503 when unhandled:** a temporary runner,
>   supervisor, or network failure after a scheduled claim is instead persisted
>   as `RetryWaiting` after one minute, then five minutes (three total claims
>   per `armed_at`). The create and Run-now routes return the resulting safe
>   intent DTO with HTTP 200; the generic error mapping remains HTTP 503 when
>   this error escapes another route. Raw upstream text, paths, and credentials
>   are never stored or returned.
>
> A scheduler item refusal records code-level outcome on its own durable intent
> while the shared dispatcher attempt can still succeed. No new code, status,
> or raw error serialization is introduced.

> **The declared-artifact contract (ADR-037/038) adds NO new `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union). Beyond the `CONFIG` / `PRECONDITION` reuses above, two artifact-contract outcomes have **no thrown code at all**: an unsatisfied `artifact_required` gate records `gate_results.status = "failed"` (the gate-result lifecycle, not an exception); a `human_review` refusal driven by a failed blocking gate is a blocking gate failure (no HTTP code). Neither maps to an HTTP status.

> **ADR-093 (project onboarding) adds NO new `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
> closed union). A failed `git clone` keeps `code = "PRECONDITION"` (HTTP 409,
> the existing repo-onboarding row above); the new **clone-failure reason** is
> purely **advisory context**, never a code:
>
> - **`reason` is advisory on the unchanged `PRECONDITION` code (Implemented).** > `classifyGitError(stderr)` derives one of `SSH_AUTH | SSH_HOSTKEY |
HTTPS_AUTH | NOT_FOUND | NETWORK | UNKNOWN`. The classification logic +
>   marker strings live in [`system-analytics/git-integration.md`](system-analytics/git-integration.md)
>   (R7) — not restated here.
> - **`{ reason, detail }` shape (Implemented).** `detail` is the **redacted** git
>   stderr (`redactUrl` applied), **truncated to ~4 KB**. Both ride a new
>   additive optional `MaisterError.details?: Record<string, unknown>`; the
>   `POST /api/projects` `errorResponse` serializes the body as
>   `{ code, message, reason?, detail? }`.
> - **`MaisterError` gains an additive optional `details?` (Implemented).** Backward
>   compatible — existing throws (which pass no `details`) and every other code
>   are unaffected. The field carries structured advisory context only; it never
>   replaces `code`.
> - **UI branches on `code`, NEVER string-matches (Implemented).** The form maps
>   `reason` → a specific i18n remediation (e.g. `SSH_AUTH` → `ssh-add`;
>   `github.com` + `HTTPS_AUTH` → the `gh auth login` / token / SSH fork) and
>   shows `detail` in a collapsible "git output" block. The one-off HTTPS token
>   (`MAISTER_GIT_TOKEN`) is NEVER in any `detail`, error, or log.

> **Capability materialization (ADR-041/044) adds NO new `MaisterError`
> code** (ADR-008 closed union). It reuses three existing codes at new call
> sites (all Designed, Phase 0 spec):
>
> **`CONFIG` new call sites (Designed):**
>
> - **Unknown/unsupported capability ref at validate or launch** — `loadProjectConfig()`
>   (carve-b: `validateNodeSettings` rejects any `settings.mcps[]`,
>   `restrictions[]`, `settingsProfile`, or `tools` ref not present in the project
>   `capability_records`, or present but with `agents` not including the selected
>   executor agent). HTTP 400 from both the project-register and run-launch paths.
>   Names the offending node id + ref + capability kind in the message.
> - **Long-living session profile-digest mismatch** — runner rejects reuse of an
>   existing ACP session when `materialization_plan.profileDigest` of the new node
>   differs from the session's recorded digest and no session boundary is declared.
>   HTTP 400 from the graph runner before `spawnSession`. Names both digests.
>
> **`EXECUTOR_UNAVAILABLE` new call site (Designed):**
>
> - **Newly reachable once a `claude` cell flips to `enforced`** — when a node
>   declares `enforcement: strict` on a capability class that IS `enforced` for
>   `claude` but the resolved executor uses `codex` (which stays `instructed`), the
>   launch gate throws `MaisterError("EXECUTOR_UNAVAILABLE")` (HTTP 503) per the
>   existing `assertNodeLaunchable` code path. This path was unreachable with the
>   all-`instructed` table; it becomes reachable as Phase 5 flips cells. Names
>   the node id + class + resolved agent + suggests an executor whose agent enforces
>   the class.
>
> **Project dependency failures (Implemented, ADR-218).** Registration validates
> dependency identifiers, versions and coordinates before committing. Invalid
> project configuration returns HTTP 422. Once the project and declarations
> commit, registration returns HTTP 201. A worker records a fetch, member
> validation or setup failure against the affected declaration. An active
> package manager can inspect its stage and reason in project settings.
> A global administrator can retry a known failure. An interrupted setup with
> an uncertain outcome requires exact material evidence and confirmed recovery.
> See the [dependency lifecycle](system-analytics/project-dependency-installation.md).

> **Merge enforcement adds NO new `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
> closed union; ADR-058/049). Flow-run promotion and `pull_request` mode reuse three
> existing codes at new `promoteRun` call sites (all Implemented):
>
> - **`PRECONDITION` → HTTP 409** — promote-time config/precondition refusals: PR-mode
>   preflight (provider CLI `gh`/`glab` missing on PATH; `GITEA_TOKEN`/`GITVERSE_TOKEN`
>   unset for the gitea-family REST adapter; remote not configured; push rejected for a
>   config reason; `generic` provider unsupported); target branch invalid/missing;
>   target-drift (target advanced since the ReviewPanel rendered, no `allowTargetDrift`
>   override — Codex F6); readiness not-ready/stale (the second `assertEvidenceReady`
>   re-gate); a legacy run predating the promotion gates lacking derivable branch
>   metadata (Codex F4). The run stays `Review`; no durable claim is taken.
> - **`CONFLICT` → HTTP 409** — `local_merge` merge conflict (`createMergeConflictAssignment`,
>   run stays `Review`); a concurrent promote that lost the durable-claim CAS (a fresh
>   `claiming` is already present); a slow promote whose finalize is superseded by a
>   same-user stale-claim reclaim that re-minted `promotion_attempt_id` (the superseded
>   attempt writes nothing — Codex F5).
> - **`EXECUTOR_UNAVAILABLE` → HTTP 503 (retryable)** — a transient `git push` rejection or
>   provider PR-API 5xx during a `pull_request` promote (Codex F7). The run stays `Review`
>   with no `pr_url`; retry is idempotent. The route's `httpStatusForCode` is code-only, so
>   `PRECONDITION` can map ONLY to 409 — a retryable status needs this distinct retryable
>   code, and `EXECUTOR_UNAVAILABLE` is already a closed-union member (not an addition).
>   The promote route's `httpStatusForCode` carries the `EXECUTOR_UNAVAILABLE → 503`
>   case.

> **The workbench adds NO new `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
> closed union; ADR-064/052/053). The workbench reuses one existing code (`CONFIG`)
> at new call sites (all Implemented), plus a bare HTTP 404 status and RSC
> blob page states that are NOT `MaisterError`s:
>
> - **`CONFIG` → HTTP 400** new call sites: every `…/files?path=` tree route (run +
>   project) when `?path=` fails `repoRelPathSchema` (`..` segment, absolute,
>   leading `/` or `-`, NUL). Thrown by `web/lib/worktree.ts` (`repoRelPathSchema`).
>   Names the offending path. (The flow-graph layout `PUT` was removed with the
>   layout store — ADR-064 moves authored layout into `flow.yaml`.)
> - **HTTP 404 (bare, NOT a thrown `MaisterError`)**: `GET …/graph` /
>   `…/graph-status` for a genuinely unknown run, a run with no flow, or no pinned
>   manifest; the file routes when a validated `?path=` is not in the git-tracked
>   tree (`.git/` / gitignored / untracked / unknown). The route returns a bare
>   `404` with a `{message}` body — it does NOT throw `PRECONDITION` (whose
>   canonical mapping is **409**, code-only). Access denied (non-member or
>   below-`member` role) is **403** via `requireProjectAction`, the app-wide
>   convention — NOT 404.
> - **RSC blob page states, no HTTP status / no `MaisterError`:** on the `?file=`
>   render path a tracked blob over `MAISTER_WORKBENCH_MAX_FILE_BYTES` renders the
>   `file-too-large` page state (`readBlob` → `{kind:"too-large",size}`) and a
>   binary blob the `file-binary` page state (`{kind:"binary"}`). The retired
>   `…/files/content` route's HTTP **413**/**415** no longer exist (ADR-066); these
>   are `readBlob` markers the server component branches on, not thrown domain
>   errors.

> **The workbench lifecycle adds NO new `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
> closed union). Workbench lifecycle actions reuse existing codes at the
> stop/archive/drop/export/snapshot/handoff routes:
>
> - **`CONFIG` → HTTP 400** — strict route-body validation failure, including
>   spoofed body fields such as project id, worktree path, current branch, or
>   session handles. The service only sees validated user intent fields.
> - **`PRECONDITION` → HTTP 409** — live state refused for archive/drop/export/
>   snapshot/handoff; clean worktree refused for snapshot commit; dirty worktree
>   refused for handoff; dirty export without explicit snapshot consent; missing
>   selected remote; unsafe worktree path outside `MAISTER_WORKTREES_ROOT`.
> - **`CONFLICT` → HTTP 409** — preserve failure, different-head local/remote
>   branch collision, stale drop run-status CAS, local git conflict, lifecycle
>   operation claim race on
>   `workspaces.lifecycle_operation_*`, or export push rejected as
>   non-fast-forward. The non-fast-forward payload includes
>   `pushRejected=non_fast_forward`, `canForce=true`, a retry hint and the
>   observed `remoteHead`; a confirmed retry sends it back as `expectedHead`
>   and the push leases exactly it (ADR-181).
> - **`EXECUTOR_UNAVAILABLE` → HTTP 503** — transient supervisor stop failure,
>   transient export push failure, handoff remote-existence check failure, or
>   handoff push failure. Retry leaves the run/workspace in the current state;
>   transient handoff push failures keep the lifecycle claim retryable and reuse
>   same-head local/remote handoff refs idempotently.

> **Flow Studio + the MCP/runner catalogs (ADR-065/070) add NO new `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union). They reuse four existing codes at new call sites (all Designed):
>
> **`CONFIG` new call sites (Designed):**
>
> - **Invalid manifest on draft save / publish** — `validateGraphManifest` + `compileManifest` hard-gate in the flow editor draft PATCH and publish-local routes; invalid manifest → `CONFIG` (422), draft row unchanged.
> - **Unknown MCP/skill ref in manifest** — resolved by the carve-b validation extended to flow-package `mcps?` top-level declarations; unknown ref → `CONFIG` (422).
> - **Required MCP unresolved at launch** — `launchRun` after the unknown-cap-ref check; a REQUIRED MCP that cannot resolve+materialize → `CONFIG` (409).
> - **version-binding bad enum** — `PATCH /api/projects/{slug}/flows/{flowId}/version-binding` with a value outside `{pinned, latest}` → `CONFIG` (422).
> - **Bridge of invalid package** — `installAuthoredFlowPackageBridge` on an invalid authored package → `CONFIG` (422).
>
> **`CONFLICT` new call sites (Designed):**
>
> - **Stale `expectedDraftVersion`** on the flow editor draft PATCH → `CONFLICT` (409), row unchanged.
> - **Platform MCP delete while referenced** — `DELETE /api/admin/mcp-servers/{id}` when usage references exist → `CONFLICT` (409) (mirrors the `assertCanDisable` runner-CRUD guard).
>
> **`PRECONDITION` new call site (Designed):**
>
> - **Platform MCP delete of unknown id** — `DELETE` or `PATCH` against an unknown `mcp-servers/{id}` → `PRECONDITION` (409) (mirrors the runner-CRUD unknown-id guard).
>
> **`EXECUTOR_UNAVAILABLE` new call site (Implemented):**
>
> - **Required MCP agent-unsupported (strict)** — a REQUIRED MCP cannot materialize because the resolved agent does not support it → `EXECUTOR_UNAVAILABLE` (503), thrown by `firstAgentUnsupportedRequiredMcp` at the launch precondition, BEFORE a worktree or a run row exists. Two reasons qualify (ADR-179): the server's `supported_agents` exclude the agent, or the server's **transport** is not in `mcpTransportsForAdapter(agent)` (codex + `sse`). Non-REQUIRED (additional) MCP absence is non-fatal — an additional ref is withheld instead, with a reason persisted into `runs.withheld_mcps` (`platform-untrusted` | `exec-untrusted-stdio` | `agent-unsupported-transport`).
>
> **`CONFIG` new call sites (Implemented — ADR-179):**
>
> - **Malformed MCP value** — an `env`/`headers` value or `bearerTokenEnv` that STARTS with `env:` and fails `^env:[A-Za-z_][A-Za-z0-9_]*$` → `CONFIG` (422) naming the field (`env.<key>`, `headers.<name>`, `bearerTokenEnv`). Applies to the platform and project MCP bodies, the binding overlay, and the package manifest. A LITERAL value is ACCEPTED — the secret guard is a UI warning, never a refusal. The supervisor mirrors the refusal as `PRECONDITION` (409). A literal header value carrying CR, LF, or another control character is refused the same way.
> - **Bearer/`Authorization` conflict** — `bearerTokenEnv` set alongside an `Authorization` header row (case-insensitive) → `CONFIG` (422) on field `bearerTokenEnv`; the supervisor mirrors it as `PRECONDITION` (409). The MCP authorization spec fixes one source of truth for that header.

> **The platform-user + project-member admin surface (ADR-062) reuses existing codes and adds none** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union). New call sites for `CONFIG` (invalid body/Zod — HTTP 422), `CONFLICT` (duplicate email, duplicate member, raced CAS — HTTP 409), `PRECONDITION` (hard-delete of referenced/non-pending user, add nonexistent user, self-delete — HTTP 409), and `UNAUTHORIZED` (role gate — HTTP 403) are noted in the relevant rows above.

> **Model discovery + application adds NO new `MaisterError` or `SupervisorErrorCode`**
> ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union;
> [ADR-076](decisions.md#adr-075)). The model-catalog resolver and the configured-model
> application reuse existing codes at new call sites (all Implemented). The governing
> rule is _a per-source discovery failure NEVER fails the whole resolve_ — so source-level
> problems are reported as a per-source `status` inside an HTTP **200**, not thrown.
>
> **`CONFIG` → HTTP 422 (web proxy, new call site):** `POST /api/admin/acp-runners/model-suggestions`
> — invalid body or a raw (non-`env:`) secret in a provider field. A
> _missing / unset_ env-ref name is NOT a 422 — it degrades gracefully to that provider source's
> `status:"error"` inside a 200 (ADR-076 §2: a per-source failure never fails the resolve). The bare
> env-ref name never leaves the supervisor host; secret values are never returned or logged.
>
> **`EXECUTOR_UNAVAILABLE` → HTTP 503 (web proxy, new call site):** the same route when the
> supervisor is unreachable or returns 5xx during `POST /model-catalog/resolve`. The runner modal
> keeps the offline `presets.ts` layer and a retry affordance. Reuses the existing retryable
> closed-union member.
>
> **`PRECONDITION` → HTTP 409 (supervisor, new call site):** the supervisor `POST /model-catalog/resolve`
> Zod boundary rejects a malformed draft (unknown adapter, an `env:`-prefixed or raw-secret value in
> an env-ref field, or a malformed provider union). This is the ONLY
> request-level status the resolve route throws.
>
> **`ACP_PROTOCOL` (supervisor, classification only — NOT thrown by resolve):** a malformed
> adapter / provider source response is the `ACP_PROTOCOL` _class_ of failure, but inside the
> resolve it is captured as that source's `status: "error"` within a 200 response, never raised as a 500. The existing live-session `ACP_PROTOCOL` (500) call site is unchanged.

> **The platform-agent substrate (ADR-089/090) reuses existing codes and adds none**
> ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union). New call
> sites (all Implemented):
>
> - **`CONFIG` → HTTP 422** — invalid agent definition at registration (bad/unknown
>   frontmatter keys — the removed `scope`/`project` fields now fail loudly — or a
>   `workspace_ref` without `workspace: repo_read`); a flow
>   node's `settings.agent` referencing an unknown catalog agent or an agent whose
>   `triggers` lacks `flow`; `settings.agent` declared without
>   `compat.engine_min >= 1.5.0`; invalid cron expression / timezone / event kinds on an
>   agent trigger binding.
> - **`EXECUTOR_UNAVAILABLE` → HTTP 503** — the standalone agent runner chain resolves to a
>   missing/disabled/not-ready runner at any tier (no fallback); `mode=subagent` resolved to
>   a non-`claude` capability runner; `workspace ∈ {none, repo_read}` resolved to a runner
>   with `permission_policy=dangerously_skip_permissions`.
> - **`PRECONDITION` → HTTP 409** — launch refusals at every agent entry point: agent
>   disabled or quarantined (`agents.quarantined_at` set), `risk_tier=destructive` while the
>   ADR-041 enforcement flip is blocked, the requested trigger absent from the agent's
>   `triggers`, the project's pinned package revision lacking the agent or the requested
>   trigger (pin divergence), an unresolvable `workspace_ref` (no trigger-derived ref and no
>   literal branch), a dirty `repo_read` baseline (`statusPorcelain` non-empty), attaching an
>   agent whose providing package is not enabled in the project, or launching an
>   `unconfigured` (flowless) task.
> - **`CONFLICT` → HTTP 409** — attaching an already-attached agent
>   (`agent_project_links` uniqueness).

> **Flow Studio Phase C (ADR-096) adds NO new `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union). It reuses three existing codes at new call sites (Designed — editable local packages):
>
> - **`PRECONDITION` → HTTP 409** — a local-package file op (`GET/PUT/DELETE/move` under `/api/studio/local-packages/{id}/files/...`) whose artifact `path` escapes the row's `working_dir` (realpath containment rejecting `..`, absolute paths, symlink escape, or any `.git/` path). The `resolveWithinWorkingDir` guard throws before any write.
> - **`CONFIG` → HTTP 422** — a local package whose `working_dir` is missing or malformed (manual deletion, bad scaffold).
> - **`CONFLICT` → HTTP 409** — a working-dir write attempted without a live session edit-lock (the lock is held by another session, or the caller's lock expired / was taken over). The session-scoped lock mirrors `runs.keepalive_until`.
>
> Thrown by `web/lib/local-packages/*` (the `resolveWithinWorkingDir` confinement helper + the lock service's `assertHoldsLock`) and the `/api/studio/local-packages/*` routes. The cut-version path reuses the installer's existing `FLOW_INSTALL` on clone/install failure.

> **The ADR-121 task queue reuses existing codes and adds none**
> ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union).
> New call sites:
>
> - **`CONFLICT` → HTTP 409** — a gating-kind (`blocks`/`depends_on`/`requires`)
>   relation create that would close a dependency cycle, evaluated INSIDE the
>   insert transaction under a per-project advisory lock (no TOCTOU). Thrown by
>   `addTaskRelation` (`web/lib/social/relations.ts`); surfaces at BOTH the web
>   relations route and the ext relations route (`relations:create`). UI action:
>   surface "would create a dependency cycle" and leave the edge unsaved.
> - **`CONFIG` → HTTP 422** — out-of-set `priority` or out-of-range
>   `triage_confidence`/`confidence` on the human task PATCH or the ext triage op
>   (the DB CHECK is the final backstop). `taskQueueSettings` with an unknown key
>   or `maxInFlightAuto < 1` on the project settings PATCH.

> **The orchestrator engine (ADR-098) reuses existing codes and adds none**
> ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union).
> The orchestrator / delegation paths (`run_delegate` / `run_plan` / `run_collect`
> / `run_cancel` / `run_message` / `run_promote` / `run_rework` over the MCP
> facade, the governed run-tree, and the idle-checkpoint wait/resume) map onto the
> existing closed union. **(Implemented, ADR-098/099/100.)** New call sites:
>
> - **`PRECONDITION` → HTTP 409** — a `run_delegate` / `run_plan` naming an agent
>   not resolvable through the project's enabled + trusted catalog (unresolvable /
>   untrusted delegation target — "resolve+trust" is physically separate from
>   "launch", and **no child run is created** on refusal);
>   **(Implemented — [ADR-163](decisions.md#adr-163-flow-target-delegation--carrier-task-shared-admission-canonical-flow-launcher))** the same code covers a FLOW target that
>   is unknown, outside the token's project, not `Enabled`/`UpdateAvailable`,
>   `untrusted`, missing an enabled revision, on a revision that is not
>   `Installed`, or whose package setup is `pending`/`failed`, or with no Ready platform
>   ACP runner to launch it; plus `run_rework` or `run_message` addressed to a
>   flow child (neither applies to one), a `run_cancel` of an already-terminal
>   child (`CONFLICT`, see below), and a delegation whose orchestrator
>   terminalized DURING the child's launch (the just-born child is abandoned
>   through the parent's cascade and its live session torn down); `run_plan`
>   answers the ONE code every collected resolution failure shares, else
>   `PRECONDITION` for a mixed batch, each line tagged `[CODE]`; a cross-batch
>   `dependsOn` / `requires` reference outside the plan being written; **a run-bound
>   ext token whose orchestrator has TERMINALIZED** (`Done`/`Failed`/`Crashed`/
>   `Abandoned`) on any of delegate/plan/collect/cancel/promote/rework/message
>   (`resolveActiveBoundRun` fail-closed — a stale token cannot mutate a terminal
>   tree; Codex adversarial review). **(Implemented — ADR-102)** Three shared-tree
>   `run_promote` refusals: the promote-time **settled-gate** is not met (a shared
>   sibling, same `root_run_id`, is still in a writable status — the complement of
>   `SETTLED_RUN_STATUSES`); the promote target is **not a shared child / has no
>   resolvable tree workspace** (no `(root_run_id, workspace_mode='shared')` row);
>   or **nothing is in `Review`** (the tree was already promoted — an idempotent
>   no-op). All map to HTTP 409; no merge runs and no sibling is flipped.
> - **`CONFIG` → HTTP 422** — a flow declaring an `orchestrator` node with
>   `compat.engine_min < 1.6.0` (engine floor); an over-`max_fanout` /
>   over-`max_depth` request (bounds, decided inside the launcher's run-insert
>   transaction; nothing written); a cyclic task DAG in
>   `run_plan`; **(Implemented — [ADR-163](decisions.md#adr-163-flow-target-delegation--carrier-task-shared-admission-canonical-flow-launcher))** a `target` carrying BOTH or
>   NEITHER of `agentId`/`flowId`; an agent-only field (`workspace`,
>   `workspaceMode`, `persistent`, `addressableKey`) on a flow target; `title` on
>   an agent `mode: run` target; a flow whose manifest `schemaVersion` is
>   unsupported, whose engine range is incompatible with this engine, or whose
>   stored manifest this engine cannot execute; a `run_plan` per-kind option
>   violation (refused before resolution, every violating entry at once);
>   a `strict` path-scope enforcement declaration (the Phase-2 policy
>   gap — refused until [ADR-099](decisions.md#adr-099-persistent-swarm-layer-2--addressable-sessions-star-routed-messaging-worktree-modes-per-agent-read-only) lands). A `workspace_mode: shared`
>   delegation with a writable worktree is NO LONGER a `CONFIG` launch gate — the
>   shared-tree review/promote model is specified in
>   [ADR-102](decisions.md#adr-102-shared-worktree-tree-level-reviewpromote-ownership)
>   (Designed); see the shared-tree promote refusals under `PRECONDITION`/`CONFLICT`
>   below.
> - **`CONFLICT` → HTTP 409** — a concurrent orchestrator resume (two child-settle
>   events racing the same `WaitingOnChildren → Running` wake); a merge conflict
>   promoting a reviewed child (`run_promote` or as-plan auto-promote, ADR-100) —
>   the child stays in `Review`, never auto-resolved. **(Implemented — ADR-102)** A
>   shared-tree `local_merge` conflict on the single tree-promote: ALL shared
>   children of the tree STAY `Review`, no sibling is flipped (the conflict path
>   runs BEFORE the cross-tree settle flip), never auto-resolved. A concurrent
>   shared tree-promote that loses the promotion durable-claim CAS on the shared
>   `workspaces` row also resolves `CONFLICT` (one winner merges; the losers are
>   no-ops). A `run_rework` on a shared child is refused `CONFLICT` while the tree
>   promote is in progress / done (the rework fences on the allocator-`workspaces`
>   row's `promotion_state ∈ {'claiming','done'}` under FOR UPDATE — `reworkChildRun`
>   serializes with the promote claim/finalize so the git target is never mutated
>   before the settle).
> - **`CHECKPOINT`** — an orchestrator `session/resume` failure when waking from
>   `WaitingOnChildren` (terminal resume failure, same class as the idle-checkpoint path).
> - **`EXECUTOR_UNAVAILABLE` → HTTP 503** — a child-run spawn or concurrency-cap
>   failure during delegation (retryable).

> **The shared-worktree tree-level review/promote model (ADR-102) adds NO new
> `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
> closed union; **Implemented — ADR-102**, supersedes ADR-099 §4's launch gate). The
> single tree-level `run_promote` for a `workspace_mode='shared'` writable tree
> reuses two existing codes at new call sites (folded into the orchestrator block above):
> **`PRECONDITION` → 409** for the promote-time settled-gate, a target that is not a
> shared child / has no resolvable tree workspace, or nothing in `Review` (already
> promoted); **`CONFLICT` → 409** for the `local_merge` tree conflict (all shared
> children stay `Review`) and the lost promotion durable-claim CAS. There is NO
> `CONFIG` launch gate for shared writable worktrees any more.

> **ADR-108 (guardrail/hook engine) adds NO new `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
> closed union; **Designed**). A guardrail trip is a recoverable escalation
> (`Running → NeedsInput` + a `hook_trip` HITL), never a terminal `Failed` — so no
> new discriminant. An invalid `hooks` block (negative caps, empty `allowedPaths`,
> unknown lifecycle) reuses **`CONFIG`** at compile/load; a `strict` > `enforcement.hooks` declaration reuses the existing ADR-032 strict-refusal branch
> (`CONFIG` / `EXECUTOR_UNAVAILABLE`). The deterministic supervisor enforcement is
> not modeled as a thrown code (the ADR-041 static table stays frozen).

> **ADR-107 (version-adopt launch) + ADR-113 (PR-to-source) add NO new `MaisterError`
> code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed union;
> **Implemented**). Version-adopt launch reuses **`CONFLICT`** (an
> `adopt`/`cut_and_adopt` option not in the launch-detected available set, or a
> `cut_and_adopt` on a package locked by another session) and **`PRECONDITION`** (a
> `cut_and_adopt` whose cut gate fails artifact validation — the launcher can still
> `keep`). PR-to-source reuses **`CONFLICT`** (`targetSourceId` not in the
> `package_sources` allow-list; a non-fast-forward push — retryable), **`PRECONDITION`**
> (an invalid branch name at the git sink; auth / no reachable remote), and **`CONFIG`**
> (no source url / unsupported provider for the PR). Two-phase publish leaves the
> `last_pushed_branch`/`last_pr_url` markers unset on any failure.

> **The unified runner & session model (ADR-114) adds NO new `MaisterError`
> code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
> closed union; Designed). An undefined `session:` reference, a `consensus` node
> placed inside `sessions:`, an unbound runner slot at load, or any other
> invalid/unbound session graph reuses **`CONFIG`**; a runner slot that resolves
> to no concrete host runner (no binding + no auto-match) reuses
> **`EXECUTOR_UNAVAILABLE`**. A session switch whose adapter does not advertise
> `sessionCapabilities.resume` reuses the existing supervisor **`CHECKPOINT`**
> terminal-resume failure. New call sites: `web/lib/config.ts`
> (`loadFlowManifest` session validation), `web/lib/acp-runners/resolve.ts`
> (per-session resolution), and the `POST /api/runs` launch precondition.

> **Run continuation controls (ADR-160 / ADR-161) add NO new `MaisterError`
> code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
> closed union). Both features reuse existing codes at new call sites:
>
> - **`PRECONDITION` → HTTP 409 (ADR-160, Implemented):** a rework claim refused by
>   any eligibility term — `runs.status` not `Review`, `run_kind` not `flow`
>   (the message names branch sync / relaunch, because an agent run has no
>   `node_attempts` to anchor on), `parent_run_id` set, `workspace_mode` > `shared`, a launched evaluation lineage, an absent or `removed_at`
>   workspace, or an unresolved re-entry node (the message names the relaunch
>   escape hatch). Also on return: the run is not `HumanWorking`, the claim is
>   an ADR-030 takeover rather than a `review_rework_claim`, the requested
>   `remote` is not in the `listRemotes()` allow-list, or the fetch left the
>   branch non-fast-forwardable — the last carries `{command, localSha,
remoteSha, aheadBy, behindBy, instructions[]}` as advisory detail so the UI
>   can render a copyable block. **`PRECONDITION` → HTTP 409 (ADR-161,
>   Implemented):** an interrupt refused by any admission term — the run is not
>   `Running`, not a flow run, has no `Running` node attempt, or the node is
>   `cli`/`check` (the message names the deferral explicitly; interrupting a
>   detached process group is out of v1 scope).
> - **`CONFLICT` → HTTP 409 (ADR-160, Implemented):** the `Review → HumanWorking`
>   CAS lost to a concurrent claimer; the global concurrency cap was full at
>   claim time (**never** queued as `Pending` — the scheduler cannot start a
>   human); a return against a dirty worktree or with a zero-commit range.
>   **(ADR-161, Implemented):** the `Running → NeedsInput` CAS lost to the node's
>   own completion, or a restart refused because the run already holds
>   `MAISTER_MAX_OPERATOR_RESTARTS` attempts carrying
>   `decision='operator_interrupt'`.
> - **`UNAUTHORIZED` → HTTP 403 (ADR-160, Implemented):** a return or release
>   attempted by an actor other than the claim's `owner_user_id`. **(ADR-161,
>   Implemented):** a machine/agent token answering a `node_interrupt` HITL —
>   refused at the `respondToHitl` chokepoint before any mutation, the same
>   human-actor-only posture as `hook_trip`.
> - **`CONFIG` → HTTP 400 (ADR-160, Implemented):** a flow manifest declaring the
>   flow-level `reentry` field below engine floor `3.5.0`, or naming a node id
>   absent from the compiled graph (the message names the id).
> - **`EXECUTOR_UNAVAILABLE` → HTTP 503 (ADR-160, Implemented):** the return's
>   single ledger transaction failed — the run stays `HumanWorking` with the
>   claim open and the operation is fully retryable. **(ADR-161, Implemented):**
>   the pre-transaction `checkpointSession` was undeliverable; it **re-throws
>   with no mutation**, so the run stays `Running` and there is no split-brain.
>
> Two outcomes have **no thrown code at all**: gates staled by a rework return
> move through the ordinary `gate_results` lifecycle, and a `checkpoint_ref`
> missing at restart time **degrades to workspace policy `keep` with a WARN**
> rather than throwing — it is never guessed.

## Execution-host contract (Implemented — ADR-166)

> **ADR-166 adds NO new `MaisterError` code.** The local execution-host
> contract reuses the closed union: a stale assignment epoch rejected by the
> supervisor (`409 FENCED`) surfaces as **`CONFLICT`** with
> `details.reason = "assignment_fenced"` (+ `runId`, `commandEpoch`,
> `hostEpoch`); a refused host registration (`readiness_reason =
identity_changed`) surfaces as **`EXECUTOR_UNAVAILABLE`** with
> `details.reason = "host_identity_mismatch"` (web-minted); every host
> refusal of an envelope, handle, or path reuses **`PRECONDITION`** with a
> typed `details.reason` token; an unknown-outcome transport failure after
> the per-kind retry budget is **`EXECUTOR_UNAVAILABLE`**; a prompt whose
> acceptance receipt cannot be resolved after a transport failure is
> **`ACP_PROTOCOL`** (`details.reason = "turn_lost" | "receipt_missing" |
> "ledger_write_failed"`), or **`EXECUTOR_UNAVAILABLE`**
> (`receipt_lookup_failed`) when the host stays unreachable for the lookup.
> The UI still branches on `code`; `details.reason` is the discriminator for
> internal callers and tests (ADR-093 pattern). A driver receiving
> `assignment_fenced` MUST yield — no run, attempt, HITL, or scratch write.

Supervisor-side codes the web client translates (`FENCED` and, with
ADR-182, `CONFLICT` are the additions; the full table lives in
[`supervisor.md` §Errors](supervisor.md#errors)):

| Supervisor code        | HTTP | Web `MaisterError`                 | `details.reason`        |
| ---------------------- | ---- | ---------------------------------- | ----------------------- |
| `FENCED`               | 409  | `CONFLICT`                         | `assignment_fenced`     |
| `CONFLICT`             | 409  | `CONFLICT` (definitive, not retried) | `steer_unsupported` \| `steer_no_active_turn` \| `steer_timeout` (ADR-182) |
| `PRECONDITION`         | 409  | `PRECONDITION` (unchanged)         | one of the tokens below |
| `EXECUTOR_UNAVAILABLE` | 503  | `EXECUTOR_UNAVAILABLE` (unchanged) | —                       |

Reason tokens (`SupervisorErrorBody.details.reason`, contract in
[`api/supervisor.openapi.yaml`](api/supervisor.openapi.yaml)):

| Token                 | Raised when                                                                                                                                                                                                    | Web behavior                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `host_mismatch`       | `fence.hostKey` ≠ the host's own key                                                                                                                                                                           | `PRECONDITION` passed through                     |
| `assignment_mismatch` | same epoch as the high-water, different `assignmentId`                                                                                                                                                         | `PRECONDITION` passed through                     |
| `run_mismatch`        | `fence.runId` ≠ the session's / handle's run                                                                                                                                                                   | `PRECONDITION` passed through                     |
| `assignment_fenced`   | `fence.assignmentEpoch` below the high-water, or an evicted session's pending prompt                                                                                                                           | `CONFLICT`; driver yields                         |
| `turn_lost`           | duplicate prompt id whose receipt is `accepted` with no in-flight turn (host restarted mid-turn)                                                                                                               | ledger `failed{turn_lost}`; run follows reconcile |
| `unknown_workspace`   | `executionWorkspaceId` not in the host registry                                                                                                                                                                | client re-adopts ONCE, issues a NEW create        |
| `workspace_released`  | handle already released                                                                                                                                                                                        | `PRECONDITION` passed through                     |
| `workspace_rejected`  | adopt path failed a kind rule (`details.rule ∈ relative_path, parent_segment, not_found, outside_roots, symlink_escape, gitdir_mismatch, not_a_repo, repo_path_mismatch, inside_state_dir, outside_workspace, owner_mismatch`; `details.mount` names a rejected `contextMounts[]` entry) | `PRECONDITION` passed through                     |
| `legacy_field`        | a legacy path field after the strict flip (`details.field` names it)                                                                                                                                                                      | `PRECONDITION` passed through                     |
| `missing_envelope`    | no envelope after the strict flip                                                                                                                                                                              | `PRECONDITION` passed through                     |
| `health_query_invalid` | `/health` receives an empty, repeated, or non-literal `includeStream` value                                                                                                                                    | fix the probe query; no retry                     |
| `diagnostics_query_invalid` | `GET /diagnostics` receives any `refresh` value other than one `1` or `true`, including a repeated parameter (409 `PRECONDITION`; no compute starts — ADR-224)                                               | fix the query; no retry                           |
| `stream_health_unavailable` | the opt-in `includeStream=true` snapshot is internally inconsistent while runtime storage itself is available — a telemetry fault, NOT a storage-repair condition. The block is never omitted to impersonate an older host. Readiness probes do not pass `includeStream`, so this never refuses a launch. | diagnostics degrade to `unknown` lag; no retry needed for admission |
| `steer_unsupported`   | a `session.steer` on a connection whose `initialize` did not advertise `_meta.steering.supported` (409 `CONFLICT`, no ACP call; + `parentCommandId`)                                                             | `CONFLICT`; the message is converted to a queued one (ADR-182) |
| `steer_no_active_turn` | the steer's `parentCommandId` is not the session's active prompt, or the adapter answered `promptRequired`, `startedNewTurn` (the host cancels that turn) or `failed`, or the ACP call failed (409 `CONFLICT`; + `parentCommandId`, `activePromptCommandId`, `adapterOutcome`) | `CONFLICT`; converted to queued |
| `steer_timeout`       | the adapter did not answer the steer within `STEER_ACP_TIMEOUT_MS` (30 s) (409 `CONFLICT`; + `parentCommandId`)                                                                                                 | `CONFLICT`; converted to queued (EDGE-STR-06) |
| `session_ended`       | `POST /sessions/{id}/input` finds no pending deferred because the registry entry is `crashed` or `exited` (inside its 30 s removal grace) and is not parking (410 `HITL_TIMEOUT`) | web 409 `CONFLICT` `session_ended`; answer kept, no run write (ADR-177 2026-09-26) |
| `permission_not_pending` | `POST /sessions/{id}/input` on a `live` entry with no deferred for that `requestId` — answered, cancelled or never raised (410 `HITL_TIMEOUT`) | web closes the HITL row and its response assignment (unless the incarnation is dead → 409 `session_ended`); 410 `HITL_TIMEOUT` `permission_not_pending` |

### Web-minted `details.reason` tokens (Implemented — ADR-166)

Minted by the web — by `web/lib/execution-host/` unless the row names
another minter (`resumeCrashedRun`, the scratch recover route,
`respondToHitl`, the local-package lock). Two share a name with a host token
in the table above and are the web's own translation of it: `turn_lost` (the
web mints its own after a receipt lookup) and `session_ended` (the web answers
409 where the host answered 410). Each rides an existing `MaisterError` code.

| Token                              | Rides                                                                                   | Minted by                                                                                                                          | Caller's expected action                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `host_identity_mismatch`           | `EXECUTOR_UNAVAILABLE`                                                                  | resolver — registration refused (`readiness_reason = identity_changed`), or the assignment's host is retired / differs from the live local host | operator: pin the stored key on the new supervisor or stop the listed runs; callers keep the 503 |
| `host_missing`                     | `EXECUTOR_UNAVAILABLE`                                                                  | `hostForAssignment` — the assignment references an unknown `execution_hosts` row                                                   | treat as unavailable; a data repair, never a retry loop                                     |
| `assignment_missing`               | `PRECONDITION`                                                                          | `forAssignment` (id not found) / `ensureAssignment` (a placed run with no active assignment)                                       | the re-entry must mint inside its own claim; never mint ad hoc                              |
| `assignment_mint_race`             | `CONFLICT`                                                                              | `mintAssignment` — the unique index caught a concurrent placement                                                                  | yield; the other placement owns the run                                                     |
| `assignment_fenced` (`local:true`) | `CONFLICT`                                                                              | ledger admission — issued under a `superseded` assignment, or a non-teardown kind under `released`; no wire call                   | driver yields exactly as for the host's `FENCED`                                            |
| `command_not_claimable`            | `CONFLICT`                                                                              | deliverer — the row is no longer `queued` at the expected attempt (another actor moved it)                                         | yield; treat as a late signal                                                               |
| `delivery_deferred`                | `EXECUTOR_UNAVAILABLE`                                                                  | deliverer — a driverless kind after ONE unknown outcome; the row stays `queued`                                                    | nothing; the recovery pass re-delivers                                                      |
| `delivery_budget_exhausted`        | `EXECUTOR_UNAVAILABLE`                                                                  | deliverer — unknown-outcome retries of the same id exhausted                                                                       | the caller's own retry issues a NEW command (sweeper tick, user retry)                      |
| `host_pressured` (ADR-183)         | `EXECUTOR_UNAVAILABLE` (non-terminal)                                                   | driver arms after a host `event_outbox_backpressure` refusal or a `session_checkpointed` prompt rejection; the admission fence (`effectivePoolCap`) as `queueReason` (the stream-health pass counts such streams as `pressured`, not stalled) | park and wait: the `system_sweep` clears the record when a health sample reports `newWorkRefusedBy: null`, and resumes / promotes on every such sample |
| `receipt_lookup_failed`            | `EXECUTOR_UNAVAILABLE`                                                                  | prompt deliverer — the host stayed unreachable for 5 receipt lookups (0.5 s·2ⁿ) after acceptance                                   | the run follows reconcile; the sweep folds the row once the host answers                    |
| `receipt_missing`                  | `ACP_PROTOCOL` (thrown); ledger `last_error {code:"CRASH"}` (recovery)                  | prompt deliverer — accepted, then a 404 receipt; recovery — an `accepted` row the host has no receipt for                          | never re-send; the run follows reconcile                                                    |
| `turn_lost`                        | `ACP_PROTOCOL`                                                                          | prompt deliverer / recovery — the receipt is `accepted` with `inflight:false` (host restarted mid-turn)                             | the run follows reconcile                                                                   |
| `ledger_write_failed`              | `ACP_PROTOCOL`                                                                          | prompt deliverer — the ledger itself failed while settling a turn                                                                  | the driver still gets the turn's outcome; the sweep folds the row from the receipt          |
| `workspace_missing`                | `PRECONDITION`                                                                          | adoption — the run has no workspace row / local package / project to adopt                                                         | repair the run's durable rows; not retryable                                                |
| `run_missing`                      | `PRECONDITION`                                                                          | adoption — the run row is gone                                                                                                     | not retryable                                                                               |
| `ORPHANED`                         | ledger `last_error {code:"CRASH"}` only (never thrown)                                  | recovery — a non-driverless `queued` row found after a Web crash                                                                   | the existing reconcile handles the run                                                      |
| `discard_only` (ADR-175)           | `CONFLICT`                                                                              | `resumeCrashedRun` — `classifyRecover` resolved `discard-only` (agent target with no handle, session-less target not `retry_safe`, consensus target with a quarantined latest attempt or neither a synthesis witness nor `retry_safe`, or unresolvable target) | terminal: discard the run. Never retry                                                       |
| `recover_cas_lost` (ADR-175)       | `CONFLICT`                                                                              | `resumeCrashedRun` — the Phase-1 CAS `WHERE status='Crashed'` matched no row (not `Crashed`, or a concurrent recover won)          | refresh the run row; another action already moved its state                                  |
| `retry_launch_upgrade_required` (ADR-200) | `PRECONDITION` | Task-bound delivery retry lacks a complete original input/settings witness or a fresh displayed canonical launch request | open the task, review current input and settings, then Launch; historical attribution does not create new manual authority |
| `budget_restart_preview_required` (ADR-200) | `PRECONDITION` | Fresh budget restart lacks its exact displayed launch request or opaque current session witness; historical pending restart cannot supply one | open the restart preview and confirm the current request, or create a fresh task Launch; no new execution authority is fabricated |
| `launch_recovery_conflict` (ADR-200) | `CONFLICT` | `resumeCrashedRun` — a newer ordinary intent or legacy delivery run owns this task reservation | finish or cancel the newer launch before recovering the original run; no recovery assignment or dispatch occurs |
| `assignment_root_recovery_conflict` | `CONFLICT` | `resumeCrashedRun` — a competing branch is unsettled, the Run belongs to a superseded root, or the assignment has moved out of execution | inspect current assignment work and recovery options; no placement is minted |
| `workspace_removed` (ADR-175)      | `PRECONDITION`                                                                          | `resumeCrashedRun` — the run's workspace row carries `removed_at`                                                                  | terminal: archived history cannot be recovered                                               |
| `busy` (ADR-181)                   | `CONFLICT`                                                                              | `resumeCrashedRun` and the scratch recover route — a live workbench claim (a lifecycle operation inside its lease, or a promotion inside its window) owns the worktree | retry once that operation finishes; the only retryable `409` of a recover                    |
| `session_ended` (ADR-177)          | `CONFLICT`                                                                              | `respondToHitl` — the host answered 410 `session_ended` or a reason-less 410, or `permission_not_pending` while the permission's incarnation (the flow prompt's own, else the newest of the row's host session) is `crashed \| exited \| lost \| deleted`; also (2026-09-27 review fix) an identical retry of a row a boundary closed `response._closed.reason = session_ended`, and an in-flight answer whose row such a boundary closed | wait for the crash boundary; the stored answer is closed by it and Recover (if offered) asks again |
| `scratch_not_recoverable` (ADR-175) | `CONFLICT`                                                                             | the scratch recover route — `runs.status` is not `Crashed` (`details.status`; `details.next = "respond"` for `NeedsInputIdle`) | `Failed`: terminal; `NeedsInputIdle`: answer the pending permission; a live status: wait for the sweep, then Recover |
| `edit_lock_not_held` (ADR-097)    | `CONFLICT`                                                                              | `assertUserHoldsLock` (`web/lib/local-packages/lock.ts`), forwarded by `respondToHitl` since 2026-09-27 — an answer to a PARKED (`NeedsInputIdle`) project-less local-package assistant permission whose launching user no longer holds the edit lock, refused before it is stored; the resume re-checks it for every entry while the run is still parked (a refusal there, including an answer stored just before the host parked the session, withdraws the answer if that request stored it — 2026-09-28) and the shared idle-resume claim re-checks the lock for the actor-less freed-slot gate | reopen the package editor (re-taking the lock), then answer again |

Two host-side tokens carry a second detail field: `legacy_field` carries
`details.field` (the offending legacy path field) and `workspace_rejected`
carries `details.mount` when a `contextMounts[]` entry is the offender.

### Stage B data-plane tokens (Implemented — ADR-167)

Stage B remains within the closed `MaisterError` union. Supervisor protocol
refusals use `PRECONDITION` (invalid input; outbox backpressure —
`event_outbox_backpressure` is a host-minted 409), `CONFLICT` (foreign/stale
stream or epoch), `ACP_PROTOCOL` (integrity disagreement), or
`EXECUTOR_UNAVAILABLE` (runtime-storage pressure/unavailable, unreachable
host). The stable
`details.reason` values include `invalid_event_sequence`, `replay_floor_lost`,
`stream_identity_conflict`, `ack_not_contiguous`, `ack_beyond_emitted`,
`event_sequence_invalid`, `event_identity_conflict`, `event_stream_mismatch`,
`event_schema_invalid`, `stale_assignment_epoch`, `event_redaction_failed`,
`event_payload_oversize`, `event_payload_unstorable`, `event_outbox_backpressure`,
`health_query_invalid`, `diagnostics_query_invalid`, `stream_health_unavailable`, `invalid_event_span`
(`GET /runtime-events/span`: `after >= through` or a non-canonical sequence,
409; the same route answers a retained range it cannot read with
`runtime_storage_unavailable`, 503),
`data_plane_unsupported`, `command_invariant_conflict`,
`runtime_object_not_found`, `runtime_object_missing`,
`runtime_object_range_invalid`, `runtime_object_integrity_mismatch`, `runtime_object_retained` (manager-internal),
`runtime_object_too_large`, `runtime_object_delete_failed`, and
`runtime_object_transport_unsupported`. The manager content and artifact payload routes map these exactly (S3.8): `runtime_object_missing` 404, `runtime_object_deleted` 410, `runtime_object_integrity_mismatch` 422, `runtime_object_range_invalid` 416, host unavailable 503. Error details contain only safe IDs,
sequence, byte count, limit, and remediation token — never event payload,
prompt, object bytes, filesystem path, credentials, or environment values.

Browser-facing runtime-object reads map these typed reasons without exposing a
host identifier: unknown or cross-run objects are existence-hidden as `404`, a
catalogued tombstone is `410`, an invalid or unsatisfiable single range is
`416`, a checksum disagreement is `409`, and an unavailable execution-host
transport is `503`. The response body stays the normal safe `MaisterError`
shape; host paths, payload bytes, and transport diagnostics remain server logs
only.

## Assigned workload isolation (Implemented — required mode disabled by default)

[Web admission](api/web.openapi.yaml) and the [host receipt](api/execution-isolation.schema.yaml)
use separate reason sets. Return the existing route-specific envelope after
authorization. Exclude paths, native identities, destinations and grant
contents. The external API retains its own [public subset](api/external/operations.openapi.yaml).

| Boundary | HTTP and code | Reason | Recovery |
| --- | --- | --- | --- |
| Settings | 422 `CONFIG` | `isolation_settings_invalid` | Correct the value, combination or limit. |
| Settings | 409 `CONFLICT` | `isolation_settings_revision_changed` | Reload the authorized revision before editing. |
| Settings | 409 `CONFLICT` | `isolation_settings_unavailable` | Confirm rollout state and host support before requiring protection. |
| Launch | 409 `CONFLICT` | `launch_settings_changed` | Refresh preview. Preserve an already accepted receipt. |
| Launch | 409 `PRECONDITION` | `launch_isolation_unavailable`, `launch_isolation_access_exceeds_ceiling` | Select an eligible host or revise the authorized restrictions before new admission. |
| Launch | 503 `EXECUTOR_UNAVAILABLE` | `launch_isolation_executor_unavailable` | Refresh readiness. Reconcile uncertain acceptance under the same key. |
| Inspection / Recovery | 403 `UNAUTHORIZED` | `launch_interactive_origin_required` | Retry verification from the interactive same-origin UI. |
| Inspection / Recovery | 409 `CONFLICT` | `isolation_verification_not_held` | Refresh the Run isolation snapshot; no held scope remains for this Run. |
| Supervisor | 409 `PRECONDITION` | `isolation_unavailable`, `access_exceeds_ceiling`, `isolation_intent_required` | Refuse before dispatch. Never strip the requirement on retry. |
| Supervisor | 409 `PRECONDITION` | `isolation_proof_unavailable` | Block new input and reconcile the original receipt. Preserve any physical hold. |
| Supervisor | 409 `FENCED` or `CONFLICT` | `assignment_fenced` or `isolation_payload_changed`, respectively | Only the current owner may reconcile. Changed bytes cannot claim the original effect. |
| Supervisor | 503 `EXECUTOR_UNAVAILABLE` | `execution_host_unavailable`, `session_create_exit_unconfirmed` | Recover through the assigned store. Require positive retirement evidence before reuse. |

## A/B stabilization reasons (Designed)

The existing `MaisterError`/`SupervisorError` code families remain the public
classification. These reason tokens are closed, localized discriminants when
exposed to a user; original provider text and private request/receipt fields
remain server-only. The [identifier/refusal contract](system-analytics/execution-hosts.md#identifier-classification-and-refusal-contract-designed)
defines the authoritative row joins. A failed read never proves remote failure.

| Observation / reason | Code / HTTP | Recovery and allowed diagnostic fields |
| --- | --- | --- |
| `transport_request_invalid` | `ACP_PROTOCOL` / 500 | Proven local construction failure: retain not-sent intent; fix construction, no remote-unknown retry. Runtime/library versions, byte count, safe cause code. |
| `admission_unknown` | Recoverable transport state; bounded query returns pending | Keep original handle/request in `unknown` or `reconciliation_required`, reconcile canonical+receipt evidence after reconnect even beyond outbound retry budget. A transport read failure never writes command failure. Attempts/deadline/admission certainty and safe cause/status only. |
| `event_outbox_backpressure` (Implemented — ADR-183) | host `PRECONDITION` / 409, no receipt | The host's **refusal** token. Outbox pressure — unacknowledged rows at the soft budget (the manager is behind) — refuses `new_work`/`producer` admissions; the hard budget (retained rows) and physical state headroom also refuse `resolve`; pressure never refuses a teardown (only the producer wallet itself can: a teardown already in progress, a repeat under a new command id while pressured, or exhausted wallet credit). `details.outboxLimit` names the limit — `unacknowledged`, `retained`, `physical`, `control` (a new producer wallet cannot be funded) or `wallet` (ADR-183 amendment 2026-09-28). Resume below the validated low watermarks. The manager passes it through verbatim on the failed command (`isHostPressureRefusal`), sets its pressure record for every limit except `wallet`, and derives its own **state** token `host_pressured` (`EXECUTOR_UNAVAILABLE`, non-terminal) for the queue reason and the driver yield; a refused HITL answer maps to 503 `event_outbox_backpressure` and stays retryable. Row/byte/wallet counts. |
| `runtime_output_frame_too_large`, `required_output_incomplete` | `ACP_PROTOCOL` / terminal prompt failure evidence | Preserve bounded diagnostic/output objects, stop only the affected producer, never report empty success. Observed/maximum byte counts and opaque object IDs. |
| `runtime_output_buffer_capacity`                                                                      | `EXECUTOR_UNAVAILABLE` / 503                                           | Refuse a new producer before spawn when the host's bounded pipe/decoder pool has no capacity. Existing producers keep their reservations.                    |
| `prompt_terminal_conflict`, `command_invariant_conflict` | `ACP_PROTOCOL` or existing `CONFLICT` mapping / 409 | Preserve both bounded evidence identities, quarantine the operation; never overwrite or replay ACP under a fresh ID. Digest/schema/command identities. `application_error.causeCode` names why a prompt was quarantined — `receipt_binding`, `receipt_shape`, `receipt_replacement`, `admission_protocol` / `receipt_protocol`, `terminal_identity`, `terminal_stream_binding`, `terminal_v2_agreement`, `terminal_v2_shape`, `terminal_outcome`, `terminal_digest`, `terminal_state`, `event_binding`, `event_shape`, `event_replacement`, and `terminal_unstorable` (its terminal event is a skip-ledger row; ADR-184 amendment 2026-09-28). A quarantine found while the prompt is still `accepted` (no terminal evidence) is final for its owner, which reads the command state: a flow run and an agent run `Crashed` (`owner_poisoned`), a scratch turn failed with `error_code: "CONFLICT"` and `error_metadata {reason, causeCode}` — its send answers `CONFLICT {reason: "prompt_terminal_conflict", causeCode, settled: false}`. |
| `prompt_owner_invalid`, `prompt_owner_superseded` | `CONFLICT` / 409 for a caller; explicit nonapplying worker disposition | Recheck exact owner row/generation and current status. No current-domain mutation from stale evidence. Variant/generation/refusal code. |
| `prompt_owner_invariant`, `prompt_owner_poisoned` | `CONFLICT` / 409 on the registered owner path | Preserve the successful/failed command evidence; block application after an invalid output/owner invariant or exhausted application retries. Only a bounded diagnostic code is recorded. |
| `prompt_owner_claim_lost` | Internal `CONFLICT`; deferred worker result | Roll back the whole application transaction after a token/lease mismatch. Never alter a successor's marker or failure state. |
| `prompt_output_host_unavailable` | `EXECUTOR_UNAVAILABLE` / 503 | Keep terminal output and pending owner application retained; retry after service recovery without consuming application-failure attempts. |
| `projection_poisoned`, `owner_application_poisoned` | `ACP_PROTOCOL` / operational degraded state | Keep cursor/failed event or command, isolate other work; explicit generation-bound repair/rearm. Consumer/owner kind, attempts and safe cause. |
| `protected_execution_evidence` | `CONFLICT` / 409 | Refuse parent deletion/retirement while accepted, unknown, unapplied, import or delivery holds exist. Hold category and counts. |
| `runtime_object_missing` | `PRECONDITION` / 404 | Persist verified missing evidence and retain catalog/associations; no empty substitute. Object/generation. |
| `runtime_object_deleted` | `PRECONDITION` / 410 | Preserve tombstone, identical deletion replay succeeds. Object/generation. |
| `runtime_object_integrity_mismatch` | `PRECONDITION` / 422 | Persist verified corrupt state; no successful response with obsolete digest. Expected/observed size and hash agreement. |
| `runtime_object_range_invalid` | `PRECONDITION` / 416 | Refuse malformed/multiple/out-of-bounds/oversized range; never send the full object instead. Bounded numeric range. |
| `runtime_object_retained` | `PRECONDITION` / never on the wire | The retention sweep's deletion guard found a hold under the object row lock (`details.hold` = `retention_hold.reason`: referenced artifact/attachment, required evidence, live session, open command, unconfirmed delivery, pending delete); the sweep records the reason on the row and moves on without claiming. |
| `runtime_storage_pressure` | `EXECUTOR_UNAVAILABLE` / 503 | File capacity cannot fund fresh work. Preserve existing reservations; resume only after authorized cleanup or size reconciliation drops usage below low. Charged/written/reserved byte counts. |
| `runtime_object_read_busy`, `runtime_storage_unavailable` | `EXECUTOR_UNAVAILABLE` / 503 | Bound verification concurrency; persistence failure cannot claim a durable missing/corrupt transition. Safe resource category/count. |
| `unclassified_source`, `non_regular_source`, `missing_association_payload`, `source_fingerprint_changed`, `lane_already_complete` (Implemented — S4.2, operator CLI) | `PRECONDITION` / CLI failure | Preserve original manifest and sources; the run or lane stays uninventoried until evidence-bound repair. A changed source never replaces the frozen manifest under the same key. Import/run/lane IDs, counts and digest equality. |
| `association_bytes_unverified`, `association_row_changed`, `association_row_missing`, `association_fingerprint_missing` (Implemented — S4.4, operator CLI) | `PRECONDITION` / CLI failure | A row is repointed only at an object the host proved it sealed, and only against the exact frozen fingerprint covering every column the phase overwrites. A row edited after the inventory is left exactly as it is. Import/item IDs and association kind. |
| `scratch_mirror_ambiguous`, `scratch_mirror_conflict`, `scratch_mirror_unproven`, `scratch_mirror_changed` (Implemented — S4.4, operator CLI) | `PRECONDITION` / CLI failure | Several assignments with no surviving evidence of which held the session, a different canonical host pointer, a materialized association that does not read back, or a mirror that moved under the import. Never delete an assignment, never clear an unproven mirror; the mirror's digest only, never the raw session id. |
| `verify_bytes_missing`, `verify_hash_mismatch`, `verify_item_unsealed`, `verify_source_changed`, `verify_association_drifted`, `verify_scratch_count_mismatch`, `verify_count_mismatch`, `proof_lane_missing` (Implemented — S4.5, operator CLI) | `PRECONDITION` / CLI failure | The lane proof streams the SEALED object back and compares it to the ORIGINAL frozen manifest, re-hashes the source freeze, and after 0134 counts the canonical scratch shape; a lane the manifest never inspected has no fingerprint to stand on and cannot pass. No `complete` record is written for any run until every lane of every run holds, so unchanged 0135 never reads a false proof. Lane expected/verified counts and bytes and the proof version only — never preserved content, never an operator source path. |
| `rows_evidence_mismatch`, `verify_rows_missing`, `verify_rows_mismatch` (Implemented — S4.6, operator CLI) | `PRECONDITION` / CLI failure | The `rows` phase reconstructs the canonical event rows from the frozen manifest, never from a list of file names: a run directory that no longer matches the freeze refuses `source_fingerprint_changed` or `required_source_missing` before a row is written, a run the manifest never inventoried refuses `proof_lane_missing`, a completed lane refuses `lane_already_complete` without writing over it, and rows already in the database that are not exactly the frozen source's rows refuse `rows_evidence_mismatch`. The proof requires the events lane's `phase=rows` cursor and exactly the rows it counted, so a run whose history was never reconstructed cannot reach `complete` and 0135 cannot flip it to an empty canonical history. Run and lane IDs, row and item counts, and a path DIGEST only — never a raw source path. |
| `execution_data_plane_imports_writer_gate` (42501), `execution_data_plane_imports_complete_proof_check` (23514), `execution_data_plane_imports_complete_is_final` (23514), `cutover writer floor refused` (55006, migration 0169), `database is ahead of this binary` (web boot / `db:check`) (Implemented — S4.7) | Postgres trigger/CHECK refusal on the lane table; migration failure; startup refusal | The writer floor the cut-over leaves behind: a lane record is written only by a session that declared the `execution-ab-1` writer capability (the refusal names `writer_class=<declared|undeclared>`), a `complete` record carries its proof or is refused, a proven lane's state/fingerprint/position/count never move, 0169 refuses to apply over unproven `complete` rows and names them without altering them, and a binary refuses to boot over a ledger holding hashes its journal does not produce. Writer class, constraint name, run/lane IDs, migration hashes and journal head only. |
| `execution_host_missing`, `catalog_kind_unknown`, `catalog_row_conflict`, `verify_catalog_missing`, `verify_catalog_mismatch` (Implemented — S4.8, operator CLI) | `PRECONDITION` / CLI failure | `associate` catalogues every sealed import object on the host whose key the host itself stated: no live host with that key refuses before any write, a source class this build cannot map refuses, and an existing catalogue row with another identity is never overwritten. The proof reads every catalogue row back and refuses a missing one or one whose run, host, size, digest or state disagrees with the freeze. Item, run, object and host IDs and counts only. |
| `import_admission_disabled`, `import_admission_revoked`, `import_generation_stale`, `import_manifest_mismatch` (Implemented — S4.3) | `PRECONDITION` / 409 on the maintenance socket | Refuse outside the locally enabled immutable manifest generation or after revocation; revocation is one-way and the wire cannot reopen it. No TCP import surface, no source paths. Import/generation identity and digest equality only. |
| `import_item_unknown`, `import_item_sealed`, `import_item_incomplete` (Implemented — S4.3) | `PRECONDITION` / 409 on the maintenance socket | Only an item the frozen manifest registered may receive bytes; a sealed item takes no more (preserved history is never mutated) and an item short of its declared size never seals. Item digest, declared and received byte counts. |
| `import_offset_mismatch`, `import_chunk_conflict`, `import_chunk_too_large`, `import_seal_conflict` (Implemented — S4.3) | `PRECONDITION` / 409 on the maintenance socket | A gap or overrun refuses rather than leaving a hole; the ledger — not the spool file — distinguishes an identical replay (`duplicate`) from the same index carrying different bytes; a seal naming a different object conflicts. Offsets, lengths, chunk index and digest agreement. |

All logs use existing configurable structured loggers: debug for bounded
entry/exit/attempt detail, info for durable transitions, warn for retry/stale
observations, error for poison or service failure. Never log raw paths, tokens,
full prompts, environment values, object bodies, arbitrary exception bodies or
private canonical request JSON. Metric labels use bounded reason/kind/status
sets; command/run/object IDs belong in logs, not unbounded metric labels.

## Construction

**Implemented (ADR-215).** `ACP_PROTOCOL` can carry `details.reason: context_exhausted` for terminal input-window overflow or `max_output_tokens` for a response cap. A resolved ACP prompt at its output cap retains its receipt and partial output. The prompt owner derives the domain failure from the terminal stop reason. Older and ambiguous errors retain their existing code and generic presentation.

```ts
new MaisterError(code, message);
new MaisterError(code, message, { cause: originalError });
```

`cause` is the standard `ErrorOptions` shape; it survives JSON
serialization across the SSE bridge so the UI can show the underlying
error too. `name` is always `"MaisterError"` and `stack` is preserved.

## Detection

Use the `isMaisterError` type guard everywhere:

```ts
try {
  await loadProjectConfig(path);
} catch (err) {
  if (isMaisterError(err) && err.code === "CONFIG") {
    return res.status(400).json({ error: "BAD_CONFIG", detail: err.message });
  }
  throw err;
}
```

Plain `err instanceof MaisterError` works too, but the type guard makes
the discriminated `code` field available on the narrowed branch.

## What NOT to do

- ❌ `throw new Error("DB_URL is required")` — use `MaisterError("CONFIG", …)`.
- ❌ `if (err.message.includes("conflict")) { … }` — switch on `err.code === "CONFLICT"` instead.
- ❌ Wrapping a third-party error to "look typed" without picking a real code. If a new failure mode is real, extend the union; if it isn't, let the underlying error propagate.
- ❌ Throwing a `MaisterError` for an _impossible_ scenario. Validate at system boundaries (user input, external APIs, subprocess exits, file reads). Trust internal invariants.

## Adding a new code

1. Add the string to the `MaisterErrorCode` union in `web/lib/errors.ts`.
2. Update this page with the new row + UI action.
3. Update `web/lib/errors.test.ts` exhaustiveness assertion (the
   `satisfies readonly MaisterErrorCode[]` const array must include it).
4. Update every `switch` / `if/else` that branches on `code`.

The `satisfies` assertion in the test prevents the test from silently
ignoring a newly added code.

## Token / external-API auth (Implemented)

> These are **HTTP-level status codes**, NOT `MaisterError` codes. They mirror
> `httpStatusForAuthz` and are implemented by `TokenAuthError(kind)` +
> `httpStatusForTokenAuth(kind)` in the `/api/v1/ext/*` surface (ADR-046).
> Body validation and config errors on those routes reuse the existing `CONFIG` > `MaisterError`, mapped to **422** (Unprocessable Entity) across the whole ext
> surface by the shared `httpStatusForExtCode` — one canonical mapping, no
> 422-vs-400 divergence between sibling routes.

| HTTP status | When returned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **401**     | Invalid, expired, or revoked project token. Also: missing or invalid inbound bearer on the Streamable-HTTP MCP transport.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **403**     | Insufficient token scope on `/api/v1/ext/*` — the token must hold the route/tool scope (for example `tasks:create`, `runs:launch`, `hitl:read`, `hitl:respond`) or `*`; the response does not reveal which scopes the token holds. Also **(D7, ADR-055)** actor-kind gate — a token (`api_token`) or internal-agent actor answering a `human`-kind HITL request (`hitlRow.kind === "human"`) is refused 403; token/agent actors may answer only `permission`/`form`-kind requests. A `*`-scoped token passes the scope check but is still subject to D7. |
| **404**     | Token's project ≠ addressed resource (existence-hide). Also: unknown or non-`external_check` gate; unknown task or run id. **(Implemented)** on HITL ext routes: `run.projectId ≠ token.projectId`, or unknown `runId`/`hitlRequestId`, or `hitlRow.runId ≠ runId` — all return 404 without distinguishing which check failed (existence-hide).                                                                                                                                                                                                          |
| **409**     | Domain conflict — a gate report on a terminal run (`Done`/`Abandoned`/`Crashed`/`Failed`), or a launch/create precondition conflict (`CONFLICT`/`PRECONDITION` from the shared service). **(Implemented)** on the HITL respond ext route: idempotency conflict when the HITL request already has a `respondedAt` timestamp (the shared `respondToHitl` service returns 409, same as the session route).                                                                                                                                                  |
| **422**     | Request body failed schema validation, or a `CONFIG` `MaisterError` from the shared service (unknown flow/executor, invalid config). Mapped by the shared `httpStatusForExtCode`. **(Implemented — `NEEDS_INPUT`)** on the HITL respond ext route: bad response payload — `response` body fails the `respondToHitl` service validation (unknown `optionId`, out-of-range `confidence`, schema mismatch) — mapped from `MaisterError("NEEDS_INPUT")` to 422.                                                                                              |
| **503**     | **(ADR-122, Implemented — `EMBEDDING_UNAVAILABLE`)** on the memory ext routes (`GET/POST /api/v1/ext/projects/{slug}/memory`) + `memory_recall`/`memory_retain` MCP tools: the embedding provider is unreachable after bounded retry. Requires the new `httpStatusForExtCode` `EMBEDDING_UNAVAILABLE → 503` arm — without it the code would fall to the `default: 500` and the OpenAPI contract would lie. Retryable.                                                                                                                                    |

**Scope labels (Implemented):** `hitl:read` and `hitl:respond` join the
project-token scope vocabulary alongside task/run/readiness/gate scopes.
`handleExt` enforces scopes by default on `/api/v1/ext/*`; `requireScope:
false` is reserved for explicit compatibility carves. A `["*"]`-scoped token
passes the scope check on all routes; it is still subject to the actor-kind
gate (D7). See [ADR-055](decisions.md#adr-055-hitl-response-service--hitl-over-mcp--token-actor--actor-kindscope-auth-gates) and
[`api/external/operations.openapi.yaml`](api/external/operations.openapi.yaml).

## See Also

- [Database Schema](database-schema.md) — `runs.status` enum the UI
  surfaces alongside error codes
- [Configuration](configuration.md) — `CONFIG` is thrown on every
  malformed `maister.yaml` / `flow.yaml` / `form_schema`

## Typed Plan-review refusal (Implemented — ADR-137)

Malformed or missing `plan-review.json`, a missing immutable output, or an
invalid Plan-review capability fails before a review card with existing
`CONFIG` or `PRECONDITION` semantics. Exhausting `max_decision_reworks` is a
`PRECONDITION` refusal before child creation while the reworked plan still has
a decision to ask; a round whose decisions all kept their earlier answers
pauses for approval instead (ADR-137 amendment 2026-12-13). A stale, terminal, malformed, or
conflicting decision response uses the existing `CONFLICT`/`PRECONDITION`
classification; no new error code is introduced.

## Public run results and recursion bounds (Implemented — ADR-165)

The result plane, the `resultProfile` option and the effective recursion bounds
introduce **no new `MaisterError` code** ([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror)
closed union). Every refusal reuses an existing code; the reason vocabulary is
what grows.

**`CONFIG` new call sites (Implemented):**

| Site | Condition | HTTP |
| --- | --- | --- |
| `refuseUnsupportedDelegationOption` | `resultProfile` on a FLOW target | 422 |
| delegate/plan body refinement | `resultProfile` together with `persistent: true` | 422 |
| `resolveResultProfile` | the name is not a key of the parent run's pinned `flow_revisions.result_profiles` | 422 |
| `resolveResultProfile` | the parent flow's `compat.engine_min < 3.7.0` | 422 |
| `admitDelegatedChild` | effective depth / fan-out reached, or an ancestor's `budget.max_child_runs` exhausted (the message names the ancestor) | 422 |
| `validateGraphManifest` | `result.export` naming an unknown node, a `human`/`form` node, a node without `output.result`, or a node whose `output.result.schema` differs from the export schema | load-time |
| `validateGraphManifest` | `result.export` / `delegation.max_active_children` / `delegation.budget` below `engine_min` 3.7.0 | load-time |
| `validateGraphManifest` | an `orchestrator` node in a `>= 3.7.0` manifest without a complete `delegation.budget` | load-time |
| `launchRunStaged` | the export schema is unresolvable from the pinned `installed_path` (refused **before** the worktree; zero `runs` / `workspaces` rows) | 422 |
| `runGraph` terminal branch | `graph_completed` with a `required` export and no current `valid` result — recorded as an `invalid` `run_results` row (`result_missing`) and the run goes `Failed` | — |
| `finalizeAgentRun` | a required agent result absent (`result_missing`) or present-but-invalid (`result_invalid`) — recorded as an `invalid` row and the run goes `Failed` | — |

**`PRECONDITION` new call sites (Implemented):** `run_collect` for a run that is not
a DIRECT child of the bound orchestrator (409, existence-hidden — the same
message as any mismatch; the OpenAPI 404-vs-409 drift is corrected to the code).
The terminal-orchestrator token refusal is the existing `resolveActiveBoundRun`
behaviour, unchanged.

**`FLOW_INSTALL` new call site (Implemented):** a `result_profiles.<name>.schema`
that is not a package-root `./schemas/*.json`, is unreadable or malformed, or
uses `json` / typed array `items` below a member flow's engine floor — the
revision goes `Failed` and no partial profile map is written.

**Result-failure reason vocabulary.** An `invalid` `run_results` row records
`invalid_reason ∈ result_missing | malformed_json | oversize | unsafe_key |
depth_limit | key_limit | array_limit | schema_mismatch`, surfaced to a
coordinator as `run_collect`'s `resultFailure.reason`. It is a **payload field,
not an error code** — the run's own failure is a plain `CONFIG`, and
`run.failed.reason` carries `result_missing` / `result_invalid`. See
[`system-analytics/run-results.md`](system-analytics/run-results.md).

### Consensus P0-5 v2 error amendment (Implemented, 2026-09-23)

`MaisterError` reasons (`details.reason`) and the stored reason vocabulary the
consensus engine writes. Consensus Recover follows `classifyRecover`: a
quarantined latest attempt refuses, an applied incomplete-synthesis witness
redispatches, otherwise the node's `retry_safe` rule applies (see
[`system-analytics/runs.md`](system-analytics/runs.md)).

| Reason | Code and durable outcome | Operator path |
| --- | --- | --- |
| `flow_prompt_continuation_pending` | `PRECONDITION`-typed internal yield (`FlowPromptContinuationPending`); node stays Running while an owned verifier/synthesis application is owed | None; the prompt-owner worker applies and the continuation worker re-drives. A superseded command is settled, not pending |
| `consensus_generation_pending` | `PRECONDITION`-typed internal yield only; node stays Running while an owned verifier/synthesis application remains pending | No failed-node or manual retry action; production owner and continuation workers re-drive, or ADR-177 poison terminates |
| `consensus_no_draft_available` | `CRASH` when every draft has no retained text, with child terminal reasons | Recover per `classifyRecover` (the `retry_safe` rule — no synthesis witness exists); do not label partial text as unavailable |
| `consensus_synthesis_incomplete` | `CRASH`, node Failed and run Crashed; `details` carry `stopReason` (the host value, or `host_failure` / `stop_reason_unavailable`; `null` only for a legacy empty artifact) and `synthesisId`, with retained partial generation text | Recover redispatches the exact latest applied, non-quarantined witness even with `retry_safe: false`; fresh node attempt and generation |
| `consensus_draft_incomplete` | child `run.failed` payload reason (not thrown): a partial draft child, whose artifact is kept with `partial`, `stopReason`, `reason` | None on the child; the parent verifies the round without it (`draft_partial` cell) |
| `consensus_verifier_target_not_complete` | `CRASH` engine invariant: a non-complete target reached `runVerifier` | Defect; the reachable path records `draft_partial`/`draft_unavailable` unpaid |
| `consensus_draft_prompt_map_invalid` | `CRASH` engine invariant: the per-participant prompt map was missing, foreign or duplicate; no child is created | Defect |
| `consensus_verdict_cell_missing` | `CRASH` engine invariant: a verdict cell vanished right after its write | Defect |
| `consensus_verdict_storage_invalid` | `CRASH`: a version-1 disagreement envelope failed validation on read | Repair the stored row; legacy arrays are read as before |
| `consensus_round_debate_changed` | `CONFLICT`: a HITL replay derived a different round-debate text than the committed one | Defect; the adopted request is left untouched |
| `coordinator_resume_attempt_changed` | `CONFLICT`: the parked coordinator attempt was no longer `NeedsInput` when its wake re-entry claimed it | Yield; the current owner continues |
| (message only) `consensus human input has no matching delivered request` / `…matches multiple delivered requests` / `consensus human decision owner is no longer current` / `consensus human decision intent changed on replay` | `CONFLICT` from the rerun protocol (`human-decision.ts`); only `re-run-round` resolves the delivered request | Re-deliver or discard; a pick or resolution does not consult the request |
| `draft is unavailable` (validator message) | `NEEDS_INPUT` → 422 before any HITL mutation, when a `pick-draft-N` names a slot stored `unavailable` (a legacy slot without `decision` is matched by position) | Pick another slot, resolve, re-run or abort |

**Verdict `error_code` vocabulary** (`consensus_round_verdicts.error_code`,
a stored value, not a thrown code): `draft_partial` and `draft_unavailable`
(drafter-side, unpaid, actionable critique); `output_cap_exceeded` (the 1 MiB
verifier budget overflowed; technical even with a valid retained prefix);
`empty_disagreement` (`invalid_schema` technical detail: `disagree` with all
axes true and no rows); `target_missing` (the rotation target has no draft
row); otherwise the `MaisterError` code of a failed verifier turn (e.g.
`EXECUTOR_UNAVAILABLE`, `ACP_PROTOCOL`, `CRASH`). Every value except the two
drafter-side ones is a technical failure listed in the HITL
`technicalFailures[]`.

**Payload access.** `GET /api/runs/{runId}/artifacts/{artifactId}/payload`
answers `403 UNAUTHORIZED` to a reader without `readRepoFiles` for an inline
`default:consensus-draft|consensus-verdict|consensus-synthesis` artifact.

An applied empty/non-`end_turn` synthesis is not an empty successful plan and
is not an ordinary `PRECONDITION` node failure. No new `MaisterError` code or
run-level error column is introduced.

## Personal librarian reasons (Implemented — ADR-185..190)

The personal librarian introduces **no new `MaisterError` code**
([ADR-008](decisions.md#adr-008-typed-error-taxonomy-maistererror) closed
union). Every refusal reuses an existing code; the `details.reason` vocabulary
includes the tokens below. The UI still branches on `code`;
`details.reason` selects the localized copy and is what tests assert.

| `details.reason` | Code / HTTP | Raised when | Recovery |
| --- | --- | --- | --- |
| `idempotency_payload_mismatch` | `CONFLICT` / 409 | An effectful librarian-token request reuses an `Idempotency-Key` (the tool's `operationKey`) already recorded for the conversation with a different canonical request digest (LOP-02). Raised by the `idempotency: "required"` arm of `handleExt` against UNIQUE `librarian_operations_key_uq`. | Nothing moved; the stored operation and its result are untouched. A different request needs a new key. |
| `duplicate_of_operation` | `CONFLICT` / 409 | A new key whose digest equals a `succeeded` operation of the same segment, and the call did not set `allowDuplicate` (LOP-02). | The librarian reports the existing result, or repeats with `allowDuplicate` when the owner asked for a second identical effect. |
| `librarian_not_admitted` | `UNAUTHORIZED` / 403 | A librarian turn token calls an external endpoint that does not admit librarian authority. | Use a listed librarian tool; the token cannot gain that route's authority. |
| `librarian_daily_cap` | `BUDGET_EXCEEDED` / 429 | The owner's daily turn counter reached the configured limit under the conversation lock. | Wait for the next UTC day or ask an administrator to adjust the cap. |
| `message_not_queued` | `CONFLICT` / 409 | Withdraw reaches a message whose turn has already started or whose delivery state is no longer queued. | Read the latest message state; Stop response is available for a running turn. |
| `question_awaiting_answer` | `CONFLICT` / 409 | A new composer message arrives while the active turn is parked on a structured question. An exact message replay returns its existing receipt. | Answer the question or stop the response. |
| `question_closed` | `CONFLICT` / 410 | The owner tries to answer a closed card or a card from a prior segment. | Refresh the conversation. A closed question cannot accept an answer. |
| `agent_catalog_changed` | `CONFLICT` / 409 | Catalog cursor no longer matches the current project, visible definitions or token. | Start a new agent listing. |
| `task_attachment_publication_unavailable` | `PRECONDITION` / 409 | Native task creation or update carries a private selection and project retention is unavailable. | Keep the draft. Never silently omit the selected files. |
| `target_changed` | `CONFLICT` or `PRECONDITION` / 409 | `POST /api/librarian/cards/{cardId}/decide` re-reads the bound target under its lock and finds it drifted — task `revision`, reviewed head SHA, HITL request or question revision, run status — or finds the card past `expires_at` (LOP-08). | The card executes nothing. The librarian proposes a fresh card against the current target. |
| `governed_preview_limit` | `PRECONDITION` / 409 | A complete governed confirmation preview exceeds 16,384 UTF-16 code units. | No card is created. A smaller effect can be proposed for inspection. |
| `governed_memory_source` | `PRECONDITION` / 409 | A direct personal-memory write or suggestion comes from a turn with retained governed sources. | The scoped source stays on the turn and the personal-memory store is unchanged. |
| `stale_revision` | `CONFLICT` / 409 | A task PATCH (session or ext) or a statement accept carries `expectedRevision` ≠ `tasks.revision`, compared under `SELECT … FOR UPDATE` (TST-02). | Re-read the task and re-apply on its current revision. |
| `capability_trip` | `PRECONDITION` — a stored turn outcome, never an HTTP response | The supervisor's `capability_guard` halted a librarian session after `escalationThreshold` consecutive out-of-profile tool calls (`hook_trip … halt`), or a tool-less summary turn emitted any tool call (LAU-11, EDGE-LAU-04). Recorded as `librarian_turns.failure_reason` and the `librarian.turn` frame's `reason`; no `hook_trip` HITL is raised for a librarian run. The same classification as the ADR-032 declared-limit kill: a declared boundary, not a crash. | The turn is `failed`, its token revoked, the run parked. The owner can send the next message. A runner that trips on ordinary turns is a blocking runner defect (ADR-185). |
| `task_not_backlog` | `PRECONDITION` / 409 | A statement accept (`POST /api/v1/ext/projects/{slug}/tasks/{taskId}/statement`) targets a task whose `status` is not `Backlog` — the existing `BACKLOG_GATED_FIELDS` gate, because a running flow re-reads `tasks.prompt` at every re-entry (TST-07, ADR-188). | The receipt names the operator-message seam and the rework claim as next steps; the task is unchanged. |
| `reset_in_progress` | `CONFLICT` / 409 | A message, Explain or memory write arrives while `librarian_conversations.reset_state` is `resetting` or `clearing` (ADR-190). | Retry after the reset barrier acknowledges; the panel shows the barrier state. |
| `clear_in_progress` | `CONFLICT` / 409 | Reset is requested while a history clear is running. | Wait for the clear barrier to finish. |
| `stale_preview` | `CONFLICT` / 409 | The clear-history digest no longer matches the preview the owner confirmed. | Review the new preview before clearing. |
| `generation_changed` | `CONFLICT` / 409 | A memory or summary writer lost its segment, context, forget or history fence. | Re-read the current conversation before writing again. |
| `forgotten_memory` | `CONFLICT` / 409 | A suggestion or writer attempts to restore content covered by a forget tombstone. | Make a new, materially different request if the owner wants a new memory. |
| `hitl_response_refused` | `PRECONDITION` / 409 | The run refused the owner's proposed HITL answer before applying it. | Review the run and reject this stale card; a fresh proposal can use the current question. |
| `conversation_busy` | `CONFLICT` / 409 | Reset or clear history is requested while another reset or clear is already in progress for the conversation (ADR-190). | Wait for the running barrier to acknowledge. |
| `clarification_not_open` | `CONFLICT` / 409 | An answer or cancel reaches a clarification that is no longer `open` — including the loser of two racing answers (CLR-04, EDGE-CLR-02, ADR-189). | Re-read the clarification; a correction is a new, superseding request. |
| `host_lost` | `CRASH` — a stored turn outcome | A `running` turn has no live session after a web or supervisor restart or adapter loss (the reconcile `librarian` arm), or its prompt resolves `turn_lost` (LCV-09). | The turn is `failed`, its token revoked, the run parked `NeedsInputIdle` — never `Crashed`. Queued messages admit afterwards; operations settle by reconcile. |

The remaining turn outcomes are stored vocabulary without an HTTP surface:
`librarian_turns.failure_reason` also takes `start_failed` (three start
attempts failed) and `deadline` (`MAISTER_LIBRARIAN_TURN_MAX_MINUTES` passed),
and `summary_invalid` when the summary adapter returns invalid JSON,
and an operation reconciled without a result row settles `failed` as
`not_applied`. Admission refusals reuse existing codes without a new token:
librarian disabled → `CONFIG`; no ready librarian runner →
`EXECUTOR_UNAVAILABLE`; per-user daily cap reached → `BUDGET_EXCEEDED`; a
statement accept on a task off `Backlog` → `PRECONDITION` (the existing
`BACKLOG_GATED_FIELDS` gate). See
[`system-analytics/librarian-operations.md`](system-analytics/librarian-operations.md)
and [`system-analytics/librarian-conversation.md`](system-analytics/librarian-conversation.md).

## Studio catalog, package delivery and execution host reasons (Implemented)

| `details.reason` | Code | Meaning |
| --- | --- | --- |
| `approval_revoked` | `CONFIG` (HTTP 403) | The source approval no longer authorizes the preview. A pending apply can also return this reason in its aborted receipt. |
| `upstream_access_denied` | `CONFIG` | The approved source refused public access. |
| `catalog_identity_unavailable` | `EXECUTOR_UNAVAILABLE` (HTTP 503) | The public connector could not confirm the exact skills.sh identity. Scoped search exposes this reason with the affected source. |
| `preview_limit_reached` | `EXECUTOR_UNAVAILABLE` (HTTP 429) | The draft's active preview limit is full. |
| `remote_requirements_unsupported` | `CONFIG` | The preview cannot represent the required remote transport configuration. It can include safe HTTP header and URL variable names. |
| `distribution_requirements_unsupported` | `CONFIG` | The preview cannot represent the declared installation or stdio configuration. It can include safe environment variable names. |
| `origin_changed` | `CONFLICT` | The chosen import origin no longer matches the draft. |
| `already_imported` | `CONFLICT` | An existing import owns this source. |
| `skill_id_exists` | `CONFLICT` | The logical skill already exists in the draft. |
| `mcp_ref_exists` | `CONFLICT` | The draft already uses the requested MCP ref. |
| `mcp_descriptor_diverged` | `CONFLICT` | The existing MCP file and the manifest declaration have diverged. |
| `destination_occupied` | `CONFLICT` | The proposed import destination already contains draft files. |
| `request_key_reused` | `CONFLICT` | A request key already identifies a different payload. |
| `draft_changed` | `CONFLICT` | The reviewed base or file preimage has changed. A pending apply can also return this reason in its aborted receipt. |
| `resolutions_required` | `CONFLICT` | The preview has unresolved file changes. |
| `operation_in_progress` | `CONFLICT` | Another operation holds the draft lease. |
| `package_agent_reference` | `CONFIG` | The agent selects an undeclared MCP or a missing or ambiguous packaged skill. |
| `package_sync_contract_conflict` | `PRECONDITION` | Package source sync cannot reconcile the manifest contract. |
| `launch_settings_changed` | `CONFLICT` | Package delivery settings changed while the task was being admitted. |
| `launch_capabilities_changed` | `PRECONDITION` | The launch cannot reproduce the selected capability bundle. |
| `agent_mcp_target_unavailable` | `PRECONDITION` | A required captured standalone agent MCP is absent from the final executable set at dispatch or resume. |
| `execution_host_unregistered_for_claim` | `EXECUTOR_UNAVAILABLE` | No ready selected supervisor is registered for the claim. |
| `mcp_distribution_unsupported` | `PRECONDITION` | The distribution, archive or executable falls outside the supported npm stdio contract. |
| `mcp_distribution_runtime` | `PRECONDITION` | The npm MCP needs a different OS, architecture or Node runtime. |
| `mcp_distribution_untrusted` | `PRECONDITION` | The current supervisor does not approve the reviewed npm descriptor digest. |
| `mcp_distribution_integrity` | `PRECONDITION` | Archive, publisher, exact release, descriptor or cache integrity could not be verified. |
| `package_skill_view_integrity` | `PRECONDITION` | The assigned supervisor could not verify the private skill tree. Session creation reports that the process did not start. |
| `unsupported_adapter_skill_discovery` | `PRECONDITION` | The selected adapter (such as `agy`) does not support env-only Stage C/D `package-skill-home` isolation. Session creation reports that the process did not start. |
| `dangerous_permissions_incompatible` | `PRECONDITION` | Caller-supplied `--dangerously-skip-permissions` under `default`/legacy policy, or `dangerously_skip_permissions` combined with `readOnlySession`, `enforcementProfile`, or (on `readOnlyMaterializer: "none"` adapters) `hooksConfig.pathGuard` / `readOnlyCheckout` / `contextMounts`. |

## Flow node question reasons (Implemented — ADR-220)

| `details.reason` | Code | Meaning |
| --- | --- | --- |
| `flow_question_prompt_acceptance_pending` | `EXECUTOR_UNAVAILABLE` | The originating prompt's acceptance is unsettled. Reuse the same request key. |
| `question_checkpoint_failed` | `CONFLICT` | The original checkpoint command reached a definitive terminal outcome without a usable checkpoint. |
| `node_question_closed` | `CONFLICT` | The source Run or attempt is no longer answerable. |
| `node_question_responder_revoked` | `UNAUTHORIZED` | The responder's current account or project permission no longer authorizes delivery. |
| `node_question_resume_conflict` | `CONFLICT` | The accepted question no longer owns the original parked attempt. |
| `node_question_checkpoint_unavailable` | `CONFLICT` | The host has no matching proof of the original checkpoint. |

`node_question` is a `run.needs_input` event reason. Librarian
`not_claimable` is an internal turn claim result.

## Project configuration persistence reasons (Implemented — ADR-194)

Existing CONFIG/PRECONDITION/CONFLICT/EXECUTOR_UNAVAILABLE codes carry safe
`details.reason` values defined by the [OpenAPI contract](api/web.openapi.yaml).
Known dirty/stale/expired/unsupported states refuse without user-file/index
changes; inaccessible Git/DB/filesystem evidence is unavailable, never missing
or terminal-success. Commit and push receipts keep separate outcomes; a failed
push cannot undo a local commit. Auth checks precede body diagnostics. Detailed
operation IDs/paths/content are limited to the authorized principal/project;
scalar viewer status contains no repository content. See the
[persistence domain](system-analytics/project-config-persistence.md).

## Operational agents

Operational contract/combination failures use CONFIG or PRECONDITION before execution. Delivery refusals use PRECONDITION with `operational_delivery_forbidden`; stale attention/cleanup revisions use CONFLICT. Missing or malformed completion cannot become success; source integrity and cleanup failures retain typed reason codes in the operational result view.

`operational_integrity_limit` is the reason carried by `PRECONDITION` when baseline or generation capture exceeds the measured workspace size, scan duration, entry count, or fixed `config.worktree` bound. Capture refuses to publish a partial witness. Verification returns `indeterminate` with the same reason. A failed cleanup attempt keeps the first limit measurement alongside its final preservation error. A new attempt begins with fresh settings and clears the previous attempt's advice. Authorized readers see the recorded stage, resource, axis, observed value, threshold and units. These measurements belong to the failed check and stay valid after a settings change. See [operational integrity](system-analytics/operational-agent-lifecycle.md#integrity-boundary).

## Company knowledge and specialist refusals (Designed)

New routes use existing typed domain/auth codes with safe `details.reason` and localized EN/RU remediation; no raw SQL/source/log/provider body is public. Session/API `CONFIG`/400 (existing external facade `CONFIG`/422): invalid_native_findings, invalid_owner, unsupported_stand_config, invalid_source_witness, plus rejecting `acceptAndConfirm: true` alongside `decision: "reject"`. `UNAUTHORIZED`/403: `human_only_direct_authoring` (a token principal reached the domain operation). The direct-create and edit HTTP routes require a session cookie and return 401 to bearer-only requests. Other 403 reasons include `confirm_authority_required` (`acceptAndConfirm: true` without live `knowledge:confirm`). `PRECONDITION`/409 or existence-safe lookup 404: reference_unavailable, target_identity_mismatch, verification_required. `CONFLICT`/409: `stale_record_revision` (including direct edit and `POST /api/knowledge/{recordId}/freshness` `expectedRevision` drift), `knowledge_evidence_unavailable` (`acceptAndConfirm: true` lacking an available `supports` witness — rolls back publication and confirmation atomically), stale_assignment_revision, idempotency_payload_mismatch, assignment_fenced, resource_conflict, effect_unknown, verification_unhealthy, verification_inconclusive, and duplicate active `content_hash` (`23505`). `EXECUTOR_UNAVAILABLE`/503: target_unavailable, authority_unavailable, journal_unavailable. Current invalid/revoked authentication remains 401; known action forbidden 403; hidden resource 404; payload limit 413. Accepted pending/unknown operation returns 202 with explicit state, never an assertion of success. Transient read pressure/timeouts do not consume a business-effect failure budget or establish not-applied.

**Lexical-only fallback semantics (Implemented — ADR-236, ADR-234):** Hybrid search and recall read paths (`hybrid-search.ts`, `recall`, `searchKnowledge`, and text search in `agent-memory-vault/search`) and ambient context assembly (`ambient-context.ts`) do NOT surface `EMBEDDING_UNAVAILABLE` (503) to callers when an embedding provider is unconfigured, times out, or fails; instead they degrade transparently to `retrievalMode = "lexical-only"` (multilingual `tsv_multi` + `pg_trgm` RRF) with a 60s negative provider cache. Explicit vault `mode=vector` requires an available vector profile. An inactive vault attachment only excludes that vault from ambient retrieval. Background `brain_index_jobs` still record transient provider errors for `next_attempt_at` retry backoff and fail deterministic 4xx/dimension mismatches with `CONFIG`. [Record](system-analytics/company-brain.md), [cooperation](system-analytics/specialist-cooperation.md) and [stand](system-analytics/stand-maintenance.md) tables own state/refusal decisions.

## Human proposal review and vault availability (Implemented)

A missing or concealed proposal, vault, note, knowledge record or source returns the same
404 shape under the current owner/source policy. An authenticated caller
with the wrong credential class or missing operation scope receives 403.
Invalid/expired bearer authentication returns 401. Invalid selectors,
reason or continuation return `CONFIG`/422. A preview or result continuation
issued to another credential also returns `CONFIG`/422. Oversized bodies return
`CONFIG`/413. Stale reviewed or source versions and changed-payload request
keys return `CONFLICT`/409. An authorized empty result is a successful read.
Resolve `agent_memory_attachment_disabled`, `agent_memory_disabled` and `agent_memory_cutover_required` only after
the owner/attachment check. The UI retains context for transient 5xx errors
and offers retry. See [agent memory](system-analytics/agent-memory.md#human-catalog-historical-identity-and-review-rationale).

## Operational preparation recovery (Designed)

`PRECONDITION / operational_legacy_baseline_unverifiable` refuses a new continuation with an unverifiable historical ephemeral witness. `EXECUTOR_UNAVAILABLE / agent_execution_quiescence_unproven` still blocks dispatched cancellation and physical disposal when evidence is incomplete. `CONFLICT / operation_busy` on Pull reports repository ownership contention.

`PRECONDITION / agent_continuation_settlement_pending` declines create or prompt admission when the Run already has a retained continuation failure. `CONFLICT / agent_continuation_attention_stale` means an operator's settlement recheck observation is no longer current. Refresh the Run and inspect its latest diagnosis before rechecking again.

`CONFLICT / operational_revision_stale` means the attention reason or revision changed before acknowledgement or cleanup retry. Refresh the Run and review the latest revision before acting again.

## Flow wait and autonomous delivery reasons (Designed)

| Code | Reasons | Meaning |
| --- | --- | --- |
| `CONFIG` | `wait_invalid_condition`, `wait_invalid_payload`, `wait_engine_min` | Refused manifest, envelope or payload. |
| `CONFLICT` | `wait_key_conflict`, `wait_closed`, `wait_wrong_head`, `wait_version_changed`, `wait_deadline_elapsed`, `wait_callback_ambiguous` | Replayed different intent, unavailable occurrence, wrong witness, ordering conflict or ambiguous correlation. |
| `PRECONDITION` | `wait_unrelated_run`, `wait_deadline_cap`, `wait_content_unavailable`, `wait_content_too_large`, `autonomy_revert_unverified` | Refuse an unrelated run, a deadline beyond the cap, unavailable or oversized prompt data, or unverified reversal evidence. |
| `CRASH` | `wait-park-timeout` | The assigned host did not prove quiescence by the preparation deadline. Existing crash actions apply. |
| `CONFLICT` | `autonomy_revision_changed` | The admin setting CAS lost to a newer policy revision. |
| `UNAUTHORIZED` or `NOT_FOUND` | — | Token/session refused or resource tuple hidden according to route authority. |

Timeout, stale and autonomous refusal are recorded decisions with typed
reasons. An uncertain host or provider read preserves the existing deadline
and grants no delivery authority.

## Addressed workspace input refusals

| Reason | Effect |
| --- | --- |
| `workspace_preparation_pending` | Session creation returns `PRECONDITION` and leaves the reserved Run without a child until the selected host's input receipt is applied. |
| `workspace_preparation_refused` | The accepted board launch is held after its selected supervisor returns a terminal preparation refusal. The original command and ownership record remain available for diagnosis. |
| `launch_execution_host_capacity` | The selected supervisor has no free Run slot. The launch retains that supervisor and remains eligible when its slot is released. |
| `launch_execution_host_draining` | The selected supervisor is draining. Existing assignments continue to completion or reconciliation. Reload Web with drain cleared to accept new work. |
| `launch_execution_host_unavailable` | The selected identity cannot currently admit work. Restore the original supervisor and its retained state to continue. |
| `execution_host_quiescence_pending` | A previous assignment still has an unsettled physical effect. A new assignment waits for an owning-host terminal or cancellation witness. |
| `workspace_requirements_pending` | Workload and session admission wait until the selected host's required successful probe receipts have been applied. |
| `workspace_requirement_failed` | A required probe failed and its process group retired. The Run records `PRECONDITION`, releases the assignment and retains diagnostic objects. |
| `workspace_diff_range_invalid` | The owning supervisor cannot verify the requested ancestry or retained checkout. No diff object is returned. |
| `workspace_diff_too_large` | The Git patch exceeds 64 KiB. No diff object is returned. |
| `workspace_log_cursor_invalid` | The page cursor is malformed or belongs to a different host, workspace generation or HEAD. Start from the first page. |
| `workspace_log_too_large` | The Git history page exceeds 64 KiB. Use a smaller page size. |
| `workspace_log_pending` | Web has no applied runtime-object evidence for the addressed history page yet. |
| `workspace_template_context_invalid` | The sealed values or template cannot be verified or rendered within the workload budget. No process is started. |
| `workspace_workload_cancelled` | A durable cancellation bound to this workspace, assignment and workload arrived before it. No process is started. |
| `workspace_checkpoint_unknown` | The supervisor cannot verify a Git checkpoint for this workspace, generation and assignment. |
| `workspace_writer_active` | A process or an outstanding Git operation holds the workspace writer fence. Retry after its outcome is recorded. |
| `publication_provider_unavailable` | The selected supervisor could not prepare the approved provider's credentials or client before publishing the PR branch. |
| `addressed_stop_pending` | Stop is retained on the current assignment. Web is awaiting canonical supervisor retirement evidence. |
| `addressed_stop_owner_changed` | The Run no longer has the addressed workspace and assignment that can accept this Stop. |
| `addressed_stop_child_active` | A dependent child still owns work. Stop the child through its current owner before releasing the parent. |
| `workspace_input_changed` | The supervisor refuses to spawn when verification of the retained manifest, its files or the authorized context checkout fails. |
| `invalid_request` | An addressed route refuses a malformed request with HTTP 400 and `PRECONDITION`. |
| `request_too_large` | The supervisor refuses a body above its route limit with HTTP 413 and `PRECONDITION`. |
| `source_ref_unapproved`, `source_commit_unavailable` | The requested Git source/ref is outside the configured profile, or the source cannot prove the requested commit. |
| `stale_workspace_generation`, `stale_workspace_claim` | The command names a workspace generation or retained claim that is no longer current. |
| `target_ref_changed`, `head_changed` | The remote lease or local checkout changed after observation. Refresh the reviewed evidence. |
| `sync_conflict` | The retained sync could not complete under the requested conflict policy. |
| `publication_refused` | Git definitively rejected the exact target update and readback still showed the original lease. |
| `retained_disposition_required` | A lifecycle operation lacks retained checkout or disposition evidence. |
| `tool_not_declared`, `workspace_protocol_unsupported` | No sealed declaration authorizes the workload, or the workspace owner cannot perform the requested operation. |
| `review_source_required`, `review_source_changed` | Promotion needs a current reviewed checkout witness. Refresh the diff before retrying. |
| `addressed_native_settings_unavailable` | The addressed Flow node needs an adapter settings file. The current supervisor capability preparation stops before creating an ACP session. |
| `workspace_context_authority_required` | Web refuses a context declaration whose launching user or current agent attachment lacks authority. A removed project membership retains the existing `launch_authority_revoked` reason. |

## Product workspace (Implemented)

Use CONFIG for invalid scope cursors or request shape, CONFLICT for an intent reused with changed input or a stale predecessor, and EXECUTOR_UNAVAILABLE for a retryable selected-host outage. PRECONDITION covers unavailable content, with distinct 404 missing, 410 gone and 422 failed-integrity HTTP results. Native authority handlers keep their session and existence-hiding rules. See [Product workspace edge cases](system-analytics/product-workspace.md#edge-cases).

## Failed and Crashed rework claim reasons (Implemented — ADR-228)

Rework claim on `Failed` and `Crashed` Flow nodes introduces **no new `MaisterError` code** (ADR-008 closed union). Refusals reuse `PRECONDITION` (409), `CONFLICT` (409), `CONFIG` (400), `UNAUTHORIZED` (403), and `EXECUTOR_UNAVAILABLE` (503), with allow-listed typed `details.reason` tokens serialized by `reworkClaimErrorResponse`:

| `details.reason` | Code / HTTP | Raised when | UI / Recovery action |
| --- | --- | --- | --- |
| `execution_host_not_quiescent` | `CONFLICT` / 409 | `Crashed` rework claim finds at least one `status === 'live'` session for the run in `hosts.inventoryForRun(runId)` pre-tx. | Wait for live session teardown or use Recover; retry Claim once quiescent. |
| `launch_recovery_conflict` | `CONFLICT` / 409 | Stale `Failed`/`Crashed` run Claim collides with a newer active `task_launch_intents` reservation (or `23514 task_launch_shared_reservation`). | Refresh task/run; a newer launch owns the task. |
| `launch_recovery_unresumable` | `PRECONDITION` / 409 | `prepareTaskLaunchRecovery` finds the run's launch intent in a non-resumable state. | Launch a new run from the branch instead. |
| `launch_interactive_origin_required` | `UNAUTHORIZED` / 403 | `Failed`/`Crashed` rework claim request fails `assertInteractiveLaunchOrigin`. | Retry from the interactive web origin. |
| `launch_origin_configuration_invalid` | `CONFIG` / 400 | Server interactive origin allow-list configuration is invalid during `Failed`/`Crashed` Claim. | Fix server origin configuration. |
| `unsupported_anchor_node_type` | `PRECONDITION` / 409 | `Failed`/`Crashed` run's latest non-human attempt is not `ai_coding \| cli \| check` (`details` include `nodeType`). | Use Recover, Git panel actions, or launch a new run. |
| `no_failed_anchor_attempt` | `PRECONDITION` / 409 | `Failed`/`Crashed` run has no `owner_user_id IS NULL` `Failed` or open `Running` attempt matching the compiled graph. | Launch a new run from the branch. |
| `workspace_busy` | `CONFLICT` / 409 | `claim`, `return`, `release`, or `abandon` sees `workbenchClaimHoldsTree(workspace)` true. | Wait for the active Git panel or promotion operation to finish, then retry. |
| `dirty_worktree` | `CONFLICT` / 409 (Return) | `POST /rework-claim/return` detects tracked or untracked changes in the worktree (`git status --porcelain`). | Open the Git panel (`?git=tree`) to commit or discard changes, then retry Return. |
| `empty_commits_confirmation_required` | `CONFLICT` / 409 | `Failed`/`Crashed` Return finds `0` operator commits past `claim_head_sha` and `allowEmptyCommits` was not `true` (`details` include `claimHeadSha`, `operatorCommitCount: 0`). | Show inline confirmation prompt and resubmit with `allowEmptyCommits: true`, or Release. |
| `handoff_branch_not_recorded` | `PRECONDITION` / 409 | Return requests `source.kind = "handoff"` when `workspaces.handoff_branch` / `handoff_remote` are `NULL`. | Create/push a handoff branch via Git panel (`POST /handoff-branch`) or choose `published`. |
| `handoff_remote_mismatch` | `PRECONDITION` / 409 | Return requests `source: { kind: "handoff", remote }` differing from server-recorded `workspaces.handoff_remote` (`details` include `requestedRemote`, `handoffRemote`). | Use the recorded `handoff_remote` or omit `source.remote`. |
| `complete_node_unsupported_for_node_type` | `PRECONDITION` / 409 | Return requests `mode: "complete_node"` on a `cli` or `check` anchor node (`details` include `nodeType`). | Switch to `mode: "restart_node"`. |
| `complete_node_requires_structured_output` | `PRECONDITION` / 409 | Return requests `mode: "complete_node"` on an `ai_coding` node with `output.result.required === true`. | UI disables `complete_node` with explanation; use `mode: "restart_node"`. |
| `complete_node_requires_decide_output` | `PRECONDITION` / 409 | Return requests `mode: "complete_node"` on an `ai_coding` node whose `decide.from` starts with `"output."`. | UI disables `complete_node` with explanation; use `mode: "restart_node"`. |
| `complete_node_terminal_failure_transition` | `PRECONDITION` / 409 | Return requests `mode: "complete_node"` on an `ai_coding` node whose `transitions.success` ends in a classified failure. | UI disables `complete_node`; use `mode: "restart_node"`. |
| `complete_node_requires_plan_review_artifacts` | `PRECONDITION` / 409 | Return requests `mode: "complete_node"` on a `plan_review` producer node requiring host-sealed runtime objects. | UI disables `complete_node`; use `mode: "restart_node"`. |
| `complete_node_requires_result_contract` | `PRECONDITION` / 409 | Return requests `mode: "complete_node"` on a terminal no-gates node of a flow with a required/result-only `resultContract`. | UI disables `complete_node`; use `mode: "restart_node"`. |
| `missing_produced_file` | `PRECONDITION` / 409 | `complete_node` preflight cannot find a required file-based `output.produces` entry (`details` include `artifactId`, `path`) inside the confined worktree or `nodeRunDir`. | Commit or create the named file in the worktree (or use `restart_node`). |
| `invalid_produced_path` | `PRECONDITION` / 409 | Declared `output.produces[].path` is non-relative, contains NUL/`..`, traverses/targets a symlink, targets a directory, or exceeds the size cap (`details` include `artifactId`, `path`). | Fix the path/file or use `restart_node`. |
| `missing_produced_artifact` | `PRECONDITION` / 409 | `complete_node` preflight sees a non-path, non-`diff`/non-`commit_set` required `output.produces` entry with empty `summary` (`details` include `artifactId`). | Provide a non-empty `summary` (or use `restart_node`). |
| `evidence_not_ready` | `PRECONDITION` / 409 | Terminal no-gates `complete_node` failed `assertEvidenceReady("review")` (`details` include `reasons[]`). | Satisfy missing review evidence or use `restart_node`. |
## Multi-project Spaces

| HTTP, code | Reasons and recovery |
| --- | --- |
| `403 UNAUTHORIZED` | `task_publication_required` asks the confirmer to enter text approved for each destination board. No tasks or relations are written on refusal. |
| `404 PRECONDITION` | Space, discussion, initiative, and repository reads use the same unavailable response for hidden or missing identities. |
| `409 CONFLICT` | `space_retired`, `space_owner_frozen`, or `last_owner_required` blocks a disallowed Space change. `scope_generation_mismatch`, `audience_changed`, `stale_scope`, `source_access_revoked`, and `repo_revision_changed` require a new check of the active context. |
| `409 CONFLICT` | `stale_revision`, `proposal_revision_stale`, `idempotency_payload_mismatch`, `review_basis_stale`, and `evidence_missing_or_stale` require a current revision, unchanged replay, or refreshed evidence. |
| `409 CONFLICT` | `overlapping_release_in_flight`, `lease_fenced`, `effect_outcome_unknown`, `incomplete_qualification`, and `release_ref_mismatch` fence release operations. Recovery uses independent readback of the recorded installation. |
| `422 CONFIG` | Invalid body or cursor, unsupported release topology, or a repository-source request outside the supported bounds. |

The full preconditions and recovery actions are defined in [Spaces analytics](system-analytics/multi-project-spaces.md#authority-lock-order-and-refusal-contract), [discussion analytics](system-analytics/space-discussions.md#refusal-reason-taxonomy), and [coordinated release analytics](system-analytics/coordinated-release.md#refusal-reason-taxonomy).

## OIDC and OAuth2 federation reasons (Implemented — ADR-231)

OIDC/OAuth2 federation introduces **no new `MaisterError` code** (ADR-008 closed union). Route refusals reuse `UNAUTHORIZED` (403), `PRECONDITION` (409), and `CONFIG` (422/boot) with allow-listed `details.reason` tokens:

| `details.reason` | Code / HTTP | Raised when | UI / Recovery action |
| --- | --- | --- | --- |
| `local_registration_disabled` | `UNAUTHORIZED` / 403 | `POST /api/auth/register` called while `MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED` resolves to `false`. | Sign in with a configured SSO provider or ask an administrator to enable local registration. |
| `admin_user_role_idp_managed` | `PRECONDITION` / 409 | `PATCH /api/admin/users/{userId}` attempts to edit `role` while `users.role_managed_by_provider` names an active `sync_on_login` provider. | Update the user's role in the identity provider; admin role selector stays locked. |
| `admin_user_password_idp_managed` | `PRECONDITION` / 409 | `PATCH /api/admin/users/{userId}` attempts to set `password` or `mustChangePassword` on an OIDC-only account (`password_hash IS NULL`). | Credentials are managed by the identity provider; password reset controls are hidden. |
| `local_auth_disabled` | `PRECONDITION` / 409 | `PATCH /api/admin/users/{userId}` attempts a password or rotation edit for an account with a local password while local sign-in is disabled. | Password controls become available when local sign-in resumes. |
| `project_member_idp_managed` | `PRECONDITION` / 409 | `PATCH` or `DELETE /api/projects/{slug}/members/{memberId}` targets a membership whose `managed_by_provider` names an active `sync_on_login` provider. | Update the user's group/role mapping in the identity provider; manual edit/remove controls are locked. |

Full login-error vocabulary (`pending`, `disabled`, `domain_not_allowed`, `group_required`, `role_required`, `account_not_provisioned`, `link_conflict`, `email_unverified`, `email_conflict`, `email_missing`, `session_revoked`, `oidc_error`) and Back-Channel Logout `400`/`404` responses are defined in [OIDC federation analytics](system-analytics/oidc-federation.md#refusal-and-precondition-allow-list-implemented).

## Structured Ask and run evidence (ADR-232)

| Reason or boundary | Result | Recovery |
| --- | --- | --- |
| `json_body_too_large` | HTTP 413 when a tagged answer envelope exceeds 32 KiB of UTF-8 JSON. | Shorten the answer or its note. |
| `structured_ask_option_unavailable` | A dynamic choice became unavailable under current catalog authority. | Search again and select a current result. |
| `human_hitl_session_only` | HTTP 403 for a new personal-token Human answer when the instance requires a browser session. | Answer with an authorized browser session. |
| `stale_source` | A pinned run reference or a schema continuation can no longer resolve its original authorized data. | Reopen the question and use the current context. |
| `artifact_revision_unsealed` | HTTP 409 because retained file artifact text has no captured revision. | Inspect the available artifact metadata. |

## Execution-host onboarding reasons (Implemented)

| Boundary | Safe reason | Error code | HTTP | Operator action |
| --- | --- | --- | --- | --- |
| First exchange | `instance_mismatch`, `invitation_invalid` | — | 403 | Check the invitation and Web origin. Preserve an earlier ambiguous attempt. |
| Enrollment | `invitation_expired`, `invitation_cancelled` | — | 403 | When Web proves non-consumption, request a new invitation. |
| Challenge | `invalid_enrollment_proof` | — | 401 | Obtain a fresh challenge for the same attempt. A verified refusal consumes the previous proof. |
| Enrollment | `invitation_already_used` | — | 409 | Another attempt committed. Ask the instance administrator for a new invitation. |
| Enrollment | `enrollment_body_too_large` | — | 413 | Use the installed client and send only the expected enrollment fields. |
| Enrollment | `upgrade_maintenance_fence` | — | 503 | Preserve the pending identity and retry after the Web upgrade. |
| Source | `waiting_for_source_verification` | Receipt | — | Follow the pending request until Git verification completes. Check workload Git access if the wait persists. |
| Recovery | `enrollment_pending_redemption`, `enrollment_identity_conflict` | — | 409 | Keep the original attempt. For a pending redemption, use the original invitation. For a conflict, verify the instance and local workload store. |
| Credential | `credential_revoked`, `host_owner_inactive` | — | 403 | Contact the instance administrator. |
| Placement | `project_binding_required`, `host_transport_operations_unavailable`, `launch_runner_readiness_required` | Receipt | — | Approve the current project binding, verify the connection capability, and check the exact selected runner. |
| Runner consent | `settings_revision_mismatch` | `CONFLICT` | 409 | Reload project settings and confirm the current host and runner revision. |
| Runner check | `runner_check_in_progress`, `runner_check_rate_limited`, `runner_check_unsupported` | — | 202, 429, 426 | Wait for the matching check or the indicated retry time. Upgrade a host whose connector does not advertise the operation. |
| Project state | `ready`, `host_disconnected`, `binding_pending`, `runner_unselected`, `probe_pending` | Project state | 200 | Verify the lease and the selected runner after the project grant is applied. |
| Runner probe | `runner_disabled`, `runner_diagnostics_unavailable`, `runner_adapter_unavailable`, `runner_configuration_unavailable`, `runner_smoke_required` | Readiness detail | 200 | Check the named profile, installation and authentication in the workload service account. |
| Git or façade | `git_source_unavailable`, `facade_toolset_unavailable`, `facade_https_proof_required`, `facade_web_unreachable`, `host_readiness_probe_unavailable` | Readiness detail | 200 | Check workload Git access, the installed façade and outbound TLS to Web. |

The [onboarding contract](system-analytics/execution-host-onboarding.md) owns the authorization and recovery rules.

## Personal execution-host browser authorization (Implemented)

Machine failures carry a safe `reason` and `message`. Browser failures carry a private JSON error with `details.reason`. Refusals must not disclose the code, display snapshot or owner of an unclaimed request.

| Reason | HTTP | Recovery |
| --- | --- | --- |
| `personal_registration_disabled` | 403 | Ask an administrator about instance policy or use an issued invitation. An exact committed receipt can still be recovered. |
| `browser_auth_protocol_unsupported` | 426 | Upgrade the CLI or Web or use an invitation. |
| `discovery_window_expired` | 409 | Discover again for a new attempt when no existing attempt resolves. |
| `authorization_not_approved` | 409 | Wait for explicit browser confirmation. |
| `authorization_conflict`, `enrollment_identity_conflict` | 409 | Preserve the original key and attempt. Inspect the current instance, store and presentation. |
| `authorization_expired`, `authorization_rejected`, `authorization_cancelled` | 200 terminal status or 410 on an attempted mutation | A definitive unused machine outcome permits a new attempt. |
| `browser_auth_rate_limited`, `challenge_limit` | 429 | Keep the attempt and observe `Retry-After`. |
| `upgrade_maintenance_fence`, `enrollment_unavailable` | 503 | Retry after `Retry-After`. Preserve the original attempt. |
| `authorization_unavailable` | 404 | Verify the code and account. Unknown, expired unbound and wrong-account requests disclose the same facts. |
| `authorization_already_claimed`, `review_revision_stale`, `decision_nonce_invalid` | 409 | Reopen the current review. Restart on the computer if the session changed. |
| `authorization_terminal` | 410 | Clear the settled card and restart on the computer if needed. |
| `policy_revision_mismatch` | 412 | Reload the registration policy before saving. |
| `interactive_origin_required`, `personal_registration_ineligible` | 403 | Open the canonical instance in an eligible interactive browser session. |
| `invalid_enrollment_request`, `invalid_request`, `instance_origin_invalid` | 400 | Correct the request or configured origin before retrying. |
| `authentication_required` | 401 | Sign in and resume at the same instance. |

See the [browser authorization contract](system-analytics/execution-host-browser-authorization.md) for signed proof consumption and transaction recovery.

## Shared Knowledge workspace (Implemented)

| Reason | Code and status | Meaning |
| --- | --- | --- |
| `knowledge_path_conflict` | `CONFLICT` 409 | The normalized path is occupied. |
| `stale_record_revision` | `CONFLICT` 409 | The project page head changed. Authorized replies may include `currentRevision`. |
| `knowledge_source_changed` | `CONFLICT` 409 | The indexed repository selection changed between inspection and save. Search again and inspect the current section. |
| `stale_revision` | `CONFLICT` 409 | The personal page head changed. |
| `idempotency_payload_mismatch` | `CONFLICT` 409 | The caller reused a delivery key with different input. |
| `stale_lesson_preview` | `CONFLICT` 409 | The evidence, candidate version, or reviewed target changed. |
| `lesson_source_ineligible` | `PRECONDITION` 409 | The authorized source is not eligible for the requested destination. |
| `scratch_personal_memory_protected` | `CONFLICT` 409 | The Scratch audience is fenced to its owner. |
| `stale_authoring_settings` | `CONFLICT` 409 | The installation revision changed before publish or restore. |
| `stale_snapshot_preview` | `CONFLICT` 409 | The archive, resolution or reviewed head changed, or preview entries still need a decision. |
| `duplicate_content_hash` | `CONFLICT` 409 | Another visible record in this owner scope already retains the same body. |
| `search_head_changed` | `CONFLICT` 409 | A ranked page changed before its revision could be returned. Retry the search. |
| `knowledge_capture_limit` | `PRECONDITION` 409 | The candidate or revision exceeded the source disclosure budget. Narrow the selection. |
| `forgotten_memory` | `CONFLICT` 409 | The selected content matches a forgotten personal memory. |

Concealed sources respond with the existing generic 404. The preview outcome `insufficient_evidence` is a successful read. See the [workspace contract](system-analytics/shared-knowledge-workspace.md#edge-cases).

## Remote project execution

The [remote project profile](api/remote-project-execution.schema.yaml) enumerates the permitted combinations. The failure fragment maps HTTP status, `MaisterError.code` and `details.reason`. Authorize before returning details. Exclude paths, locator data, answers, environment values, CLI diagnostics and provider bodies. An ambiguous effect retains its original receipt owner.

**Implemented internally.** With `delivery.command-outcome.v1`, a correlated 503 `workload_admission_refused` proves the connector did not dispatch the command. A 503 `effect_unconfirmed` requires reconciliation on its original owner. Both map to `EXECUTOR_UNAVAILABLE`. Private request failures use `ACP_PROTOCOL` with `private_request_invalid`, `private_request_rejected`, `private_request_missing` or `private_request_mismatch`. Preserve the command identity, withhold all body fields and refuse reconstruction until the original evidence is available.

| HTTP | Code | Reason | Recovery |
| --- | --- | --- | --- |
| 400 | `PRECONDITION` | `invalid_project_request` | Invalid closed request or malformed cursor. |
| 401 | `UNAUTHENTICATED` | `session_required` | Sign in again before retry. |
| 403 | `UNAUTHORIZED` | `interactive_origin_required` | Open registration on the signed-in Web origin. |
| 403 | `UNAUTHORIZED` | `registration_forbidden` | Use an account with the required registration role. |
| 403 | `PASSWORD_CHANGE_REQUIRED` | `password_change_required` | Change the local password before continuing. |
| 403 | `ACCOUNT_INACTIVE` | `account_inactive` | Ask an administrator to activate the account. |
| 403 | `UNAUTHORIZED` | `registration_consent_required` | Ask the personal owner to approve the exact origin. |
| 403 | `UNAUTHORIZED` | `source_access_revoked` | Stop access and discard the in-flight result. |
| 404 | `PRECONDITION` | `source_not_visible` | Do not disclose whether the hidden ref or project exists. |
| 409 | `CONFLICT` | `registration_intent_expired` | Start a new inspection. |
| 409 | `CONFLICT` | `idempotency_payload_mismatch` | Reuse the exact inspection or confirmation inputs. Start a new inspection for a different decision. |
| 409 | `CONFLICT` | `registration_preview_stale` | Review a fresh HEAD, manifest and consent epoch. |
| 409 | `CONFLICT` | `non_run_operation_conflict` | Reload the original decision for a reused key or stale fence. |
| 409 | `PRECONDITION` | `project_binding_required` | Complete approval and binding acknowledgement. |
| 409 | `PRECONDITION` | `mcp_probe_failed` | Check the selected host's MCP configuration, environment references and connectivity. |
| 409 | `PRECONDITION` | `host_setup_unverified` | Verify setup for this store and material. |
| 409 | `PRECONDITION` | `addressed_stop_before_workspace_delivery` | Stop was already recorded before workspace delivery completed; reconcile the stopped Run instead of issuing workspace effects. |
| 409 | `PRECONDITION` | `restart_checkpoint_ignored_files` | Clean or resolve ignored files blocking restart checkpoint capture before retrying. |
| 409 | `PRECONDITION` | `publication_observation_stale` | Refresh the remote publication target or PR/CI observation against the current generation. |
| 413 | `CONFIG` | `json_body_too_large` | Reduce the registration request body. |
| 413 | `PRECONDITION` | `source_limit_exceeded` | Request a bounded range or reduce manifest size. |
| 422 | `CONFIG` | `source_locator_unapproved` | Review the approved credential-free Git destination. |
| 422 | `CONFIG` | `source_manifest_invalid` | Correct the invalid manifest before confirmation. |
| 426 | `PRECONDITION` | `workspace_git_command_unsupported` | Upgrade the peer or explicitly select an eligible host. |
| 429 | `EXECUTOR_UNAVAILABLE` | `project_operation_busy` | Wait for the owning slot or lease. |
| 429 | `EXECUTOR_UNAVAILABLE` | `provider_throttled` | Back off and retry provider check observation after the upstream rate limit window. |
| 503 | `EXECUTOR_UNAVAILABLE` | `project_binding_pending` | Retry the read after the current connection acknowledges the existing grant. |
| 503 | `EXECUTOR_UNAVAILABLE` | `source_unavailable` | Preserve last known identity and retry a safe read. |
| 503 | `EXECUTOR_UNAVAILABLE` | `effect_unconfirmed` | Reconcile the original receipt before any retry. |
| 503 | `EXECUTOR_UNAVAILABLE` | `provider_unavailable` | Retry provider check observation once the upstream provider or host credentials recover. |

## Scratch input delivery and multi-window transfers (ADR-245)

Allowlisted `details.reason` tokens emitted across Scratch launch, follow-up turns, multi-window outbound uploads, runtime-object streaming, and capability checks. See the [Scratch input delivery contract](system-analytics/scratch-input-delivery.md) and [ADR-245](decisions/adr-245.md).

| HTTP | Code | Reason | Recovery |
| --- | --- | --- | --- |
| 400 | `CONFIG` | `invalid_placement` | Choose an authorized placement (`inherit`, `anyEligible`, or an eligible `pinned` host). |
| 400 / 413 | `CONFIG` | `file_limit_exceeded` | Stay within the Scratch upload count and byte limits (at most 10 files, 25 MiB each, 100 MiB total). |
| 400 / 409 | `PRECONDITION` | `linked_task_requires_project_visibility` | Select project visibility when linking a Scratch Run to a task. |
| 400 / 409 | `PRECONDITION` | `private_scratch_managed_branch` | Do not target a shared managed branch from a private Scratch Run. |
| 403 / 409 | `UNAUTHORIZED` / `PRECONDITION` | `sender_grant_revoked` | Re-verify project and host access before retrying the turn. |
| 409 | `CONFLICT` | `request_id_conflict` | Reuse the exact canonical payload for a retried `requestId`, or generate a new `requestId`. |
| 409 | `CONFLICT` | `launch_key_conflict` | Reuse the exact launch payload for the same `launchKey`, or start a new launch. |
| 409 | `CONFLICT` | `pending_recovery` | Wait for in-flight startup or turn recovery to settle before retrying. |
| 409 | `CONFLICT` | `unsafe_to_retry` | Inspect the Run state; the prior turn outcome cannot be safely replayed automatically. |
| 409 | `CONFLICT` | `addressed_stop_pending` | Wait for addressed Stop quiescence to finish before starting new work. |
| 409 | `CONFLICT` | `launch_workspace_changed` | Refresh launch options and confirm the updated workspace target. |
| 409 | `CONFLICT` | `workspace_input_changed` | Re-attach or re-verify modified workspace file references before sending. |
| 409 | `PRECONDITION` | `host_ineligible` | Select an eligible, authorized execution host for the project and visibility scope. |
| 409 / 413 | `PRECONDITION` | `multi_window_upload_unsupported` | Upgrade the execution host or reduce attachment size below the single-window limit. |
| 409 | `PRECONDITION` | `workspace_file_ref_unsupported` | Upgrade the execution host to a release advertising `workspaceFileRefV1` or attach files directly. |
| 409 | `PRECONDITION` | `data_plane_unsupported` | Select a host that advertises the required Stage B data-plane capabilities. |
| 409 | `PRECONDITION` | `capabilities_identity_incomplete` | Upgrade or restart the supervisor so profile-2 capability snapshots include coupled `hostKey`, `bootId`, and `storeId`. |
| 409 | `PRECONDITION` | `evidence_stale_or_missing` | Refresh host readiness and capability evidence before retrying. |
| 409 | `PRECONDITION` | `runner_unqualified` | Choose a qualified `adapter:model` runner or configure `MAISTER_STRUCTURED_ASK_FILE_RUNNERS` on the host. |
| 409 | `PRECONDITION` | `invalid_file_reference` | Use a regular, non-symlink file inside the approved workspace root (no traversal, `.git`, or replaced roots). |
| 413 | `PRECONDITION` | `preview_too_large` | Download the full attachment directly; passive inline preview (`view=preview`) is capped at 8 MiB. |
| 416 | `PRECONDITION` | `range_outside_transfer` | Request a valid byte range within the object's transfer bounds. |
| 429 / 503 | `EXECUTOR_UNAVAILABLE` | `capacity_exhausted` | Wait for execution or relay capacity to free up and retry. |
| 429 / 503 | `EXECUTOR_UNAVAILABLE` | `host_pressured` | Wait for host spool or transfer pressure to clear and retry. |
| 503 | `EXECUTOR_UNAVAILABLE` | `outbound_lease_inactive` | Wait for the enrolled supervisor's outbound channel lease to reconnect and retry. |
| 503 | `EXECUTOR_UNAVAILABLE` | `transfer_interrupted` | Retry the upload with the same `requestId` once connectivity stabilizes. |
| 503 | `EXECUTOR_UNAVAILABLE` | `runtime_object_upload_interrupted` | Restart the multi-window runtime-object upload from byte zero under the original command identity. |
| 503 | `EXECUTOR_UNAVAILABLE` | `runtime_object_read_pressure` | Wait for bounded read-spool capacity (4 slots / 128 MiB) and retry the read. |
| 503 | `EXECUTOR_UNAVAILABLE` | `runtime_object_spool_failed` | Retry the read; the temporary spool failed verification or I/O before delivery. |
| 503 | `EXECUTOR_UNAVAILABLE` | `pre_create_deadline_exceeded` | Startup preparation exceeded its deadline; stop/discard or start a new Scratch Run. |

## External assistant operations (Implemented)

Use the existing public error envelope and `details.reason` only after authorizing disclosure. Preserve generic 404 for concealed objects. Reuse `stale_revision`, `idempotency_payload_mismatch`, `delivery_unavailable`, `scope_generation_mismatch` and `review_basis_stale` where applicable. A transport failure without a validated write receipt has an unknown outcome.

| Reason | Code and HTTP status | Client action |
| --- | --- | --- |
| `public_credential_required` | `UNAUTHORIZED` 403 | A runtime or ambiguous credential cannot act as a public integration. |
| `external_write_paused` | `EXECUTOR_UNAVAILABLE` 503 | External writes for this family are paused by operator drain (`MAISTER_EXTERNAL_WRITE_DRAIN`). Retry after the drain lifts. |
| `external_key_expired` | `PRECONDITION` 409 | The original effect is retained as a tombstone. Do not reuse its key. |
| `external_resync_required` | `CONFLICT` 409 | The snapshot, grants or retained range changed. Restart authorized discovery. |
| `agent_binding_changed` | `CONFLICT` 409 | Reload the installed agent, review the current link and schedule revisions and pending work, then confirm again. |
| `agent_event_identity_unknown` | `PRECONDITION` 409 | A historical carrier lacks proven issuer or source. Require operator reconciliation. |
| `destination_revision_changed` | `CONFLICT` 409 | The target or consent changed. Review it before any new delivery. |
| `answer_identity_changed` | `CONFLICT` 409 | Read the winning receipt before retrying delivery. Never resubmit the answer. |
| `external_scope_selection_required` | `CONFIG` 422 | Choose at least one allowed scope and explicitly confirm any broad grant. |
| `unsupported_media_type` | `CONFIG` 415 | Send `Content-Type: application/octet-stream` when uploading external Scratch input bytes. |
| `upload_size_mismatch` | `CONFIG` 400 | Upload the exact byte count declared at reservation. |
| `upload_digest_mismatch` | `CONFIG` 400 | Upload bytes matching the SHA-256 digest declared at reservation (and optional `Content-Digest` header). |
| `upload_timeout` | `CONFIG` 408 | Upload stream timed out before completion; reserve a new upload or retry before expiry. |
| `transfer_interrupted` | `CONFIG` 400 | Upload stream was aborted or interrupted before all bytes arrived; retry PUT with the same `uploadId` before expiry or reserve a new upload. |
| `upload_expired` | `CONFLICT` 409 | The reserved or sealed Scratch upload draft expired; reserve a new upload. |
| `upload_not_sealed` | `CONFLICT` 409 | Upload and seal all reserved Scratch inputs before referencing their `inputId` in start or message calls. |
| `upload_already_consumed` | `CONFLICT` 409 | Each sealed Scratch upload is single-use; reserve a fresh upload for a new turn. |
| `upload_quota_exceeded` | `BUDGET_EXCEEDED` 429 | Wait for in-flight Scratch upload drafts to be consumed or expire before reserving more. |
| `file_limit_exceeded` | `PRECONDITION` 413 | Keep uploads within the per-file size cap and at most 10 files per Scratch start or message. |
| `multi_window_upload_unsupported` | `PRECONDITION` 413 | Target outbound host does not support multi-window uploads (> 8 MiB); reduce file size or target a capable host. |
| `host_unavailable` | `EXECUTOR_UNAVAILABLE` 503 | No eligible execution host is available for the requested Scratch upload placement; retry once a host is online. |
| `scratch_unavailable` | `PRECONDITION` 409 | Scratch workspace state or host placement is unavailable for the requested operation; inspect the Run before retrying. |
| `scratch_share_blocked` | `PRECONDITION` 409 | Scratch sharing is blocked (for example, personal-memory protected or missing workspace evidence). |
| `scratch_turn_changed` | `CONFLICT` 409 | Reload the Scratch dialog and retry against the latest `turnId`. |
| `scratch_checkpoint_unavailable` | `PRECONDITION` 409 | The requested Scratch checkpoint is no longer branchable; inspect available checkpoints before retrying. |
| `schedule_changed` | `CONFLICT` 409 | Reload the schedule and retry with its current `expectedRevision`. |
| `schedule_dispatching` | `CONFLICT` 409 | A previous trigger for this schedule is still dispatching; inspect its attempt receipt before retrying. |
| `schedule_admitted` | `CONFLICT` 409 | The schedule occurrence was already admitted; inspect the existing attempt receipt. |
| `task_revision_changed` | `CONFLICT` 409 | Reload the task and retry with its current `expectedRevision`. |
| `public_project_grant_changed` | `CONFLICT` 409 | Token scopes or project role changed during the operation; re-read authority and retry. |
| `operation_expired` | `PRECONDITION` 409 | The recorded operation receipt passed its retention window; inspect current resource state before issuing a new key. |
| `launch_review_required` | `PRECONDITION` 409 | Complete the required binding/source review preview before launching. |
| `retry_preview_stale` | `CONFLICT` 409 | Re-read retry options and confirm with the current retry selector. |

## Remote operational agent execution (ADR-251)

Allowlisted sanitized `details.reason` tokens emitted across remote operational placement, preparation, integrity verification, qualification, company host governance, stand-connector routing, and `diagnostic_archive` disposal. Never include host paths, secrets, tokens, or raw URLs. See the [remote operational profile](api/remote-operational-execution.schema.yaml) and [ADR-251](decisions/adr-251.md).

| HTTP | Code | Reason | Recovery |
| --- | --- | --- | --- |
| 403 | `UNAUTHORIZED` | `execution_host_not_authorized` | Grant the execution host access to the project or company before retrying. |
| 409 | `PRECONDITION` | `project_binding_required` | Approve and apply the project host binding on the selected supervisor. |
| 403 | `UNAUTHORIZED` | `company_host_grant_required` | Grant the execution host explicitly to the company under host-admin and company `hosts:manage` authority. |
| 403 | `UNAUTHORIZED` | `company_host_offer_required` | Ask the personal host owner to offer the host to the company first. |
| 409 | `PRECONDITION` | `company_binding_required` | Wait for or reconcile the applied company binding on the selected supervisor. |
| 409 | `PRECONDITION` | `context_project_grant_required` | Authorize and bind every declared sibling context project on the selected supervisor. |
| 503 | `EXECUTOR_UNAVAILABLE` | `stand_connector_route_unavailable` | Restore the direct stand-connector host owning the target stand before relaunching. |
| 503 | `EXECUTOR_UNAVAILABLE` | `execution_host_unavailable` | Reconnect the selected supervisor or choose an online eligible host for a new Run. |
| 503 | `EXECUTOR_UNAVAILABLE` | `execution_host_draining` | Wait for draining to complete or choose a non-draining host for a new Run. |
| 429 | `EXECUTOR_UNAVAILABLE` | `execution_host_capacity_exhausted` | Wait for an execution slot on the host; parked continuations remain queued on the original host. |
| 409 | `PRECONDITION` | `execution_host_runner_unavailable` | Run Check runner on the target host or select a host with a ready compatible runner. |
| 503 | `EXECUTOR_UNAVAILABLE` | `git_source_unavailable` | Restore repository connectivity on the host (applies only when `repo_read` or `worktree` requires Git). |
| 503 | `EXECUTOR_UNAVAILABLE` | `workspace_protocol_unsupported` | Upgrade the supervisor to a release supporting workspace protocol v1 and required operational tokens. |
| 503 | `EXECUTOR_UNAVAILABLE` | `operational_integrity_unsupported` | Upgrade the supervisor to a release advertising `workspace.integrity.v1`. |
| 409 | `PRECONDITION` | `operational_workspace_ref_required` | Declare an explicit `workspace_ref` (such as `task_target`) on remote `repo_read` operational agents. |
| 409 | `PRECONDITION` | `read_only_process_unavailable` | Select a macOS (`sandbox-exec`) or Linux (`bwrap`) host for `readOnlyCheckout` execution. |
| 409 | `PRECONDITION` | `unsupported_adapter_skill_discovery` | Select a runner adapter supported by supervisor skill homes for packaged skill delivery. |
| 409 | `PRECONDITION` | `adapter_resume_unsupported` | Select an adapter with qualified `session_resume` support (`claude` or `codex`) for interactive operational runs. |
| 409 | `PRECONDITION` | `workload_probe_required` | Satisfy the required external CLI (`gh`) or MCP binding probe on the target host before launch. |
| 409 | `PRECONDITION` | `operational_delivery_forbidden` | Operational runs cannot publish, merge, or promote branches; inspect the operational result instead. |
| 422 | `CONFIG` | `operational_combination_unsupported` | Fix the agent declaration; persistent operational agents or shared-writable operational worktrees are unsupported. |
| 503 | `EXECUTOR_UNAVAILABLE` | `launch_source_host_unavailable` | Reconnect the authorized host capable of observing the target repository revision. |
| 409 | `CONFLICT` | `qualification_evidence_stale` | Requalify the task against the current repository tip and task input revision. |
| 409 | `CONFLICT` | `qualification_stale` | Re-run qualification because task input, target tip, or qualification authority changed. |
| 409 | `CONFLICT` | `operational_context_snapshot_changed` | Retry after refreshing the sibling context repository snapshot and permissions. |
| 409 | `PRECONDITION` | `retry_source_unsupported` | Start a new operational Run; the historical source cannot be safely retried under the selected strategy. |
| 409 | `PRECONDITION` | `operational_integrity_refused` | Inspect the preserved integrity violation and quarantine state before re-enabling the agent. |
| 409 | `PRECONDITION` | `operational_context_integrity_refused` | Inspect the preserved context repository diagnostic pack before retrying. |
| 409 | `PRECONDITION` | `operational_source_changed` | Review the preserved source changes recorded in the `diagnostic_archive` pack. |
| 409 | `PRECONDITION` | `operational_history_changed` | Review the preserved Git reflog/history drift recorded in the `diagnostic_archive` pack. |
| 409 | `PRECONDITION` | `operational_index_changed` | Review the preserved staged index modification recorded in the `diagnostic_archive` pack. |
| 409 | `PRECONDITION` | `operational_owned_refs_changed` | Review the preserved owned operational branch mutation recorded in the `diagnostic_archive` pack. |
| 503 | `EXECUTOR_UNAVAILABLE` | `operational_integrity_probe_failed` | Reconnect or inspect the supervisor integrity store; indeterminate checks do not trigger quarantine. |
| 409 | `PRECONDITION` | `operational_integrity_limit` | Review the reported stage, resource, limit axis, and threshold in platform integrity settings; no quarantine occurs. |
| 409 | `CONFLICT` | `operational_execution_not_quiescent` | Wait for positive process retirement or active command completion before retrying verification or disposal. |
| 409 | `PRECONDITION` | `operational_evidence_limit` | Inspect the retained workspace on the supervisor; diagnostic packing exceeded the `384 MiB` / `256 MiB` / `64`-head cap. |
| 409 | `CONFLICT` | `operational_evidence_race` | Retry cleanup once concurrent filesystem activity ceases; the workspace stays retained until preserved cleanly. |
| 503 | `EXECUTOR_UNAVAILABLE` | `operational_preservation_failed` | Retry cleanup once supervisor storage or connectivity recovers; committed business status is unchanged. |
| 409 | `CONFLICT` | `operational_cleanup_fenced` | Refresh the Run and retry cleanup with the current expected revision if still exhausted. |
| 409 | `PRECONDITION` | `retained_disposition_required` | Complete verified preservation before attempting workspace disposal. |
| 409 | `PRECONDITION` | `operational_integrity_limits_expired` | Re-issue the integrity command with a fresh Web-side integrity limits snapshot before scanning. |
| 409 | `PRECONDITION` | `operational_materialization_conflict` | Inspect unexpected workspace mutations detected during platform materialization advance. |
| 409 | `PRECONDITION` | `operational_preparation_path_unsafe` | Verify supervisor workspace roots and private integrity storage contain no symlink or replaced ancestors. |
| 409 | `CONFLICT` | `operation_busy` | Wait for the concurrent repository or workspace operation lock to release and retry (uncharged during cleanup). |
| 503 | `EXECUTOR_UNAVAILABLE` | `host_transport_operations_unavailable` | Reconnect the execution host or upgrade it to advertise the required operational transport operations. |
| 403 | `UNAUTHORIZED` | `host_owner_required` | Authenticate as the enrolled owner of the personal execution host to manage its company offers. |
| 409 | `CONFLICT` | `grant_revision_mismatch` | Reload the current company execution-host grant revision and retry the update. |
| 409 | `CONFLICT` | `offer_revision_mismatch` | Reload the current personal execution-host offer revision and retry the update. |
| 409 | `CONFLICT` | `settings_revision_mismatch` | Reload the current company placement preferences revision and retry the update. |
| 409 | `PRECONDITION` | `installation_toolset_remote_unsupported` | Run installation-scoped toolsets on the local direct host rather than a remote company host. |
| 503 | `EXECUTOR_UNAVAILABLE` | `workload_probe_failed` | Reconnect or inspect the target supervisor before re-running the workload readiness probe. |
| 409 | `PRECONDITION` | `gh_auth_missing` | Authenticate `gh` under the workload service account on the selected execution host. |
| 409 | `PRECONDITION` | `mcp_prepare_unsupported` | Upgrade the supervisor or select a host supporting remote MCP server preparation. |
| 409 | `PRECONDITION` | `mcp_distribution_untrusted` | Approve the MCP package digest in `MAISTER_MCP_ALLOWED_DIGESTS` on the target execution host. |
| 409 | `CONFLICT` | `runner_check_drained` | Retry the company runner readiness check after the supervisor drain cycle completes. |

## AI output repair and rework session selection (ADR-252)

Allowlisted `details.reason` tokens emitted across Human Gate rework preview/respond, attempt transcript lookup, and host-authoritative AI output verification. See [AI output repair](system-analytics/ai-output-repair.md), [AI output verification](system-analytics/ai-output-verification.md), [Rework session selection](system-analytics/rework-session-selection.md), and [ADR-252](decisions/adr-252.md).

| HTTP | Code | Reason | Recovery |
| --- | --- | --- | --- |
| 400 | `CONFIG` | `invalid_attempt` | Supply a `node_attempts.id` that belongs to the requested Run (and `node` when specified). |
| 409 | `CONFLICT` | `session_policy_locked` | Respect the Flow's locked `new_session` policy (or `fresh-attempt` full rework) without requesting `resume`. |
| 409 | `CONFLICT` | `stale_review_preview_fingerprint` | Refresh `POST .../review-feedback-preview` and re-confirm with the current `confirmationFingerprint`. |
| 409 | `PRECONDITION` | `workspace_checkpoint_unknown` | Keep the current workspace (`keep`) or wait until a verified checkpoint is recorded on the execution host. |
| 409 | `PRECONDITION` | `workspace_root_unverified` | Re-adopt or migrate the pre-v29 supervisor workspace so `file_roots` is recorded before AI file verification. |
| 409 | `PRECONDITION` | `workspace_host_owned_required` | Run Flows declaring AI `output.produces[].path` on a `host_owned` execution workspace. |

## Direct task assignment and continuation (Implemented)

[Assignment](system-analytics/direct-task-assignment.md),
[human continuation](system-analytics/direct-agent-continuation.md) and
[existing-branch delivery](system-analytics/cross-run-branch-continuation.md)
use the existing error codes with the following `details.reason` values.
The [task launch response mapper](../web/lib/tasks/launch-http.ts) maps
four `PRECONDITION` reasons to HTTP 422. Task mutation, agent administration
and the [external error mapper](../web/lib/tokens/ext-handler.ts) apply the
422 override to the first two only. Other preconditions normally use 409.

| Launch reason (422) | How to proceed |
| --- | --- |
| `target_ineligible` | Refresh the target and resolve the reported attachment or placement blockers. |
| `continuation_unsupported` | Choose a continuation supported by the selected execution target. |
| `delivery_policy_inconsistent` | Review the effective workspace, strategy and push settings together. |
| `automatic_participation_unavailable` | Check project automatic launch and the attachment's automatic participation setting. |

| Code | Reason | How to proceed |
| --- | --- | --- |
| `CONFIG` | `execution_target_alias_conflict`, `execution_target_invalid`, `execution_target_runner_forbidden` | Supply one valid target selector. Omit Flow runner settings for an agent. |
| `CONFLICT` | `assignment_changed`, `primary_owner_active`, `concurrent_primary_agent_forbidden` | Reload the target revision and settle the current primary owner before replacing it. |
| `CONFLICT` | `agent_detach_active_owner`, `agent_detach_assigned_tasks_exist` | Resolve active work and review the remaining assignments before detaching. |
| `CONFIG` | `invalid_task_participation`, `invalid_max_concurrent_runs`, `invalid_route_when` | Supply a valid task participation mode (`off`, `manual`, `automatic`), a positive integer concurrency cap (or `null`), and bounded non-empty routing guidance (`1..2000` chars). |
| `CONFIG` | `invalid_selected_skill_pins`, `selected_skill_unsafe_content` | Supply valid unique pinned skill references containing only safe regular files and directories (no symlinks, special files, empty directories, or forbidden entries). |
| `CONFIG` or `CONFLICT` | `selected_skill_collision` | Resolve colliding skill slugs across bundles, repository skills, or existing session destinations before saving or launching. |
| `PRECONDITION` | `selected_skill_missing`, `selected_skill_setup_incomplete`, `selected_skill_pin_drift`, `selected_skill_untrusted` | Ensure each selected skill exists in a trusted, attached, catalog-ready package release and remap or restore drifted pins before launching or resuming. |
| `CONFIG` | `flow_agent_capability_override_unsupported`, `empty_tools_allowlist`, `missing_authority_allowlist`, `strict_enforcement_conflict`, `cannot_withhold_required_mcp` | Omit standalone capability overrides on Flow-backed agents, provide a non-empty tool or MCP allowlist for strict enforcement without conflicting `strictEnforcement: false`, and keep required declared MCP servers enabled. |
| `CONFIG` or `PRECONDITION` | `tool_authority_exceeds_ceiling` | Restrict `allowedTools` and `allowedMcpServers` to tools and external MCP servers permitted by the project attachment and active isolation ceiling. |
| `PRECONDITION` | `required_mcp_binding_missing` | Connect and authorize every required declared MCP server in project settings before launching or resuming. |
| `EXECUTOR_UNAVAILABLE` | `native_subagent_prohibition_unsupported`, `native_subagent_prohibition_unproven` | Native subagent prohibition requires verified runtime enforcement and fresh host/adapter/mode/policy-digest evidence (and cannot run under `dangerously_skip_permissions`); switch to `inherited` or a verified configuration before launching or resuming. |
| `PRECONDITION` | `delivery_policy_restricted` | Adjust the delivery strategy, push setting, trigger, or integration target branch to satisfy mandatory project delivery restrictions. |
| `PRECONDITION` | `cannot_downgrade_delivery_obligation` | Keep the required writable workspace for a code delivery. |
| `PRECONDITION` | `run_has_no_task`, `auxiliary_run_cannot_resolve_task`, `task_resolution_unavailable` | Configure task resolution only on a primary task Run with a recorded code-delivery policy. |
| `CONFLICT` | `superseded_attempt_cannot_resolve_task`, `delivery_already_started` | Only the latest primary attempt can update `resolvesTask` or cancel auto-delivery, and only before promotion or PR delivery starts. |
| `CONFIG` | `continuation_requires_assigned_primary` | Only an assigned primary agent can request an answer disposition or a continuation. Omit continuation fields for other callers. |
| `CONFIG` | `unsupported_continuation_version`, `request_key_required`, `contradictory_triage_mode`, `continuation_instruction_invalid` | Use the [task human ask contract](system-analytics/external-operations.md#agent-clarification-request-implemented--adr-136) with a stable per-turn key. |
| `CONFLICT` | `agent_question_conflict` | Replay the original open ask with its exact key and payload. |
| `CONFLICT` | `budget_checkpoint_pending` | A budget checkpoint owns the prompt. No question was created. Resolve the budget decision before asking from a resumed turn. |
| `NEEDS_INPUT` | `chosen_disposition_required` | Select a disposition for a `human_choice` ask. |
| `CONFIG` | `invalid_chosen_disposition`, `disposition_escalation_forbidden` | Choose a permitted response, including `record_only` when further work should wait. |
| `UNAUTHORIZED` | `new_attempt_requires_session_launch_authority`, `continuation_authority_required`, `stop_authority_required`, `launch_recovery_authority_required` | Use the signed-in project action or authorized recovery credential with the required current grant. |
| `CONFLICT` | `stale_checkpoint_question`, `checkpoint_already_consumed`, `checkpoint_no_longer_paused`, `transfer_already_committed` | Reload the Run and inspect the current question or committed successor. |
| `PRECONDITION` | `agent_question_checkpoint_unproven`, `writable_adapter_resume_unsupported`, `resumed_session_mismatch`, `resumed_workspace_generation_changed` | Verify the original checkpoint, session and workspace generation on the owning host. |
| `PRECONDITION` | `resumed_link_revoked`, `resumed_task_owner_changed`, `resumed_task_paused` | Inspect current permissions, task ownership and pause state before retrying Resume. |
| `PRECONDITION` | `writable_resume_snapshot_limit` | The retained checkout exceeded a capture bound. Record the answer, preserve work for a new attempt or end the attempt. |
| `PRECONDITION` | `resumed_capability_evidence_unavailable` | Restore the required adapter enforcement evidence and retry the parked continuation. |
| `CONFLICT` | `task_queue_settings_changed` | Load the latest overrides and reapply the intended queue change. |
| `PRECONDITION` | `resumed_worktree_missing`, `resumed_worktree_commit_changed`, `resumed_worktree_dirty_bytes_changed` | Inspect and preserve local work. Resume requires the retained checkout, exact branch, HEAD and dirty bytes. |
| `EXECUTOR_UNAVAILABLE` | `resumed_worktree_missing` | During checkpoint capture an unverifiable checkout defers activation. Restore access to the retained checkout and retry. |
| `PRECONDITION` | `unpreserved_workspace_changes`, `worktree_seed_unavailable`, `seed_unpreserved` | Preserve and verify the successor's seed before confirming a new attempt or return. |
| `CONFIG` | `return_submit_invalid`, `feedback_too_large` | Fix invalid return request fields or shorten instructions/selected comments to fit within the 16 KiB UTF-8 formatted feedback cap. |
| `CONFLICT` | `return_preview_changed`, `not_latest_primary_run`, `feedback_source_unavailable` | Review the latest primary Run, refresh available comments, and generate a fresh correction preview. |
| `CONFLICT` | `reopen_superseded_by_newer_attempt`, `target_revision_changed`, `task_abandoned` | Only an active (non-abandoned) task's latest primary attempt matching the current `target_revision` can be reopened. |
| `PRECONDITION` | `reopen_confirmation_required`, `non_code_acceptance_requires_session` | Confirm reopening a completed task or accept the reviewed report in a signed-in session, as applicable. |
| `PRECONDITION` | `predecessor_unavailable`, `prior_publication_unattributable`, `repository_identity_mismatch`, `branch_continuation_witness_missing`, `manual_confirmation_required`, `existing_branch_confirmation_required`, `allow_target_drift_forbidden`, `protected_branch_forbidden`, `existing_branch_strategy_invalid`, `workspace_git_identity_invalid` | Verify attributable predecessor publication on the matching repository, keep the Run branch checked out on a non-protected branch with the required strategy, and explicitly confirm the reviewed update manually without target-drift bypass. |
| `CONFIG` | `existing_branch_confirmation_invalid` | Supply a well-formed `confirmExistingBranchUpdate` payload matching the continuation witness schema. |
| `EXECUTOR_UNAVAILABLE` | `workspace_branch_update_unsupported` | Upgrade or reconnect the owning execution host so it advertises `workspace.retained.branch-update.v1` with fresh evidence, or deliver to a fresh branch. |
| `PRECONDITION` | `protected_publication_target` | Choose a feature branch distinct from the main, base and target branches. |
| `CONFLICT` | `fresh_branch_required` | Choose an unused branch for a fresh correction. Force does not grant permission to reuse the predecessor's branch. |
| `CONFLICT` | `closing_reference_changed` | Refresh the PR form and confirm whether the current issue should close. |
| `CONFLICT` | `existing_branch_confirmation_mismatch`, `prior_head_changed`, `review_source_changed`, `target_branch_changed`, `target_ref_changed`, `target_ref_missing`, `target_drift`, `stale_lease`, `non_fast_forward` | Refresh the source and remote refs before reviewing another update. Never force a stale write. |
| `CONFLICT` | `pr_identity_mismatch`, `pr_not_open`, `pr_base_mismatch` | Check the original pull request, its state and base branch. |
| `CONFLICT` or `EXECUTOR_UNAVAILABLE` | `pr_verification_unconfirmed` | The branch may already have advanced. Reconcile the original pull request before claiming completion. |

### Additional direct-assignment, qualification, delivery and runtime reasons (Implemented)

The following `details.reason` tokens cover wire-facing refusals across task completion, qualification, triage consent, direct launch/skills, return-for-corrections, assigned questions, writable-resume integrity, cross-Run branch continuation, auto-delivery, and runtime/visibility guards:

| Domain | Code (HTTP) | `details.reason` | Recovery / meaning |
| --- | --- | --- | --- |
| Task completion & acceptance | `PRECONDITION` (409) | `code_delivery_required`, `non_code_acceptance_required`, `run_not_done`, `delivery_not_done`, `pull_request_not_merged`, `result_not_complete` | Finish the primary Run with a complete `agent_task` result and either verified Git/PR delivery (for code delivery) or explicit human acceptance (for frozen non-code reports). |
| Task completion & acceptance | `CONFLICT` (409) | `competing_reservation`, `superseded_by_newer_attempt`, `evidence_changed` | Refresh the task and complete only against the current primary attempt and matching result/delivery evidence without a competing reservation. |
| Task completion & acceptance | `UNAUTHORIZED` (403) | `human_acceptance_required`, `evidence_inaccessible` | Use an authorized signed-in user with current repository and evidence access to accept a non-code report or complete the task. |
| Task completion & acceptance | `CONFIG` (422) | `invalid_non_code_acceptance` | Supply valid `nonCodeAcceptance` fields (`resultRevision`, `resultSha256`, optional bounded `artifactVersion` up to 512 chars). |
| Qualification & qualifier authority | `UNAUTHORIZED` (403) | `qualifier_token_required`, `exact_triage_scope_required`, `qualification_author_revoked` | Authenticate with an active user session or a project-bound qualifier token carrying exact `tasks:triage` and live author authority. |
| Qualification & qualifier authority | `CONFIG` (400/422) or `PRECONDITION` (409) | `qualification_author_scope`, `qualification_input_limit`, `qualification_routing_unavailable`, `task_terminal` | Submit within the author's permitted qualification scope and input bounds for an open task whose routing target is eligible. |
| Qualification & qualifier authority | `CONFLICT` (409) | `assignment_link_stale`, `qualification_routing_changed` | Reload the current task target and attachment link revisions before publishing a qualification assessment. |
| Triage & reassignment consent | `CONFLICT` (409) | `launch_already_reserved`, `reassignment_idempotency_conflict` | Wait for or cancel the competing launch reservation, or replay reassignment consent with its exact original payload and key. |
| Triage & reassignment consent | `PRECONDITION` (409) | `project_archived` | Unarchive the project before submitting triage or reassignment mutations. |
| Triage & reassignment consent | `CONFIG` (422) / `UNAUTHORIZED` (403) | `reassignment_consent_idempotency_required`, `reassignment_consent_revision_required`, `reassignment_consent_user_required` | Submit protected reassignment consent from an authenticated user session with `expectedRevision`, `expectedTargetRevision`, and an `Idempotency-Key`. |
| Direct task launch, contracts & skills | `CONFIG` (400/422) | `agent_task_contract_invalid`, `launch_request_upgrade_required` | Refresh launch options and submit a valid v2 launch request with a supported `agent_task` contract snapshot and `Idempotency-Key`. |
| Direct task launch, contracts & skills | `UNAUTHORIZED` (403) | `explicit_target_unauthorized` | Use a user-backed credential with exact `tasks:create` or `tasks:update` scope and live project authority for explicit target writes. |
| Direct task launch, contracts & skills | `PRECONDITION` (409) | `launch_agent_package_changed`, `launch_automation_not_armed`, `package_run_pinned` | Refresh preview after package updates, arm automatic launch with a ready qualification, or settle pinned live Runs before removing package members. |
| Direct task launch, contracts & skills | `CONFLICT` (409) or `PRECONDITION` (409) | `agent_task_contract_changed`, `launch_state_changed`, `launch_attachment_capacity_wait`, `selected_skill_integrity_failed`, `task_reservation_busy` | Reload task/launch state and retry once capacity, reservation locks, or skill-home integrity checks clear. |
| Return-for-corrections & seed | `CONFIG` (422) | `return_preview_invalid` | Submit a valid return-for-corrections preview payload within comment and instruction bounds. |
| Return-for-corrections & seed | `PRECONDITION` (404/409) | `task_not_found`, `target_unassigned`, `return_requires_primary_agent`, `run_status_ineligible` | Return only an existing task's latest primary assigned-agent Run that is in `Review` or `Done` with an eligible target. |
| Return-for-corrections & seed | `CONFLICT` (409) or `PRECONDITION` (409) | `promotion_in_progress`, `retained_result_changed`, `seed_preservation_unavailable` | Wait for active promotion to settle, refresh the retained result, or preserve a verified workspace seed before returning work. |
| Assigned-question actions & token auth | `PRECONDITION` (409) | `assigned_question_source_missing`, `new_attempt_disposition_required`, `seed_unavailable` | Ensure the checkpointed prompt source, required `new_attempt` disposition, and preserved seed exist before confirming successor transfer. |
| Assigned-question actions & token auth | `CONFLICT` (409) | `transfer_precondition_changed` | Refresh the paused question and task state; ownership or launch preconditions changed before transfer committed. |
| Assigned-question actions & token auth | `PRECONDITION` (409) / `UNAUTHORIZED` (403) / `UNAUTHENTICATED` (401) | `successor_answer_source_invalid`, `successor_answer_unauthorized`, `token_revoked` | Verify the approved successor answer source, original responder authority, and active bearer token before resuming or asking. |
| Writable-resume checkpoint integrity | `PRECONDITION` (409) | `unsupported_checkout`, `writable_resume_snapshot_race`, `writable_resume_special_file`, `writable_resume_symlink_race` | Stop concurrent checkout mutations and remove unsupported nested `.git` links, symlinks, or special files before capturing or verifying a writable resume checkpoint. |
| Cross-Run branch continuation & Git/PR | `PRECONDITION` (409) or `CONFLICT` (409) | `branch_continuation_witness_invalid`, `duplicate_pr_forbidden`, `force_push_forbidden`, `pr_head_mismatch`, `prior_head_mismatch`, `ref_separation_violated`, `reviewed_target_required` | Refresh the continuation witness, target commit, and remote branch/PR heads; keep source, remote, base, and target refs distinct and never force-push or open a duplicate PR. |
| Auto-delivery & promotion | `PRECONDITION` (404/409) / `UNAUTHORIZED` (403) | `project_not_found`, `promote_unauthorized` | Verify the project exists and the durable actor retains `promoteRun` authority before auto-delivery or promotion. |
| Auto-delivery & promotion | `CONFLICT` (409) | `promotion_hold_active`, `run_not_in_review`, `switched_to_manual` | Clear any promotion hold and inspect the current Run status and delivery mode before retrying automatic delivery. |
| Budget, execution-host, conversation & visibility | `CONFLICT` (409) or `PRECONDITION` (409) | `budget_export_rejected`, `budget_termination_pending`, `conversation_command_forbidden`, `memory_consultation_conflict`, `operational_revision_stale`, `workspace_preparation_changed` | Reconcile pending budget termination/export, use only allowed private conversation commands, avoid conflicting memory consultation replays, or refresh stale operational/preparation revisions. |
| Budget, execution-host, conversation & visibility | `EXECUTOR_UNAVAILABLE` (503) or `PRECONDITION` (409) | `capability_enforcement_unproven`, `host_channel_unavailable` | Reconnect the execution host transport or capture fresh capability-enforcement smoke evidence before retrying. |
| Budget, execution-host, conversation & visibility | `PRECONDITION` (404/409) | `resource_unavailable`, `run_unavailable` | Target Run or media resource is absent, private, or inaccessible under current grants (mapped to generic `404` on concealed routes). |

### Internal / defensive invariant reasons

These `details.reason` tokens represent internal fail-closed invariant guards and worker/projection diagnostics. HTTP routes either map them to generic failure envelopes (`500 CRASH` / `409` / `403`) or reconcile them internally without exposing internal causes to end users:

| `details.reason` | Code | Guard site / invariant |
| --- | --- | --- |
| `execution_target_invariant_violation` | `CONFLICT` | Persisted `tasks` row violates mutual exclusion between `flow_id` and `assigned_agent_link_id`. |
| `launch_queue_wake_failed` | `CRASH` | Post-commit task-launch queue wake or scheduler notification failed unexpectedly. |
| `unsupported_run_kind` | `PRECONDITION` | Scheduler admission received an unrecognized or unsupported `run_kind`. |
| `return_actor_missing` | `UNAUTHORIZED` | Return-for-corrections prompt assembly could not resolve the durable initiating actor. |
| `return_context_missing` | `PRECONDITION` | Return-for-corrections prompt assembly lacked its required persisted handoff context. |
| `writable_resume_invalid_path` | `PRECONDITION` | Writable checkpoint walker encountered a non-relative, traversal (`..`), backslash, or NUL path. |
| `writable_resume_root_invalid` | `PRECONDITION` | Writable resume snapshot root failed canonical directory validation before walking. |
| `missing_durable_actor` | `UNAUTHORIZED` | Automatic delivery could not load the durable actor attribution required to execute promotion. |
| `project_missing` | `PRECONDITION` | Automatic delivery could not resolve the owning project row under lock. |
| `budget_checkpoint_owner_changed` | `CONFLICT` | Keep-alive sweeper observed another owner claim or mutate the budget pause checkpoint before commit. |
| `cost_projection_poisoned` | `CONFLICT` | Cost rollup or task-flow cost query encountered a poisoned cost projection row requiring reconciliation. |
| `prompt_command_missing` | `PRECONDITION` | Prompt deliverer or evidence loader could not locate the durable `execution_commands` row for an owned prompt. |

## Project agent conversations and work history (ADR-258)

The [session API](api/web.openapi.yaml) uses a closed reason set for
[private conversations](decisions/adr-258.md), their sources, Work and
reviewed changes. Resolve current authority before replay or conflict
details. For a concealed or missing resource return exactly the same
`ProjectAgentConversationNotFound` body and headers. All JSON responses
use `Cache-Control: private, no-store` and `Vary: Cookie, Authorization`.
Public messages come from a fixed allowlist. Omit submitted values, raw
errors, source identifiers and internal causes. After the
[stream](api/async/project-agent-conversations.asyncapi.yaml) opens,
close on access loss without an error frame. Existing task, Run,
administration and native review routes retain their own refusal contracts.
For both `POST /api/runs/{runId}/return-preview` and `POST /api/runs/{runId}/return`,
missing and private conversation Runs produce the same HTTP 404 body
`{"code":"PRECONDITION","message":"Run not found"}` before payload validation.

| HTTP | MaisterError.code | details.reason | Recovery |
| --- | --- | --- | --- |
| 400 | `CONFIG` | `invalid_body` | Submit a valid UTF-8 JSON body matching the operation schema. |
| 400 | `CONFIG` | `invalid_query` | Use the documented query keys and value types. |
| 400 | `CONFIG` | `duplicate_query_param` | Supply each key at most once. |
| 400 | `CONFIG` | `unknown_field` | Remove extra properties from the request. |
| 400 | `CONFIG` | `invalid_cursor` | Reload the initial page or reconnect with a canonical decimal event cursor. |
| 400 | `CONFIG` | `missing_idempotency_key` | Supply an Idempotency-Key for the accepted operation. |
| 400 | `CONFIG` | `invalid_idempotency_key` | Use the documented ASCII key format and length. |
| 401 | `UNAUTHENTICATED` | `session_required` | Sign in again. |
| 403 | `ACCOUNT_INACTIVE` | `account_inactive` | Restore the account before continuing. |
| 403 | `PASSWORD_CHANGE_REQUIRED` | `password_change_required` | Change the password and refresh the session. |
| 403 | `UNAUTHORIZED` | `invalid_origin` | Submit the operation from the application's own origin. |
| 403 | `UNAUTHORIZED` | `forbidden_action` | Verify the required permission for this visible resource. |
| 404 | `PRECONDITION` | `conversation_resource_not_found` | Clear retained context and refresh the authorized view. Missing, mismatched, inaccessible and revoked dependencies share this response. |
| 409 | `PRECONDITION` | `preview_expired` | Obtain a fresh preview and use a new key for the new submission. |
| 409 | `CONFLICT` | `preview_mismatch` | Review the effective inputs again before confirming. |
| 409 | `CONFLICT` | `version_conflict` | Refresh the thread and review the latest version. |
| 409 | `CONFLICT` | `idempotency_payload_mismatch` | Replay the exact original request or preview the changed intent with a new key. |
| 409 | `CONFLICT` | `active_turn_exists` | Wait for the open turn to release before sending another message. |
| 409 | `PRECONDITION` | `conversation_archived` | Explicitly reopen the thread before sending a question. |
| 409 | `PRECONDITION` | `conversation_not_archived` | Refresh the current thread state. |
| 409 | `PRECONDITION` | `turn_not_active` | Inspect the addressed turn and its settlement. |
| 409 | `PRECONDITION` | `turn_not_retryable` | Retry only a released unsuccessful turn in this thread. |
| 409 | `CONFLICT` | `attachment_changed` | Check the current attachment and start a fresh thread if it replaced the original. |
| 409 | `CONFLICT` | `base_revision_stale` | Review a new diff against the current destination revision. |
| 409 | `CONFLICT` | `binding_changed` | Review the current binding and authorize a new preview. |
| 413 | `CONFIG` | `payload_too_large` | Reduce the entire UTF-8 request body to at most 65,536 bytes. |
| 422 | `CONFIG` | `unsupported_scope` | Choose an available scope with matching references. |
| 422 | `PRECONDITION` | `profile_unqualified` | Review the effective agent settings and runner capability. |
| 422 | `PRECONDITION` | `purpose_isolation_unavailable` | Qualify the isolated conversation profile on the selected host. |
| 422 | `CONFIG` | `selection_limit_exceeded` | Select at most 10 tasks, 20 Runs and 90 days. |
| 422 | `CONFIG` | `context_budget_exceeded` | Narrow the question or evidence selection. |
| 422 | `PRECONDITION` | `thread_limit_exceeded` | Open a new conversation. |
| 422 | `PRECONDITION` | `source_not_exportable` | Keep the source private and review the permitted destination and audience. |
| 422 | `CONFIG` | `unsupported_agent_kind` | Select an eligible project agent. |
| 503 | `EXECUTOR_UNAVAILABLE` | `execution_host_unavailable` | Restore the selected host before admission. |
| 503 | `EXECUTOR_UNAVAILABLE` | `host_pressured` | Wait for the selected host to recover before resubmitting. |
| 503 | `EXECUTOR_UNAVAILABLE` | `native_subagent_prohibition_unproven` | Verify a fresh purpose-specific denial probe for the actual runner and installation. |
| 500 | `CRASH` | `internal_error` | Report only the opaque correlation ID. Recover a lost response with the same request and key. |
