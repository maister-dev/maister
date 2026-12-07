# Implementation Plan: Unified Schedule, One-Time & Event Automation Forms Redesign (Variant A · SDD + TDD)

Branch: `redesign_schedule_form`
Created: 2026-12-06
Refined: 2026-12-06 (SDD + TDD pass + package `recommended` compatibility + `EventTriggerPicker` & structured `event_match.filters` under ADR-239)

## Settings
- Testing: yes (strict TDD: RED → GREEN → REFACTOR)
- Logging: verbose
- Docs: yes (SDD-first: ADR-239, OpenAPI, DB contracts & analytics amended in Phase 0, verified in Phase 5)

## Roadmap Linkage
Milestone: "none"
Rationale: Standalone SDD/TDD redesign and unification for recurring schedules, one-time scheduled launches, package-recommended schedules, and structured event-driven automations on branch `redesign_schedule_form`.

## Design Selection (Locked)
- **Modal architecture:** **Variant A** — Guided Visual Builder + `Cron` tab inside shared `ModalSurface` (`size="lg"`), with top-level mode switch (`One-time` | `Recurring`), optional Name field, live localized summary + next 3 fires, and collapsible Advanced options disclosure.
- **Full schedule flexibility:** Visual tabs (`Interval · Daily · Weekly · Monthly`) cover 95% of schedules; the `Cron` tab supports 100% of `croner`'s 5-field grammar (lists, ranges, step-ranges, Sunday `0`/`7`, 3-letter names, DOM+DOW OR-semantics) plus power-user templates, preserving arbitrary/exotic expressions verbatim without silent overwrite.
- **Dense-form & package authoring reuse:**
  - `CronScheduleBuilder` (`variant="compact"`) + `TimezoneCombobox` reused in Project Agent Bindings (`AttachEditModal`), Flow Studio Package Editor (`FrontmatterArtifactEditor` for `recommended.cron`), and Company Stand Inspections (`StandInspectionScheduleForm`).
  - `OneTimeScheduleFields` (`compact`) reused in `LaunchPopover`.
  - `EventTriggerPicker` (grouped categories, EN/RU descriptions, quick bundles, search, package-recommended badge/restore, optional collapsible structured filter builder) reused in `AttachEditModal` and `FrontmatterArtifactEditor` (fixing the Studio 35→19 internal-event bug).
- **Project Automations surface (`/projects/{slug}?tab=automations`):** Single unified list (`AutomationsPanel`) with zero duplicated `SchedulesPanel` section, single primary creation CTA, inline recurring actions (`Pause/Resume`, `Trigger now`, `Edit`), and modal editing for both one-time and recurring rows.

---

## Requirements & Observable Acceptance Criteria

