# Implementation Plan — List Filters and Pagination

Branch: `feature/list-filter-pagination`

Created: 2026-11-30

Source baseline: `754dfd154`, where local `master` and the checked-out `origin/master` reference agree.

Status: Implemented and locally verified at `d985e3d4d`.

## Settings

- Testing: yes. Extend the owning authenticated Playwright and real-PostgreSQL suites where they can expose the regression. Add a pure or DOM case only when it is the right layer for a specific gap.
- Logging: standard. Each task uses the existing structured logging and error paths. C2, C12, and C17 may add bounded diagnostic fields to their existing log statements when needed. Filter values, free text, cursors, credentials, and protected row contents stay out of logs.
- Docs: yes. Specify the affected interaction or query contract before changing code and verify the as-built text through the documentation checkpoint in each PR.
- Delivery: one PR per audit ID, for 21 PRs. Where the audit groups multiple screens or controls under one ID, they ship together.

## Roadmap Linkage

Milestone: "none"

Rationale: Standalone follow-up to the shipped A- and B-scope UI work.

## Scope and source baseline

| Audit IDs | Scope |
| --- | --- |
| C1–C5 | Work, Activity, Runs, Desk, Inbox and Knowledge Reviews |
| C6–C9 | Knowledge, Knowledge Memory and Proposals, Specialist Assignments, project Board |
| C10–C14 | Incoming Requests, project Activity and Integrations, Automations, Brain and agent Memory, agent History and Attempts |
| C15–C18 | Observatory, Admin Users, Admin Scheduler, Execution Host poison diagnostics |
| C19–C21 | Studio Packages and Local Packages, nested cursor lists, panel continuation buttons |

The plan covers C1–C21 from the list audit. The attachment supplies the live observations. The baseline below comes from source and test inspection. Reproduce each remaining reported defect and verify the already shipped portions in the owning local browser or integration fixture during implementation.

- The [A-scope plan](feature-ui-cleanup.md) shipped A4, A6–A9. [Shared UI documentation](../../docs/screens/components.md) and the checked-out components confirm that the primitives are available. The [B-scope specification](../specs/ui-compliance-styling-b-scope.md) is the control and styling baseline.
- The Specialist Assignments route already uses `CursorPager` for normal and expired pages. Automations already uses `Tabs` with a local group state. Work and Activity still use GET forms, and Scheduler applies its filters after fetching up to 200 engine jobs.
- Inbox and Knowledge Reviews already have kind-aware Clear, shared state and kind tabs, and clean anchor URLs. The Board already uses shared layout tabs. Task Qualification, Librarian, and Studio Catalog already use the shared `Button` at their continuation controls.
- The biggest data risks are Activity continuation across three sources, project Automation source filtering ahead of the merge, and Scheduler count and slice filtering. The remaining migrations can keep the existing data access boundaries.

## Phase 0 — Specification before implementation

Complete Phase 0 inside each C-item PR before changing application code. The C IDs in this plan identify the requirements and acceptance scenarios. Carry those IDs into the owning spec and the primary test evidence. Record a suitable existing test title and assertion when an ID already has coverage. Keep the traceability in the PR and this plan using existing runners and validation scripts.

1. Record the exact starting branch SHA and verify the current route, parser, caller list, enabled tests and canonical docs on that SHA. Record which audit assertions still reproduce and which are already green. Accept the C9 product choice here.
2. Update the owning screen reference for URL keys and defaults, transitions, count/empty behavior, accessible copy, and decisions about retained context. Update the linked system analytics wherever a read process, authority check, stable ordering, cursor boundary, or recovery changes. Name the enforcement point and the owning acceptance test for each expectation, using the purpose, entities, process flow, expectations, edge cases and linked artifacts structure in `docs/CLAUDE.md`. Existing analytics docs own the affected data reads. Use the screen and component contracts for presentation-only changes. Create a new analytics document only for a genuine domain gap.
3. For C12, reconcile the OpenAPI operation, analytics, UI URL and actual route errors before implementing. For every PR, confirm its database and deployment footprint against the decisions below. For C15, record the change from blur/Enter to debouncing as an amendment in `docs/decisions/adr-178.md`, in accordance with the ADR amendment rules, and reconcile its linked analytics and screen docs.
4. Phase 0 exits when each changed scenario has one canonical owner, one specific acceptance assertion, a matched runner, and a consistent contract across screen docs, analytics, API and persistence as applicable. Mark the proposed behavior Designed. After GREEN and REFACTOR, mark the accepted behavior Implemented and link the verified evidence in the same PR.

### Decisions shared across the batch

- Keep the route and checked-out domain parser authoritative. Use a thin client filter component with `FilterBar` and `useUrlFilters` for GET-form replacements. Verify that its displayed values and active state agree with effective server filters, including malformed, repeated, or obsolete values wherever the route accepts them. Use client-safe types and serializable options, labels, and initial values across the server boundary. Work saved views and Observatory's provider can keep their existing ownership.
- Keep public query names and read existing links. Filter changes use the existing replace navigation and keep scroll position. Discrete controls commit immediately. Free text debounces at 300 ms and combines with a concurrent discrete edit where the controls share state. SearchField's clear action clears that field immediately. A bar-wide Clear restores filter defaults and restarts the affected list. An explicit allowlist keeps route context and user preferences such as `tab`, a fixed owner or project, or a valid page size. History restores committed URL state. Guard against late navigation, pending debounce, and rapid Clear so an older edit cannot overwrite the user's latest navigation.
- Use the existing numbered pager when the filtered total is known and the reader supports page-number addressing. Normalize and bound the requested page before loading its rows. The pager's visual clamp and the server slice must refer to the same page. Omit the page key on canonical page-one links where the current contract permits. Keep a deterministic tie-breaker, absence of empty navigation, and filtered totals where displayed.
- Use `CursorPager` for cursor-only pages, linking First from continuations and Next only when the service supplies a token. First retains filters and route identity. Keep unrelated streams intact. Use the existing expired-page behavior where available and expose a route-specific First recovery where the task calls for it. Distinguish cursor errors at the cursor boundary from invalid filters, current authorization failures, or a failed read. Preserve reachability of Next on an empty but continuable page.
- Reviews (C5) and Poison (C18) have totals and existing keyset-only readers. Use the audit's cursor navigation in both cases. Preserve the current totals and token compatibility.
- Reuse the current shared field styles, responsive wrapping, labels, pending status, `aria-current`, keyboard access, and visible focus. Keep EN/RU aligned in `web/messages/{en,ru}.json`. Pass server-resolved strings to client components where practical and keep the `web/i18n/client-namespaces.ts` exact-cover check green.
- A verified shared-control regression can be fixed in the first PR that exercises it. Prove it in `web/components/filters/__tests__/use-url-filters.dom.test.ts`, `url-filter-state.test.ts`, or the owning shared component suite. Reuse the fix from subsequent branches after it lands. The phase gates below apply throughout.
- URL and rendered results form one acceptance contract. During a pending edit the control may show a draft, while applied results and their pager stay associated with the last committed route. After navigation settles they agree. An uncommitted draft never silently becomes a page or cursor filter. Use the existing navigation policy for scroll and history. A pending first update followed by Clear back to the already visible URL still cancels or supersedes the first update. Cover that race and Back/Forward during a pending update in the owning shared test only if the old implementation fails.
- For numbered lists, a malformed, repeated, negative, or nonnumeric page uses page one according to the owning parser, and a valid page beyond the filtered last page renders the actual last slice. The zero-row case renders an empty first page and no pager. Apply this invariant wherever the migrated pager otherwise points at rows from a different page (C3, C11 and C16 include existing readers). Preserve shared callers by putting presentation-specific rules in the owning page/read entry point. C10 additionally caps the navigable range at its existing 1,000-page bound.
- Apply SOLID, KISS and DRY at the existing boundaries. Keep client leaves responsible for interaction, route parsers responsible for URL validation, read services responsible for visibility and selection, and shared primitives responsible for presentation. Prefer strict types and pure normalization, project-owned helpers, structured typed errors, and narrowly scoped changes. Preserve an existing consumer's contracts when consolidating code.

### Contract and deployment touchpoints

