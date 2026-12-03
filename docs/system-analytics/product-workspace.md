# Product workspace

**Status:** Implemented. The
[delivery and acceptance plan](../../.ai-factory/plans/feature-product-workspace.md)
records the evidence for each requirement.

## Purpose

A project member can discuss work, understand execution, review a concrete result and hand it off from the Product view. Product and Engineering present the same native projects, tasks and Runs under the same current authority. (Implemented — [ADR-229](../decisions/adr-229.md): Spaces extend the left `Conversations` rail with expandable Space groups, active initiatives, standalone projects, and `unbound` discussions while preserving project-only overview and `?fromSpace=` origin return; see [Multi-project Spaces](multi-project-spaces.md) and [Space discussions](space-discussions.md).)

## Domain entities

- Account workspace mode and personal archive membership belong to the signed-in account.
- Projects own task and Run identity. Scratch conversations have their own Run and may link to a task. Flow nodes and child Runs retain native execution identity.
- An accepted request has a launch-intent receipt before a Run is reserved.
- A result series has an immutable ordered history and a guarded current head. Each revision points to a Run, producing turn and sealed runtime object. Task material pins a guarded source.

The authenticated presentation is `/product/shared/{runId}`, with optional
`?artifact={revisionId}`. It opens in either workspace view and uses the same
source authorization as the native Run. The presentation links back to the
native Run. A sealed producer receipt adds a typed `reference` whose relative
`href` may appear in the assistant's persisted Markdown reply.

The compact task conversation uses the native transcript window with
`scope=run`. This project-only scope merges retained node messages in
chronological order and preserves the same current read grants. A bounded
message can still open its exact retained attempt through the full-content
route. The context meter uses the current Flow attempt's recorded context
and keeps conversation paging independent of that attempt. The engineering
node view remains scoped to its latest attempt.

While someone reads an older part of the Product conversation, the browser
tab retains the visible message and its position for that account and Run.
Returning from Engineering restores that position through the same guarded,
bounded transcript route. Jumping to the latest message clears the position.

Scratch feedback checks the element against the same HTML parser used in the
browser. The native message append commits the feedback receipt in the same
transaction. A successor from that turn must revise the addressed series.
The read-only follow-up starts a keyed, source-checked scratch conversation.
Its own result series and the source revision retain distinct owners. A
reader of a follow-up must also satisfy the current Scratch visibility of
every pinned source. Hiding a source revokes derived access for readers who
lose source access.

## State machine

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> NativeRun: first accepted intent
    NativeRun --> NativeRun: send or reconcile native receipt
    NativeRun --> ArchivedInRail: personal archive
    ArchivedInRail --> NativeRun: undo or restore
    state NativeRun {
        [*] --> PreviewClosed
        PreviewClosed --> PreviewOpen: artifact activation
        PreviewOpen --> PreviewClosed: close
    }
```

## Process flows

```mermaid
flowchart TD
    Nav[Open or change mode] --> Explicit{Explicit resource URL}
    Explicit -->|Project work| Work[Product overview for slug]
    Explicit -->|Native Run| Run[Same guarded Run and saved presentation]
    Explicit -->|Shared surface| Shared[Native URL and counters]
    Explicit -->|Home switch| Home[Target mode home]
    Work --> Expand[User expands board]
    Expand --> Board[Guard project and load native board]
    Run --> Select[Select typed revision]
    Select --> Read[Recheck source and open pinned payload]