| ID | Category | Concrete Expectation & Observable Acceptance Criterion |
| --- | --- | --- |
| **RSF-01** | Cron Engine Parity & Full Flexibility | Pure client-safe `web/lib/run-schedules/cron-builder.ts` (zero `server-only`, zero `croner` import) converts visual states (`interval`, `daily`, `weekly`, `monthly`, `cron`) bidirectionally to valid 5-field cron, preserves any exotic/complex cron verbatim in `cron` mode, and `previewCronSchedule` matches `web/lib/run-schedules/cron.ts` (`croner`) `nextFireAt` across presets, steps/ranges/lists (`*/15 9-18 * * 1-5`, `0 9,18 * * *`, `0 9 1 1,4,7,10 *`), Sunday `0`/`7`, 3-letter month/weekday tokens (`MON-FRI`, `JAN-DEC`), DOM+DOW OR-semantics, leap years, spring-forward & fall-back DST, and impossible dates (`0 0 31 2 *`) without hanging. |
| **RSF-02** | Optional Schedule Name | `POST /api/projects/{slug}/schedules` accepts omitted, `null`, or blank `name` and derives a deterministic default strictly from authoritative `tasks.title` (trimmed, ≤ 120 chars; fallback `"Scheduled run"` if empty) — never embedding `cronExpr` in `name` so later cron edits cannot leave stale text. `PATCH .../schedules/{id}` accepts `name: ""` or `name: null` to clear and re-derive from `tasks.title` (SET/CLEAR/RE-SET symmetry). |
| **RSF-03** | Auth-First & Single-Item Schedule Read | All `/api/projects/{slug}/schedules*` handlers authenticate (`requireActiveSession`), resolve project (`resolveProject`), and authorize (`readBoard` or `manageSchedules`) **before** JSON body parsing or validation. New `GET /api/projects/{slug}/schedules/{scheduleId}` requires `readBoard`, enforces project scoping (bare `404` for missing/foreign ID), and returns `{ schedule: ScheduleDTO }`. |
| **RSF-04** | Recurring Telemetry in Aggregate Read | `GET /api/projects/{slug}/automations` projects `overlapPolicy`, `queueOnePending`, and `queuedFireAt` onto `RecurringTaskScheduleAutomationRow` from the already-selected `run_schedules` row (zero extra joins), preserving cursor v1/v2 ordering, C12 evidence disclosure checks, and backward compatibility. |
| **RSF-05** | Database Schema & Forward Migration Integrity | `run_schedules` and `scheduled_task_launches` require **no** migration (`run_schedules.name` remains `NOT NULL` with derived fallback). Extending `agent_schedules.event_match` with optional structured `filters` uses a single backward-compatible forward migration (`0484_agent_event_match_filters.sql`) updating CHECK/trigger guards (`guard_project_reviewed_trigger_insert`, `project_event_retry_source_matches`) and canonical SQL snapshots so all existing filterless `{ kinds }` rows and reviewed bindings upgrade cleanly with zero backfill/invalidation. `db:erd --check` and `migration-journal-integrity.test.ts` pass. |
| **RSF-06** | Reusable `TimezoneCombobox` | Searchable HeroUI `ComboBox` (`web/components/schedules/timezone-combobox.tsx`) pins browser local timezone + `UTC` first, displays UTC offsets (`Europe/Moscow (UTC+3)`), filters by IANA ID/region/offset, supports controlled, `readOnly`, and FormData hidden-input modes, and replaces all raw timezone inputs/selects across schedules, launches, agents, Studio, and stands. |
| **RSF-07** | Reusable `CronScheduleBuilder` | `web/components/schedules/cron-schedule-builder.tsx` renders Variant A (`variant="full"`: `Tabs` for `Interval · Daily · Weekly · Monthly · Cron`, interactive day pills/time/interval/raw 5-field chips + power-user cron templates, live EN/RU human summary + next 3 fire times + high-frequency warning) and `variant="compact"` (dense inline controls + 1-click Cron disclosure + live preview + optional `allowClear` & `readOnly`). Unknown/complex cron opens in `Cron` tab verbatim and never gets silently overwritten. |
| **RSF-08** | Reusable `OneTimeScheduleFields` & Conditional DST | `web/components/schedules/one-time-schedule-fields.tsx` provides timezone-aware quick chips (`+15 min`, `+1 hour`, `Today 18:00`, `Tomorrow 09:00`), accessible Date + Time inputs mapped to `YYYY-MM-DDTHH:mm`, `TimezoneCombobox`, live resolved local+UTC preview + 60s tick note via `describeScheduledLaunchTime`. DST disambiguation (`earlier` / `later`) is **hidden** when unambiguous and rendered **only** when `preview?.isAmbiguous === true`. |
| **RSF-09** | Unified `AutomationScheduleModal` | Single modal (`web/components/schedules/automation-schedule-modal.tsx`, Variant A) creates and edits both **One-time** (`POST/PATCH .../scheduled-launches` using shared `web/lib/scheduled-launches/draft.ts` with stable per-draft `Idempotency-Key`, `If-Match` revision CAS, `/api/runs/launch-options` preflight, and `launchRun` / `launchUnattended` / `flowPublicationRequired` gating) and **Recurring** (`POST/PATCH/DELETE .../schedules` with optional Name, collapsible Advanced section auto-expanded on edit when non-default values exist). |
| **RSF-10** | Unified Project Automations Tab | `/projects/{slug}?tab=automations` renders a **single** `AutomationsPanel` with **no** duplicate `SchedulesPanel` below it. Header CTA opens `AutomationScheduleModal` (pre-selecting `one_time` on One-time tab, else `recurring`). Recurring rows expose `Pause/Resume`, `Trigger now` (localized outcome banner), `Edit` (hydrating fresh `ScheduleDTO` via `GET .../schedules/{id}` — works after `Load more`), and display human summary + cron + overlap + `queuedCatchUp` badge. One-time rows edit via modal (no cramped inline amber form). Agent rows show human cron/event summaries + filter count badge and preserve deep link to `?tab=agents` with no `Run now`. C12 tab resilience during disclosure refusal is preserved. |
| **RSF-11** | `LaunchPopover` Upgrade | `web/components/board/launch-popover.tsx` adopts `OneTimeScheduleFields` (`compact`) + shared `web/lib/scheduled-launches/draft.ts`, hides DST unless ambiguous, and fixes footer button hierarchy in schedule mode (`Confirm schedule` = `variant="primary"`, `Back to immediate launch` = `variant="secondary"`). |
| **RSF-12** | Agent & Stand Inspection Reuse | `AttachEditModal` (`web/components/board/panels/agents-attach-edit-modal.tsx`) and `StandInspectionScheduleForm` (`web/components/specialist-assignments/stand-inspection-schedule-form.tsx`) adopt `CronScheduleBuilder` (`variant="compact"`) + `TimezoneCombobox` with live validation while strictly preserving their distinct project (`editSettings`, `schedulesRevision`) and company (`createStandInspectionSchedule`, `knowledgeDeliveryKey`) authority boundaries. |
| **RSF-13** | Localization & Client Payload Contract | Every user-visible string (including schedule builder, all 19 trigger event titles/descriptions/categories, event filter controls, and recommended badges) exists in both `web/messages/en.json` and `web/messages/ru.json`; new `"scheduleBuilder"` namespace is registered in `web/i18n/client-namespaces.ts` and passes `i18n-client-namespaces.test.ts`; production build enforces strict `server-only` boundary. |
| **RSF-14** | Contract & Documentation Parity | ADR-239 (`docs/decisions/adr-239.md` + `docs/decisions.md`), `docs/api/web.openapi.yaml`, `docs/system-analytics/{run-schedules,project-automations,agents}.md`, `docs/screens/projects/{project-automations,project-settings-agents}.md`, and `docs/screens/components.md` match implemented behavior and pass `pnpm validate:contracts` and `pnpm validate:docs:all`. |
| **RSF-15** | Structured Backend `event_match.filters` (ADR-239) | `agent_schedules.event_match` supports canonical `{ kinds: AgentTriggerEventKind[], filters?: AgentEventMatchFilters }` where optional `filters` accepts bounded, typed, secret-free axes (`flowIds?: string[]`, `actorTypes?: ("user" \| "system" \| "agent")[]`, `causes?: string[]`, `taskStatuses?: TaskStatus[]`, `runKinds?: ("flow" \| "agent" \| "scratch")[]`), normalized (deduped + sorted, empty axes omitted so filterless rows serialize identically as `{ kinds }`). Pure matcher `evaluateAgentEventFilter` (and boolean wrapper `matchesAgentEventFilter`) enforces **AND across axes, OR within each axis, fail-closed when context lacks a filtered attribute**. In both project (`triggers.ts`) and company (`company-event-dispatch.ts`) dispatchers, a non-matching filter skips **before** claiming telemetry or taking deterministic fan-out ownership so sibling bindings still fire. `projectSourceContentDigest`, `captureTriggerBindingSnapshot`, and DB triggers include `eventFilters` when present while preserving exact legacy SHA-256 digests for filterless rows. |
| **RSF-16** | Package `recommended` Schedules Compatibility | `web/lib/agents/definition.ts` (`recommendedSchema`) supports `cron`, `events`, optional `eventFilters`, and `mention`. In `AttachEditModal`: package-prefilled `recommended.cron` (standard OR complex) and `recommended.events`/`eventFilters` open cleanly without mutation, display a *"Package recommended"* indicator when matching, and offer 1-click *"Restore recommended"* when customized/removed. In Flow Studio `FrontmatterArtifactEditor`: `recommended.cron` uses `<CronScheduleBuilder variant="compact" allowClear showTimezone />`, `recommended.events` + `eventFilters` uses `<EventTriggerPicker />` constrained to `AGENT_TRIGGER_EVENT_KINDS` (fixing the bug that offered all 35 `DOMAIN_EVENT_KINDS`, while leniently displaying legacy unknown tokens with a warning), and `editRecommended` preserves sibling keys (`branch_base`, `executionPolicy`, etc.). Read-only `AgentView` and `AgentsAttachPanel` show human summaries alongside raw tokens. |
| **RSF-17** | Unified `EventTriggerPicker` Component | Pure catalog `web/lib/domain-events/event-catalog.ts` categorizes 100% of `AGENT_TRIGGER_EVENT_KINDS` (enforced by exhaustive unit test) into 4 groups (*Tasks*, *Run outcomes & failures*, *Review & rework*, *Human attention & operations*) with quick bundles (*Tasks & triage*, *Failures*, *Review*, *Needs attention*). `web/components/schedules/event-trigger-picker.tsx` renders grouped EN/RU titles + descriptions + mono tokens, search filter, selected chips bar, quick bundles, *"Use package recommended"* button, lenient unknown-token warning, and a collapsible structured filter editor (`flowIds`, `actorTypes`, `causes`, `taskStatuses`, `runKinds` — showing only axes relevant to the selected event kinds + available project flows). Reused in `AttachEditModal` and `FrontmatterArtifactEditor`, and parameterized by `allowedKinds` for company event forms (`COMPANY_AGENT_EVENT_KINDS`). |
| **RSF-18** | Project-Agent PATCH Limit & Contract | `PATCH /api/projects/{slug}/agents/{agentId}` raises `eventKinds` max from `16` → `32` (since `AGENT_TRIGGER_EVENT_KINDS` already has 19 kinds), accepts optional validated `eventFilters` on `triggerType: "event"` (refusing any `eventFilters` property — including explicit `null` — on `cron` and `mention` with `422 CONFIG`), compares both `eventKinds` and `eventFilters` during schedule reconciliation, and exposes `eventFilters` in `scheduleToView` and `web.openapi.yaml`. |

---

## DB Schema & Migration Assessment (Explicit SDD Proof)