| Surface | Contract owner and planned change |
| --- | --- |
| Browser list URLs | The screen and analytics documents named per task. Existing filter keys and readers remain usable. Add page or cursor state where specified below. |
| Project Automations list HTTP GET (C12) | The single planned HTTP delta is the optional list selector and its continuation semantics. Update `listProjectAutomations` in `docs/api/web.openapi.yaml` and the Aggregate Automation reader in `docs/system-analytics/project-automations.md`. Use the wire acceptance below. |
| External API compatibility (C1, C2, C5) | `docs/api/external/operations.openapi.yaml` owns `GET /api/v1/ext/work`, `GET /api/v1/ext/activity/feed` and bearer review paths. These keep their inputs, DTOs, authorization, ordering, current limits and truncation semantics. |
| Session HTTP compatibility (C2, C5, C6–C8, C13–C14, C17, C20–C21) | `docs/api/web.openapi.yaml` owns the Activity watermark, review list/detail/decisions, Knowledge, assignment, agent, Scheduler jobs, Run Peek and panel history operations. Browser controls use the existing contracts and readers. The C17 UI uses a separate paged read from `getAdminSchedulerJobs` and preserves that endpoint's `{ jobs }` response and 200-row cap. |
| SSE and deploy | Existing Attention and Run Peek refresh wiring retains its event names, lifecycle and payloads under `docs/api/async/`. Every planned change uses existing packages, configuration, runtime processes, typed errors and deployment wiring. |
| Persistence | The baseline has no planned schema, migration, journal, snapshot, backfill or ERD delta. The revised read predicates and cursor tuples use existing persisted fields and indexes. Follow the migration decision below if evidence changes this. |

### C12 HTTP contract to specify

- `GET /api/projects/{slug}/automations` remains a session read. Order of checks is active session, resolve the non-archived project by URL slug, `readBoard`, query validation, project-scoped source selection, then disclosure checks on the selected evidence. Inputs are the path `slug`, session user, server-derived project ID and authorized recipient, and query `kind`, `limit`, `cursor`. There is no request body. Cursor contents never determine authority or the SQL project predicate.
- Add optional single-valued `kind` with `one_time_task_launch`, `recurring_task_schedule` and `agent`. Missing means all four row discriminants. `agent` includes cron and event bindings under their existing rules. A supplied empty, repeated or unknown kind returns the existing `CONFIG` / 400. A browser tab link omits the key for All and normalizes a bad browser selection to All. Preserve the existing `limit` range 1–50 and default 25, `cursor` length 1–512, and `200 { rows, nextCursor }` wire shape, with `nextCursor: null` on the terminal page.
- Define version 2 of the opaque continuation for the normalized kind and project. A checked v1 token remains accepted for the omitted-kind path under current legacy behavior. Malformed, unsupported or mismatched tokens return `CONFIG` / 400 and never broaden the selection. For newly issued tokens, carry database timestamp precision internally for both active and terminal rows while preserving display DTO dates. Verify a generated token passes the existing 512-character input limit. Document that concurrent state changes can move rows across the keyset boundary. Retain active `nextActionAt ASC` followed by terminal `updatedAt DESC`, then kind rank and ID ascending in each partition. The SQL boundary and merge must share that tuple and tie semantics.
- Preserve `401` for unauthenticated and `403` for insufficient or inactive authority. Preserve `PRECONDITION` / 409 for missing/archived project under current `resolveProject` behavior and for unavailable governed evidence. The evidence refusal remains free of diagnostic prose. Document both existing 409 cases distinctly. No new status or error code is needed. The detail route and mutation contracts continue using their current input and result shapes.

### Query and migration decisions

| Owner | Query invariant | Current storage witness |
| --- | --- | --- |
| C1 | Slice the authorized, already derived Work view after filter and group ordering. Keep the Desk and bearer reads and current batched statement count. | Existing Work-stage readers and `docs/db/attention-domain.md` context. |
| C2 | Bound each of task activity, domain events and settled webhook deliveries to page size + 1 after authorization, filters and keyset boundary. Use exact timestamp descending, fixed source rank ascending in task/event/webhook order, then the source's native ID descending. Domain event IDs use numeric bigint comparison, kept lossless in the internal anchor. Keep the public row ID and dates in their existing display shape. Read visibility and candidate rows consistently per request, bind the browser token to the normalized filters and reader's current visible project set, and define paging over a live result across requests. A newly inserted row above the anchor appears after First. Concurrent updates to mutable webhook rows may move them between pages. | `task_activity_project_created_idx`, `domain_events_project_occurred_idx` and `webhook_deliveries_settled_updated_idx` in `web/lib/db/schema.ts`. Anatomy and policy in `docs/db/attention-domain.md` and `docs/db/webhooks.md`. |
| C10, C17 | Count, clamp and select against the same filtered population and snapshot for a response, using a single SQL statement or an existing read-only transaction pattern. C10 counts a task once, applying the current accepted qualification join for both count and rows. C17 counts jobs before enriching the bounded slice with the latest attempt, with `disabled_at` as the state axis. | `docs/db/task-qualification-domain.md`, `docs/db/scheduler-domain.md`; current `scheduler_jobs_due_idx` and `scheduler_jobs_kind_due_idx`. |
| C12 | Apply the selected source before its lookahead; merge and disclose only the selected page. A row from an excluded source cannot shrink a filtered page or generate a selected page's disclosure refusal. Continuation predicates use the same exact order as the merge. | Existing scheduled launch, schedule and agent source tables. `docs/system-analytics/project-automations.md` links their storage contracts. |
| C18 | Reuse the bounded read-only poison collector and indexed pair; the backward seek and page share its snapshot. No backward seek on scheduler/head reads. | `execution_event_consumers_poisoned_idx`, added in `web/lib/db/migrations/0174_poisoned_consumer_lookup.sql`; `docs/db/execution-hosts-domain.md`. |

For C2, C10, C12, C17 and C18, compare `EXPLAIN (ANALYZE, BUFFERS)` on representative disposable PostgreSQL fixtures for the live query shape and new selective or deep-page shape. Record sort and scanned/returned rows, production-relevant index availability and existing timeout or statement-count promises. SQL limits constrain candidate rows or returned rows as described above. Counts can legitimately scan the matching set. Use the measured plan to assess the need for an index.

The implementation was profiled on a disposable, freshly migrated PostgreSQL
database with analyzed statistics. The figures describe this fixture.

| Owner | Reader and observed query plan |
| --- | --- |
| C2 | Across 19,200 activity rows, the legacy head used a top-N sort after the cross-project scan. The selected continuation read 102 task activity candidates and returned 101 using `task_activity_project_created_idx` and an incremental sort. The empty event and webhook branches used their existing project-time and settled-delivery indexes. |
| C10 | The project count examined 1,600 held requests. The head returned 25 with a top-N sort. Page 60 sorted 1,500 positions to return 25, as expected for this bounded offset reader. The task project indexes supplied the filtered population. |
| C12 | On 700 recurring schedules, the complete request executed three source reads. Both the filtered head and continuation executed one source read and each returned 51 candidates using a top-N sort. The decision to keep existing indexes covers the project predicate and the conditional timestamp sort. |
| C17 | On 3,000 jobs, the selected kind matched 60 entries through `scheduler_jobs_kind_due_idx`. The disabled selection returned 30 rows. Exactly those 30 rows probed `scheduler_job_runs_job_claimed_idx`. The capped legacy reader returned 200. |
| C18 | Out of 10,000 consumer tuples, 153 were poisoned. The head read 21 forward candidates. The second-page reverse seek read 20 tuples before returning a head target. Both directions used `execution_event_consumers_poisoned_idx`. |

The measured reads use existing migrations and stay within their bounds. The
plan keeps its schema and deployment scope unchanged.

If a measured requirement needs schema work, amend its owning PR specification before code. Define columns/order, predicate, build/lock and deploy behavior, and evidence of preserved data. Resolve the next migration and ADR number against the then-current base and competing branches. The inspected migration journal ends at `0429`, which is a baseline witness. Keep earlier migrations immutable. Pair the Drizzle declaration with the reviewed SQL migration, journal entry and generated snapshot under `web/lib/db/migrations/`. Update `docs/database-schema.md`, the applicable domain ERD and generated `docs/db/erd.dbml`. Exercise fresh install and populated upgrade with the repo's PostgreSQL harness and run `web/lib/db/__tests__/migration-journal-integrity.test.ts` and `pnpm --filter maister-web db:erd --check`. If a migration changes existing records, specify the before/after invariants and failure/rollback behavior before choosing the migration strategy.

## Commit Plan

Use the planning branch as the source of the plan. For each approved implementation task, start its feature branch from current `master`, select its single C-item using this plan by explicit path, and make one reviewable commit or commit series for that PR. Use `feature/list-<audit-id>-<area>` with lowercase IDs. Feature branches include their own SDD, tests and code. Track the shared checklist and evidence in the planning worktree.

