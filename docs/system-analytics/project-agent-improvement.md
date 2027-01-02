# Reviewed project agent improvements

**Status:** Implemented with local controlled evidence. Confirmed changes use [private receipts](../db/project-agent-conversations.md#confirmation-and-delivery-receipts) and the existing native review owners. All nine requirements in this contract are marked Implemented in the [traceability matrix](project-agent-conversations-traceability.md); installed Linux isolation and live-provider conversation admission remain tracked separately under [project-agent-conversations.md](project-agent-conversations.md).

## Purpose

Turn a private discussion into an explicitly authorized change to an agent's memory, project instructions or shared knowledge. A suggestion, dismissal or one-time exception stays private. Discussion alone never changes a durable head.

## Domain entities

The [agent attachment](../db/agents-domain.md) owns project overrides. The [agent vault](agent-memory.md) owns note identity, revisions, tombstones and proposals. [Project Brain](../db/brain-domain.md) owns destination decisions and searchable records. [Runs](../db/runs-domain.md) retain historical instructions and memory evidence.

A private receipt maps an originating turn and request key to the confirmed native operation, digest, exact base, destination and revision if applied. Reuse native receipts wherever sufficient. The destination retains its own review state after conversation removal. Reviewers receive only the explicitly approved export and its transferable restrictions.

## State machine

| From | Human decision | Result |
| --- | --- | --- |
| Task question | Select **Only for this task** before preview | Mark one private exchange. Omit it from ordinary follow-ups and every other task. Use the task page for an actual edit. |
| Private suggestion | Dismiss | Discard the local draft without submitting it to a reviewer. |
| Private draft | Preview | Show base, conflict, diff, rationale, applicability, sources, intended audience and destination. No write. |
| Reviewed preview | Confirm with current rights and matching proof | Submit a pending vault or knowledge proposal, or explicitly approve a project override. Commit native effect, audit and private receipt atomically. |
| Stale preview | Inspect the current authorized base | Recompute the diff and require fresh review and a new key. Never automatically merge. |
| Pending proposal | Authorized destination reviewer approves or rejects | Verify source and destination access again. On rejection preserve the previous head. Report the actual destination receipt. |
| Applied revision | Inspect later work | Compare the approved revision to observed retrieval and change evidence. Reversal requires another reviewed revision. |

## Process flows

**One-time exception.** Allow this choice for a single task or its verified
attempt. Additional task and Run references must identify the same task.
Bind the choice to the preview and saved question. A retry inherits it.
For a fresh question, include a marked exchange in context only when the
owner selects the option again for the same task in the same thread.
Filter before selecting the last six exchanges or remapping their citations.
Recheck access to the full thread on every read. A marked answer cannot
offer reusable suggestions or serve as a source turn for any change.

| Requested effect | Admission and proof |
| --- | --- |
| Create, edit or retire memory | Require the active thread owner, `readRepoFiles`, `editSettings` and native vault rights. Show the exact path, text and provenance. Bind `previewVaultMutation` to the approved diff. Use `applyVaultMutationInTransaction` for reviewed submission and `decideVaultProposalInTransaction` for the later decision. Retirement retains history. |
| Replace or restore project instructions | Show inherited text, current override and the proposed full replacement or explicit reset. Require independently publishable wording and binding review. An authorized editor's confirmation is approval of that override only. |
| Promote a sanitized revision | Require an approved revision with reviewed standalone wording, transferable source restrictions, same project, `editSettings` and destination author and reviewer grants at their respective transitions. Refuse `422 source_not_exportable` if the audience cannot enforce those restrictions. A discussion opened on the approved memory may cite that same revision. Verify its exact vault, note, revision and digest under native authority. Exclude only its own identity from the upstream restriction comparison. Preserve all other dependencies for both destinations. Never copy raw private material into an export. |

A preview proof binds the owner, action, content, base, sources, destination and expiry. Recheck the complete [conversation](project-agent-conversations.md) dependency set before preview, confirmation, replay and review, including alternate Inbox paths. Never send a thread ID, private citation locator, prompt or message to a reviewer. Sanitization cannot remove an access restriction.

### Evidence of later use

| Label | Minimum evidence | Insufficient example |
| --- | --- | --- |
| Available | Eligible revision listed or provably accessible at the time | A current head with a later approval date |
| Injected | Exact text in an acknowledged dispatched prompt | A prepared manifest without delivery |
| Consulted | Verified successful view returned the matching revision to the exact session at the stated scope | A path, index, search snippet or `runs.knowledge_access` union |
| Applied | Attributed link to a later action plus independently matching change or verification | Timing, similar output or a retrieval receipt alone |

Report unknown when evidence is missing. A verified search proves only a search hit. Keep the snippet warning when replaying older manifests. Only a view can establish consultation. Record the speaker of an influence claim without asserting causality. The [lesson verification contract](agent-memory.md#verified-lesson-use) specifies the report statement and independent artifact required for applied evidence.

## Expectations

- **PAI-01:** Preview current and conflicting notes, base revision and hash through non-provisioning access. Integration against missing and populated vaults must show no vault creation, head mutation or automatic extraction after discussion, preview, dismissal or a task-specific exception. The next unrelated turn excludes that exception.
- **PAI-02:** Force `writeAdmission: "review_required"` even under automatic policies. Require a null base only for create and exact `ifRevisionId` and `ifHash` for edit or retirement. Export explicit `sourceRestrictions`. Two-client integration must race approval, rejection, concurrent edits, detach, revocation and tombstone path reuse through native review and Inbox. Pending leaves the head unchanged. Unauthorized or stale review cannot commit.
- **PAI-03:** A process-backed journey must compare an assigned Run before approval, a rejected proposal and a fresh Run after approval of revision N. Pending and rejected text stays out of prompts. Link a retrieval receipt, attributed application statement and independent check or change before showing Applied. Confirm the human check on the accepted report, then withdraw it and verify that dependent discussions revalidate. Exercise duplicate confirmation, a stale digest and loss of task edit rights. Include an unrelated task and another attachment as controls.
- **PAI-04:** Compare the witnessed historical prompt origin and digest with the current effective prompt and full proposed replacement or reset. Integration after package upgrade must label absent historical snapshots as unavailable and withhold secrets or unexportable sources. Never substitute the current package for missing history.
- **PAI-05:** Promote one exact approved revision and hash to one explicit target. Integration must distinguish an accepted `brain` state proposal without projection from reviewed `knowledge_add` publication verified by authorized retrieval of `brain_items.id` and `brain_record_revisions`. No premature visibility or duplicate projection. Redaction of the source must block derived reads.
- **PAI-06:** Browser tests must reject a stale preview, then confirm a fresh override and sanitized promotion. The reviewer sees only the approved export. Verify the actual receipts in project agent settings and the Project Brain panel without editing package definitions.

## Edge cases

- **EDGE-PAI-01:** Reuse exact consultation receipts or capture future verified items only. Bind immutable invocation identity to Run, assignment epoch, session incarnation, attempt or turn and call ID. Record each item's ordinal, revision, digest and returned scope without duplicating note text. Integration must distinguish multi-hit search, identical replay, changed-result conflict, index-only injection, lost, truncated or failed delivery, mismatched session or attempt and a verified view. Preparation via `access.capture` and status alone prove no consultation. Never backfill earlier reads.
- **EDGE-PAI-02:** Confirm the override through transaction-bound `updateAgentLink` with matching `installRevision`, `linkId`, `expectedRevision`, `schedulesRevision`, `impactDigest`, `previewDigest` and `priorPromptSha256`. Race package upgrade, concurrent settings edit and detach on two connections. Require `409` for stale visible bindings. Test set → clear → set and the next launch bytes. Preserve triggers, skills, tools, delivery policy, schedules, old Runs, package and other projects.
- **EDGE-PAI-03:** Race duplicate confirmation, changed diff, lost response and failure after the native write for vault, override and promotion. Derive a turn-scoped vault key. Two-connection integration must return the original receipt on identical authorized replay, refuse changed content with `409 idempotency_payload_mismatch` and roll back effect, audit and receipt together on failure. Revocation conceals the private source before comparing requests.

## Linked artifacts

- [Project Brain](project-brain.md), [Librarian authority](librarian-authority.md), [effective configuration](direct-agent-config-delivery.md), [project persistence](project-config-persistence.md) and [ADR-258](../decisions/adr-258.md)
- [Vault access](../../web/lib/agent-memory-vault/project-access.ts), [review](../../web/lib/agent-memory-vault/proposals.ts), [promotion](../../web/lib/agent-memory-vault/promotion.ts) and [destination proposals](../../web/lib/brain/proposals.ts)
- [Agent links](../../web/lib/agents/project-links.ts), [injected memory reads](../../web/lib/brain/injected-memory-read.ts) and [retrospective comparisons](project-agent-retrospectives.md)