| Table / Lineage | Audit Result | Migration Needed? | Rationale, Upgrade Safety & Compatibility Proof |
| --- | --- | --- | --- |
| `run_schedules` (main lineage) | `name text NOT NULL`, `cron_expr`, `timezone`, `overlap_policy`, `queue_one_pending`, `queued_fire_at`, `runner_id`, `enabled`, `next_fire_at` + all 4 indexes already exist. | **No** | Keeping `name NOT NULL` with server-derived `tasks.title` default avoids nullable-column churn across `/admin/scheduler`, `ScheduleDTO`, and `AutomationRow`. |
| `scheduled_task_launches` (main lineage) | All timing, timezone, DST disambiguation, idempotency, revision, and reservation columns/constraints already exist. | **No** | Unified Automations one-time create/edit reuses existing `/scheduled-launches` pipeline verbatim. |
| `agent_schedules`, `agent_trigger_attempts` & trigger functions (main lineage, next tag `0484`) | `event_match jsonb` currently typed `{ kinds: string[] }` with `CHECK ((trigger_type <> 'event') OR (event_match IS NOT NULL))`. Canonical SQL functions `guard_project_reviewed_trigger_insert()`, `project_event_retry_source_matches()`, `check_company_trigger_attempt_scope()`, and `company_event_retry_source()` currently compare `event_match->'kinds'` only. | **Yes — single additive forward migration `0484_agent_event_match_filters.sql`** | 1. Update Drizzle type `$type<AgentEventMatch>()` in `web/lib/db/schema.ts` (no column type change — stays `jsonb`). 2. Update `agent_schedules_event_shape_check` (requiring object `event_match` with optional non-empty object `filters`, keeping `kinds` array check in runtime dispatchers for `IT-CBS-04` corruption qualification) and `agent_trigger_attempt_shape_check` (permitting optional non-empty object `eventFilters` on project v3 / company v2 `event` snapshots). 3. Update `guard_project_reviewed_trigger_insert()`, `project_event_retry_source_matches()`, `check_company_trigger_attempt_scope()`, and `company_event_retry_source()` to compare `COALESCE(binding_snapshot->'eventFilters', 'null'::jsonb)` against `COALESCE(source.event_match->'filters', 'null'::jsonb)` — existing filterless rows evaluate `NULL = NULL` (100% compatible). 4. Regenerate canonical SQL & verify `db:erd --check` + `migration-journal-integrity.test.ts` + populated-predecessor upgrade test. |

---

## API & Package Contract Deltas (Authored in Phase 0)

1. **`docs/decisions/adr-239.md` (NEW ADR + `docs/decisions.md` index entry):** Structured Event Match Filters (`event_match.filters`) and Package-Recommended Automation Compatibility. (Recheck next available ADR number on branch before committing.)
2. **`GET /api/projects/{slug}/schedules/{scheduleId}` (NEW):** `readBoard`, auth-first, project-scoped bare `404`, returns `{ schedule: ScheduleDTO }`.
3. **`POST /api/projects/{slug}/schedules` & `PATCH /api/projects/{slug}/schedules/{scheduleId}` (AMENDED):**
   - Strict auth-first ordering before JSON parse (`401`/`403`/`409` precede `400 CONFIG`).
   - `PostScheduleBody.name` optional/nullable/blank-tolerant (server derives from `tasks.title`).
   - `PatchScheduleBody.name` nullable/blank-clearable (re-derives from `tasks.title`).
4. **`GET /api/projects/{slug}/automations` & `GET .../automations/{kind}/{automationId}` (AMENDED):**
   - `RecurringTaskScheduleAutomationRow` adds `overlapPolicy`, `queueOnePending`, `queuedFireAt`.
   - `AgentEventAutomationRow` adds optional `eventFilters` (or safe summary metadata) aligned with `web.openapi.yaml`.
5. **`PATCH /api/projects/{slug}/agents/{agentId}` & `GET /api/projects/{slug}/agents` (AMENDED):**
   - `schedules[].eventKinds` maxItems raised `16` → `32`.
   - `schedules[].eventFilters` optional `AgentEventMatchFilters` on `triggerType: "event"` (refused on `cron`/`mention`).
6. **`maister-agents/<stem>.md` frontmatter (`recommended`) (AMENDED):**
   - Optional `recommended.eventFilters` validated with identical `agentEventMatchFiltersSchema` (refused unless `recommended.events` is non-empty).

---

## TDD Execution Protocol & Non-Overlapping Test-Layer Matrix

Every implementation task follows strict **RED → GREEN → REFACTOR**:
1. **RED:** Write focused failing tests asserting the task's exact `RSF-*` acceptance criteria and edge cases; run the task's vitest/playwright lane and confirm expected failure before writing production code.
2. **GREEN:** Implement minimal, clean SOLID/KISS/DRY production code to make all RED tests pass without breaking any existing test.
3. **REFACTOR:** Eliminate duplication, verify strict typing (`no any`), verify client/server import boundaries, and re-run the lane to confirm green.

| Test Lane | Owned Responsibilities (`RSF-*`) | Explicitly NOT Duplicated Here |
| --- | --- | --- |
| **Pure Unit** (`vitest --project unit`) | `cron-builder.ts` bidirectional parse/build + `croner` parity across DST/DOM+DOW/names/leap/impossible (`RSF-01`); `timezones.ts` (`RSF-06`); `draft.ts` (`RSF-09`); `event-match.ts` filter schema normalization & AND/OR/fail-closed matching (`RSF-15`); `event-catalog.ts` 100% exhaustive coverage of `AGENT_TRIGGER_EVENT_KINDS` (`RSF-17`); `definition.ts` `recommended.eventFilters` parsing (`RSF-16`); `i18n-client-namespaces.test.ts` (`RSF-13`). | No HTTP, no DB, no React DOM. |
| **Route Unit** (`vitest --project unit`) | `/schedules*` auth-first (`401`/`403` before `400`), `GET/{id}` IDOR `404`, optional/clearable `name` (`RSF-02`, `RSF-03`); `PATCH /agents/[agentId]` `eventKinds` > 16 (19 allowed), `eventFilters` validation & refusal on `cron`/`mention` (`RSF-18`). | No real Postgres transactions. |
| **Postgres Integration** (`vitest --project integration`) | `run-schedules/service.integration.test.ts` optional/clearable `name` (`RSF-02`, `RSF-03`); `automations-list.integration.test.ts` recurring telemetry + cursor parity (`RSF-04`); `triggers.integration.test.ts` & `company-agent-context.integration.test.ts` real-DB `event_match.filters` dispatch, non-matching skip before owner claim/suppression, `projectSourceContentDigest` legacy preservation + filter change invalidation, `0484` migration upgrade proof on populated filterless predecessor (`RSF-05`, `RSF-15`). | No UI rendering. |
| **Component DOM** (`vitest --project unit`, `jsdom`) | `TimezoneCombobox` (`RSF-06`); `CronScheduleBuilder` full+compact (`RSF-07`); `OneTimeScheduleFields` + conditional DST (`RSF-08`); `EventTriggerPicker` categories/bundles/search/filters/recommended/lenient unknown (`RSF-17`); `AutomationScheduleModal` (`RSF-09`); `AutomationsPanel` unified actions & C12 (`RSF-10`); `LaunchPopover` (`RSF-11`); `AttachEditModal` (`recommended.cron`/`events`/`eventFilters` prefill, restore & compact builders) (`RSF-12`, `RSF-16`); `FrontmatterArtifactEditor` Studio `recommended` cron+events+bugfix 35→19 (`RSF-16`); `StandInspectionScheduleForm` (`RSF-12`). | No duplicate cron math or DB filter tests. |
| **Playwright E2E** (`pnpm --filter maister-web test:e2e`) | `run-schedules.spec.ts` (unified Automations create via visual builder with optional blank name + custom `Cron` tab, no duplicate table, pause/resume/trigger-now/edit/delete) and `project-automations.spec.ts` (one-time create from `LaunchPopover` and unified Automations modal, hidden DST, modal edit, cancel, tab filters) (`RSF-09`–`RSF-11`, `RSF-14`). | No exhaustive unit permutations. |