C7 builds on the C6 query-link helpers and lands after C6. C20 lands after C5 so the outer and inner review controls have clear ownership. Take any demonstrated shared primitive fix from its owning PR before merging consumers that need it. C16 is the suggested first `FilterBar` adoption and proves the common interaction contract. Shared review, project-route, message-catalog and screen-doc edits may develop independently. Reconcile overlapping edits against the latest merged source before running the affected gates. C9's product decision gates C9 only.

| Phase checkpoint | PRs in suggested order | Suggested commit subjects |
| --- | --- | --- |
| 1 | C16, C1, C3, C2, C4 | `fix(web): unify user filters and reset` · `fix(web): paginate filtered work` · `fix(web): auto-apply run filters` · `fix(web): paginate the activity feed` · `fix(web): expose a persistent desk filter reset` |
| 2 | C6, C7, C5, C8, C13 | `fix(web): auto-apply knowledge search filters` · `fix(web): unify vault and proposal filters` · `fix(web): unify review queue filters and pagination` · `fix(web): auto-apply assignment filters` · `fix(web): debounce brain and memory search` |
| 3 | C9, C10, C11, C12 | `fix(web): remove nonfunctional board filters` · `fix(web): paginate incoming requests` · `fix(web): auto-apply project audit filters` · `fix(web): filter project automations before paging` |
| 4 | C14, C15, C17, C18 | `fix(web): unify agent history filters and paging` · `fix(web): reset and debounce observatory filters` · `fix(web): paginate filtered scheduler jobs` · `fix(web): add previous-page navigation to poison diagnostics` |
| 5 | C19, C20, C21 | `fix(web): persist studio list filters in the URL` · `fix(web): unify nested cursor pagination` · `fix(web): align panel continuation controls` |

## Tasks

### Phase 1 — Reference and cross-project lists

Phase 1 implementation checkpoint `498c086b6`. RED captured the Work cap
(52 rows where 50 were expected), missing Activity Next, empty Runs slice on a
valid out-of-range page, missing Desk Clear, and Admin Users page-size and
navigation races. The Phase 1 browser run passed 50 tests and six owning
PostgreSQL and route suites passed 89 tests.

- [x] **C16 — Admin Users reference**
  - **Files.** `web/components/admin/users-table.tsx`, `web/app/(app)/admin/users/page.tsx`, and `web/lib/users.ts` for the existing filter and count behavior. Specify in `docs/screens/admin-users.md` and update the adoption notes in `docs/screens/components.md`.
  - Replace the table's custom router and debounce state with the shared bar and hook. Defaults are `q=""` and `role/status/projectId=all`. Preserve valid `perPage` on filter, Clear and pager links. Align the pager and actual rows on an out-of-range deep link. Keep admin authorization, current filtering including the project option behavior, and modal/refresh semantics. Clear is present for a direct `?role=viewer` deep link and hidden with only paging parameters.
  - **Evidence.** Extend `web/e2e/admin-users.spec.ts` with filter, Clear, result change, page reset, and a queued text/discrete change. Update `web/components/admin/__tests__/users-table.dom.test.ts` mocks to supply `useSearchParams` and assert query values instead of serialization order. Run `web/lib/__tests__/users.integration.test.ts` for the existing DB behavior. Use existing logging.

- [x] **C1 — Work**
  - **Files.** `web/components/work/work-table.tsx`, `web/app/(app)/work/page.tsx`, `web/lib/work/work-table-view.ts`. Specify in `docs/screens/work.md` and the read model in `docs/system-analytics/work-stages.md`.
  - Use shared auto-apply `project`, `stage`, and `group` controls with conditional Clear. Use `page` and `NumberedPagination` over the authorized ADR-170 set, with a fixed 50-row page. Filter and group the canonical order before slicing row slots. Repeat a continuing group's heading when its rows span pages. Derive project choices from the full authorized set. Keep grouping order, row action links, existing stage rules, and the serialized `maister.work.savedViews` shape. Selecting a saved view starts at page one. Keep the same batched statements, liveness, and data returned to Desk and bearer Work.
  - **Evidence.** Update `web/e2e/work-table.spec.ts` Apply and filter assertions to check auto-apply, grouped boundary, saved view, deep link, Clear and unauthorized project. Use a fixture exceeding one page. Update stale GET-form assertions in `web/components/work/__tests__/work-table.dom.test.ts` and `web/app/(app)/work/__tests__/page-contract.test.ts` as applicable. Run `web/lib/queries/__tests__/work-table.integration.test.ts` for flat statement and visibility coverage. Use existing logging.

- [x] **C3 — Runs**
  - **Files.** `web/app/(app)/runs/page.tsx`, a thin Runs client filter component under `web/components/runs/`, and existing `web/lib/queries/runs-list.ts` contracts. Specify the browser interaction in `docs/screens/runs/list.md`.
  - Replace Apply and the local date input with the shared bar, six compact `SelectField` controls (`project`, `status`, `source`, `agent`, `kind`, `bucket`) and two compact `TextField type="date"` controls (`from`, `to`). Keep the UTC date rules, inclusive end date and existing empty result for an inverted range. Clear appears only for active filters. In the browser list, align the existing 50-row pager and actual selected rows for out-of-range pages. Preserve authorization, option scopes, row/load projections and other consumers' query semantics.
  - **Evidence.** Extend the Runs navigation coverage in `web/e2e/task-detail-states.spec.ts` or add an authenticated Runs-list spec if it needs a dedicated fixture. Assert direct link + reload, each control type, active-only Clear, and changing filters from page two with actual matching rows. Run `web/lib/queries/__tests__/runs-list.test.ts` and `runs-list.integration.test.ts` in that directory. Use existing logging.

- [x] **C2 — Cross-project Activity**
  - **Files.** `web/app/(app)/activity/page.tsx`, `web/components/activity/activity-feed.tsx`, `web/lib/activity/activity-view.ts`, and `web/lib/queries/activity-feed.ts`. Specify in `docs/screens/activity.md` and `docs/system-analytics/attention.md`, including the distinction between navigation and the read watermark.
  - Auto-apply `project`, `actor`, `kind`, and `mine=1`. Replace the latest-only footer with server continuations at the current 100-row size. Add a browser-specific read entry point reusing the same visible-project, subscribed-task, actor, source and kind predicates. Keep a bounded `limit+1` read per contributing source and apply a common keyset boundary before each source limit. Use the exact PostgreSQL timestamp followed by a deterministic source rank and stable source row ID. The SQL predicates, SQL order, merge comparator, and encoded anchor must agree. Reuse the cursor signing helper and bind to current reader/visibility and normalized filters. An unknown or inaccessible project yields an empty list and no continuation. Preserve the existing first-page reader and externally visible feed response for Desk and bearer consumers.
  - Reading older pages does not write the watermark. Offer Mark all as read on the first page, preserving its existing monotonic action and rendered-head cutoff precision. Derive unread/seen from the separate watermark on each page. Label any row count as the displayed page count, since this browser reader has no total. Keep Space initiative activity in its existing separate region on the unfiltered first page. Handle stale/invalid navigation cursors with a localized First action for the active filter set.
  - **Evidence.** Extend `web/lib/queries/__tests__/activity-feed.integration.test.ts` with exact and near-equal timestamp boundaries across all three sources, two-page reachability, filters, access loss and a new event inserted at the head while a reader is on a continuation. Assert each intended visible row appears once under an unchanged matching set. Extend `web/e2e/activity-feed.spec.ts` with auto-apply, Next/First, stale recovery and watermark behavior. Update `web/components/activity/__tests__/activity-feed.dom.test.ts` and `web/app/(app)/activity/__tests__/page-contract.test.ts` for the removed Apply/latest-only controls. Run the existing `web/app/api/activity/cursor/__tests__/route.integration.test.ts` and bearer `web/app/api/v1/ext/activity/__tests__/route.integration.test.ts`. Use the existing query logger with bounded row counts and continuation presence if needed.