```

### Navigation and authority

| Entry | Destination and recovery |
| --- | --- |
| Desk or Projects list mode switch | Persist the desired account mode, then navigate to its home. A failed write retains the current mode with retry. |
| Engineering board / Product work | Keep the project slug and map between the native board and Product overview. Both the header and the desktop/mobile rails follow the explicit project route while preserving the saved account choice. |
| Scratch, Flow or child Run | Keep the native path and its identity. Change layout within that route. The native reader and action owner determine what is exposed. |
| Discuss a task from its Run | Open a scoped draft in the same project. Resolve the task number under that project's current grants and submit the exact task through the native scratch launch contract. |
| Inbox, Activity and other shared pages | Keep the route, its counters and affordances. Browser Back follows the visited location without rewriting the saved preference. |
| Archive, Undo and Restore | Archive removes a personal rail row. It leaves the open conversation usable and offers Undo. Restore returns the row to the active list. Direct authorized links remain valid. |
| Project switch, reload or account switch | Re-evaluate current authority. Clear project/account-specific cached rows on scope change. Capture unsent input across view or Preview switches under the same viewer/project/Run. |

Source authorization precedes labels, counts, pages and content. A `project`-visibility scratch needs the native read action (`readScratchRun`) and separate operate authority (`operateScratchRun`) for input, while a `private` scratch restricts both read and operate exclusively to its author (`created_by_user_id`), failing closed with `404 PRECONDITION { reason: "run_unavailable" }` for all non-authors including global admins (`Implemented` — [ADR-233](../decisions/adr-233.md)). Task and operational Run readers use their native guards. Only the authorized native input or HITL decision owner can act. Archived projects preserve authorized transcript and preview reads. Product task handoff and follow-up launch require an active project. Company, Librarian, Studio and other projectless scopes keep their existing routes and behavior.

The route and archive actions derive the actor from an active session. The conversation list service accepts a scoped cursor and limit (default 25, maximum 100). Each read checks a bounded chunk in descending timestamp and Run ID order and batch-authorizes governed Runs. A page can contain no visible rows and still return a continuation. The authenticated, opaque cursor binds the last scanned position to the viewer, project and archive filter.

Opening the board sets `?board=open` on the project route. The server renders the native board and reads its data only while that query is set. Closing clears the parameter. Reopening or retrying navigates to the expanded route and can re-read the board. Open, close and reopen while the first response is pending can produce up to two reads. The latest open intent alone controls whether the native board is mounted.

The working-agents section includes a Scratch Run only while its native dialog
status is `Running`. A dialog waiting for the user's next message remains in
the conversation rail. A capacity wait remains in the launch queue.

### Requirement traceability

| Requirement | Observable result | Tasks | Primary witness |
| --- | --- | --- | --- |
| PW-01 | Switch Engineering/Product in the header or mobile menu. A Run retains its identity, shared surfaces retain their URL and counters, and Back restores the visited resource. A failed preference write leaves the previous selection and allows retry. Two accounts retain their own settings. | T04–T05 | `product-workspace.spec.ts` (new authenticated E2E), including the existing Engineering entry |
| PW-02 | Empty and populated projects are discoverable. A bounded rail shows one-line titles and optional task keys. Resize works with a pointer and keyboard. Archive, Undo and Restore affect only this account, survive reload and never stop a Run, remove a team card or disclose an inaccessible title. | T04–T05 | `product-workspace-queries.integration.test.ts` (new query suite) with two accounts, tied sort keys and two pages. Keyboard resize uses PW-01 |
| PW-03 | A new conversation belongs to the selected project. Opening it or selecting a suggestion starts zero executions. First submission preserves configured capabilities and creates one Run for one intent, including ambiguous delivery. A refused launch or failed follow-up preserves the applicable draft and any newer edits. Projectless/special scopes retain their native controls. | T06 | Native launch integration and `scratch-steering.integration.test.ts`. `scratch-composer.spec.ts` owns draft/focus |
| PW-04 | A compact transcript keeps decisions, errors and results visible while routine details expand on demand. Actual runner, recorded model/effort, measured/unknown context and compaction remain distinguishable. Older pages, live updates and reading position survive view changes, and read-only task Runs expose only permitted actions. | T06–T07 | Extend `run-transcript-history.spec.ts`. Use `scratch-detail.spec.ts` for scratch-specific session details |
| PW-05 | Active task, unanswered/answered question, claimed takeover, waiting parent, working child and pre/post-reservation queue each show the correct progress/owner, destination and permitted action. Capacity waits are distinguished from other waits. Authorization applies before counts and pagination. Display assigned supervisor only with a readable, current assignment; pending placement is labeled as such. | T08–T09 | Overview cases in `product-workspace-queries.integration.test.ts` distinguish active and idle Scratch, plus one deep link in PW-01 |
| PW-06 | A cold project produces zero board requests and zero server full-board reads through hydration, prefetch and unrelated refresh. First expansion causes one logical load. Reopening while the first reply is pending may reuse it or cause one fresh load. The latest open intent controls visibility. Explicit Retry loads once, and stale or denied data cannot paint across account/project changes. Native engineering board, empty state, card/detail and authorized edits work. | T10–T11 | `product-workspace.spec.ts` with production server counters. `portfolio-board.spec.ts` retains Engineering regression coverage |
| PW-07 | Supported project scratch and task producers publish addressable revisions. Replay, competing successors, seal-before-DB failure and recovery converge. A fixed v1 keeps its bytes, a wrong host/epoch is refused and historical passive links keep their existing behavior. | T12–T13 | `deliverer.integration.test.ts` drives the Product MCP tool through the assigned host and its receipt. `scratch-steering.integration.test.ts` covers same-assignment turn rollover. `migration-product-workspace.integration.test.ts` covers the schema and sealed revisions |
| PW-08 | Chat starts full-width, zero preview bytes before activation. Explicit open loads only the named revision. Close/reopen, rapid selection, a later reply and narrow-screen Back preserve drafts/focus/scroll. Render only complete eligible HTML; denied, unavailable, clipped and unsupported results have actionable states. Isolated rendering makes no external requests or privileged actions. | T13–T14 | `product-artifact-review.spec.ts` (new browser journey). Payload route integration owns status and size limits |
| PW-09 | Pointer and keyboard can target the same labeled element in v1. Feedback cannot retarget v2 silently. A missing target, change in authority, failed delivery or retry stays attributable to the original request. Same-Run feedback can produce v2. A read-only source can open a writable linked scratch with a separately owned result. The first ACP turn receives the exact pinned HTML as untrusted context. A terminal Scratch offers this linked follow-up. Denied creation preserves the draft. Only confirmed publication offers a result. | T15 | `scratch-steering.integration.test.ts` covers receipts, exact v1 input after v2 and per-chunk denial after source removal. `product-artifact-review.spec.ts` covers target selection and the terminal follow-up action |
| PW-10 | An authorized colleague opens the exact Run or v1 from a different account/browser. Viewer-only, revoked, creator-only, offline and expired cases honor their distinct source policies throughout read/stream. Clipboard failure has a usable recovery action. | T16 | Two sessions in `product-artifact-review.spec.ts`. The payload refusal cases remain in PW-08 |
| PW-11 | Discussion only, pinned artifact only and both work for new/eligible existing tasks in the same project. Lost response, concurrent repeat, changed intent payload and rollback produce the specified task count and receipts. A task-only reader sees no protected material. Project-scoped search can find older tasks by title or number. A stale selection can be refreshed with its destination and draft intact. If the Scratch source became private, the same handoff intent can be submitted after the author acknowledges sharing. | T17 | The PW-11 case in `product-workspace-queries.integration.test.ts` exercises the task-material route for both destinations, rollback and concurrency. PW-08 follows its task and source links |
| PW-12 | A populated installation upgrades additively and the previous app can still read the old records. Production UI retains keyboard focus, meaningful accessible names, EN/RU, both themes and narrow layouts. Logs correlate operations and omit private content. | T03–T04, T11–T18 | `migration-product-workspace.integration.test.ts` (new) for populated upgrades. Existing journeys own targeted locale/theme variants. Capture representative structured logs |

### Visibility rail grouping, personal archive preservation, and task handoff (Implemented — ADR-233)

- **Visibility-filtered read models:** `getProjectConversations`, `loadProjectConversationSummaries`, `getArchivedProjectConversations`, `getProductWorkOverview`, and `Spaces` overview filter scratch rows with `scratchRunVisibleSql(viewer.id)` and project `visibility`, `isOwn`, `authorName`, and `authorInitials`.
- **Rail grouping:** Each expanded project in the Product rail splits conversations into **My conversations** (top, displaying a lock indicator for `private` and a team indicator for `project`) and a collapsible **Team conversations** group below (collapsed by default unless the active route targets a teammate's conversation; displays author name/initials).
- **Personal archive isolation (`product_run_archives`):** Archiving (`"Move to my archive"`) and restoring (`"Restore from my archive"`) affect only the acting user's row. When an author hides a `project` scratch (`project -> private`), teammates immediately lose rail, archive, and point access (`404 run_unavailable`), while teammates' `product_run_archives` rows remain untouched in Postgres and reappear if the author later re-shares (`private -> project`).
- **Task handoff atomic promotion (`attachProductTaskMaterial`):** When `runKind === "scratch"`, `attachProductTaskMaterial` acquires locks in strict deadlock-free order — `projects FOR NO KEY UPDATE` (if `create`) → `lockProjectWriteGrant` → `runs FOR NO KEY UPDATE NOWAIT` → `scratch_runs FOR UPDATE NOWAIT` (`55P03` maps to `409 CONFLICT { reason: "run_write_busy" }`) — enforces `authorizeProjectScratchRun` **before** idempotency receipt lookup, atomically promotes `private -> project` (setting `visibility_changed_at` and `visibility_changed_by`), and sets `scratch_runs.linked_task_id` only if currently `NULL` in the same transaction.

## Expectations

- PW-01 and PW-02 govern mode switching, project navigation and per-account archive behavior.
- PW-03 and PW-04 govern native launch, draft and transcript presentation.
- PW-05 and PW-06 govern truthful work projection and explicit board activation.
- PW-07 and PW-08 govern immutable revisions and isolated opt-in rendering.
- PW-09 and PW-10 govern targeted feedback and authenticated sharing.
- PW-11 governs exact task handoff and committed receipt semantics.
- PW-12 governs upgrade, accessibility, localization and diagnostic evidence.

## Edge cases

- Invalid cursors or input return [CONFIG](../error-taxonomy.md) with a safe reason.
- Lost authority returns [UNAUTHORIZED](../error-taxonomy.md) or the owning surface's existence-hidden response. A stale read cannot paint the previous scope.
- Missing, deleted and unavailable results follow the [artifact contract](artifacts.md#product-results-implemented).
- A changed idempotency payload or stale revision returns [CONFLICT](../error-taxonomy.md) and keeps the selected input available.
- Expanding an empty board renders native empty state. An unavailable board leaves the overview usable with local retry.

## Linked artifacts

- [Presentation decision](../decisions/adr-226.md)
- [Delivery decision](../decisions/adr-227.md)
- [Scratch visibility decision](../decisions/adr-233.md)
- [Product screens](../screens/projects/product-workspace.md)
- [Artifact contract](artifacts.md#product-results-implemented)
- [Task handoff](tasks.md#product-material-implemented)
- [Web API](../api/web.openapi.yaml)
- [External operations](../api/external/operations.openapi.yaml)
- [Database schema](../database-schema.md)
- [Multi-project Spaces](multi-project-spaces.md)
- [Space discussions](space-discussions.md)