---

## Commit Plan
- **Commit 1** (after Task 1): `docs(schedules): add ADR-239 and SDD contracts for unified schedules, package recommendations, and event match filters`
- **Commit 2** (after Tasks 2–5): `feat(schedules): add cron builder, auth-first schedule item GET, optional name fallback, and structured event_match.filters (0484)`
- **Commit 3** (after Tasks 6–8): `feat(automations): add shared schedule and event UI primitives and unify project automations tab and modal`
- **Commit 4** (after Tasks 9–13): `feat(schedules): adopt shared schedule and event controls across launch popover, agents, Studio, and stands with full verification`

---

## Tasks

### Phase 0: SDD Specifications, ADR-239 & Governing Contracts

- [x] **Task 1: Author ADR-239 and SDD amendments to OpenAPI, system analytics, and screen contracts (`RSF-01`..`RSF-18`)**
  - **Deliverable:** Author/amend all governing specifications *before* implementation:
    - `docs/decisions/adr-239.md` + index entry in `docs/decisions.md`: ADR-239 — Structured `event_match.filters` on `agent_schedules`, backward-compatible digest/trigger enforcement, and unified schedule/event UI & package `recommended` compatibility.
    - `docs/api/web.openapi.yaml`:
      - Add `GET /api/projects/{slug}/schedules/{scheduleId}` (`operationId: getProjectSchedule`, `readBoard`, 200/401/403/404/409).
      - Update `GET /api/projects/{slug}/schedules` stale `(Designed)` tag to `(Implemented)`.
      - Amend `PostScheduleBody` (`name` optional/nullable/blank-tolerant) and `PatchScheduleBody` (`name` nullable/clearable), documenting auth-first ordering and `tasks.title` default derivation.
      - Add `overlapPolicy`, `queueOnePending`, `queuedFireAt` to `RecurringTaskScheduleAutomationRow`; add optional `eventFilters` to `AgentEventAutomationRow`.
      - Add `AgentEventMatchFilters` schema (`flowIds`, `actorTypes`, `causes`, `taskStatuses`, `runKinds`) to `PATCH /api/projects/{slug}/agents/{agentId}` and raise `eventKinds` `maxItems` from `16` to `32`.
    - `docs/system-analytics/run-schedules.md`, `docs/system-analytics/project-automations.md`, and `docs/system-analytics/agents.md`:
      - Document optional `name` SET/CLEAR/RE-SET, auth-first ordering, `GET .../schedules/{id}`, `croner` single-import invariant with pure client preview parity, structured `event_match.filters` AND/OR/fail-closed dispatch & review-digest semantics, and DB migration proof (`0484` for `agent_schedules` only; zero migration for `run_schedules` / `scheduled_task_launches`).
    - `docs/screens/projects/project-automations.md`, `docs/screens/projects/project-settings-agents.md` (if present — check index), and `docs/screens/components.md`:
      - Lock Variant A unified modal, single Automations list, `TimezoneCombobox`, `CronScheduleBuilder` (`full` | `compact`), `OneTimeScheduleFields`, and `EventTriggerPicker`.
  - **Verification (Phase 0 gate):** Run `pnpm validate:docs` and `pnpm validate:contracts` before starting Phase 1.
  - **Logging requirements:** Record spec validation command outputs and exit codes; no runtime logs in docs-only task.
  - **Files:** `docs/decisions/adr-239.md`, `docs/decisions.md`, `docs/api/web.openapi.yaml`, `docs/system-analytics/run-schedules.md`, `docs/system-analytics/project-automations.md`, `docs/system-analytics/agents.md`, `docs/screens/projects/project-automations.md`, `docs/screens/components.md`
<!-- Commit checkpoint: task 1 -->

### Phase 1: Pure Domain Helpers, DB Migration `0484` & Backend Contracts (TDD)

- [x] **Task 2: TDD pure client-safe `cron-builder`, `timezones`, `draft`, `event-match`, and `event-catalog` (`RSF-01`, `RSF-06`, `RSF-09`, `RSF-15`, `RSF-17`)**
  - **RED:** Write failing unit tests first:
    - `web/lib/run-schedules/__tests__/cron-builder.test.ts`: bidirectional parse/build (`interval`, `daily`, `weekly`, `monthly`, exotic `cron` preserved verbatim); `deriveDefaultScheduleName` (from `taskTitle` only, ≤ 120 chars, fallback `"Scheduled run"`, never embeds `cronExpr`); **parity matrix** asserting `previewCronSchedule(...).runs[0]` matches `web/lib/run-schedules/cron.ts`'s `nextFireAt(...)` across presets, `*/15 9-18 * * 1-5`, `0 9,18 * * *`, `0 9 1 1,4,7,10 *`, `0 9 * * 7`, `0 9 * * MON-FRI`, DOM+DOW OR-semantics (`0 9 15 * 1`), leap day (`0 0 29 2 *`), spring-forward (`2026-03-29` `Europe/Berlin`), fall-back (`2026-10-25` `Europe/Berlin`), plus invalid field index, invalid timezone, too-frequent warning, and impossible date (`0 0 31 2 *`) bounded refusal.
    - `web/lib/run-schedules/__tests__/timezones.test.ts`: browser zone + `UTC` pinned first without duplicates, UTC offset formatting, case-insensitive filtering.
    - `web/lib/scheduled-launches/__tests__/draft.test.ts`: `buildScheduledLaunchBody` normalization and `stableDraftIdempotencyKey` (stable across retries of identical draft, rotated when inputs change).
    - `web/lib/agents/__tests__/event-match.test.ts`: `normalizeAgentEventMatch` (dedupes/sorts `kinds` and filter arrays, omits empty filter axes so empty filters normalize to `{ kinds }` without a `filters` key), rejects unknown keys / invalid tokens / oversize arrays, `matchesAgentEventFilter` (empty filters match all; AND across axes; OR within axis; fail-closed when context lacks `flowId`/`taskStatus`/`runKind`/`cause`).
    - `web/lib/domain-events/__tests__/event-catalog.test.ts`: asserts 100% exhaustive 1:1 membership between `AGENT_EVENT_CATALOG` and `AGENT_TRIGGER_EVENT_KINDS` (zero missing, zero internal/platform-only leaks), valid category & relevant-filter-axes mapping, and valid bundle definitions.
  - **GREEN:** Implement pure, client-safe modules (no `server-only`, no `croner` import):
    - `web/lib/run-schedules/cron-builder.ts`
    - `web/lib/run-schedules/timezones.ts`
    - `web/lib/scheduled-launches/draft.ts`
    - `web/lib/agents/event-match.ts`
    - `web/lib/domain-events/event-catalog.ts`
  - **REFACTOR:** Keep parsers, matchers, and catalog tables single-responsibility and DRY; run all 5 pure unit test files.
  - **Logging requirements:** Dev/debug-gated helper (`process.env.NODE_ENV !== "production"` / `DEBUG`) logging `[cron-builder.parse]` raw-cron fallback (DEBUG), `[cron-builder.preview]` invalid expression `{ errorCode, fieldIndex }` (DEBUG), horizon exhaustion (WARN), and `[event-match]` filter rejection reason `{ kind, failedAxis }` (DEBUG). Zero secrets/prompts logged.
  - **Files:** `web/lib/run-schedules/cron-builder.ts`, `web/lib/run-schedules/timezones.ts`, `web/lib/scheduled-launches/draft.ts`, `web/lib/agents/event-match.ts`, `web/lib/domain-events/event-catalog.ts`, plus their 5 `__tests__/*.test.ts` files (depends on 1)