- [x] **C4 — Desk stage reset**
  - **Files.** `web/app/(app)/page.tsx`, `web/components/attention/now-tiles.tsx`, and `web/lib/work/work-table-view.ts` for the existing stage normalization. Specify in `docs/screens/desk.md`.
  - Show the shared link-mode `ClearFiltersButton` in the Desk page header whenever the normalized `stage` is active, with an href to the unfiltered Desk. Move the current empty-only action to this location so both populated and empty selections have exactly one explicit Clear. Keep the active Now tile's toggle, the Work link, counts, and the distinct filtered-empty message. Invalid, repeated or settled stages follow the current normalization and hide Clear.
  - **Evidence.** Extend `web/e2e/desk.spec.ts` cases T-D3, T-D5, and T-D6 with direct `/?stage=WaitingOnHuman` on a populated fixture, an empty filter, relanding after refresh, and no Clear on an invalid or unfiltered view. Move T-D6's locator to the header and verify the rows and active tile reset. Use existing logging.

### Phase 2 — Knowledge, personal memory and assignments

Phase 2 implementation checkpoint `9a2fae06b`. RED reproduced Knowledge
text requiring submission and Project Brain waiting for submit. Six owning
PostgreSQL suites passed 52 tests. The focused Brain, Memory, and Review DOM
run passed 16. Browser checks verified scoped Clear, cursor recovery, exact
note selection and changing Review ownership from a legacy History continuation.

- [x] **C6 — Knowledge search**
  - **Files.** `web/app/(app)/knowledge/page.tsx`, `web/lib/brain/knowledge-page-query.ts`, and a thin Knowledge filter bar under `web/components/brain/`. Specify in `docs/screens/company-brain.md` and use `docs/system-analytics/company-brain.md` for current reader and source authorization.
  - Debounce `q` with existing length and parser semantics, auto-apply `owner`, `kind`, `confirmation`, `freshness`, and `conflict`. Preserve supported `limit` and use the native search and owner choices. Remove Search submit, add bar-wide Clear and use `CursorPager` with First/Next. Keep the existing signed continuation on the same normalized filters and current source/record authority. Implement First recovery only for the cursor validation failure. Preserve the authorized proposal-owner action and detail links.
  - **Evidence.** Extend `web/e2e/company-brain.spec.ts` from the existing q deep link to actual text debounce, a discrete value, field-only clear versus Clear all, continuation with filters, and stale recovery. Use the existing real-PG `web/lib/brain/__tests__/knowledge-query-planning.integration.test.ts` and `company-records.integration.test.ts` for reader and source closure. Use existing logging.

- [x] **C7 — Knowledge Memory and Proposals** (depends on C6)
  - **Files.** `web/app/(app)/knowledge/{memory,proposals}/page.tsx` and C6's query-link helpers where input semantics agree. Specify in `docs/screens/company-brain.md` and `docs/system-analytics/{agent-memory,company-brain}.md` for vault scope and proposal review authority.
  - Auto-apply the catalog's `owner` and the proposal list's `owner,status`. Each list has its own owner format. Retain legacy `projectId` and `companyId` read compatibility for the vault catalog. A new owner selection or Clear removes both aliases together so they cannot shadow the displayed selection. Preserve catalog `agentId`, the separate `locationId` detail navigation, and the proposal list's supported `limit`. Use First/Next on both catalog lists. Keep existing detail/back links, authorized choices, review and edit permissions, and proposal submission/promotion actions.
  - **Evidence.** Extend `web/e2e/company-brain.spec.ts` with both route witnesses, including direct/legacy owner selection, reset, First, pagination context and proposal status. Verify existing vault entry/detail navigation in `web/e2e/inbox.spec.ts`. Run `web/lib/agent-memory-vault/__tests__/human-catalog.integration.test.ts` and `web/lib/brain/__tests__/knowledge-review-queue.integration.test.ts`. Use existing logging.

- [x] **C5 — Inbox and Knowledge Reviews**
  - **Files.** `web/components/inbox/proposal-reviews.tsx`, `web/app/(app)/{inbox,knowledge/reviews}/page.tsx`, and `web/lib/queries/knowledge-memory-reviews.ts`. Specify in `docs/screens/{inbox,company-brain}.md` and use `docs/system-analytics/company-brain.md` for the review authority contract.
  - Keep kind-aware Clear, active Pending/History and kind `Tabs`, and the clean `/inbox#knowledge-memory` reset link. Keep the independent kind selection on a Pending/History change. Migrate the Knowledge Reviews owner select to auto-apply `FilterBar`, using the existing review URL builder for the anchor and a single Clear affordance on each route. Continue reading `projectId` and `companyId` deep links. Writing canonical `owner` or clearing it removes both aliases. Preserve kind and review state on owner changes, and preserve an agent scope only when valid for the new selection. Filter changes drop list cursor and selected proposal. Preview links distinguish `proposalKind` from the list's `kind`, with legacy `kind` links still accepted when they supply proposal identity.
  - Use `CursorPager` for the outer queue with First and Next, including an empty but continuable page and typed stale-cursor recovery. Document the counted-keyset case in `docs/screens/components.md`. Retain the signed owner, reader, filter and view binding, history boundary, totals, authorized owner choices, focus restoration and versioned batch actions. Keep the inner preview pagers in C20.
  - **Evidence.** Extend `web/e2e/inbox.spec.ts` and `web/e2e/company-brain.spec.ts` with kind-only Clear, exact anchor and active-tab semantics, owner change from a continuation, view switch retaining kind, and first/direct preview links. Update `web/components/inbox/__tests__/proposal-reviews.dom.test.ts` for outer Next/First and keep its preview coverage. Run `web/lib/brain/__tests__/knowledge-review-queue.integration.test.ts` for authority and scoped cursor behavior. Use existing logging.

- [x] **C8 — Specialist Assignments**
  - **Files.** `web/app/(app)/specialist-assignments/page.tsx`, a slim filter client under `web/components/specialist-assignments/`, and `web/lib/specialist-assignments/pages.ts` for the existing continuation contract. Specify in `docs/screens/specialist-assignments.md`.
  - Replace Apply with shared controls for `status`, `owner` and `mine=1`. Keep `project` as route scope, including membership/404 behavior, hiding owner within that project, and retaining the back link. Clear preserves the project and clears filters/cursor. Reuse the two current `CursorPager` render paths including stale-page recovery and a Next link on an empty but continuable page. Keep current submission, stand operations and assignment authority.
  - **Evidence.** Migrate `E2E-CBU-02` in `web/e2e/specialist-assignments.spec.ts` from the Apply/form locator and clear-link expectation to auto-apply and the Clear control. Prove scoped Clear and continuation behavior with the existing fixtures. Keep a Russian browser assertion and use `web/lib/specialist-assignments/__tests__/store.integration.test.ts` for the selection invariants. Use existing logging.

- [x] **C13 — Project Brain and agent Memory search**
  - **Files.** `web/components/brain/brain-memory-search.tsx`, `web/components/agents/agent-memory-navigation.tsx` and `agent-memory-control.tsx`, and their existing navigation and index-query helpers. Specify in `docs/screens/projects/{project-brain,project-agent-history}.md` and `docs/system-analytics/agent-memory.md`.
  - Use shared `SearchField` with its Clear control and debounce on `brain_query` and `memorySearch`. Preserve the Brain source-list `sourceQuery/sourcePage` context and reset `brainItem` according to the existing search behavior. For agent Memory keep `memoryTag`, the selected note and the correct entry route context, including `locationId` on Knowledge Memory and `binding` on specialist configuration. Use `CursorPager` for `memorySearchCursor`, `memoryTagCursor` and `memoryBacklinkCursor`. Reset the affected stream's cursor when its inputs change. First/Next in one stream preserves the other streams. Give each stale or generation-mismatched stream a localized First recovery, preserving its siblings. Directory and revision history pagination stay outside this migration.
  - **Evidence.** Update submit/no-JS expectations and timer assertions in `web/components/brain/__tests__/brain-memory-search.dom.test.ts` and navigation cases in `web/components/agents/__tests__/agent-memory-control.dom.test.ts`. Extend `web/e2e/platform-agents-memory.spec.ts` and verify the alternate entry from the existing Company Brain or specialist browser suite. Run the vault `web/lib/agent-memory-vault/__tests__/projections.integration.test.ts` coverage for cursor generation and authorization. Use existing logging.

### Phase 3 — Project list tabs

Phase 3 implementation checkpoint `b72e727e3`. RED captured the four
Board placeholders, a missing Incoming count, native audit forms and ignored
Automation kinds. Five focused unit suites passed 22 tests and three owning
PostgreSQL suites passed 12. The owning browser cases passed for Board,
Incoming, Activity, Integrations and Automations.