- [x] **Task 3: TDD `/api/projects/[slug]/schedules*` auth-first ordering, optional `name`, and `GET /{scheduleId}` (`RSF-02`, `RSF-03`, `RSF-05`)**
  - **RED:** Write failing tests first:
    - `web/app/api/projects/[slug]/schedules/__tests__/routes.test.ts`: `GET/{id}` 200/401/403/404(IDOR)/409; auth-first `401`/`403` before `400` on malformed `POST`/`PATCH`; omitted/`null`/`""` `name` on `POST`; `""`/`null` clearable `name` on `PATCH`.
    - `web/lib/run-schedules/__tests__/service.integration.test.ts` (real Postgres): omitted/blank `name` derives `tasks.title` (≤ 120 chars, no `cronExpr` embedded); `PATCH` `name: null`/`""` re-derives from `tasks.title`; later `cronExpr`-only `PATCH` preserves `name`; `getProjectScheduleDTO` project scoping.
  - **GREEN:** Update `web/lib/run-schedules/service.ts`, `web/app/api/projects/[slug]/schedules/route.ts`, and `web/app/api/projects/[slug]/schedules/[scheduleId]/route.ts`.
  - **REFACTOR:** Share route auth+project prelude helper; verify both unit and Postgres integration suites pass.
  - **Logging requirements:** Existing `pino` loggers (`LOG_LEVEL`-driven): DEBUG `{ slug, scheduleId?, hasCustomName }`, INFO `{ scheduleId, projectId, action, derivedNameUsed }`, DEBUG on `GET/{id}` hit/404, WARN/ERROR via `errorResponse`.
  - **Files:** `web/lib/run-schedules/service.ts`, `web/app/api/projects/[slug]/schedules/route.ts`, `web/app/api/projects/[slug]/schedules/[scheduleId]/route.ts`, `web/app/api/projects/[slug]/schedules/__tests__/routes.test.ts`, `web/lib/run-schedules/__tests__/service.integration.test.ts` (depends on 1, 2)

- [x] **Task 4: TDD forward DB migration `0484` + backend `event_match.filters`, package `recommended.eventFilters`, and agent PATCH/dispatcher wiring (`RSF-05`, `RSF-15`, `RSF-16`, `RSF-18`)**
  - **RED:** Write failing tests first:
    - `web/lib/agents/__tests__/definition-recommended-filters.test.ts` (pure unit): `agentDefinitionFrontmatterSchema` accepts valid `recommended.eventFilters` when `recommended.events` is present, refuses `eventFilters` without `events`, refuses unknown filter keys.
    - `web/app/api/projects/[slug]/agents/__tests__/agent-schedules-route.test.ts` (route unit): `PATCH /api/projects/{slug}/agents/{agentId}` accepts all 19 `AGENT_TRIGGER_EVENT_KINDS` (`max 32`) + valid `eventFilters` on `event` rows, refuses `eventFilters` on `cron`/`mention` with `422 CONFIG`.
    - `web/lib/agents/__tests__/triggers.integration.test.ts` & `web/lib/db/__tests__/migration-0484-event-match-filters.integration.test.ts` (real Postgres):
      - Populated predecessor upgrade proof: existing filterless `{ kinds }` rows and reviewed bindings survive `0484` untouched with identical `projectSourceContentDigest` SHA-256!
      - Filtered project event binding (`filters: { flowIds: [flowA], causes: ["budget_breach"] }`) fires when matching, skips cleanly when non-matching **without claiming telemetry or suppressing a matching sibling binding** (fan-out ownership test!).
      - Changing `eventFilters` on a reviewed binding updates `projectSourceContentDigest` and is enforced by `guard_project_reviewed_trigger_insert()` & `project_event_retry_source_matches()`.
      - Company event binding with `eventFilters` obeys identical matcher semantics in `company-event-dispatch.ts`.
      - `migration-journal-integrity.test.ts` passes.
  - **GREEN:**
    - Update `web/lib/db/schema.ts` (`eventMatch` type `$type<AgentEventMatch>()` + backward-compatible `event_match` CHECK) and create forward migration `web/lib/db/migrations/0484_agent_event_match_filters.sql` updating `guard_project_reviewed_trigger_insert()` and `project_event_retry_source_matches()`; update canonical SQL (`pnpm --filter maister-web db:canonical-sql`) and Drizzle journal/snapshot.
    - Update `web/lib/agents/definition.ts` (`recommended.eventFilters`), `web/lib/agents/project-source-review.ts` (include `eventFilters` in digest ONLY when present so legacy digest stays byte-identical), `web/lib/agents/trigger-attempt-types.ts` & `trigger-binding-snapshot.ts` (carry optional `eventFilters`), `web/lib/agents/project-links.ts` (validate, reconcile, and return `eventFilters`), `web/app/api/projects/[slug]/agents/[agentId]/route.ts` (`max(32)` + `eventFilters`), `web/lib/agents/triggers.ts` & `web/lib/agents/company-event-dispatch.ts` (load minimal context `flowId`/`runKind`/`taskStatus` once per event + evaluate `matchesAgentEventFilter` before claim/owner selection).
  - **REFACTOR:** Keep context lookup hoisted per event outside the per-schedule loop (avoid N+1 queries!); verify unit + Postgres integration + `db:erd --check` + `migration-journal-integrity.test.ts` are green.
  - **Logging requirements:** `pino` loggers (`agent-triggers`, `company-event-dispatch`, `project-links`): DEBUG `{ scheduleId, eventId, kind, matched, failedAxis? }`, INFO on reconciliation update when `eventFilters` changes (`{ projectId, agentId, scheduleId }`), WARN on invalid stored `event_match` (`CONFIG` refusal). Never log event prompt text or secrets.
  - **Files:** `web/lib/db/schema.ts`, `web/lib/db/migrations/0484_agent_event_match_filters.sql`, `web/lib/db/migrations/meta/*`, `web/lib/db/canonical/guard_project_reviewed_trigger_insert.sql`, `web/lib/db/canonical/project_event_retry_source_matches.sql`, `web/lib/db/canonical/check_company_trigger_attempt_scope.sql`, `web/lib/db/canonical/company_event_retry_source.sql`, `web/lib/agents/definition.ts`, `web/lib/agents/project-source-review.ts`, `web/lib/agents/trigger-attempt-types.ts`, `web/lib/agents/trigger-binding-snapshot.ts`, `web/lib/agents/project-links.ts`, `web/lib/agents/company-schedule-types.ts`, `web/lib/agents/company-event-schedules.ts`, `web/app/api/projects/[slug]/agents/[agentId]/route.ts`, `web/lib/agents/triggers.ts`, `web/lib/agents/company-event-dispatch.ts`, plus the unit & integration test files above (depends on 1, 2)

- [x] **Task 5: TDD additive recurring telemetry & event filter projection in `listProjectAutomations` (`RSF-04`, `RSF-15`)**
  - **RED:** Extend `web/lib/scheduled-launches/__tests__/automations-list.integration.test.ts` (real Postgres) asserting `recurring_task_schedule` rows include `overlapPolicy`, `queueOnePending`, `queuedFireAt` and `agent_event` rows include `eventFilters` (when set), without altering sort order, cursor v2 pagination, or C12 disclosure behavior.
  - **GREEN:** Select `overlapPolicy`, `queueOnePending`, `queuedFireAt` in `recurringQuery` and project `eventFilters` from `agentSchedules.eventMatch?.filters ?? null` in `web/lib/scheduled-launches/queries.ts` (zero extra joins).
  - **REFACTOR:** Tighten `AutomationRow` TypeScript union to match `web.openapi.yaml`; verify `automations-list.integration.test.ts` passes.
  - **Logging requirements:** DEBUG projection counts `{ projectId, kind, count }` without sensitive fields.
  - **Files:** `web/lib/scheduled-launches/queries.ts`, `web/lib/scheduled-launches/__tests__/automations-list.integration.test.ts` (depends on 1, 4)
<!-- Commit checkpoint: tasks 2-5 -->

### Phase 2: Shared Reusable Schedule & Event UI Primitives + EN/RU i18n (TDD)

- [x] **Task 6: TDD EN/RU localization (`scheduleBuilder`) + `TimezoneCombobox`, `CronScheduleBuilder`, `OneTimeScheduleFields`, and `EventTriggerPicker` (`RSF-06`, `RSF-07`, `RSF-08`, `RSF-13`, `RSF-17`)**
  - **RED:** Write failing component tests first:
    - `web/components/schedules/__tests__/timezone-combobox.test.ts`: pinned browser zone + `UTC`, search filtering by zone/city/offset, `onChange`, `readOnly`, hidden `<input name>` sync.
    - `web/components/schedules/__tests__/cron-schedule-builder.test.ts`:
      - `variant="full"` (Variant A): rhythm tabs (`Interval`, `Daily`, `Weekly`, `Monthly`, `Cron`), weekday pills, power-user cron templates, live localized summary + 3 next fires, exotic cron (`0 9,18 * 1-6 1-5`) opens verbatim in `Cron` tab without silent overwrite, inline field error & too-frequent warning.
      - `variant="compact"`: quick chips + inline controls + 1-click Cron editor disclosure + timezone combobox + `allowClear` + `readOnly` + optional hidden `<input name>`.
    - `web/components/schedules/__tests__/one-time-schedule-fields.test.ts`: quick chips in selected timezone, Date+Time ↔ `YYYY-MM-DDTHH:mm`, live UTC preview + 60s tick note, **conditional DST hidden for unambiguous times and shown with both UTC offsets when ambiguous (`2026-10-25T02:30` `Europe/Berlin`)**, nonexistent spring-forward alert.
    - `web/components/schedules/__tests__/event-trigger-picker.test.ts`: renders 4 localized categories with EN/RU descriptions + mono tokens, search filter narrows events, quick bundles toggle expected sets, selected chips remove items, *"Use package recommended"* restores `recommendedEvents`/`recommendedFilters`, leniently shows unexpected legacy token with warning badge, collapsible structured filter editor toggles `actorTypes`/`flowIds`/`causes`/`taskStatuses`/`runKinds` (filtering axes relevant to selected events) and emits normalized `AgentEventMatchFilters | undefined`.
    - Run `web/lib/__tests__/i18n-client-namespaces.test.ts` confirming `"scheduleBuilder"` registration and EN/RU key parity.
  - **GREEN:**
    - Add EN/RU `"scheduleBuilder"` messages (including all 19 event titles/descriptions/categories, filter labels, bundles, cron summaries, DST prompt) to `web/messages/en.json` and `web/messages/ru.json`; add `"scheduleBuilder"` to `web/i18n/client-namespaces.ts`.
    - Implement `web/components/schedules/cron-summary-text.ts`, `timezone-combobox.tsx`, `cron-schedule-builder.tsx`, `one-time-schedule-fields.tsx`, and `event-trigger-picker.tsx` using HeroUI wrappers and Forest semantic tokens.
  - **REFACTOR:** Keep summary formatting pure & shared across builders and table rows (DRY); verify all 5 test files pass cleanly.
  - **Logging requirements:** Dev/debug logger (`scheduleUiDebug`) emitting DEBUG on mode/tab switches, preset/bundle clicks, filter updates, invalid cron states (`{ fieldIndex, errorCode }`), and DST ambiguity detection (`{ timezone, isAmbiguous }`), silent in production unless `DEBUG` enabled.
  - **Files:** `web/messages/en.json`, `web/messages/ru.json`, `web/i18n/client-namespaces.ts`, `web/components/schedules/cron-summary-text.ts`, `web/components/schedules/timezone-combobox.tsx`, `web/components/schedules/cron-schedule-builder.tsx`, `web/components/schedules/one-time-schedule-fields.tsx`, `web/components/schedules/event-trigger-picker.tsx`, plus the 4 component test files above (depends on 1, 2)

### Phase 3: Unified Project Automations Tab & Variant A Modal (TDD)

- [x] **Task 7: TDD unified `AutomationScheduleModal` (Variant A — One-time & Recurring create/edit) (`RSF-09`)**
  - **RED:** Write failing DOM tests in `web/components/schedules/__tests__/automation-schedule-modal.test.ts` (and compatibility checks in `schedule-edit-modal.test.ts`):
    - Create mode segmented `One-time` | `Recurring` switch (`initialMode` respected); `canLaunchRun=false` disables `One-time` with localized reason while `Recurring` stays usable.
    - Recurring create: submits cleanly with **blank optional Name**, keeps Advanced options collapsed by default; recurring edit locks mode, auto-expands Advanced if non-default values are set, sends minimal `buildSchedulePatch` (including `name: null` when cleared), supports Delete via `ConfirmDeleteDialog` with busy lock.
    - One-time create: fetches `/api/runs/launch-options?taskId=...`, blocks submit with clear alert when task is unconfigured / `flowPublicationRequired` / non-launchable, sends `POST .../scheduled-launches` with stable `Idempotency-Key` (replayed on retry, rotated on change) and omits `disambiguation` when unambiguous.
    - One-time edit: sends `PATCH .../scheduled-launches/{id}` with quoted `If-Match` ETag; on `409 CONFLICT` surfaces localized stale-revision error and refreshes.
  - **GREEN:** Implement `web/components/schedules/automation-schedule-modal.tsx` and update `schedule-edit-modal.tsx` as clean compatibility adapter/re-export.
  - **REFACTOR:** Extract pure patch/preflight helpers from component state (SOLID); verify DOM tests pass.
  - **Logging requirements:** Client debug logger (`DEBUG`/`WARN`/`ERROR`) for modal lifecycle (`open`, `modeSwitch`, `launchOptionsFetch`, `submitStart`, `submitOk`, `submitRefused`, `deleteConfirm`) with `{ mode, isCreate, slug, taskId, entityId?, status? }`, zero prompts/secrets.
  - **Files:** `web/components/schedules/automation-schedule-modal.tsx`, `web/components/schedules/schedule-edit-modal.tsx`, `web/components/schedules/__tests__/automation-schedule-modal.test.ts`, `web/components/schedules/__tests__/schedule-edit-modal.test.ts` (depends on 2, 3, 6)