- [x] **C9 — Project Board placeholder filters**
  - **Files.** `web/components/board/board-tools.tsx`, its actual wrapper `web/components/board/native-project-board.tsx`, and existing project route wiring in `web/app/(app)/projects/[slug]/page.tsx`. Specify in `docs/screens/projects/project-board.md`.
  - The implemented choice removes Flow, Agent, Priority and Touched chips and their local pressed state. Board, Swimlanes and List retain their shared tabs and current status indicator. Board visibility, task links and actions, card counts and layout behavior follow the existing contracts.
  - **Evidence.** Extend `web/e2e/portfolio-board.spec.ts` to assert the four placeholder controls are absent and the three authorized layouts still switch and render the same task set. Verify keyboard use and a narrow layout. Remove obsolete labels only after confirming remaining references. Use existing logging.

- [x] **C10 — Incoming Requests**
  - **Files.** `web/components/agents/incoming-requests.tsx`, `web/app/(app)/projects/[slug]/page.tsx`, and `web/lib/queries/incoming.ts`. Specify in `docs/screens/projects/incoming-requests.md`.
  - Use `FilterBar` for `incoming_state` and preserve `tab=incoming`. Count the same project- and current-qualification-filtered set that supplies the ordered rows. Eliminate lookahead-only navigation. Keep 25 rows per page and honor the documented 1–1000 page bound. Clamp the effective page before fetching and keep the pager range aligned with the reachable result window. Update the screen instructions for that bound. Suppress nav on zero or one reachable page. Preserve task detail links and manual-launch visibility.
  - **Evidence.** Update the page-two/paging link selector in `web/e2e/platform-agents-activity.spec.ts` to the numbered control and assert state persists through paging and resets on filter change. Extend `web/lib/queries/__tests__/manual-launch-visibility.integration.test.ts` for the counted set, including a second page and state/qualification filtering. Use existing logging.

- [x] **C11 — Project Activity and Integrations**
  - **Files.** `web/components/board/panels/{task-activity-log,token-audit-table}.tsx`, the project route wiring and existing `web/lib/queries/activity.ts` and `web/lib/tokens/audit-list.ts` readers. Specify in `docs/screens/projects/project-board.md` and reference `docs/system-analytics/external-operations.md` for token audit access.
  - Auto-apply `actor_type,event_kind,task` on Activity, debouncing the task reference and keeping both supported reference formats. In Integrations auto-apply `audit_token,audit_result`. Both bars preserve the current project and tab and clear only their fields and their own pagination key (`page` or `audit_page`). Align the existing numbered pagers with the rendered rows on out-of-range links. Keep the alongside-feed behavior and admin-only token audit. Verify that an active deep link to a token absent from the options can be recognized and cleared without implying that the All option is active.
  - **Evidence.** Migrate GET-form/Apply expectations in `web/components/board/panels/__tests__/{task-activity-log,token-audit-table}.test.ts`. Extend `web/e2e/activity-feed.spec.ts` with a project Activity fixture and `web/e2e/m16-external-operations.spec.ts` with the Integrations witness. Assert rendered results, filter-from-page-two, tab-aware Clear, and token audit permissions. Use existing logging.

- [x] **C12 — Project Automations**
  - **Files.** `web/components/automations/automations-panel.tsx`, `web/app/(app)/projects/[slug]/page.tsx`, `web/app/api/projects/[slug]/automations/route.ts`, and `web/lib/scheduled-launches/queries.ts`. Specify first in `docs/api/web.openapi.yaml`, `docs/system-analytics/project-automations.md`, and `docs/screens/projects/project-automations.md`.
  - Move the existing Tabs segments to URL links with `aria-current`. Use optional `kind` with `one_time_task_launch`, `recurring_task_schedule`, or `agent`, and omit the key for All. Keep the existing `tab=schedules` alias. Use the same typed selection in SSR, the list GET, Load More and the refresh after mutations. Select eligible source branches before per-source lookahead, stable merge and evidence hydration. Agent includes cron and event, with existing mention exclusion. Keep the same detail/schedules and mutation paths. Replace accumulated rows and cursor on kind change and prevent stale in-flight responses from appending to or replacing the new group's data.
  - Bind the continuation to the selected kind. Continue accepting existing v1 unfiltered tokens for an unfiltered request. Use the existing `CONFIG` response for a token with the wrong kind and preserve cursor size bounds and tuple order. The read discloses scoped automation rows and governed execution evidence. Identifiers are the URL path `slug`, authenticated user/recipient, server-resolved project ID/current permissions, and validated query `kind`, `limit`, and cursor boundary. The project gate remains `readBoard`; current evidence authorization still determines whether a selected row can be disclosed.
  - **Evidence.** Extend `web/lib/scheduled-launches/__tests__/automations-list.integration.test.ts` with a matching type beyond the unfiltered first page, a continued filtered page, both agent row types and scoped evidence. Extend `web/app/api/projects/[slug]/automations/__tests__/routes.test.ts` for GET validation, default compatibility, 400/403/409 and current scope. Extend `web/e2e/project-automations.spec.ts` for tabs, reload, back/forward, stale Load More and post-mutation refresh. Reuse the route logger and typed refusals.

### Phase 4 — Agent history, observability and scheduler

Phase 4 implementation checkpoint `bdef8af27`. RED reproduced poison
pagination without a reverse anchor. The focused unit run passed 100 tests and
the owning PostgreSQL run passed 20, including the directional poison and
Scheduler read behavior. Browser cases exercised the Agent, Observatory,
Scheduler and execution-host controls. The M23 harness scenario passed after
its fixture included the guide required by the assertion.

- [x] **C14 — Agent History and Attempts**
  - **Files.** `web/components/agents/agent-history.tsx`, the project agent detail route, and `web/lib/agents/{activity-queries,activity-cursor}.ts`. Specify in `docs/screens/projects/project-agent-history.md` and `docs/system-analytics/agent-activity-history.md`.
  - On History use auto-apply `status,triggerSource,outcome` with a distinct Clear action. First/latest navigation restarts the current filtered set. Clear restores the unfiltered set on the History tab. Use `CursorPager` with First on a continuation and Next when available for both History and Attempts. Keep Attempts cursor-only and able to show pre-Run or unlinked attempts. Keep scoped/signed continuation, fresh-run notice, retained/detached history, evidence permissions, and existing retry actions. Recover cross-filter/stale cursors at the cursor boundary while preserving the active tab and filters.
  - **Evidence.** Extend the bilingual `E2E-UX-02` and related History/Attempts cases in `web/e2e/platform-agents-activity.spec.ts` for First versus Clear, newest notice, back/forward and detached history. Run `web/app/api/__tests__/agent-activity.integration.test.ts` for current authority and cursor predicates. Use existing logging.

- [x] **C15 — Observatory portfolio and project**
  - **Files.** `web/components/observatory/{observatory-filter-bar,observatory-filter-state,observatory-views}.tsx` and `web/lib/observatory/{href,period,filters,views}.ts`. Specify in `docs/screens/{observatory,components}.md`, `docs/system-analytics/observatory.md` and the ADR-178 amendment in `docs/decisions/adr-178.md`.
  - Keep the shared provider and canonical href serializer. Use the shared fields in place of `INPUT_CLASS` and debounce the four view-specific drill-down text keys `flowId,nodeId,artifactKind,artifactDefId` according to current view ownership. Retain period presets, custom dates and UTC clamp/pair validation. Show shared Clear on a non-default effective filter or active draft. Atomically restore the default 30-day period, default Run kind, all visible projects in the portfolio and no drill-downs. Preserve the current view and project path. Discard stale timers on Clear and history navigation. Compose valid drafts with a tab change and retain only drill-downs supported by the destination.
  - **Evidence.** Replace blur/Enter contracts in `web/components/observatory/__tests__/observatory-filter-bar.test.ts` and related href/page cases. Extend `web/e2e/m23-observatory.spec.ts` for both scopes, debounce, custom dates, tab races and Clear from a non-default URL. Run the existing `web/lib/observatory/__tests__/href.test.ts` and `web/app/(app)/observatory/__tests__/page-contract.test.ts`. Use existing logging.

- [x] **C17 — Admin Scheduler Engine Jobs**
  - **Files.** `web/app/(app)/admin/scheduler/page.tsx`, `web/components/admin/scheduler-jobs-table.tsx`, and `web/lib/queries/scheduler.ts`. Specify in `docs/screens/admin-scheduler.md` and `docs/system-analytics/scheduler.md`. Treat `docs/api/web.openapi.yaml` scheduler-jobs GET and mutations as compatibility contracts.
  - Use the shared bar for catalog-validated `jobKind` and `state=active|disabled`, with conditional Clear and numbered paging. Add a cockpit-specific counted page read with a 50-row page size and the same predicates in SQL for total and rows. Define disabled via existing `disabledAt` semantics. Keep `next_run_at ASC, id ASC`, the latest-attempt projection, admin route authorization, and row mutation/refresh behavior. Fetch the effective page after clamping or handling a stale page due to a row mutation. Keep the existing scheduler jobs API read shape/default and the core clock and other cockpit panel queries.
  - **Evidence.** Extend `web/lib/scheduler/__tests__/job-admin.integration.test.ts` with more than 200 jobs, including a matching job beyond the old cutoff, combined filters, equal timestamps, empty/out-of-range results and latest-attempt correctness. Extend `web/e2e/admin-scheduler.spec.ts` for row results, conditional Clear and filter-from-page-two. Update `web/components/admin/__tests__/scheduler-jobs-table.test.ts` routing and pager-label fixtures. Run the existing `web/app/api/admin/scheduler-jobs/__tests__/route.test.ts` for the unchanged GET contract. Use existing logging and bounded diagnostics if needed.

- [x] **C18 — Execution Host poison diagnostics**
  - **Files.** `web/components/admin/execution-host-status.tsx`, `web/app/(app)/admin/execution-host/page.tsx`, `web/lib/execution-host/admin-status.ts`, `web/lib/execution-host/events/lag-read-model.ts`, and `web/types/execution-host-observability.ts`. Specify in `docs/screens/admin/execution-host.md` and `docs/system-analytics/execution-hosts.md` for the collector.
  - Keep the exact total and the existing 20-row keyset URL pair `poisonRun,poisonConsumer`. Use `CursorPager` with First, Previous and Next. For Previous, derive the forward anchor using at most 21 poison tuples from the same population, at or before the current boundary in reverse `(run_id, consumer_name)` order under the same read snapshot. With at most 20 tuples, Previous targets the first page. Verify the existing poison index supports the directional seeks on representative data without forcing a scan strategy. Keep First reachable if rearming or deleting rows leaves a continuation empty. Preserve strict paired-input validation, admin-only access, terminal-run rows, rearm evidence, independent panel failure, and the scheduler's existing head read without a reverse scan.
  - **Evidence.** Extend `web/lib/execution-host/events/__tests__/lag-read-model.integration.test.ts` from its 22-row case to at least three pages and prove Previous/Next symmetry, an empty or removed-boundary page, and exact counts. Update `web/components/admin/__tests__/execution-host-status.test.ts` and `web/lib/execution-host/__tests__/admin-status.test.ts` for link and parser compatibility. Extend `web/e2e/admin-execution-host.spec.ts` for the pager and admin boundary. Use existing logging.

### Phase 5 — Studio and nested list controls

Phase 5 implementation checkpoint `a55ba08b6`. Four focused unit suites
passed 21 tests and five PostgreSQL suites passed 64. Browser checks covered
Studio URLs and Catalog append, exact Knowledge revision and conflict cursors,
Company Grants limit retention, an empty signed assignment continuation,
and Qualification and Librarian continuation behavior. Run Peek and the
Review preview keep their separately verified cursor and request lifecycles.

- [x] **C19 — Studio Packages and Local Packages**
  - **Files.** `web/components/studio/{packages-list,local-packages-list}.tsx` and the existing loaders in `web/app/(app)/studio/{packages,local}/page.tsx`. Specify in `docs/screens/studio/{README,local-workspace}.md`.
  - On Packages use URL-backed `q` and `trust` (`trusted` or `untrusted`, omitted for All) with the shared `FilterBar`, `SearchField` and Clear. Keep the existing authorized name/source URL substring and trust matching over the already loaded groups. On Local Packages move the existing `CheckboxField` into `FilterBar` and use `archived=1` to show active and archived rows together. Unfiltered Local Packages shows active rows. Keep archive counts, mutation/refresh behavior and source/install-qualified detail links. Preserve the `create=flow` entry intent and `recovery=rolled-back` notice. Later filter edits must respect an explicitly dismissed create dialog.
  - **Evidence.** Extend `web/e2e/package-management.spec.ts` and `web/e2e/studio-local-edit.spec.ts` with reload, browser history, Clear or clear-search, archived-only fixtures and create intent. Assert that the package identity still resolves to the selected source/install. Update routing fixtures in `web/components/studio/packages-list.test.ts` and `web/components/studio/__tests__/local-packages-list.test.ts` when changing their rendered expectations. Use existing logging.

- [x] **C20 — Nested cursor lists** (depends on C5)
  - **Files.** `web/app/(app)/knowledge/[recordId]/page.tsx`, `web/app/(app)/settings/company-grants/page.tsx`, `web/components/specialist-assignments/assignment-work.tsx`, `web/components/runs/run-peek-navigation.tsx`, and the preview section of `web/components/inbox/proposal-reviews.tsx`. Specify in `docs/screens/{company-brain,specialist-assignments,inbox,runs/child-run-peek}.md` and `docs/system-analytics/run-peek-navigation.md`.
  - Migrate every named list to `CursorPager`. In Knowledge record detail, `revisionCursor` and `conflictCursor` each preserve the exact selected `revision` and sibling cursor. Keep the revision disclosure open when paging and use stable section anchors. Company Grants preserves the valid `limit` and current-admin gate. Assignment work keeps `workCursor`, the assignment identity and `#assignment-work` for both First and Next. Place first-page and end-state navigation where it remains reachable when no rows render.
  - In Run Peek preserve the parent-scoped cursor and bounded Previous stack, in-flight disabling, off-page selection, and the separate new-children reset. Use the compact shared pager affordance if needed to retain the existing icon-only layout and accessible names. In the Inbox preview migrate evidence and applied-revision pagination. Preserve each cursor stack independently, Previous and First, localized page status, authorized reads, abort/retry, and focus restoration. Keep the outer queue in C5.
  - **Evidence.** Extend `web/e2e/{company-brain,specialist-assignments,inbox,child-run-peek}.spec.ts` to cover every named surface. Verify each First link preserves sibling state and context. Keep the existing Run Peek paging and pending assertions and test both preview streams in `web/components/inbox/__tests__/proposal-reviews.dom.test.ts`. If adding compact pager support, extend `web/components/navigation/__tests__/cursor-pager.dom.test.ts` for accessible names and inert actions. Run `web/app/api/knowledge/__tests__/knowledge.integration.test.ts`, `web/app/api/inbox/reviews/[kind]/[proposalId]/__tests__/route.integration.test.ts`, and `web/app/api/runs/[runId]/peek/__tests__/reads.integration.test.ts` for the current authority and read contracts. Use existing logging.

- [x] **C21 — Panel continuation controls**
  - **Files.** `web/CLAUDE.md`, `web/components/agents/task-qualification-control.tsx`, `web/components/librarian/librarian-work.tsx`, and `web/components/studio/catalog-import-panel.tsx`. Link the rule from `docs/screens/components.md` if its component guidance needs updating.
  - Document when a panel, drawer or popover can use a continuation button for bounded, in-place exploration. Use shared `Button`, a consistent compact secondary treatment, and the existing localized labels and feedback. All three controls already use `Button`. During a request, use the shared pending affordance and guard against repeat activation. Hide the control with no next cursor. Keep Task Qualification's Older-page replacement and Librarian and Catalog's append behavior. Preserve existing focus, retry, generation, stale-response and cancellation handling. Keep the pagination policy for full-page lists above.
  - **Evidence.** Extend `web/e2e/task-launch-gating.spec.ts`, `web/e2e/librarian-panel.spec.ts`, and `web/e2e/studio-local-edit.spec.ts` at their owning UI boundary, or use the existing dedicated Librarian lane when it owns the history fixture. Verify continuation with a real next page, a single in-flight request, same-panel navigation and terminal-page suppression. Run `web/app/api/__tests__/task-qualification.integration.test.ts` and `web/lib/local-packages/__tests__/catalog-receipt.integration.test.ts` for the existing read contracts. Use existing logging.

## Acceptance and test ownership

Each row below is a minimum evidence set. The task's file list identifies the runner targets. Use real fixtures and extend current coverage. A browser assertion owns the user-observable result, a PostgreSQL assertion owns the actual set/ordering/authority predicate, and a route assertion owns transport shape or status. Each assertion has one primary owner. Where a lower-layer test already proves a boundary, use a single browser witness for its wiring. Keep current behavioral tests as compatibility evidence.