- [x] **Task 8: TDD unified `AutomationsPanel` & retire duplicate `SchedulesPanel` (`RSF-04`, `RSF-10`)**
  - **RED:** Extend `web/components/automations/__tests__/automations-panel.dom.test.ts` with failing tests verifying:
    - Primary create button (`canManage=true`, hidden when `false`) opens `AutomationScheduleModal` (`initialMode="one_time"` on One-time tab, else `"recurring"`).
    - Recurring rows render human cron summary + mono cron, timezone, overlap policy chip, `queuedCatchUp` badge (`queueOnePending=true`), state, next fire, last outcome/error, and inline actions (`Pause/Resume` → `PATCH .../schedules/{id}`, `Trigger now` → `POST .../trigger` + `role="status"` banner, `Edit` → `GET .../schedules/{id}` → modal edit, working on rows loaded via `Load more`).
    - One-time rows click `Edit` → `GET .../scheduled-launches/{id}` → modal edit (zero inline amber `<form>`).
    - Agent rows show human cron summary (for `agent_cron`) and localized event labels + filter count chip (for `agent_event`), linking to `?tab=agents` with **no** `Run now`.
    - C12 resilience when `initialPage === null`.
  - **GREEN:**
    - Update `web/components/automations/automations-panel.tsx` and `web/app/(app)/projects/[slug]/page.tsx` (remove duplicate `<SchedulesPanel>` child; pass `tasks` and `canLaunchRun`).
    - Update `web/components/admin/scheduler-run-schedules-overview.tsx` (read-only) to show shared human cron summary beside mono cron.
    - Retire dead `schedules-panel.tsx`, `schedules-table.tsx`, and superseded `schedules-table.test.ts` once zero imports remain (retaining `presets.ts` only if referenced, else removing).
  - **REFACTOR:** Decompose `OneTimeAutomationRow`, `RecurringAutomationRow`, and `AgentAutomationRow` subcomponents (SOLID/KISS); verify DOM and admin overview tests pass.
  - **Logging requirements:** Log panel actions (`createOpen`, `editHydrate`, `toggleEnabled`, `triggerNow`, `cancelOneTime`, `runNowOneTime`, `loadMore`) at DEBUG/WARN/ERROR with `{ slug, rowType, rowId, action, status?, outcome? }`.
  - **Files:** `web/components/automations/automations-panel.tsx`, `web/app/(app)/projects/[slug]/page.tsx`, `web/components/automations/__tests__/automations-panel.dom.test.ts`, `web/components/admin/scheduler-run-schedules-overview.tsx`, `web/components/admin/__tests__/scheduler-run-schedules-overview.test.ts`, `web/components/schedules/schedules-panel.tsx`, `web/components/schedules/schedules-table.tsx`, `web/components/schedules/__tests__/schedules-table.test.ts` (depends on 3, 5, 6, 7)
<!-- Commit checkpoint: tasks 6-8 -->

### Phase 4: Reuse & Unification Across Launch Popover, Agents, Flow Studio & Stands (TDD)

- [x] **Task 9: TDD `LaunchPopover` upgrade using `OneTimeScheduleFields` & `draft.ts` (`RSF-11`)**
  - **RED:** Update `web/components/board/__tests__/launch-popover.dom.test.ts` asserting `OneTimeScheduleFields` rendering, conditional DST (hidden when unambiguous, shown when ambiguous), corrected button hierarchy (`Confirm schedule` = `primary`, `Back to immediate launch` = `secondary`), and shared `buildScheduledLaunchBody` + stable `Idempotency-Key`.
  - **GREEN:** Refactor `web/components/board/launch-popover.tsx` to use `<OneTimeScheduleFields compact />` and `web/lib/scheduled-launches/draft.ts`, fixing footer button variants while preserving default-host notice and `flowRunnerDraft`/`flowPublicationRequired` guards.
  - **REFACTOR:** Remove duplicated inline scheduling payload/DST markup from `launch-popover.tsx` (DRY); verify `launch-popover.dom.test.ts` passes.
  - **Logging requirements:** DEBUG/ERROR on schedule-mode toggle, DST ambiguity appearance, and `POST .../scheduled-launches` response status (`{ taskId, timezone, isAmbiguous, status? }`).
  - **Files:** `web/components/board/launch-popover.tsx`, `web/components/board/__tests__/launch-popover.dom.test.ts` (depends on 2, 6)

- [x] **Task 10: TDD `AttachEditModal`, `AgentsAttachPanel`, `ProjectAgentsPanel`, and `FrontmatterArtifactEditor` (Flow Studio) — Package `recommended` + `CronScheduleBuilder` + `EventTriggerPicker` (`RSF-12`, `RSF-16`, `RSF-17`, `RSF-18`)**
  - **RED:** Write failing DOM tests first:
    - `web/components/board/panels/__tests__/agents-attach-schedule-builder.dom.test.ts`:
      - Package-prefilled `recommended.cron` (both simple like `0 9 * * 1-5` and complex like `0 2,14 * * 1-5`) opens cleanly in `<CronScheduleBuilder variant="compact" showTimezone />` with *"Package recommended"* badge; modifying and clicking *"Restore recommended"* resets cleanly.
      - Invalid cron blocks Save with inline feedback.
      - Event trigger cards render `<EventTriggerPicker />` with categories, EN/RU labels, quick bundles, `recommended.events`/`eventFilters` prefill & restore, and structured filter editor (`flowIds`, `actorTypes`, `causes`, `taskStatuses`, `runKinds`) submitting exact `eventKinds` + `eventFilters` in `PATCH /api/projects/{slug}/agents/{agentId}`.
      - Preserves `mention` rows, `requestAtLaunch`, `reviewForAssignments`, `shareEventContext`, and `schedulesRevision`.
    - `web/components/flows/artifact-editors/__tests__/frontmatter-artifact-editor-schedules.dom.test.ts`:
      - `agent_definition` frontmatter renders `<CronScheduleBuilder variant="compact" allowClear showTimezone />` for `recommended.cron` and `<EventTriggerPicker />` restricted to `AGENT_TRIGGER_EVENT_KINDS` (19 valid kinds — **no internal projection events** like `knowledge.record_changed`!) with lenient warning badge if a draft already holds an unknown legacy token.
      - Editing `recommended.cron` / `recommended.events` / `recommended.eventFilters` serializes valid YAML frontmatter AND preserves sibling keys (`branch_base`, `executionPolicy`, `runner`, `mention`).
      - `readOnly={true}` renders inert controls without mutating content.
  - **GREEN:**
    - Update `web/components/board/panels/agents-attach-edit-modal.tsx`, `agents-attach-panel.tsx` (prefill `rec.eventFilters`, readable schedule summary in table), and `web/components/agents/project-agents-panel.tsx` (pass `eventFilters` and project flow choices for the filter picker).
    - Update `web/components/flows/artifact-editors/frontmatter-artifact-editor.tsx` (`CronScheduleBuilder` + `EventTriggerPicker` + fix `DOMAIN_EVENT_KINDS` → `AGENT_TRIGGER_EVENT_KINDS` + preserve sibling keys in `editRecommended`).
    - Update `web/components/studio/agent-view.tsx` (read-only) to show human cron summary and localized event labels alongside tokens.
  - **REFACTOR:** Confirm zero duplicated cron or event-catalog logic across Studio and project Settings (DRY); verify all attach & artifact-editor test suites pass.
  - **Logging requirements:** DEBUG/ERROR on cron/event row edits, recommended restore, validation state, and PATCH failure (`{ slug, agentId, scheduleCount, valid }`), never logging `requestAtLaunch` or prompt bodies.
  - **Files:** `web/components/board/panels/agents-attach-edit-modal.tsx`, `web/components/board/panels/agents-attach-panel.tsx`, `web/components/agents/project-agents-panel.tsx`, `web/components/flows/artifact-editors/frontmatter-artifact-editor.tsx`, `web/components/studio/agent-view.tsx`, `web/components/board/panels/__tests__/agents-attach-schedule-builder.dom.test.ts`, `web/components/flows/artifact-editors/__tests__/frontmatter-artifact-editor-schedules.dom.test.ts` (depends on 2, 4, 6)

- [x] **Task 11: TDD `StandInspectionScheduleForm` (Company Stand Inspections) adoption of compact `CronScheduleBuilder` (`RSF-12`)**
  - **RED:** Write failing DOM test in `web/components/specialist-assignments/__tests__/stand-inspection-schedule-form.dom.test.ts` asserting `<CronScheduleBuilder variant="compact" showTimezone />` rendering, visual & custom cron submission with exact company-scoped `createStandInspectionSchedule` payload + `idempotencyKey`, and inline refusal blocking submit on invalid cron.
  - **GREEN:** Replace raw `cron`/`timezone` `TextField`s in `web/components/specialist-assignments/stand-inspection-schedule-form.tsx` with controlled `<CronScheduleBuilder variant="compact" showTimezone />`, preserving company authority boundary and `DisableStandInspection`.
  - **REFACTOR:** Remove raw cron/timezone boilerplate and verify `web/components/specialist-assignments/__tests__/` passes.
  - **Logging requirements:** DEBUG/WARN on client validation refusal and action submission transitions (`{ companyId, specialistBindingId, state }`), never logging `requestAtLaunch`.
  - **Files:** `web/components/specialist-assignments/stand-inspection-schedule-form.tsx`, `web/components/specialist-assignments/__tests__/stand-inspection-schedule-form.dom.test.ts` (depends on 2, 6)

### Phase 5: E2E Browser Coverage & Full SDD Verification Gates

- [x] **Task 12: Update Playwright E2E specs for unified Automations & redesigned forms (`RSF-09`, `RSF-10`, `RSF-11`)**
  - **RED:** Update E2E specs to assert the new unified UX contracts:
    - `web/e2e/run-schedules.spec.ts` (`E2E-UIB-05`): verify single unified Automations list (no duplicate Schedules table), create recurring schedule via visual builder with **blank optional Name** (derived task-title name displayed) AND via `Cron` tab (`0 3 * * *`) + searchable `TimezoneCombobox` (`Europe/Moscow`), exercise inline `Pause` → `Resume` → `Trigger now` (`skipped_task_busy`) → `Edit` modal → `Delete`.
    - `web/e2e/project-automations.spec.ts` (`E2E-UIB-13`): exercise one-time scheduling from `LaunchPopover` (`OneTimeScheduleFields`, DST hidden for unambiguous time, primary `Confirm schedule`) AND directly from the unified Automations modal (`One-time` mode), modal edit (`If-Match`), overdue recovery, cancel, tab filters, and zero uncaught console errors.
  - **GREEN & REFACTOR:** Align any accessible labels / scoped visible `main` selectors and confirm both specs pass deterministically.
  - **Logging requirements:** Assert zero uncaught page errors; rely on Playwright traces and `web/e2e/web-server.ts` server logs.
  - **Files:** `web/e2e/run-schedules.spec.ts`, `web/e2e/project-automations.spec.ts` (depends on 8, 9)

- [x] **Task 13: Final SDD parity reconciliation & full validation gates (`RSF-01`..`RSF-18`)**
  - **Deliverable:**
    - Reconcile any final detail between implemented code and ADR-239 / OpenAPI / system analytics / screen docs.
    - Execute every required verification gate from this checkout and record exact command, revision, and pass evidence:
      1. Focused unit & DOM lane:
         `pnpm --filter maister-web test:unit lib/run-schedules/__tests__/cron-builder.test.ts lib/run-schedules/__tests__/timezones.test.ts lib/scheduled-launches/__tests__/draft.test.ts lib/agents/__tests__/event-match.test.ts lib/agents/__tests__/definition-recommended-filters.test.ts lib/domain-events/__tests__/event-catalog.test.ts app/api/projects/\[slug\]/schedules/__tests__/routes.test.ts app/api/projects/\[slug\]/agents/__tests__/agent-schedules-route.test.ts components/schedules components/automations components/board/__tests__/launch-popover.dom.test.ts components/board/panels/__tests__/agents-attach-schedule-builder.dom.test.ts components/flows/artifact-editors/__tests__/frontmatter-artifact-editor-schedules.dom.test.ts components/specialist-assignments/__tests__/stand-inspection-schedule-form.dom.test.ts lib/__tests__/i18n-client-namespaces.test.ts lib/db/__tests__/migration-journal-integrity.test.ts`
      2. Real Postgres integration lane:
         `pnpm --filter maister-web test:integration` (covering `lib/run-schedules/__tests__/service.integration.test.ts`, `lib/scheduled-launches/__tests__/automations-list.integration.test.ts`, `lib/agents/__tests__/triggers.integration.test.ts`, `lib/agents/__tests__/company-agent-context.integration.test.ts`, and `lib/db/__tests__/migration-0484-event-match-filters.integration.test.ts`)
      3. Typecheck, lint, ERD check, and production build (proves `server-only` vs client boundary):
         - `pnpm --filter maister-web typecheck`
         - `pnpm --filter maister-web lint`
         - `pnpm --filter maister-web db:erd --check`
         - `pnpm --filter maister-web build`
      4. Playwright browser E2E lane:
         `pnpm --filter maister-web test:e2e e2e/run-schedules.spec.ts e2e/project-automations.spec.ts`
      5. Repository contract & full documentation gates:
         - `pnpm validate:contracts`
         - `pnpm validate:docs:all`
  - **Logging requirements:** Record exact command exit statuses, exercised scopes, and any environmental caveats (never claim an unexercised gate).
  - **Files:** Final parity verification across `docs/decisions/adr-239.md`, `docs/decisions.md`, `docs/api/web.openapi.yaml`, `docs/system-analytics/*.md`, `docs/screens/**/*.md` (depends on 8, 9, 10, 11, 12)
<!-- Commit checkpoint: tasks 9-13 -->