| ID | Acceptance criteria and edge cases | Primary evidence |
| --- | --- | --- |
| C1 | Select a project and a stage from page two, observe matching rows at page one, restore a saved group view and traverse a split group with its heading intact. Across a fixed filtered fixture each row appears once. Clear restores the authorized set. A foreign project deep link is indistinguishable from an unknown one. | Work browser test owns navigation and grouped rendering. Existing real PostgreSQL Work tests own statement count and visibility. |
| C2 | With more than 100 authorized rows and all three sources straddling a page boundary, concatenate two pages and compare exact order and cardinality. Include timestamps in the same millisecond, identical timestamps and equal-source event IDs whose numeric and lexical orders differ. Repeat with a kind/actor/mine filter, a new head row, and a revoked scope. In the browser, Next preserves filters, a bad cursor exposes First, and visiting older pages leaves `seen_through` untouched. | Activity query integration test owns SQL selection and keyset stability. Activity browser test owns navigation and watermark action visibility. Existing route tests own watermark and bearer behavior. |
| C3 | A control change on page two updates visible Runs without Apply and drops `page`. Day endpoints retain the UTC inclusion rules. Clear is absent with only a page selected and removes active filters. An out-of-range link renders the last slice with matching `aria-current`. | Runs browser test owns wiring and numbered selection. Existing Runs query tests own date and scope boundaries. |
| C4 | A populated and an empty `WaitingOnHuman` view both expose one explicit Clear in the header. Using it restores the unfiltered Work rows. An invalid stage and an unfiltered Desk have no Clear. | Desk browser test extends the existing stage/empty scenarios. |
| C5 | A direct kind-only URL shows the active tab and Clear; reset produces the bare anchored route. Owner change on a continuation retains kind and review state, drops previous proposal/cursor and aliases, and loads the authorized new queue. First keeps filters. `proposalKind` opens a preview when the list has no kind filter. | Inbox and Company Brain browser tests own their distinct route wiring. Review queue integration tests own signed scope, source access and versioned action compatibility. |
| C6 | One query edit plus a discrete selection yields the combined filter after navigation. Clearing only the query leaves other filters. Clear resets all six filters, retains valid `limit` and returns to the first page. First from a continuation keeps filters. A mismatched token for an authorized reader and an inaccessible source follow distinct paths. | Knowledge browser test owns interaction and recovery. Existing Knowledge query tests own source closure and scoped continuations. |
| C7 | A legacy vault owner URL preselects that owner. Selecting another owner or clearing it cannot leave a legacy alias in force. Preserve a fixed `agentId` and the Vault detail/back path. Proposal status and owner filter the actual proposal list and preserve page size on First. | Company Brain browser cases own the two routes. Vault and proposal integration suites own their distinct authority scopes. |
| C8 | A fixed `project` defines owner scope even if a bookmarked URL includes a conflicting `owner`. Toggle Requested by me with the keyboard, see matching assignment rows and a reset cursor, then Clear while retaining `project`. A malformed or stale continuation recovers to that project, and a valid empty-but-continuable result still offers Next. | Specialist Assignments browser test owns scope and controls. Existing assignment store tests own the cursor and result boundary. |
| C9 | For the approved removal choice the false controls disappear. From a keyboard-focused control, each of the three layout tabs renders the same seeded card identities and preserves live card links at narrow width. | Portfolio Board browser test covers the interaction and board invariants in one scenario. |
| C10 | Seed one project with more than 25 incoming rows, including a stale and a current accepted qualification, and another project with a similar task. The count and page-two membership agree with the filtered current selection. Changing state from page two starts at one. Verify boundary normalization, the 1,000-page limit, and no empty pager. | Incoming real PostgreSQL test owns the count/predicate. Platform Agents browser test owns the state URL and numbered navigation. |
| C11 | Activity preserves tab and project, applies actor/kind/task and resets `page`. The displayed actor and kind choices share the persisted taxonomy. A task reference can be a positive PostgreSQL integer or that number prefixed by the current project key. Invalid non-empty task text stays visible with guidance and does not reach SQL. Integrations uses its own filters and `audit_page`, including a retained token URL for an option no longer selectable. Each pager's current page agrees with the returned slice, including a stale out-of-range link. An unauthorized user sees no audit data. | Activity and Integrations browser tests own distinct tabs and role witnesses. Use existing activity and audit readers' tests for query semantics. |
| C12 | With a matching kind beyond the original first page, a filtered first page can reach it. Across filtered pages, both eligible agent types survive, mention-only rows stay excluded, and exact timestamp ties do not lose a row. An excluded source with inaccessible evidence cannot refuse the requested group; an included one still can. Keep kind navigation visible while withholding refused rows. Exercise 200 shape, v1/v2 continuations and the 400/401/403/409 cases. A delayed Load More cannot append across a tab switch. A delayed mutation completing after a tab switch refreshes the selected group. | Automation integration test owns source and order. The PostgreSQL-backed findings-history route test owns disclosure and the malformed legacy cursor case. Route tests own wire shape and guard ordering. The Automation browser test owns the tab transitions and refresh. |
| C13 | Debounced Brain query clears obsolete selection and preserves independent source search. In Memory, Search Clear preserves tag, note and route identity. Paging or restarting one of search, tag or backlink leaves the other streams intact. A revoked or rebuilt index never reuses its stale page. | Brain and Memory DOM tests own timers and sibling URL construction. Browser witness covers normal and alternate entry wiring. Existing vault integration test owns cursor generation. |
| C14 | Clear on History discards Run filters and cursor. First retains filters. History and Attempts keep separate cursor state; an unlinked attempt remains visible. A stale token offers First without losing tab scope or bypassing detached-history authorization. | Bilingual agent history browser cases own filters and navigation. Agent activity integration owns retained/authorized result sets. |
| C15 | A drill-down edit applies after one debounce without blur/Enter. A tab switch carries only valid drafts for its destination and no obsolete navigation can win after Clear. Custom date boundaries and the view survive the appropriate transitions, and project routes retain fixed authority. | Observatory state/href test owns merge and timer races. Browser covers one concrete portfolio and project flow using the existing fixtures. |
| C16 | Viewer-role deep link changes the server-rendered Users list and can be cleared. From page two, a pending search plus select yields one coherent URL and page-one result. A subsequent Clear preserves valid `perPage`. Browser Back or Forward cancels the draft even when its destination matches an outstanding filter replacement. An out-of-range URL displays rows for the effective last page. Existing admin and mutation behavior remains usable. | Admin Users browser test owns the shared reference flow. Shared hook tests own the history, link, and debounce races using controlled navigation and timers. |
| C17 | Seed a matching job past the first 200 and verify it appears when filtered. Combined predicates, equal due timestamps, latest-attempt projection, an empty count, and a stale page after mutation give the correct rows and current page. The legacy API still gives its capped `{ jobs }` response. | Scheduler job-admin PostgreSQL test owns count, order and projection. Scheduler browser test owns the new controls. Existing route test owns the capped HTTP response. |
| C18 | At least 41 poison rows give three pages. Next then Previous restores the preceding slice under a stable snapshot population. A rearmed or deleted boundary still leaves First reachable, exact total and terminal-run visibility are retained, and a demoted admin sees no diagnostics. | Lag read-model integration test owns forward/reverse boundary. Execution Host browser test owns accessibility and the current admin refusal. |
| C19 | Search and trust state survive reload and history and combine against the authorized package groups. Clear retains the recovery notice and does not reopen a manually dismissed create dialog. Local archive toggle survives reload and can be reset without changing the package identity or actions. | Package Management and Studio Local browser tests own their own URLs, visible groups and creation/recovery navigation. |
| C20 | Each of the seven nested lists can reach First from a continuation or terminal page and offers Next only when continuable. Record revision/conflict pagers preserve respective sibling cursor and revision. Grants preserves limit. Assignment work reaches retained rows beyond the first page and keeps its anchor through Next and First. Run Peek preserves parent selection and Previous. Review evidence/outcome history retain their sibling cursor stack and move focus to the stable preview region during loading. | Record, grants, assignment and Peek browser scenarios own route/anchor/keyboard state. Preview DOM test owns the two internal stacks and focus during a delayed request. |
| C21 | When the next page is pending a second activation cannot issue another request. Qualification replaces the visible history page; Librarian and Catalog append within their current collection or search. Terminal results suppress the control, and a cancelled or superseded response cannot overwrite newer content. | Existing panel-owner browser scenarios exercise actual continuation. Use current request lifecycle or route tests for stronger timing, generation or cancellation assertions where already covered. |

## TDD and verification gates

Apply these gates to each PR and its final head. Each phase closes once every PR in it has qualifying evidence. Capture the matching runner and the command/result alongside the audit ID. A source inspection, empty test selection, or skipped execution is insufficient evidence for reported browser behavior.

1. **Discover the tests.** Use the CI-default Node 24 and repository pnpm version. Confirm Vitest selection with `pnpm --dir web exec vitest list --project unit <path>` or `--project integration`. Confirm browser selection with `pnpm --dir web test:e2e --project=authed --list <spec>`, or the owning dedicated browser script with `--list`. If a test lands outside the include patterns, register it in `web/vitest.workspace.ts`, `web/playwright.config.ts`, or the owning dedicated config in the same PR. Verify case discovery as well as file discovery.
2. **RED.** Before behavior code, add or extend the owned test, run it against the starting implementation and record the intended failing assertion for each distinct defect or new behavior. The failure must exercise the product boundary with a valid fixture. A runner setup failure, empty selection, skipped case, or missing test-only stub cannot count as RED. Run already shipped compatibility assertions and record them green on the base. Pure data tests are reserved for logic whose cases cannot be observed as directly elsewhere.
3. **GREEN.** Run the identical failing cases after the smallest contract-compliant change. Check positive and negative authority where the read boundary changes. Use the existing Playwright select helper, real PostgreSQL integration fixtures and explicit visible-result, request or transition conditions for synchronization. Use fake timers or controlled promise completion for isolated debounce/race tests, without fixed browser sleeps. Keep shared behavior coverage in its owning suite and a focused screen-level witness for each distinct flow.
4. **REFACTOR.** Reuse the existing primitives and parser/query/pager helpers wherever semantics match. Remove obsolete forms, styles, duplicate helpers and stale selectors that the migration superseded. Review for strict typing, simple responsibilities, scope, pending/error handling and unchanged call-site contracts. Rerun the same tests after refactoring and on the final rebased SHA.
5. **Full gates.** Execute scoped ESLint, `pnpm --dir web typecheck`, full `pnpm --dir web test:unit` and `pnpm --dir web test:integration`, the targeted browser tests without `--list`, and the repo CI validators `CI=true pnpm validate:docs:all` and `CI=true pnpm validate:contracts`. Run the relevant CI browser lane when it owns changed behavior. Check i18n parity, client namespace exact cover and existing UI compliance. Exercise shared keyboard and focus behavior, EN/RU, light/dark and a narrow viewport on the reference or affected complex layout. Complete any triggered database validation above. An unrelated baseline/harness failure needs same-base evidence and resolution through the repo's tracked process before closing the relevant gate. A new, migrated or in-scope case may never be skipped to make the suite green.
6. **Final acceptance.** Review each C ID against code, canonical docs and its primary witness. Record base and final SHA, runner selection, the RED assertion, GREEN and refactor result, all relevant suite totals and the exact regression checked. Review overlap between witnesses and remove trivial duplicates. Confirm one feature scope per PR and the final required checks once publication is authorized. Mark the task complete only when all its acceptance criteria and required suites are green for the final change, with prescriptive docs reflecting implemented behavior.

## Local acceptance record

The implementation is based on `754dfd154`. The full integration suite ran from
clean commit `d985e3d4d` using Node 24 and the existing PostgreSQL fixture
harness. `pnpm --dir web test:integration --maxWorkers=4 --retry=1` passed
6,923 tests across 768 files. The runner reported 11 skipped tests.
Two preceding six-worker runs each had one failure outside the list suites.
The Flow-launch fixture deadlocked during PostgreSQL reset and a consensus
recovery test timed out waiting for a second artifact after process death.
The Flow-launch suite passed on this branch in isolation, in four runs on
the baseline and in the subsequent full run.

`pnpm --dir web test:unit --maxWorkers=4 --testTimeout=30000` passed 9,871 tests
across 980 files at `d985e3d4d`. Scoped ESLint, `pnpm --dir web typecheck`,
`CI=true pnpm validate:docs:all`, `CI=true pnpm validate:contracts` and
`git diff --check` passed. The documentation gate confirmed the generated
276-table ERD. Query evidence above supports retaining the existing schema.

The additional RED comparison used the baseline list controls in the owning
files. C5 lacked the shared review pager, C20 lacked the revision-section
anchor, and C21 lacked the shared pending state. The restored implementations
passed the authenticated browser cases, including the signed empty assignment
continuation. That initial browser run used a signed empty boundary. The
PostgreSQL assignment suite also exercised retained Work reads and current
authority.

Local implementation follows the five phase commits listed above. Follow-up
commits `ad7cbde10`, `abd0bf523` and `d985e3d4d` retain the fixture,
vault-selection and browser qualification corrections. The per-feature PRs and
their hosted checks are pending publication.

## Review follow-up acceptance

The full-branch review used `60e6be4ef` over `754dfd154`. The follow-up
uses the owning browser, DOM, and PostgreSQL tests at each boundary.

| Scope | Regression and owning evidence |
| --- | --- |
| Shared filter state, C15 and C16 | A real history event targeting either the pending URL or another URL used to issue a second replace after the debounce. The shared hook suite verifies cancellation and keeps the newer draft across a known intermediate replacement. The filter bar suite verifies the visible localized pending status. |
| C5–C8 and C14 | The authenticated route cases drive repeated and overlength cursors through Knowledge, Vaults, Reviews, Inbox, grants, and Agent History or Attempts. First retains valid filters and tab or record context. The Assignments case verifies that a conflicting bookmarked Owner value does not hide the real project row. |
| C11 | The project activity read showed Any for a stored event kind and could bind an integer outside PostgreSQL's range. The Activity browser test uses a persisted `statement_accepted` event, a conflicting actor selection, and an out-of-range task reference. The parser and picker share the task activity taxonomy. |
| C12 | A held successful mutation used to leave the selected tab stale. The Automation browser case now exercises the tab switch, an excluded authorized group during a real All refusal, and the delayed Load More. `findings-history.integration.test.ts` verifies disclosure with real grants and `CONFIG/400` for PostgreSQL-invalid legacy IDs and timestamps. `automations-list.integration.test.ts` owns exact ordering and combined agent sources. |
| C13 | The Memory DOM regression covers repeated cursor shape and the shared serializer preserves sibling values. A browser case writes real vault notes, pages search, tags, and backlinks on one route, continues on the alternate route, and rechecks old continuations after changing their underlying index populations. |
| C19 | The Studio browser cases use matching, excluded, and removed package fixtures and assert real row identity through search and trust, Back and Forward, reload, Clear, wizard dismissal, recovery, and archive. |
| C20 | The preview DOM test delays the applied revision response and verifies focus and both cursor stacks. The Work browser test seeds 51 actual logical Work rows. It reproduced a duplicated fragment on First after visiting the second page. Its coverage checks both slices and the exact anchor. The Knowledge revision case checks its anchor and independent conflict continuation. |

The browser malformed-cursor cases preserve existing API refusals and current
disclosure checks. The existing paired input contract for Poison Previous and
Next remains covered by the C18 PostgreSQL and admin browser witnesses.

The Node 24 full unit suite passed 9,878 tests across 980 files with
`pnpm --dir web test:unit --maxWorkers=4 --testTimeout=30000`. Web,
Supervisor and MCP typechecks, the MCP build, scoped ESLint,
`CI=true pnpm validate:docs:all`, `CI=true pnpm validate:contracts`, and
`git diff --check` passed.

The final authenticated Chromium batch passed 22 checks, including auth
setup, C5–C7 recovery, the real scoped Automation refusal and both delayed
Automation transitions, the Memory index generations, both Studio cases,
and the populated Work continuation. The batch used `pnpm --dir web test:e2e
--project=authed --workers=2` with the affected screen specs and their
acceptance case titles.

The full PostgreSQL integration run with `pnpm --dir web test:integration
--maxWorkers=4 --retry=1` passed 6,921 tests, skipped 11 configured cases,
and failed three cases in `execution-ab-partitions.integration.test.ts`
before their assertions. An overlapping Chromium invocation replaced the
shared `.next/.maister-lane-build` stamp. The affected file and harness have
no changes from `master`. With exclusive use of `.next`, the final Chromium
batch passed and then `pnpm --dir web test:integration --maxWorkers=1
--retry=0 test-support/__tests__/execution-ab-partitions.integration.test.ts`
passed all six tests in the file, including the three previously affected.
Together the two integration invocations verified 6,924 passing cases.

- [x] Review findings verified locally against their owning contracts and tests.
