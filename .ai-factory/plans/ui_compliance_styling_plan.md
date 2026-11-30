# Implementation Plan: Per-Screen UI/UX Compliance & Styling Migration (B-Scope, B1–B17)

Branch: `ui_compliance_styling_plan`
Created: 2026-11-29
Refined: 2026-11-29 — SDD specification SSOT (`UIB-01`..`UIB-22`), Contract-Surface & System-Analytics Decision Record, strict per-task TDD (`RED → GREEN → Refactor`), Phase 0 primitive hardening (`ModalSurface` sizing/scroll, `Tabs` `disabled`, `CheckboxField` reconciliation, DRY `PopoverSurface`, shared E2E `SelectField` helper), exact 20-file E2E `.selectOption()` migration map, `B5`/`B11` splits, Re-plan Triggers, and CI-parity gates.
Prerequisite (Completed): A-Scope UI Primitives & Baseline Fixes (`A1–A15`, `.ai-factory/plans/feature-ui-cleanup.md`, `.ai-factory/specs/feature-ui-cleanup.md`)
Source Audit: `/tmp/maister-ui-audit/{r1-styling,r2-filters,live-ui,live-progress,progress,final-tasks-ru}.md` + direct post-A-scope codebase verification on `web/` HEAD

## Settings

- **Testing:** yes — strict TDD (`RED → GREEN → Refactor`) for every behavioral task (`Tasks 0a, 0c–0e, 1–17`): Node unit tests & mutation-proven static compliance guard (`*.test.ts`), jsdom interactive DOM tests (`*.dom.test.ts`) matching `web/vitest.workspace.ts` (never `*.test.tsx`), and targeted Playwright E2E regression checks per PR. Minimum overlap; zero trivial/tautological tests.
- **Logging:** standard — committed UI code MUST contain zero `console.*` statements (enforced by ESLint `no-console`); async loading, mutation feedback, and validation errors MUST surface accessibly via `aria-busy`, `role="status"`, `role="alert"`, `aria-live="polite"`, and the shared feedback toast provider (localized EN/RU copy only — never raw error codes, HTTP statuses, or server messages); live browser and jsdom runs require zero React/React-Aria/console warnings.
- **Docs:** yes — mandatory docs-first Phase 0 SDD freeze (`Designed`), per-PR updates to matching `docs/screens/*.md` and `docs/system-analytics/librarian-surface.md` (`LUI-05`), and Phase 5 as-built flip (`Implemented`) verified by grep sweep and `CI=true pnpm validate:docs:all`.
- **Delivery model:** one PR (or isolated commit checkpoint) per feature (`B14`, `B1`, `B2`..`B4`, `B16`..`B17`, `B5a`, `B5b`, `B6`..`B10`, `B11a`, `B11b`, `B12`, `B13`, `B15`), starting with the `web/CLAUDE.md` reference implementation (`B14` Admin) and shared shell (`B1`).

## Roadmap Linkage

Milestone: "none"
Rationale: Cross-cutting Web UI compliance and HeroUI wrapper adoption (B-scope, building on completed A-scope) is independent of the Stage C/D execution-host milestones in `.ai-factory/ROADMAP.md`.

---

## Contract-Surface Decision Record

Every platform contract surface is audited against the live repository before implementation so zero silent drift can occur:

| Surface | Decision | Exact Scope & CI Guard |
| --- | --- | --- |
| HTTP routes, Server Actions, request/response bodies, status codes (`docs/api/web.openapi.yaml`, `supervisor.openapi.yaml`) | **Unchanged** | Zero changes to `app/api/**`, Server Action signatures/payloads, or OpenAPI specs. Uncontrolled GET filter forms preserve exact `name="..."` query parameters and hidden `<input type="hidden">` elements. Guard: `CI=true pnpm validate:contracts`. |
| Browser & Supervisor SSE wire formats (`docs/api/async/*.asyncapi.yaml`) | **Unchanged** | Zero changes to SSE routes, payloads, or `EventSource` liveness semantics. Guard: `CI=true pnpm validate:contracts`. |
| DB schema, Drizzle migrations & ERDs (`web/lib/db/schema.ts`, `docs/database-schema.md`, `docs/db/*.md`, `docs/db/erd.dbml`) | **Unchanged (0 migrations)** | Zero schema, table, column, enum, index, or migration changes. Guard: `pnpm --filter maister-web db:erd --check` (inside `validate:docs:all`). |
| Error taxonomy (`web/lib/errors*.ts`, `docs/error-taxonomy.md`) | **Unchanged** | Zero new `MaisterError` codes; UI continues branching on existing `code` and rendering localized EN/RU copy inside `role="alert"` / shared toasts. |
| Runtime & deployment (`Dockerfile`, `compose*.yml`, `.env.example`, `web/package.json`) | **Unchanged** | Zero new env vars, config files, ports, mounts, sidecars, or npm dependencies (`@heroui/react@3.2.6`, `@heroicons/react`, `tailwind-variants@3.3.1` are already runtime dependencies). |
| i18n & ADR-225 (`web/i18n/client-namespaces.ts`, `web/messages/{en,ru}.json`) | **Exact-cover preserved** | Zero new client `useTranslations(...)` namespaces. RSC shell components (`UserMenu`, `LeftRail`, `RunnersReadinessRail`) resolve `"accountMenu"` and `"nav"` strings on the server and pass plain string props into thin client overlay leaves, keeping `CLIENT_NAMESPACES` exact. Guards: `i18n-parity.test.ts`, `i18n-client-namespaces.test.ts`. |
| System analytics (`docs/system-analytics/*.md`) | **Targeted drift fix (`LUI-05` only)** | Direct `rg` across `docs/system-analytics/` verified only one stale UI-hook reference: `docs/system-analytics/librarian-surface.md:142` (`LUI-05` currently cites `useModalFocusTrap`, whereas `librarian-panel.tsx` uses `useModalA11y` and `librarian-memory-dialog.tsx` moves to `ModalSurface` in `B10`). Update `LUI-05` in Task 13 (`B10`) so deleting `use-modal-focus-trap.ts` in Task 18 leaves zero stale analytics claims. Per `docs/CLAUDE.md` R7, reusable UI primitive rules live in `docs/screens/components.md` (no duplicate UI analytics file). |
| Architectural decisions (`docs/decisions.md`, `docs/decisions/adr-*.md`) | **Unchanged** | Follows ADR-001 (HeroUI v3), ADR-178, and ADR-225; no new ADR or supersession required. |
| Screens & Chrome docs (`docs/screens/*`, `web/CLAUDE.md`, `.ai-factory/rules/frontend.md`) | **Changed (docs-first → per-PR → as-built)** | Phase 0 updates `docs/screens/components.md` (`Designed`); each B-scope PR updates its matching `docs/screens/*.md` (including fixing stale `useModalFocusTrap` refs in `docs/screens/chrome/librarian-panel.md:88` and `docs/screens/projects/project-settings-agents.md:86`); Phase 5 flips all `Designed` tags to `Implemented` and syncs `web/CLAUDE.md` + `.ai-factory/rules/frontend.md`. Guard: `CI=true pnpm validate:docs:all`. |

---

## SDD Traceability Contract (`UIB-01`..`UIB-22`)

Before any production UI edits, **Task 0b** creates `.ai-factory/specs/ui-compliance-styling-b-scope.md` as the implementation SSOT for this branch. Requirement IDs use the `UIB-01`..`UIB-22` prefix — verified disjoint from every coverage group in `scripts/validate-requirement-coverage.mjs` (`CAT`, `CAP`, `HST`, `ASK`, `CBK`..`CBX`, `PKN`, `PKD`, `UX`, `CPC`, `OPA`, `OPR`, `OPL`, `APR`, `STG`, `ATN`, `NAV`, `NTF`) so CI coverage gates remain strictly green.

### Requirement Traceability Matrix (`UIB-01`..`UIB-22`)

| ID | Audit | Normative Requirement (MUST hold) | Owning Task(s) | Primary RED → GREEN Evidence | Spec / Screen / Analytics Doc |
| --- | --- | --- | --- | --- | --- |
| `UIB-01` | Guard | Mutation-proven static scanner (`b-scope-compliance.test.ts`) rejects bare `@heroui/react` `Button`/`Select`/`Input`/`TextArea`/`Checkbox`/`Switch`/`Modal`/`Chip`, raw `<button`/`<select`/`<textarea`/`<input type="checkbox"`, `text-white` on `bg-amber`/`bg-danger`, `useModalFocusTrap`, and `AutoCloseDetails` across every file listed in `MIGRATED_B_SCOPE_FILES`, using narrow call-site exemptions (never whole-file exemptions for migrated files). | Task 0a (extended Tasks 1–17) | `web/components/ui/__tests__/b-scope-compliance.test.ts` (mutation proofs + growing manifest) | `.ai-factory/specs/ui-compliance-styling-b-scope.md` |
| `UIB-02` | Primitives (`TextField`) | `TextField` supports `type="datetime-local" \| "date"`, numeric `min`/`max`/`step`, `inputRef`/`autoFocus`, and `startContent`/`endContent` adornment slots with focus-within amber/danger ring and linked `Label`/`FieldError` without regressing existing `TextField` callers. | Task 0c | `web/components/ui/__tests__/text-field.dom.test.ts` | `docs/screens/components.md` |
| `UIB-03` | Primitives (`ModalSurface`, `Tabs`, `CheckboxField`, `PopoverSurface`) | `ModalSurface` exposes `size: "sm" \| "md" \| "lg" \| "xl"` (`440/560/680/820px`) with viewport-safe `max-h-[85vh]` flex-scrollable `Modal.Body`; `Tabs` supports `disabled` preserving `aria-disabled`/non-invocation; `CheckboxField` reconciles external `defaultSelected` prop changes for uncontrolled GET forms; `PopoverSurface` wraps HeroUI v3 `Popover` with forest tokens, neutralized blue ring bleed, and layered z-index (`top-nav: z-[60]`, `rail: z-[130]`, below `z-[200]` modals). | Task 0d | `modal.dom.test.ts`, `tabs.test.ts`, `checkbox-field.dom.test.ts`, `popover-surface.dom.test.ts` | `docs/screens/components.md` |
| `UIB-04` | E2E Helper | Shared Playwright helper `web/e2e/_seed/select-field.ts` (`chooseSelectOption`) standardizes `SelectField` interaction across all 20 migrated E2E specs with zero duplicated locator boilerplate. | Task 0e | Verified by every E2E spec in Tasks 1, 8a–17 | `docs/screens/components.md` |
| `UIB-05` | B14 | Admin reference screens (`users-table`, `user-create-modal`, `user-edit-modal`, `scheduler-jobs-table`, `scheduler-job-edit-modal`, `schedules/schedule-edit-modal` + siblings) use `Button`, `SearchField`, `TextField`, `SelectField`, `CheckboxField`, `StatusChip`, and `ModalSurface` with zero raw controls, zero `text-white` on `bg-amber`/`bg-danger`, and preserved `role="alert"` banners. | Task 1 | `users-table.dom.test.ts`, `user-create-modal.dom.test.ts`, `user-edit-modal.dom.test.ts`, `scheduler-*.test.ts`, `schedules/*.test.ts`, `e2e/admin-users.spec.ts`, `e2e/run-schedules.spec.ts` | `docs/screens/admin-scheduler.md`, `web/CLAUDE.md` |
| `UIB-06` | B1 | Every TopNav control (`MobileRailDrawer` toggle, `HomeSwitch`, `WorkspaceSwitch`, `LibrarianTrigger`, `LangSwitch`, `ThemeSwitch`, `UserMenu` trigger) computes exact `36px` (`h-9`) height; `UserMenu`, collapsed `LeftRail` flyouts, and `RunnersReadinessRail` use `PopoverSurface` fed by RSC `getTranslations` (zero growth in `CLIENT_NAMESPACES`); `WorkspaceSwitch` uses `Tabs disabled={pending}`; `auto-close-details.tsx` is deleted; Unicode `→`/`↗` replaced with Heroicons. | Task 2 | `user-menu-popover.dom.test.ts`, `collapsed-rail-flyout.dom.test.ts`, `runners-readiness-rail.dom.test.ts`, `i18n-client-namespaces.test.ts`, `e2e/i18n-theme.spec.ts`, `e2e/product-workspace.spec.ts`, live `36px` check | `docs/screens/chrome/{top-nav,left-rail,status-bar,launch-dialog}.md` |
| `UIB-07` | B2 | `/login` and `/change-password` (`auth-card.tsx`, `change-password-form.tsx`) use uniform `TextField` (with `startContent`/`endContent`) and `Button` (`text-on-amber`), announce errors via `role="alert"` and registration pending via `role="status"`, and preserve A-scope `Tabs` and `CheckboxField` keyboard a11y. | Task 3 | `auth-card.dom.test.ts`, `change-password-form.dom.test.ts`, `e2e/auth.spec.ts`, `e2e/auth-lifecycle.spec.ts` | `docs/screens/components.md` |
| `UIB-08` | B3 | Desk (`/`) and Inbox (`/inbox`) controls (`hitl-panel`, `hitl-card`, `decision-card`, `proposal-reviews`, `portfolio/inbox-panel`) eliminate all 15 bare HeroUI `<Button>`s, 2 bare `<Input>`s, bare `<Modal>`, raw batch checkbox, and raw action buttons in favor of `@/components/ui/*` + `buttonRecipe`, preserving A-scope `Tabs` and `ClearFiltersButton`. | Task 4 | `hitl-panel.dom.test.ts`, `proposal-reviews.dom.test.ts`, `inbox-panel.test.ts`, `e2e/desk.spec.ts`, `e2e/inbox.spec.ts` | `docs/screens/{desk,inbox}.md` |
| `UIB-09` | B4 | `/projects` and `/projects/new` (`new-project-form`, `new-project-tile`, `project-card`, `empty-state`, `decisions-summary`, `projects/page.tsx`) use `TextField`, `Button`/`buttonRecipe`, `StatusChip`, Heroicons, `text-on-amber`, and accessible validation alerts, leaving compliant `density-toggle.tsx` untouched. | Task 5 | `new-project-form*.test.ts`, `clone-error-focus.dom.test.ts`, `project-card-auto-promoted.test.ts`, `e2e/portfolio-board.spec.ts`, `e2e/project-registration.spec.ts` | `docs/screens/projects/add-project.md` |
| `UIB-10` | B16 | `/account` and `/account/password` (`personal-tokens-panel`, `profile-form`, `password-form`, `notifications-panel`, both route pages) use `PageHeader`, `ModalSurface` (retiring both `useModalA11y` token dialogs), `Button`, `TextField` (incl. `datetime-local`), `CheckboxField`, `text-good`, and `role="alert"` / `role="status"`. | Task 6 | `personal-tokens-panel.dom.test.ts`, `profile-form.dom.test.ts`, `password-form.dom.test.ts`, `e2e/push-notifications.spec.ts` | `docs/screens/account.md` |
| `UIB-11` | B17 | `/work` and `/activity` non-filter controls (`work-table` saved views + submit, `activity-feed` `mine` checkbox + submit + `markRead`, `work/page.tsx` link) use `TextField size="sm"`, `Button`, `CheckboxField` (`name="mine" value="1"`), and `buttonRecipe`, preserving native GET-form submission until C1/C2. | Task 7 | `work-table.dom.test.ts`, `activity-feed.dom.test.ts`, `e2e/work-table.spec.ts`, `e2e/activity-feed.spec.ts` | `docs/screens/{work,activity}.md` |
| `UIB-12` | B5a | `/projects/[slug]` board, HITL, token, and config-persist surfaces (`hitl-decision-controls`, `token-actions`, `config-persist-{dialog,control}`, `new-task-modal`, `run-hitl-response`, `run-takeover-actions`, `task-launch-*`, `assignment-actions`, `task-queue-controls`, `board-tools`) eliminate all `4px`/`8px`/`18px` HeroUI button radius drift, `text-white` contrast defects, local button constants, and `token-actions` `useModalA11y` modal. | Task 8a | `board/__tests__/*`, `e2e/m11b-takeover.spec.ts`, `e2e/m17-hitl-hybrid.spec.ts`, `e2e/social-board.spec.ts`, live board radius check | `docs/screens/projects/project-board.md` |
| `UIB-13` | B5b | `/projects/[slug]` tabs & modals (`project-members-panel`, `automations-panel`, `mcp-panel`, `agents-attach-edit-modal`, `project-git-settings-control`, `dependency-declarations`, `mcp-modal`, `mcp-bind-dialogs`, `auto-promotion-lane-modal` + panel siblings) migrate all 8 hand-rolled modals to `ModalSurface`, unify mixed HeroUI/raw selects, preserve native radio at `mcp-bind-dialogs.tsx:242`, and update stale `useModalFocusTrap` ref in `project-settings-agents.md:86`. | Task 8b | `project-members-panel.dom.test.ts`, `board/panels/__tests__/*`, `automations/__tests__/*`, `e2e/{project-members,project-automations,mcp-hub,package-management,forked-package-loop}.spec.ts` | `docs/screens/projects/{project-automations,project-mcps-hub,project-settings-agents,project-settings-git}.md` |
| `UIB-14` | B6 | `/projects/[slug]/tasks/[number]` (`task-card-editing` with `ModalSurface disableTransform`, `launch-popover` `ModalSurface` + unified `SelectField`, `task-agent-launch-control`, `task-agent-actions`, `task-user-clarifications`, `task-qualification-control`, and `social/` actions) eliminate mixed selects, `useModalFocusTrap`, and local button constants while preserving `TaskMarkdownEditor` caret popovers. | Task 9 | `board/__tests__/{task-card-editing,launch-popover*,task-user-clarifications}.test.ts`, `social/__tests__/*`, `e2e/{task-detail-states,task-edit-fields-scroll,task-clarification,task-launch-gating,agent-mentions}.spec.ts` | `docs/screens/projects/task-detail.md` |
| `UIB-15` | B7 | `/projects/[slug]/agents/[agentId]` eliminates all remaining 4 `const button` copies (`agent-retry-control`, `agent-retry-batch-control`, `agent-incident-card`, `human-assessment-form`), migrates `agent-history` GET selects, `agent-retry-history-selection`, route `PageHeader`/`Tabs`, and memory/definition bare HeroUI controls (`ModalSurface` for edit/redact modals). | Task 10 | `agents/__tests__/*`, `agent-retry-batch-control.dom.test.ts`, `agent-retry-history-selection.dom.test.ts`, `e2e/platform-agents-{activity,operational,quarantine,memory}.spec.ts` | `docs/screens/projects/project-agent-history.md` |
| `UIB-16` | B8 | Evaluations & `/settings/evaluations` (`study-list`, `study-lab`, `controlled-launch`, `standardization-panel`, `evaluations-settings`, `judge-panel-modal`, `profile-modal`, route `PageHeader`) migrate all 4 modals (incl. 3 `useModalFocusTrap` callers) to `ModalSurface`, preserve native radio at `study-lab.tsx:601`, and fix `text-white` on `bg-danger`. | Task 11 | `evaluations/__tests__/*`, `study-list.dom.test.ts`, `judge-panel-modal.dom.test.ts`, `profile-modal.dom.test.ts`, `e2e/evaluation-lab.spec.ts` | `docs/screens/projects/project-evaluations.md` |
| `UIB-17` | B9 | `/runs/[runId]`, evidence graph, and Scratch (`run-recover-actions` keeping native radios, `run-peek-panel` inner buttons keeping documented split-pane shell, `node-interrupt-*`, `run-continuation-actions`, `review-panel` replacing `<Input type="hidden">` with native hidden input, `run-transcript-history`, `evidence-graph` `ModalSurface`, `scratch-*` keeping native `type="file"` + Claude `#f27f4c`, and adjacent `runs/` controls) eliminate all bare HeroUI pill buttons and `buttonBase` duplicates. | Task 12 | `runs/__tests__/*`, `scratch/__tests__/*`, `evidence-graph-modal.dom.test.ts`, `scratch-launcher.dom.test.ts`, `e2e/{adr161-node-interrupt,adr160-rework-claim,child-run-peek,run-transcript-history,m12-evidence-graph,scratch-launch,scratch-composer,scratch-detail,flow-waits}.spec.ts` | `docs/screens/runs/{flow-run,scratch-run,workbench,child-run-peek}.md` |
| `UIB-18` | B10 | Knowledge (`#23–#32`), Project Brain, Company Grants, and Librarian (`app/(app)/knowledge/*.tsx`, `settings/company-grants/*`, `brain/*`, `librarian/{librarian-panel,librarian-memory-dialog,librarian-work,librarian-question}.tsx`) eliminate Brain style C, mixed raw select + pill `Search` button, and `librarian-memory-dialog` `useModalA11y` modal (keeping `librarian-panel` responsive drawer shell as documented exception and updating `LUI-05` in `docs/system-analytics/librarian-surface.md:142` + `docs/screens/chrome/librarian-panel.md:88`). | Task 13 | `brain/__tests__/*`, `librarian/__tests__/panel.dom.test.ts`, `librarian-memory-dialog.dom.test.ts`, `knowledge-proposal-form.dom.test.ts`, `e2e/{company-brain,inbox,librarian-panel}.spec.ts` | `docs/screens/{company-brain,projects/project-brain,chrome/librarian-panel}.md`, `docs/system-analytics/librarian-surface.md` |
| `UIB-19` | B11a, B11b | Flow Studio, Packages, and Package Sources (`studio/*`, `flows/package-files-editor.tsx`, `settings/package-source*`, `app/(app)/studio/**` `PageHeader`) migrate all 9 hand-rolled Studio/Source modals to `ModalSurface` (keeping native `type="file"` / `webkitdirectory` in `import-dialog.tsx`), remove bare HeroUI imports in `package-composition` & `catalog-import-panel`, and unify action buttons. | Tasks 14a, 14b | 18 Studio unit/DOM suites, `package-files-editor.test.ts`, `package-sources-panel.test.ts`, `e2e/{studio,studio-local-edit,studio-import,studio-diff,studio-package-viewer,package-management}.spec.ts` | `docs/screens/studio/{README,local-workspace,editor,package-viewer,sources}.md` |
| `UIB-20` | B12 | Flow Graph Editor, Node Forms & Artifact Editors (`flow-graph-editor`, `edge-connect-modal` `ModalSurface`, `node-form/*` preserving `<input type="color">` at `node-side-form.tsx:1679`, `artifact-editors/*`, and flow siblings) migrate all raw controls while preserving documented exceptions (`code-editor-inner`, `multi-select-field`, `editor-top-bar`). | Task 15 | 22 `components/flows/**/__tests__/*` suites, `e2e/{flow-editor,m27-flow-editor,flows-authoring,flow-studio-artifacts,flow-waits}.spec.ts` | `docs/screens/studio/editor.md` |
| `UIB-21` | B13, B15 | Platform Agents, MCPs, Settings, Project Settings Controls, Webhooks (`B13`) and Specialist Assignments + `/settings/specialists` (`B15`) migrate all remaining modals (`mcp-server-modal`, `acp-runner-modal`, `subscription-modal`) to `ModalSurface`, eliminate all bare HeroUI imports and raw controls, and adopt `PageHeader` on `agents`, `mcps`, `settings`, and `settings/specialists`. | Tasks 16, 17 | 27 settings/panels/webhooks tests, 3+2 specialist-assignments DOM tests, `e2e/{platform-agents-page,platform-acp-runners,model-suggestions,mcps,m27-platform-mcp,outbound-webhooks,auto-promotion,specialist-assignments}.spec.ts` | `docs/screens/{mcps,settings-acp-runners,settings-brain,projects/project-settings-brain,specialist-assignments,settings-specialists}.md` |
| `UIB-22` | Cleanup / CI | `use-modal-focus-trap.ts` and `auto-close-details.tsx` have zero callers and are deleted; `useModalA11y` remains ONLY on the 4 documented dual-mode responsive drawers; all `Designed` tags flip to `Implemented`; all 8 CI-parity & live Chrome DevTools gates pass with zero console errors. | Task 18 | Full verification matrix (`validate:docs:all`, `validate:contracts`, `typecheck`, `eslint`, `test:unit`, source sentinels, `build`, live Chrome) | All updated docs + `.ai-factory/specs/ui-compliance-styling-b-scope.md` |

### Presentation State Boundaries (Frozen in `.ai-factory/specs/ui-compliance-styling-b-scope.md`)

All three lifecycles below are client presentation only and never mutate persisted DB rows, run statuses, or API wire contracts.

#### 1. `PopoverSurface` Overlay Lifecycle (`UIB-03`, `UIB-06`)

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: trigger click / Enter / Space (mounts portal at z-[60] top-nav or z-[130] rail)
    Open --> Closed: Escape, outside pointer-down, or route link navigation (focus returns to trigger)
    Open --> Closed: higher-layer ModalSurface (z-[200]) opens (popover dismisses, never overlaps modal)
```

#### 2. `ModalSurface` Scrollable-Form & Busy-Lock Lifecycle (`UIB-03`, `UIB-05`, `UIB-12`..`UIB-21`)

```mermaid
stateDiagram-v2
    [*] --> Unmounted
    Unmounted --> Open: caller mounts sized ModalSurface (sm/md/lg/xl, max-h-[85vh] flex-scroll body, focus trapped)
    Open --> Open: Tab cycles inside modal; tall form scrolls inside Modal.Body while header/footer stay pinned
    Open --> BusyLocked: form submit / destructive mutation sets busy=true (Escape, backdrop, close disabled)
    BusyLocked --> Open: mutation failed (busy=false, localized error announced in role="alert")
    BusyLocked --> Unmounted: mutation succeeded (caller unmounts, focus restored to opener, scroll unlocked)
    Open --> Unmounted: Escape / backdrop / XMarkIcon while busy=false (focus restored even if focus was inside)
```

#### 3. `TextField` Adornment & Invalid Lifecycle (`UIB-02`, `UIB-07`)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Focused: input focus (amber border + --amber-soft ring on input or adornment group)
    Focused --> Idle: blur with valid state
    Idle --> Invalid: errorMessage / invalid / isInvalid set (danger border + FieldError rendered)
    Focused --> Invalid: validation fails (danger ring and accessible error)
    Invalid --> Idle: error cleared (FieldError unmounts)
    Idle --> Idle: endContent action clicked (e.g. password visibility toggle stays keyboard-reachable)
```

### Accessibility & Dark-Mode Contrast Contract

| Primitive / Surface | Semantic & ARIA Contract | Keyboard / Focus Contract | Light & Dark Contrast Contract |
| --- | --- | --- | --- |
| `Button` / `buttonRecipe` | `type="button"` default; `isIconOnly` MUST carry `aria-label`; anchors stay `<Link>`/`<a>` styled via `buttonRecipe` | Visible amber focus ring; `isDisabled`/`isPending` blocks activation | `primary` uses `text-on-amber`, `danger` uses `text-on-danger` (never `text-white` on `bg-amber`/`bg-danger`) |
| `SelectField` | `<Label>` or `aria-label`; `ListBox` roles; hidden `<input name>` in GET-form mode; explicit JS validation + `errorMessage` where `<select required>` existed | Arrow keys + Enter/Space + Escape; `""` sentinel never traps `"All"` | `fieldRecipe` forest tokens (`32px/6px` `sm`, `36px/10px` `md`) |
| `TextField` / `SearchField` / `TextareaField` | `<Label>`, `aria-invalid`, `FieldError` (enabled automatically by `errorMessage`), `min`/`max`/`step`, `list`, `startContent`/`endContent` | Adornment buttons keyboard-tabbable; `TextareaField` keeps `multiline: true` (`min-h-[72px]`) | Forest `paper`/`ivory` surfaces; zero HeroUI blue `--focus` bleed |
| `CheckboxField` / `SwitchField` | Real visually-hidden `<input>` via mandatory `*.Content`; uncontrolled GET-form `defaultSelected` reconciles on prop change | Reachable via `Tab`, toggled via `Space` | `before:hidden`, `ms-0`, `text-on-amber` indicator mark |
| `Tabs` | Closed 4-mode ARIA adapter (`tabs \| nav \| radio \| group`); `disabled` sets HTML `disabled` / `aria-disabled` and blocks `onSelect` | Roving focus in `tabs`/`radio`; normal tab order in `nav`/`group`; disabled ignores clicks & arrows | `tabsRecipe` via `tv()` (`tailwind-merge`), `36px` at `size="md"` |
| `PopoverSurface` | `Popover.Dialog` with `aria-label` or `Popover.Heading`; interactive links/forms stay inside `Popover` (never `Tooltip`) | Click/Enter/Space open; Escape/outside-click close; focus returns to trigger | `border-line bg-paper shadow-[var(--shadow-lg)]`; `z-[60]` nav / `z-[130]` rail (< `z-[200]` modal) |
| `ModalSurface` | `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, `XMarkIcon` close trigger (`aria-label`) | Focus trap, scroll lock, render-ordered topmost Escape, busy lock, focus restore from inner element; `disableTransform` for caret popovers | `bg-paper`, `border-line`, `max-h-[85vh]` flex-scrollable `Modal.Body` |
| Native `<input type="radio">` | Semantic radio group (`<fieldset>`/`<legend>` or labelled group) kept in `run-recover-actions`, `mcp-bind-dialogs`, `study-lab` | Arrow-key native radio navigation preserved | Styled with `accent-amber` + forest focus ring |

---

## TDD Execution Contract (`RED → GREEN → Refactor`)

Every behavioral task (**Tasks 0a, 0c–0e, 1–17**) MUST execute in strict **RED → GREEN → Refactor** order:

1. **RED:** Write or update the named failing unit/DOM test(s) (or add the target files to `MIGRATED_B_SCOPE_FILES` in `b-scope-compliance.test.ts`) BEFORE editing production code. Run the focused vitest command and verify it fails on the exact missing/non-compliant behavior (never on a syntax or import typo).
2. **GREEN:** Implement the smallest, cleanest SOLID/KISS/DRY change using `@/components/ui/*` that turns the RED tests and compliance guard GREEN.
3. **Refactor & Green Checkpoint:** Remove dead local style constants (`inputClass`, `fieldLabel`, `const button`, `buttonBase`, `actionBtn`, `BTN_*`, `ICON_BTN`, `navTool`), update affected existing unit/DOM/E2E assertions in the same PR, then run the mandatory per-task green checkpoint:
   - `pnpm --filter maister-web test:unit <owning-test-paths> components/ui/__tests__/b-scope-compliance.test.ts` (0 failures, 0 React/RAC console warnings)
   - `pnpm --filter maister-web exec eslint <touched-files>` (0 errors, **0 warnings**)
   - `NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter maister-web typecheck` (0 errors)
4. **Anti-bloat & non-overlap testing rules:**
   - **Zero trivial/tautological tests:** NEVER assert copy-pasted Tailwind class strings against themselves and NEVER re-test `Button`/`SelectField`/`TextField`/`ModalSurface` internal behaviors inside consumer suites.
   - **Clear layer separation:**
     - **Node (`*.test.ts`):** static compliance scanner (`b-scope-compliance.test.ts`), pure `tv()` recipes (`primitives.test.ts`), RSC markup contracts (`tabs.test.ts`).
     - **jsdom (`*.dom.test.ts`, `// @vitest-environment jsdom`):** component interactions, form submission payloads, uncontrolled GET-form `defaultSelected`/`defaultValue` sync, `role="alert"` error rendering, popover/modal keyboard Escape + focus restoration (per patch `2026-11-29-22.33.md`: explicitly move focus to an inner element and assert `expect(document.activeElement).not.toBe(opener)` before pressing Escape!).
     - **Playwright / Chrome DevTools:** computed heights (`36px` TopNav), computed radii (`6px`/`10px`, zero `4px`/`18px` drift), dark-mode contrast, caret-anchored popovers (`disableTransform`), and full route flows.
   - **Vitest glob compliance:** Every new test file MUST use `*.test.ts` (matching `web/vitest.workspace.ts` — NEVER `*.test.tsx`) and be verified with `vitest list --project unit`.

---

## E2E Assertion Migration Map (20 Verified Specs Using Native `<select>`)

Migrating raw `<select>` controls to `SelectField` invalidates native Playwright `.selectOption(...)` / `select[name=...]` calls in 20 existing E2E specs (verified via `rg`). **Task 0e** creates `web/e2e/_seed/select-field.ts` (`chooseSelectOption`), and each owning task migrates its exact specs in the same PR:

| Owning Task | E2E Spec File & Verified Line Numbers | Migrated Control(s) |
| --- | --- | --- |
| Task 1 (`B14`) | `web/e2e/admin-users.spec.ts:29,30,70,71` | `UserCreateModal` / `UserEditModal` Role & Status selects |
| Task 1 (`B14`) | `web/e2e/run-schedules.spec.ts:54,60` | `ScheduleEditModal` Task & Timezone selects |
| Task 8b (`B5b`) | `web/e2e/mcp-hub.spec.ts:49` | `McpPanel` `mcp-connect-select` |
| Task 8b (`B5b`) | `web/e2e/project-members.spec.ts:45,94` | `ProjectMembersPanel` Role select |
| Task 8b (`B5b`) | `web/e2e/package-management.spec.ts:285` | `ProjectPackagesSection` package version select |
| Task 8b (`B5b`) | `web/e2e/forked-package-loop.spec.ts:428,429,478,508,570` | `ProjectPackagesSection` & `UpstreamSyncControls` selects (coordinate with `B11a` if `upstream-sync` is L570) |
| Task 9 (`B6`) | `web/e2e/task-launch-gating.spec.ts:398` | `LaunchPopover` flow select |
| Task 9 (`B6`) | `web/e2e/_seed/task-agent-launch.ts:49` | `TaskAgentLaunchControl` agent picker |
| Task 10 (`B7`) | `web/e2e/platform-agents-activity.spec.ts:512,623,797,798,827` | `AgentRetryControl` / `HumanAssessmentForm` decision, evidence & rubric selects |
| Task 11 (`B8`) | `web/e2e/evaluation-lab.spec.ts:278` | `StudyLab` Outcome select |
| Task 12 (`B9`) | `web/e2e/scratch-launch.spec.ts:62,63` | `ScratchLauncher` Work mode & Reasoning effort selects |
| Task 12 (`B9`) | `web/e2e/flow-waits.spec.ts:140,146` | `RunWaitCard` wait action select |
| Task 12 (`B9`) | `web/e2e/child-run-peek.spec.ts:1443` | `RunPeek` / `ScratchLauncher` select |
| Task 13 (`B10`) | `web/e2e/company-brain.spec.ts:295,564,593` | `KnowledgeProposalForm` evidence relation & `/knowledge/reviews` owner selects |
| Task 13 (`B10`) | `web/e2e/inbox.spec.ts:288` | Brain/vault proposal target select |
| Task 15 (`B12`) | `web/e2e/flow-studio-artifacts.spec.ts:71,72,73` | `WaitFields` Target for passed / timeout / cancelled selects |
| Task 16 (`B13`) | `web/e2e/platform-acp-runners.spec.ts:101` | `AcpRunnerModal` Provider select |
| Task 17 (`B15`) | `web/e2e/specialist-assignments.spec.ts:160` | `/specialist-assignments` `select[name="status"]` |
| Task 17 (`B15`) | `web/e2e/live-stand-specialists.spec.ts:880,883,1771,1774` | `AssignmentForm` & `StandInspectionScheduleForm` coordinator/stand selects |

*(Note: `web/e2e/m23-observatory.spec.ts:185` targets `observatory-filter-bar.tsx`, which belongs to C-scope `C15` and is untouched by B-scope.)*

---

## Current-Codebase Baseline & Documented Exceptions

### Already Delivered by A-Scope (Do Not Redo)
- Shared primitives (`web/components/ui/*`, `filters/*`, `navigation/*`), A12 `--status-red`/hex guard (`color-tokens.test.ts`), `mobile-rail-drawer.tsx`, `home-switch.tsx`, `scratch-launch-popover.tsx` `ModalSurface`, `auth-card.tsx` `Tabs` + `CheckboxField` + Heroicons, `hitl-panel`/`hitl-card` `StatusChip`, `proposal-reviews` `Tabs` + `ClearFiltersButton`, `density-toggle.tsx`, `new-project-form.tsx` `Tabs`, `project-card.tsx` Heroicons, `settings/{add-button,key-value-rows}.tsx`, `auto-promotion-settings-control.tsx` `SwitchField`, `work-table`/`activity-feed` filter `SelectField`s, and ~23 `fieldRecipe` replacements.

### Explicit Scope Boundaries & Documented Exceptions
1. **B-scope vs. C-scope:** B-scope upgrades GET-form controls **in place** (`SelectField` with `name` + `defaultValue`, `SearchField`/`TextField`, `CheckboxField` with `name` + `value`, `Button type="submit"`). Auto-apply `FilterBar` and server pagination belong to C-scope (`C1–C21`).
2. **Pre-existing documented exceptions (`docs/screens/components.md`):** `workbench/lifecycle-actions.tsx`, `mcp/mcp-select.tsx`, `workbench/branch-select.tsx`, `flows/node-form/multi-select-field.tsx`, `flows/editor/editor-top-bar.tsx`, `flows/code-editor-inner.tsx`, `scratch/scratch-launcher.tsx:273` (Claude brand orange `#f27f4c`), `flows/node-form/node-side-form.tsx:1679` (`<input type="color">`).
3. **Native HTML inputs that MUST stay native:** `<input type="hidden">`, `<input type="file">` (incl. `webkitdirectory` in `studio/import-dialog.tsx` and attachments in `scratch-launcher.tsx`/`scratch-composer.tsx`), and the 3 semantic native `<input type="radio">` groups (`run-recover-actions.tsx:320,330`, `mcp-bind-dialogs.tsx:242`, `study-lab.tsx:601`, styled with `accent-amber` and verified by existing unit tests).
4. **Responsive dual-mode split-pane drawers:** `librarian/librarian-panel.tsx`, `runs/run-peek-panel.tsx`, `runs/run-shell.tsx`, and `runs/flow-run-center.tsx` toggle between inline `complementary` split-panes and fixed overlay `dialog` drawers via `useModalA11y` + `useInertSiblings` without unmounting. Migrate all inner controls to `@/components/ui/*` while keeping their dual-mode drawer shell documented in `docs/screens/components.md`.
5. **Specialized editors & semantic non-button disclosures:** `social/task-markdown-editor.tsx`, `social/task-markdown-toolbar.tsx`, `social/comment-composer.tsx` mention-combobox `<textarea>` (styled via `fieldRecipe({ multiline: true })`), `inbox/hitl-card.tsx:111` full-card `<button>` disclosure header, and `status-bar.tsx` GitHub brand mark SVG.
6. **Clean File Ownership (Zero Overlap Across PRs):**
   - `settings/evaluations/*` → **B8** (not B13).
   - `board/panels/auto-promotion-lane-modal.tsx` & `project-git-settings-control.tsx` → **B5b**; remaining `board/panels/*-settings-control.tsx` + `autonomous-completion-settings.tsx` + `flow-runner-reconfiguration-control.tsx` → **B13**.
   - `agents/task-qualification-control.tsx` → **B6**; remaining 4 `const button` files in `agents/` → **B7**.
   - `librarian/librarian-trigger.tsx` → **B1**; remaining `librarian/*` → **B10**.

---

## Commit Plan (One Feature PR / Checkpoint per B-Item)

- **Commit 0 (Phase 0 — Tasks 0a–0e):** `feat(web): harden shared UI primitives, add PopoverSurface, SDD spec, compliance guard, and E2E select helper`
- **Commit 1 (PR #1 — Task 1 / B14):** `refactor(web): migrate Admin users, scheduler, and schedules reference screens to UI primitives (B14)`
- **Commit 2 (PR #2 — Task 2 / B1):** `refactor(web): unify TopNav to 36px and migrate shell overlays to PopoverSurface and Tabs (B1)`
- **Commit 3 (PR #3 — Task 3 / B2):** `refactor(web): migrate login and change-password forms to TextField, Button, and alert roles (B2)`
- **Commit 4 (PR #4 — Task 4 / B3):** `refactor(web): migrate Desk and Inbox controls and ProposalReviews to shared UI primitives (B3)`
- **Commit 5 (PR #5 — Task 5 / B4):** `refactor(web): migrate Projects portfolio and NewProjectForm to shared UI primitives (B4)`
- **Commit 6 (PR #6 — Task 6 / B16):** `refactor(web): migrate Account profile, password, notifications, and personal tokens to UI primitives (B16)`
- **Commit 7 (PR #7 — Task 7 / B17):** `refactor(web): migrate Work saved views and Activity non-filter controls to UI primitives (B17)`
- **Commit 8 (PR #8 — Task 8a / B5a):** `refactor(web): migrate project board, HITL, token, and config-persist surfaces to UI primitives (B5a)`
- **Commit 9 (PR #9 — Task 8b / B5b):** `refactor(web): migrate project tabs and modals (members, automations, MCP, git, agents) to UI primitives (B5b)`
- **Commit 10 (PR #10 — Task 9 / B6):** `refactor(web): migrate task detail editing, launch popover, and social actions to UI primitives (B6)`
- **Commit 11 (PR #11 — Task 10 / B7):** `refactor(web): migrate project agent detail, retry controls, and assessment forms to UI primitives (B7)`
- **Commit 12 (PR #12 — Task 11 / B8):** `refactor(web): migrate Evaluation Lab and evaluation settings modals to UI primitives (B8)`
- **Commit 13 (PR #13 — Task 12 / B9):** `refactor(web): migrate run detail, evidence graph, and scratch controls to UI primitives (B9)`
- **Commit 14 (PR #14 — Task 13 / B10):** `refactor(web): migrate Knowledge, Project Brain, company grants, and Librarian controls to UI primitives (B10)`
- **Commit 15 (PR #15 — Task 14a / B11a):** `refactor(web): migrate Studio packages, composition, catalog, and package sources to UI primitives (B11a)`
- **Commit 16 (PR #16 — Task 14b / B11b):** `refactor(web): migrate Studio editor, file navigator, and authoring dialogs to UI primitives (B11b)`
- **Commit 17 (PR #17 — Task 15 / B12):** `refactor(web): migrate Flow graph editor, node forms, and artifact editors to UI primitives (B12)`
- **Commit 18 (PR #18 — Task 16 / B13):** `refactor(web): migrate platform Agents, MCPs, Settings, project settings controls, and webhooks to UI primitives (B13)`
- **Commit 19 (PR #19 — Task 17 / B15):** `refactor(web): migrate Specialist Assignments and specialist settings to UI primitives (B15)`
- **Commit 20 (Phase 5 — Task 18):** `chore(web): retire legacy modal focus hook, flip B-scope docs as-built, and verify all CI gates`

---

## Tasks

### Phase 0: Baseline, SDD Spec Freeze, Primitive Hardening & E2E Helper

- [x] **Task 0a (`UIB-01`): Environment baseline & mutation-proven static compliance guard**
  - **Deliverable:** Verify `pnpm --filter maister-web exec vitest list --project unit` and capture baseline ESLint warning count. Create `web/components/ui/__tests__/b-scope-compliance.test.ts` (Node unit test) exporting `scanUiComplianceViolations(source, relPath)` with positive synthetic mutation proofs for every rule: (1) bare `@heroui/react` imports of `Button`/`Select`/`Input`/`TextArea`/`Checkbox`/`Switch`/`Modal`/`Chip` (including aliased imports); (2) raw `<button`, `<select`, `<textarea`, and `<input type="checkbox"` (respecting only narrow line/call-site allowlists, never whole-file exemptions for migrated files); (3) `text-white` paired with `bg-amber` or `bg-danger`; (4) `useModalFocusTrap` and `AutoCloseDetails`. Start with `MIGRATED_B_SCOPE_FILES: readonly string[] = []`.
  - **RED → GREEN:** Write failing mutation tests first, implement scanner, verify all synthetic violation cases fail as expected and clean samples pass.
  - **Files:** Create `web/components/ui/__tests__/b-scope-compliance.test.ts`.
  - **Logging & Diagnostics:** Zero `console.*`; scanner failure output prints `file:line:rule:snippet` for immediate diagnosis.
  - **Verification:** `vitest list --project unit` lists `b-scope-compliance.test.ts`; `pnpm --filter maister-web test:unit components/ui/__tests__/b-scope-compliance.test.ts` passes; `eslint` 0 warnings.
  - **Evidence:** Baseline discovery listed 8,215 unit discovery entries. Baseline ESLint over 4,618 files reported 4,661 warnings and 3 errors. The guard produced 16 expected RED failures, then passed all 18 tests. Vitest discovers the file and focused ESLint reports zero warnings.

- [x] **Task 0b (`UIB-01`..`UIB-22`): Docs-first SDD spec freeze & `docs/screens/components.md` update** (depends on 0a)
  - **Deliverable:** Create `.ai-factory/specs/ui-compliance-styling-b-scope.md` containing the full `UIB-01`..`UIB-22` matrix, Contract-Surface Decision Record, 3 Mermaid `stateDiagram-v2` presentation diagrams, Accessibility & Contrast Contract, and Completion Source Sentinels (`Designed`). Update `docs/screens/components.md` (`Designed` tags) documenting: `TextField` extensions, `ModalSurface` `size` + viewport-safe scrollable body, `Tabs` `disabled`, `CheckboxField` `defaultSelected` reconciliation, `PopoverSurface` overlay primitive (`z-[60]`/`z-[130]`), native radio styling, and the 4 responsive dual-mode split-pane drawer exceptions (`librarian-panel`, `run-peek-panel`, `run-shell`, `flow-run-center`).
  - **Files:** Create `.ai-factory/specs/ui-compliance-styling-b-scope.md`; modify `docs/screens/components.md`.
  - **Logging & Diagnostics:** No runtime code; validate all Markdown links and Mermaid syntax via `CI=true pnpm validate:docs:all`.
  - **Verification:** `CI=true pnpm validate:docs:all` exits `0`.

- [x] **Task 0c (`UIB-02`): Extend `TextField` primitive (`datetime-local`/`date`, numeric bounds, adornments, `inputRef`/`autoFocus`)** (depends on 0b)
  - **Deliverable:** Follow strict **RED → GREEN → Refactor**:
    - **RED:** Add failing jsdom tests in `web/components/ui/__tests__/text-field.dom.test.ts` covering `type="datetime-local"`, `type="date"`, `type="number"` with `min`/`max`/`step`, `inputRef` forwarding + `autoFocus`, and `startContent`/`endContent` adornment slots (verifying linked `<label>`, focus-within ring, invalid `FieldError` + danger ring, and keyboard-clickable `endContent` toggle button).
    - **GREEN:** Implement minimal extensions in `web/components/ui/text-field.tsx` (using a flex group container matching `SearchField.Group` only when `startContent` or `endContent` is provided so non-adorned callers stay DOM-identical).
    - **Refactor:** Ensure zero HeroUI blue ring bleed (`ring-0 focus-within:ring-0`) and update `docs/screens/components.md`.
  - **Files:** `web/components/ui/text-field.tsx`, `web/components/ui/__tests__/text-field.dom.test.ts`, `docs/screens/components.md`.
  - **Logging & Diagnostics:** Zero `console.*`; invalid state surfaces via `FieldError` + `aria-invalid`; zero React/RAC warnings in jsdom.
  - **Verification:** `pnpm --filter maister-web test:unit components/ui/__tests__/text-field.dom.test.ts`, `eslint` 0 warnings, `typecheck` 0 errors.

- [x] **Task 0d (`UIB-03`): Harden `ModalSurface` (`size` + scroll), `Tabs` (`disabled`), `CheckboxField` (reconciliation), and create DRY `PopoverSurface`** (depends on 0b)
  - **Deliverable:** Follow strict **RED → GREEN → Refactor**:
    - **RED:** Add failing tests before implementation:
      1. `web/components/ui/__tests__/modal.dom.test.ts`: `size="sm" | "md" | "lg" | "xl"` widths and scrollable `Modal.Body` (`max-h-[85vh]` + `overflow-y-auto`) keeping header/footer pinned.
      2. `web/components/navigation/__tests__/tabs.test.ts`: `disabled` prop sets HTML `disabled` on button items, blocks `onSelect` on click and arrow keys, and renders `aria-disabled="true"` / inert links when `href` is set.
      3. `web/components/ui/__tests__/checkbox-field.dom.test.ts`: uncontrolled `CheckboxField` with `name` + `defaultSelected` reconciles on external `defaultSelected` prop change (`true → false → true`, mirroring `SelectField`).
      4. Create `web/components/ui/__tests__/popover-surface.dom.test.ts`: trigger opens HeroUI `Popover`, renders `Popover.Dialog` with accessible label, Escape closes and restores focus to trigger (after moving focus inside the popover!), and `layer="top-nav" | "rail"` sets `z-[60]` vs `z-[130]` (strictly below `ModalSurface`'s `z-[200]`).
    - **GREEN:** Inspect `@heroui/styles` `popover.css` (preventing HeroUI CSS bleed per patch `2026-11-29-22.33.md`); add `popoverRecipe` + `modalRecipe` `size` & scrollable body in `web/components/ui/primitives.ts`; update `modal.tsx`, `tabs.tsx`, `checkbox-field.tsx`; create `web/components/ui/popover-surface.tsx`.
    - **Refactor:** Flip Phase 0 primitive rows to `Implemented` in `docs/screens/components.md`.
  - **Files:** `web/components/ui/{primitives.ts,modal.tsx,checkbox-field.tsx}`, create `web/components/ui/popover-surface.tsx`, modify `web/components/navigation/tabs.tsx`, tests (`modal.dom.test.ts`, `tabs.test.ts`, `checkbox-field.dom.test.ts`, `primitives.test.ts`, create `popover-surface.dom.test.ts`), `docs/screens/components.md`.
  - **Logging & Diagnostics:** Zero `console.*`; zero HeroUI/React-Aria hydration or ref warnings in jsdom.
  - **Verification:** `vitest list --project unit` discovers `popover-surface.dom.test.ts`; all 5 unit/DOM suites green; `eslint` 0 warnings; `typecheck` 0 errors.

- [x] **Task 0e (`UIB-04`): Create shared DRY Playwright `SelectField` helper** (depends on 0a)
  - **Deliverable:** Extract the proven `SelectField` interaction pattern from `web/e2e/work-table.spec.ts:90-95` into `web/e2e/_seed/select-field.ts` (`chooseSelectOption(scope, triggerNameOrLocator, optionNameOrValue)`), supporting label regex/string, `data-testid`, and exact option-label matching so all 20 E2E spec migrations stay one-line, consistent, and race-free.
  - **Files:** Create `web/e2e/_seed/select-field.ts`.
  - **Logging & Diagnostics:** Clear Playwright locator timeout messages naming the trigger and option sought; zero `console.*`.
  - **Verification:** `typecheck` 0 errors; `eslint` 0 warnings.

Phase 0 verification: TextField produced two expected RED failures and the modal, checkbox, tabs and popover cases produced nine. The final focused run passed 131 tests across 19 suites. Vitest discovers both new suites. Web typecheck, targeted zero-warning lint and the full documentation gate passed. An isolated Chromium fixture verified selectable options by label and value, scrollable modal content, nested Escape and focus restoration, and a computed rail popover z-index of 130.

<!-- Commit checkpoint: Phase 0 (Tasks 0a–0e) -->

---

### Phase 1: Reference Implementation & Global Shell (Land First)

- [x] **Task 1 (`B14` / `UIB-05`): Migrate Admin reference screens (`#48–#50`) — Users, Scheduler & Schedules** (depends on 0c, 0d, 0e)
  - **Why first:** `web/CLAUDE.md` cites `admin/users-table.tsx` + `user-edit-modal.tsx` as the canonical reference copied across the app; migrating it first prevents new drift.
  - **RED → GREEN:**
    - **RED:** Add B14 files to `MIGRATED_B_SCOPE_FILES` in `b-scope-compliance.test.ts` (confirm fails) and create `web/components/admin/__tests__/{users-table,user-create-modal,user-edit-modal}.dom.test.ts` testing modal open/focus-inside-before-Escape/focus-restore, validation `role="alert"`, password generator/copy, and user role/status submit payloads.
    - **GREEN:**
      - `admin/users-table.tsx`: raw search → `SearchField size="sm"`, 3 raw selects → `SelectField size="sm"`, raw `newUser`/`edit` buttons → `Button` (`variant="primary"` fixes `text-white`), `badgeBase` → `StatusChip`; delete `inputClass`/`badgeBase`.
      - `admin/{user-create-modal,user-edit-modal}.tsx`: hand-rolled focus-trap modals + `✕` → `ModalSurface size="md"`, raw inputs → `TextField`, raw selects → `SelectField`, `forceChange` checkbox → `CheckboxField`, raw buttons → `Button`; replace `fieldLabel` with `FIELD_LABEL_CLASS`.
      - `admin/{scheduler-jobs-table,scheduler-job-edit-modal}.tsx`: `ModalSurface size="lg"`, 10 raw inputs (numeric `min`/`max`) → `TextField`, selects → `SelectField`, `enabled` checkbox → `CheckboxField`, buttons → `Button`, `badgeBase` → `StatusChip`.
      - `schedules/{schedule-edit-modal,schedules-panel,schedules-table}.tsx` + read-only badges in `admin/{scheduler-brain-index-queue,scheduler-run-schedules-overview}.tsx`: `ModalSurface size="lg"`, 6 selects → `SelectField`, inputs → `TextField`, checkbox → `CheckboxField`, buttons → `Button`, `badgeBase` → `StatusChip`.
    - **Assertion migrations:** Update `admin/__tests__/scheduler-*.test.ts`, `schedules/__tests__/*.test.ts`, `web/e2e/admin-users.spec.ts:29,30,70,71`, and `web/e2e/run-schedules.spec.ts:54,60` (using `chooseSelectOption`).
    - **Docs:** Update `docs/screens/admin-scheduler.md`.
  - **Files:** `web/components/admin/{users-table,user-create-modal,user-edit-modal,scheduler-jobs-table,scheduler-job-edit-modal,scheduler-brain-index-queue,scheduler-run-schedules-overview}.tsx`, `web/components/schedules/{schedule-edit-modal,schedules-panel,schedules-table}.tsx`, tests, E2E specs above, `b-scope-compliance.test.ts`, `docs/screens/admin-scheduler.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `role="alert"` on all create/edit/delete errors and `ModalSurface` `busy` lock during async mutations.
  - **Verification:** `vitest` (`components/admin`, `components/schedules`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/admin-users.spec.ts e2e/admin-scheduler.spec.ts e2e/run-schedules.spec.ts`.
  - **Evidence:** The RED guard flagged 65 violations, and two new account tests reproduced the missing select triggers. The focused run passed 64 tests in 14 files. Web typecheck, touched-file lint and screen docs validation passed. All eight Playwright cases passed against a production build after matching the select triggers by their accessible label suffix. The fixture sweep reported zero leaks.
<!-- Commit checkpoint: PR #1 (B14 Admin reference) -->

- [x] **Task 2 (`B1` / `UIB-06`): Unify Global Shell / Chrome (`TopNav` 36px alignment, `PopoverSurface` overlays, `Tabs`)** (depends on 0d)
  - **RED → GREEN:**
    - **RED:** Add B1 files to `MIGRATED_B_SCOPE_FILES` in `b-scope-compliance.test.ts`; write failing jsdom tests `web/components/chrome/__tests__/{user-menu-popover,collapsed-rail-flyout,runners-readiness-rail}.dom.test.ts` (carrying over all 9 behavioral invariants from SSR `runners-readiness-rail.test.ts:78-247` — runner rows, `firstReason`, steering glyph, empty state, admin-only `/settings` link, non-secret check, disabled indicator, deterministic trigger `aria-label`, Escape close + focus restore from inner element).
    - **GREEN:**
      - **Uniform `36px` (`h-9`) TopNav:** migrate `lang-switch.tsx`, `theme-switch.tsx` (matching `h-9` SSR placeholder), and `librarian/librarian-trigger.tsx` to `Button variant="secondary" size="md"`; switch `home-switch.tsx` to `Tabs size="md"` (`36px`); migrate `product-workspace/workspace-switch.tsx` from bare `@heroui/react` `Button` to `Tabs mode="group" size="md" tone="sans" disabled={pending}` (preserving `workspace-mode-desktop|mobile` testIds and pending guard).
      - **`UserMenu`:** keep `user-menu.tsx` as RSC resolving `getTranslations("accountMenu")` (ADR-225 exact cover!), extract `"use client"` `user-menu-popover.tsx` using `PopoverSurface layer="top-nav"` + `Button size="md"` trigger (`h-9`, preserving elastic name truncation `EDGE-NAV-02`) + `StatusChip` role badge + `<Link>` items + `Button type="submit"` for `signOutUser`.
      - **`LeftRail` & `RunnersReadinessRail`:** migrate `rail-collapse.tsx` to `Button variant="ghost" size="sm" isIconOnly`; extract `"use client"` `collapsed-rail-flyout.tsx` (`PopoverSurface layer="rail"`) replacing `<AutoCloseDetails>` on all 3 flyouts; fix `text-white` in `CollapsedRailBadge` → `text-on-amber`; extract `"use client"` `runner-readiness-popover.tsx` (`PopoverSurface layer="rail"`) replacing CSS hover tooltip (interactive admin `/settings` link requires `Popover`, not `Tooltip`); replace Unicode `→` (`left-rail.tsx:498`, `runners-readiness-rail.tsx:164`) with `ArrowRightIcon` and `↗` (`status-bar.tsx:78`) with `ArrowTopRightOnSquareIcon`; migrate `scratch-launch-popover.tsx` trigger to `Button`.
      - Delete `web/components/chrome/auto-close-details.tsx` (verify 0 remaining imports) and retire the obsolete SSR-only `runners-readiness-rail.test.ts` once `runners-readiness-rail.dom.test.ts` supersedes all 9 cases.
    - **Docs:** Update `docs/screens/chrome/{top-nav,left-rail,status-bar,launch-dialog}.md`.
  - **Files:** `web/components/chrome/{lang-switch,theme-switch,user-menu,rail-collapse,left-rail,runners-readiness-rail,scratch-launch-popover,status-bar,home-switch}.tsx`, create `web/components/chrome/{user-menu-popover,collapsed-rail-flyout,runner-readiness-popover}.tsx`, delete `web/components/chrome/auto-close-details.tsx`, modify `web/components/librarian/librarian-trigger.tsx`, `web/components/product-workspace/workspace-switch.tsx`, tests & `docs/screens/chrome/*`, `b-scope-compliance.test.ts`.
  - **Logging & Diagnostics:** Zero `console.*`; verify `i18n-client-namespaces.test.ts` stays exact; zero React hydration or overlay warnings in jsdom and live Chrome.
  - **Verification:** `vitest` (`components/chrome`, `components/librarian/__tests__/panel.dom.test.ts`, `lib/__tests__/i18n-client-namespaces.test.ts`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{i18n-theme,active-workspaces,scratch-launch,librarian-panel,product-workspace}.spec.ts`.
  - **Evidence:** The RED guard found 12 shell violations and the overlay DOM cases reproduced the missing behavior. The final focused run passed 218 tests in 32 files, including the client namespace inventory. Web typecheck, touched-file lint, screen links and Mermaid validation passed. All 36 shell Playwright cases passed against the seeded production fixture, with zero leaked processes. Chromium measured 36px controls at 1440×900 and 390×844 and verified account and rail focus restoration. The Product board case retains its exact single request and server read assertions after the fixture carries the current attention counters through reconnect.
<!-- Commit checkpoint: PR #2 (B1 Global Shell / Chrome) -->

---

### Phase 2: Core User Entry, Desk/Inbox, Portfolio, Account & Work/Activity

- [x] **Task 3 (`B2` / `UIB-07`): Migrate Auth screens (`/login`, `/change-password`)** (depends on 0c)
  - **RED → GREEN:**
    - **RED:** Add B2 files to `MIGRATED_B_SCOPE_FILES`; create `web/components/auth/__tests__/{auth-card,change-password-form}.dom.test.ts` verifying `role="alert"` on login/register/change-password errors, `role="status"` on `registeredPending`, password show/hide `endContent` keyboard toggle, `CheckboxField` Tab/Space toggle, and native `FormData` `email`/`password` submission.
    - **GREEN:**
      - `auth/auth-card.tsx`: preserve A-scope `Tabs`, `CheckboxField`, and Heroicons; replace 5 raw `<input>`s with `TextField` (`startContent` Heroicon + `endContent` password visibility `Button isIconOnly size="sm" variant="ghost"`), replace submit buttons with `Button variant="primary" size="lg" fullWidth`, auxiliary buttons with `Button variant="ghost" size="sm"`; add `role="alert"` on error `<p>`s and `role="status"` on `registeredPending`; delete `inputWrap`/`inputBase`/`fieldLabel`/`inputIco`/`submitBtn`.
      - `auth/change-password-form.tsx`: replace 2 raw password inputs with `TextField`, submit button with `Button variant="primary" size="lg" fullWidth`, and add `role="alert"` on error `<p>`.
  - **Files:** `web/components/auth/{auth-card,change-password-form}.tsx`, create `web/components/auth/__tests__/{auth-card,change-password-form}.dom.test.ts`, `b-scope-compliance.test.ts`.
  - **Logging & Diagnostics:** Zero `console.*`; auth errors render localized copy in `role="alert"` without leaking raw auth internals or passwords.
  - **Verification:** `vitest` (`components/auth`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/auth.spec.ts e2e/auth-lifecycle.spec.ts`.
  - **Evidence:** Three RED DOM cases reproduced the unannounced errors and missing shared keyboard press behavior. All three passed after the migration, including the native email, password, redirect and confirmation values. The compliance guard, touched-file lint and Web typecheck passed. The eight Chromium auth cases verified sign-in, invalid and inactive accounts, forced password change, pending registration, password visibility and the Tab/Space checkbox interaction.
<!-- Commit checkpoint: PR #3 (B2 Auth) -->

- [x] **Task 4 (`B3` / `UIB-08`): Migrate Desk (`/`) & Inbox (`/inbox`) controls** (depends on 0c, 0d)
  - **RED → GREEN:**
    - **RED:** Add B3 files to `MIGRATED_B_SCOPE_FILES`; extend `proposal-reviews.dom.test.ts` and `hitl-panel.dom.test.ts` with assertions for `ProposalReviews` batch `CheckboxField` selection + `ModalSurface` decision dialog focus-inside-before-Escape + focus restore.
    - **GREEN:**
      - `inbox/hitl-panel.tsx`: replace 2 raw `<button>`s with `Button size="sm" variant="secondary"`; style `reviewCode` `<a>` with `buttonRecipe({ variant: "primary", size: "sm" })`.
      - `inbox/hitl-card.tsx`: replace `CRITICALITY_PILL` and inline `taskRef`/`criticality` badges with `StatusChip`; fix `text-white` → `text-on-amber` (preserve full-card `<button>` disclosure header with explicit line-level allowlist entry in `b-scope-compliance.test.ts`).
      - `inbox/decision-card.tsx`: style `review` & `openTask` `<Link>`s with `buttonRecipe({ variant: "secondary", size: "sm" })`.
      - `inbox/proposal-reviews.tsx`: remove bare `@heroui/react` import (`Button`, `Modal`, `Input`); migrate 15 bare `<Button>`s → `Button`, 2 bare `<Input>`s → `TextField`, bare `<Modal>` → `ModalSurface size="md"`, raw batch checkbox (L826–839) → `CheckboxField`, cursor-next `<Link>` → `buttonRecipe({ variant: "secondary", size: "sm" })` (preserve A-scope `Tabs` & `ClearFiltersButton`).
      - `portfolio/inbox-panel.tsx`: replace raw `readAll` `<button>` → `Button size="sm" variant="secondary"`; count pill & task-key `<Link>` → `StatusChip`.
    - **Docs:** Update `docs/screens/{desk,inbox}.md`.
  - **Files:** `web/components/inbox/{hitl-panel,hitl-card,decision-card,proposal-reviews}.tsx`, `web/components/portfolio/inbox-panel.tsx`, tests & `docs/screens/{desk,inbox}.md`, `b-scope-compliance.test.ts`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `role="status"` and `role="alert"` on HITL loading/failure and proposal review batch outcomes.
  - **Verification:** `vitest` (`components/inbox`, `components/portfolio`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{desk,inbox,m17-hitl-hybrid,plan-review-decisions}.spec.ts`.
  - **Evidence:** RED reproduced the legacy retry control and raw batch checkbox. The final Phase 2 focused run passed 357 tests in 37 files, including the Inbox receipt replay, reason field focus and Escape restoration. Typecheck, touched-file lint and docs links passed. All 28 Desk, Inbox, hybrid HITL and plan-decision cases passed across the production fixture run and the focused rerun of the narrow-header accessible name case.
<!-- Commit checkpoint: PR #4 (B3 Desk / Inbox) -->

- [x] **Task 5 (`B4` / `UIB-09`): Migrate Projects Portfolio (`/projects`) & New Project (`/projects/new`)** (depends on 0c)
  - **RED → GREEN:**
    - **RED:** Add B4 files to `MIGRATED_B_SCOPE_FILES`; extend `new-project-form.test.ts` / `clone-error-focus.dom.test.ts` to assert credential-in-URL and task-key format validation render via `TextField` `errorMessage` / `role="alert"`.
    - **GREEN:**
      - `projects/new-project-form.tsx`: preserve A-scope `Tabs` (`mode="radio"`) and `CloneErrorBlock`; replace 5 raw `<input>`s with `TextField`, raw submit `<button>` + Unicode `→` with `Button variant="primary" size="lg"` + `<ArrowRightIcon />`; delete local `fieldLabel`/`inputWrap`/`inputBase`/`submitBtn`.
      - `portfolio/new-project-tile.tsx`: replace `+` text → `<PlusIcon />` and `group-hover:text-white` → `group-hover:text-on-amber`.
      - `portfolio/project-card.tsx`: migrate inline status/auto/agent/readiness/pending-HITL pills → `StatusChip` (preserving `"auto"` text), `!` glyph → `ExclamationTriangleIcon`, `text-white` → `text-on-amber`/`text-on-danger`; delete `wsAgentChip`.
      - `app/(app)/projects/page.tsx`, `portfolio/empty-state.tsx`, `portfolio/decisions-summary.tsx`: adopt `buttonRecipe`, `text-on-amber`, `ArrowRightIcon`. Leave compliant `density-toggle.tsx` untouched.
    - **Docs:** Update `docs/screens/projects/add-project.md`.
  - **Files:** `web/components/projects/new-project-form.tsx`, `web/components/portfolio/{new-project-tile,project-card,empty-state,decisions-summary}.tsx`, `web/app/(app)/projects/page.tsx`, tests & `docs/screens/projects/add-project.md`, `b-scope-compliance.test.ts`.
  - **Logging & Diagnostics:** Zero `console.*`; never echo pasted credentials in validation messages or logs.
  - **Verification:** `vitest` (`components/portfolio`, `components/projects`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{portfolio-board,project-registration,project-onboarding}.spec.ts`.
  - **Evidence:** Compliance and clone-error focus tests failed before migration and passed after it. Focused Web tests, ESLint, TypeScript, and documentation links passed. All eleven targeted Chromium checks passed across the portfolio, onboarding, and project registration, including the actual Git push receipt in CPC-04.
<!-- Commit checkpoint: PR #5 (B4 Projects & Portfolio) -->

- [x] **Task 6 (`B16` / `UIB-10`): Migrate Account screens (`/account`, `/account/password`)** (depends on 0c, 0d)
  - **RED → GREEN:**
    - **RED:** Add B16 files to `MIGRATED_B_SCOPE_FILES`; create `web/components/account/__tests__/{profile-form,password-form}.dom.test.ts` and extend `personal-tokens-panel.dom.test.ts` for `ModalSurface` Escape/focus-restore from inner control, `datetime-local` expiry submission, and `role="alert"` / `role="status"` feedback.
    - **GREEN:**
      - `account/personal-tokens-panel.tsx`: migrate both `useModalA11y` create/edit dialogs → `ModalSurface size="md"`, 9 raw `<button>`s → `Button`, 4 raw `<input>`s (text + `datetime-local`) → `TextField`, 4 raw checkbox blocks → `CheckboxField`; add `role="alert"` on error and secret-warning paragraphs; replace `text-emerald-600` → `text-good`.
      - `account/{profile-form,password-form,notifications-panel}.tsx`: migrate raw inputs/buttons → `TextField` / `Button` (`variant="danger-soft"` / `"primary"`); add `role="alert"` / `role="status"` on error and saved banners (`role="alert"` on notification `failed` state).
      - `app/(app)/account/{page,password/page}.tsx`: adopt `PageHeader`.
    - **Docs:** Update `docs/screens/account.md`.
  - **Files:** `web/components/account/{personal-tokens-panel,profile-form,password-form,notifications-panel}.tsx`, `web/app/(app)/account/{page,password/page}.tsx`, tests & `docs/screens/account.md`, `b-scope-compliance.test.ts`.
  - **Logging & Diagnostics:** Zero `console.*`; token secrets appear only once inside the create modal's copy affordance and are never logged.
  - **Verification:** `vitest` (`components/account`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/push-notifications.spec.ts e2e/auth-lifecycle.spec.ts`.
  - **Evidence:** The RED guard found 24 Account violations and four DOM cases reproduced missing alerts or dialog semantics. The 357-test Phase 2 run passed, including preserved profile and password payloads, ISO expiry serialization, initial focus and both token modal Escape paths. Touched-file lint and Web typecheck passed. All six notification and token dialog cases and four auth lifecycle cases passed in Chromium.
<!-- Commit checkpoint: PR #6 (B16 Account) -->

- [x] **Task 7 (`B17` / `UIB-11`): Migrate Work & Activity non-filter controls (`/work`, `/activity`)** (depends on 0c, 0d)
  - **RED → GREEN:**
    - **RED:** Add B17 files to `MIGRATED_B_SCOPE_FILES`; create `web/components/work/__tests__/work-table.dom.test.ts` and `web/components/activity/__tests__/activity-feed.dom.test.ts` testing saved-view create/delete, GET-form `mine=1` `CheckboxField` serialization + `defaultSelected` prop change, and `markRead` action + `role="alert"` on failure.
    - **GREEN:**
      - `work/work-table.tsx`: preserve A-scope `SelectField` dropdowns; migrate saved-view `draftName` → `TextField size="sm"`, save/remove raw `<button>`s → `Button size="sm" isIconOnly` (preserving `BookmarkIcon`/`TrashIcon` + `aria-label`), GET-form submit → `Button variant="secondary" size="md" type="submit"`.
      - `activity/activity-feed.tsx`: preserve A-scope `SelectField` dropdowns; migrate `mine` checkbox → `CheckboxField` (`name="mine" value="1"`), GET-form submit → `Button variant="secondary" size="md" type="submit"`, `markRead` → `Button variant="secondary" size="sm"`.
      - `app/(app)/work/page.tsx`: style `/specialist-assignments` `<Link>` inside `PageHeader` `actions` via `buttonRecipe({ variant: "secondary", size: "md" })`.
    - **Docs:** Update `docs/screens/{work,activity}.md`.
  - **Files:** `web/components/work/work-table.tsx`, `web/components/activity/activity-feed.tsx`, `web/app/(app)/work/page.tsx`, tests & `docs/screens/{work,activity}.md`, `b-scope-compliance.test.ts`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `role="alert"` on `markReadFailed`.
  - **Verification:** `vitest` (`components/work`, `components/activity`, `app/(app)/work`, `app/(app)/activity`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/work-table.spec.ts e2e/activity-feed.spec.ts`.
  - **Evidence:** The RED guard found six Work and Activity violations, and the DOM tests reproduced Mine selection drift and the legacy saved-view action. The 357-test Phase 2 run passed, including browser data storage, the GET form value and the failure alert. Touched-file lint and Web typecheck passed. All five Work and two Activity Chromium cases passed.
<!-- Commit checkpoint: PR #7 (B17 Work & Activity styling) -->

---

### Phase 3: Project Board, Tabs, Task Detail, Agent Detail & Evaluations

- [x] **Task 8a (`B5a` / `UIB-12`): Migrate Project Board, HITL, Tokens & Config-Persist Surfaces (`/projects/[slug]`)** (depends on 0c, 0d)
  - **Goal:** Eliminate all 6 button radii (`0/4/6/10/18px/full`) and 8 heights on the board surface, fix 15+ `text-white` dark-mode contrast defects, and migrate `token-actions` & `new-task-modal` onto `ModalSurface`.
  - **RED → GREEN:**
    - **RED:** Add B5a files to `MIGRATED_B_SCOPE_FILES`; extend `token-actions.test.ts` (or add `token-actions.dom.test.ts`) for `ModalSurface` Escape/focus-restore from inner control.
    - **GREEN:**
      - `board/hitl-decision-controls.tsx`: 21 raw `<button>`s → `Button` (fixing 12 `text-white` on `bg-amber`/`bg-danger`), 3 raw `<input>`s → `TextField`, 1 raw checkbox → `CheckboxField`, 4 raw `<textarea>`s → `TextareaField`.
      - `board/token-actions.tsx`: `useModalA11y` dialog → `ModalSurface size="md"`, 13 raw `<button>`s → `Button`, raw `<select>` → `SelectField`, text input → `TextField`, checkbox → `CheckboxField`; delete `BTN_NEUTRAL`/`BTN_PRIMARY`.
      - `projects/{config-persist-dialog,config-persist-control}.tsx`: replace 8+2 bare HeroUI `<Button>`s (eliminating `4px` `rounded` drift!) → `Button`, 2 bare `<TextArea>`s → `TextareaField`; delete `buttonClass`.
      - `board/{new-task-modal,run-hitl-response,run-takeover-actions,task-launch-hold-control,task-launch-intent-status,assignment-actions,task-queue-controls,board-tools}.tsx`: migrate bare HeroUI `<Modal>` in `new-task-modal.tsx` → `ModalSurface size="md"` (preserving `autoFocus` on title `TextField`), all bare HeroUI `<Button>`s (`18px` pill drift) and raw `<button>`s → `Button`, raw/bare inputs/selects/textareas → `TextField`/`SelectField`/`TextareaField`.
    - **Assertion migrations:** Update `web/components/board/__tests__/*` assertions for `SelectField` / `ModalSurface`.
    - **Docs:** Update `docs/screens/projects/project-board.md`.
  - **Files:** 12 components above, `web/components/board/__tests__/*`, `b-scope-compliance.test.ts`, `docs/screens/projects/project-board.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `ConfirmDialog` busy-lock, feedback toasts, and `role="alert"` error banners.
  - **Verification:** `vitest` (`components/board`, `components/projects`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{m11b-takeover,m17-hitl-hybrid,consensus-resolution,plan-review-decisions,social-board,m16-external-operations}.spec.ts`.
  - **Evidence:** Compliance and project token focus-restore checks recorded RED and passed. Focused tests passed (563 in 58 files), with clean touched ESLint, TypeScript and documentation links. The six specified Chromium specs passed across two runs, including consensus EN/RU, M17, takeover, external operations, plan review and social Board. New-task focus and failed-draft retention plus CPC-02 through CPC-04 passed against the production build.
<!-- Commit checkpoint: PR #8 (B5a Project Board & HITL/Token/Config) -->

- [x] **Task 8b (`B5b` / `UIB-13`): Migrate Project Tabs & Modals — Members, Automations, MCP, Git, Agents-Attach, Dependencies & Packages** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B5b files to `MIGRATED_B_SCOPE_FILES`; create `web/components/project/__tests__/project-members-panel.dom.test.ts` testing all 3 modals' focus trap, focus-inside-before-Escape restore, and `SelectField` role submission.
    - **GREEN:**
      - `project/project-members-panel.tsx`: migrate all 3 un-trapped custom modals → `ModalSurface size="md"`, 17 buttons → `Button`, 2 selects → `SelectField`, 1 input → `TextField`.
      - `automations/automations-panel.tsx`: preserve A-scope `Tabs` & `ConfirmDialog`; migrate 8 buttons → `Button`, 1 select → `SelectField`, 2 inputs (`datetime-local` + text) → `TextField`.
      - `board/panels/mcp-panel.tsx`: unify bare HeroUI `<Select>` + raw `<select>` → `SelectField`; migrate 8 buttons → `Button`; delete `actionBtn`.
      - `board/panels/agents-attach-edit-modal.tsx`: migrate un-trapped modal → `ModalSurface size="xl"`, 11 checkboxes → `CheckboxField`, 4 selects → `SelectField`, 5 text/number inputs → `TextField`, 1 textarea → `TextareaField`, 8 buttons → `Button`.
      - `board/panels/project-git-settings-control.tsx`: migrate custom modal → `ModalSurface size="md"`, 9 buttons → `Button`, 2 selects → `SelectField`, 2 inputs → `TextField`.
      - `board/panels/dependency-declarations.tsx`: 6 buttons → `Button`, 1 input → `TextField`; delete `buttonClass`.
      - `board/panels/{mcp-modal,mcp-bind-dialogs,auto-promotion-lane-modal}.tsx`: migrate `useModalFocusTrap` / un-trapped modals → `ModalSurface size="lg"` (delete `DialogFrame` in `mcp-bind-dialogs.tsx`; keep semantic native `<input type="radio">` at `mcp-bind-dialogs.tsx:242` with narrow line allowlist); migrate all buttons/selects/inputs/checkboxes/textareas → `@/components/ui/*`.
      - Adjacent panel siblings: `board/panels/{agents-attach-panel,integrations-panel,project-packages-section,repo-fetch-button}.tsx` → `Button` / `SelectField`.
    - **Assertion migrations:** Update `board/panels/__tests__/*`, `automations/__tests__/*`, and E2E specs `e2e/mcp-hub.spec.ts:49`, `e2e/project-members.spec.ts:45,94`, `e2e/package-management.spec.ts:285`, `e2e/forked-package-loop.spec.ts:428,429,478,508` (via `chooseSelectOption`).
    - **Docs:** Update `docs/screens/projects/{project-automations,project-mcps-hub,project-settings-agents,project-settings-git}.md` (fixing stale `useModalFocusTrap` claim at `project-settings-agents.md:86`!).
  - **Files:** 14 components above, tests & E2E specs above, `b-scope-compliance.test.ts`, 4 `docs/screens/projects/*.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `ConfirmDialog` busy-lock and accessible mutation error alerts.
  - **Verification:** `vitest` (`components/project`, `components/board/panels`, `components/automations`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{project-members,project-automations,mcp-hub,auto-promotion,package-management,run-schedules}.spec.ts`.
  - **Evidence:** Source and all three member-modal regressions recorded RED before migration. All 184 focused cases passed across the Project panels run and the corrected MCP overlay rerun. Touched ESLint and TypeScript passed. All six targeted production Chromium specs passed across two invocations, including the database-verified add/change/remove member lifecycle and package attach/dependency repair. The forked package test now uses the B5b selector for both attach choices; its evaluation-pin selectors belong to B8.
<!-- Commit checkpoint: PR #9 (B5b Project Tabs & Modals) -->

- [x] **Task 9 (`B6` / `UIB-14`): Migrate Task Detail (`/projects/[slug]/tasks/[number]`)** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B6 files to `MIGRATED_B_SCOPE_FILES`; extend `task-card-editing.test.ts` (or `task-card-editing.dom.test.ts`) to assert `ModalSurface` uses `disableTransform` (no CSS transform containing block displacing `TaskMarkdownEditor` caret popovers) and restores focus on Escape.
    - **GREEN:**
      - `board/task-card-editing.tsx`: portal modal → `ModalSurface size="xl" disableTransform`, 7 buttons → `Button`, 1 select → `SelectField`, 4 inputs → `TextField`.
      - `board/launch-popover.tsx`: `useModalFocusTrap` portal modal → `ModalSurface size="xl"`, unify bare HeroUI `<Select>` + raw `<select>` → `SelectField`, 8 bare `<Button>` + 5 raw `<button>` → `Button` (fixing `text-white`), 3 inputs (`text`/`datetime-local`) → `TextField`, 2 checkboxes → `CheckboxField`.
      - `agents/task-agent-launch-control.tsx`, `social/task-agent-actions.tsx`, `board/task-user-clarifications.tsx`, `agents/task-qualification-control.tsx` (1st of 5 `const button` copies): migrate all buttons/selects/checkboxes/textareas → `@/components/ui/*` and delete local `button`/`buttonClass`.
      - Adjacent `social/{comment-composer,relations-editor,follow-button,task-complete-action}.tsx`: migrate buttons/selects/inputs → `@/components/ui/*` (keep `comment-composer.tsx` mention `<textarea>` styled with `fieldRecipe({ multiline: true })`, plus `task-markdown-editor.tsx` & `task-markdown-toolbar.tsx` as documented rich-editor exceptions).
    - **Assertion migrations:** Update `board/__tests__/{task-card-editing,launch-popover*,task-user-clarifications}.test.ts`, `social/__tests__/*`, `e2e/task-launch-gating.spec.ts:398`, and `e2e/_seed/task-agent-launch.ts:49` (via `chooseSelectOption`).
    - **Docs:** Update `docs/screens/projects/task-detail.md`.
  - **Required selection:** `task-user-clarifications.tsx` currently relies on browser validation: its submit handler maps every non-`yes` value to `false`. Before migrating the required select, add a RED test that submits an empty selection directly and observes no request. Validate `yes` or `no` before computing the boolean and publish a field-linked localized error. Assert both valid boolean payloads and preserve the required text-answer behavior.
  - **Files:** 10 components above, tests & E2E specs above, `b-scope-compliance.test.ts`, `docs/screens/projects/task-detail.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `ConfirmDialog` busy-lock and accessible launch precondition errors.
  - **Verification:** `vitest` (`components/board`, `components/social`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{task-detail-states,task-edit-fields-scroll,task-clarification,task-launch-gating,agent-mentions,platform-agents-launch}.spec.ts`.
  - **Evidence:** RED captured the missing selection guard, modal transform and source drift. The focused tests passed after migration, including all 93 launch, task-editor and clarification interaction cases after focus repairs. Scoped ESLint, TypeScript and docs links passed. All six targeted production Chromium specs passed across reruns, including the 12 viewport/locale/theme cases, mentions, short-viewport editing, native agent scheduling, reviewed PR delivery, and RU hold/replace/cancel with focus restoration.
<!-- Commit checkpoint: PR #10 (B6 Task Detail) -->

- [x] **Task 10 (`B7` / `UIB-15`): Migrate Project Agent Detail (`/projects/[slug]/agents/[agentId]`)** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B7 files to `MIGRATED_B_SCOPE_FILES`; create `web/components/agents/__tests__/{agent-retry-batch-control,agent-retry-history-selection}.dom.test.ts` testing batch checkbox select-all/row toggle, retry submission, and `ConfirmDialog` busy-lock.
    - **GREEN:**
      - Delete the remaining 4 `const button` copies (`agent-retry-control`, `agent-retry-batch-control`, `agent-incident-card`, `human-assessment-form`) and `const field` (`human-assessment-form`).
      - `agents/agent-history.tsx`: 3 GET-form raw selects (`status`, `triggerSource`, `outcome`) → `SelectField` (preserving hidden `<input name="tab">`), submit → `Button size="md" type="submit"`.
      - `agents/{agent-retry-control,agent-retry-batch-control,agent-incident-card,human-assessment-form,agent-retry-history-selection}.tsx`: migrate all 27 buttons, 7 selects, 4 checkboxes, 1 input, 2 textareas → `@/components/ui/*`.
      - Route & sibling agent tabs: `app/(app)/projects/[slug]/agents/[agentId]/page.tsx` (`PageHeader` + `Tabs mode="nav"`), plus bare HeroUI cleanup in `agents/{agent-memory-control,agent-memory-navigation,agent-memory-promotion,agent-memory-redact,legacy-memory-reader,project-agent-definition-editor}.tsx` (`ModalSurface size="lg"` for memory edit/redact modals).
    - **Assertion migrations:** Update `agents/__tests__/{agent-retry-control,human-assessment-form,agent-memory-control}.dom.test.ts` and `e2e/platform-agents-activity.spec.ts:512,623,797,798,827` (via `chooseSelectOption`).
    - **Docs:** Update `docs/screens/projects/project-agent-history.md`.
  - **Files:** 13 files above, tests & E2E spec above, `b-scope-compliance.test.ts`, `docs/screens/projects/project-agent-history.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `role="alert"` retry/assessment failure banners and non-bubbling `document` Escape behavior tested in `human-assessment-form.dom.test.ts`.
  - **Verification:** `vitest` (`components/agents`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/platform-agents-{activity,operational,quarantine,memory}.spec.ts`.
  - **Evidence:** Source and page selection test recorded RED. All 48 agent and compliance cases passed, covering select-all, exact retry requests, busy Escape handling and retained assessment. Touched ESLint and TypeScript passed. All four targeted production Chromium specs passed across runs, including exact retry runner ID, optional assessment, the operational and quarantine actions, and the EN/RU Memory edit and revision restore.
<!-- Commit checkpoint: PR #11 (B7 Project Agent Detail) -->

- [x] **Task 11 (`B8` / `UIB-16`): Migrate Evaluations & Evaluation Settings (`#13–#16`, `/settings/evaluations`)** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B8 files to `MIGRATED_B_SCOPE_FILES`; create `web/components/evaluations/__tests__/study-list.dom.test.ts` and `web/components/settings/__tests__/{judge-panel-modal,profile-modal}.dom.test.ts` testing `ModalSurface` open, focus-inside-before-Escape restore, numeric input bounds, and submit payloads.
    - **GREEN:**
      - `evaluations/study-list.tsx`: `useModalFocusTrap` portal → `ModalSurface size="md"`, 5 buttons, 1 select, 1 input, 1 textarea → `@/components/ui/*`.
      - `evaluations/study-lab.tsx`: 3 buttons, 2 selects, 4 checkboxes, 1 textarea → `@/components/ui/*` (keep semantic native radio at L601 with `accent-amber` + narrow line allowlist, preserving `study-lab.test.ts:130`).
      - `evaluations/controlled-launch.tsx`: un-trapped portal → `ModalSurface size="xl"`, 9 buttons, 3 selects, 3 text/number inputs (incl. `list` prop for `<datalist>`), 1 checkbox → `@/components/ui/*`.
      - `evaluations/standardization-panel.tsx`: 4 buttons → `Button`.
      - `settings/evaluations/{evaluations-settings,judge-panel-modal,profile-modal}.tsx`: `evaluations-settings` (10 buttons → `Button` / `Tabs`, fix `text-white` on `bg-danger`), `judge-panel-modal` (`useModalFocusTrap` → `ModalSurface size="lg"`), `profile-modal` (`useModalFocusTrap` → `ModalSurface size="md"`).
      - `app/(app)/settings/evaluations/page.tsx`: adopt `PageHeader`.
    - **Assertion migrations:** Update `evaluations/__tests__/*`, `settings/__tests__/evaluations-settings.test.ts`, and `e2e/evaluation-lab.spec.ts:278` (via `chooseSelectOption`).
    - **Docs:** Update `docs/screens/projects/project-evaluations.md`.
  - **Files:** 8 files above, tests & E2E spec above, `b-scope-compliance.test.ts`, `docs/screens/projects/project-evaluations.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `RunStreamLiveness` accessible live state and `role="alert"` preflight errors.
  - **Verification:** `vitest` (`components/evaluations`, `components/settings/__tests__/{evaluations-settings,judge-panel-modal,profile-modal}*`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/evaluation-lab.spec.ts`.
  - **Evidence:** The source guard and all three modal checks failed before migration and passed after it. All 70 focused cases passed, covering dialog focus, numeric bounds and exact evaluation payloads. Touched ESLint and TypeScript passed. Production Chromium passed Evaluation Lab and the forked-package loop, including controlled variant pins for distinct upstream and local cuts.
<!-- Commit checkpoint: PR #12 (B8 Evaluations) -->

---

### Phase 4: Runs/Scratch, Knowledge/Brain/Librarian, Studio, Flows, Settings & Specialist Assignments

- [x] **Task 12 (`B9` / `UIB-17`): Migrate Run Detail (`/runs/[runId]`), Evidence Graph & Scratch (`#20–#22`)** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B9 files to `MIGRATED_B_SCOPE_FILES`; create `web/components/board/__tests__/evidence-graph-modal.dom.test.ts` and `web/components/scratch/__tests__/scratch-launcher.dom.test.ts` verifying `EvidenceGraph` `ModalSurface` focus-inside-before-Escape restore and `ScratchLauncher` `SelectField` + attachment form submission.
    - **GREEN:**
      - `runs/run-recover-actions.tsx`: 7 buttons (incl. `ConfirmDialog` actions, fixing `text-white`) → `Button` (keep native radios at L320/330 with `accent-amber` + narrow allowlist, preserving `run-recover-actions.dom.test.ts:154`).
      - `runs/run-peek-panel.tsx`: 5 visible action buttons → `Button` (keep documented responsive dual-mode split-pane `useModalA11y`+`useInertSiblings` shell).
      - `runs/{node-interrupt-controls,node-interrupt-trigger,run-continuation-actions,auto-promotion-panel,run-header}.tsx`: delete duplicated `buttonBase`/`ICON_BTN`, migrate all buttons/selects/textareas → `@/components/ui/*` (fixing `text-white`).
      - `runs/review-panel.tsx`: 3 bare HeroUI `<Button>`s → `Button`, bare `<Select>` → `SelectField`, bare `<Input type="hidden">` (L857) → native `<input type="hidden">`, 2 checkboxes → `CheckboxField`.
      - `runs/run-transcript-history.tsx`: 4 bare HeroUI `<Button>`s (L1392–1501) → `Button size="sm" variant="secondary"`; delete `controlClass`.
      - `board/evidence-graph.tsx`: `useModalA11y` modal → `ModalSurface size="xl"`, 3 raw selects → `SelectField size="sm"`, bare `<Chip>` → `StatusChip` (keep A-scope `ClearFiltersButton`).
      - `scratch/{scratch-launcher,scratch-composer,scratch-conversation,scratch-inspector-actions,scratch-permission-panel}.tsx`: migrate all buttons (unifying 3 radii in `scratch-permission-panel.tsx`), 8 selects → `SelectField`, checkbox → `CheckboxField`, text inputs/textareas → `TextField`/`TextareaField` (keep native `type="file"` and documented `#f27f4c` Claude brand mark); replace `scratch-conversation.tsx` status pill with `StatusChip`.
      - Adjacent `runs/{context-usage-meter,delivery-policy-cancel-button,operational-run-result,run-peek-navigation,run-timing-detail,run-wait-card,gate-chat-panel,report-autonomous-reversal,run-header-promotion-action}.tsx`: migrate bare HeroUI `<Button>`s and raw controls → `@/components/ui/*`.
    - **Assertion migrations:** Update `runs/__tests__/*`, `scratch/__tests__/*`, `e2e/scratch-launch.spec.ts:62,63`, `e2e/flow-waits.spec.ts:140,146`, and `e2e/child-run-peek.spec.ts:1443` (via `chooseSelectOption`).
    - **Docs:** Update `docs/screens/runs/{flow-run,scratch-run,workbench,child-run-peek}.md`.
  - **Required selection:** `run-wait-card.tsx` must reject a missing or unavailable outcome in resolve and signal operations before building the request. Preserve the current first available outcome default and the `outcome` FormData name. Pin the empty-options case and a non-default valid outcome in the existing run-wait regression tests.
  - **Files:** 23 components above, tests & E2E specs above, `b-scope-compliance.test.ts`, 4 `docs/screens/runs/*.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `aria-live` SSE liveness and `role="alert"` recovery/interrupt errors.
  - **Verification:** `vitest` (`components/runs`, `components/scratch`, `components/board/__tests__/evidence-graph-modal.dom.test.ts`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{adr161-node-interrupt,adr160-rework-claim,child-run-peek,run-transcript-history,m12-evidence-graph,scratch-launch,scratch-composer,scratch-detail,flow-waits,gate-chat}.spec.ts`.
  - **Evidence:** RED recorded the missing outcome guards, modal and Scratch selector regressions. All 341 focused Runs, Scratch, Brain and Librarian cases passed together, including preserved multipart file submission and exact resolve/signal outcomes. Scoped lint and TypeScript passed. All ten production Chromium spec groups passed across runs, including both languages of Peek, the interrupt, evidence-filter and payload flows, transcript restoration, waits, gate chat, and Scratch launch and composer.
<!-- Commit checkpoint: PR #13 (B9 Runs & Scratch) -->

- [x] **Task 13 (`B10` / `UIB-18`): Migrate Knowledge (`#23–#32`), Project Brain, Company Grants & Librarian** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B10 files to `MIGRATED_B_SCOPE_FILES`; create `web/components/librarian/__tests__/librarian-memory-dialog.dom.test.ts` and `web/components/brain/__tests__/knowledge-proposal-form.dom.test.ts` testing `ModalSurface` Escape/focus-restore from inner control, proposal form submission, and `SelectField` GET-form query serialization.
    - **GREEN:**
      - `app/(app)/knowledge/{page,memory/page,proposals/page,reviews/page}.tsx`: replace 9 GET-form raw selects → `SelectField` (uncontrolled `name` + `defaultValue`), raw search input → `SearchField`, bare HeroUI pill `<Button>` / raw submit → `Button variant="secondary" size="md" type="submit"` (preserve hidden `<input>`s).
      - `app/(app)/settings/company-grants/{page,new/page}.tsx`: adopt `PageHeader`; replace bare `<Input>` & `<Button>` → `TextField` & `Button`.
      - `brain/{knowledge-view,knowledge-decision-controls,knowledge-proposal-form,company-grant-form,company-grant-revoke,project-brain-actions,project-brain-panel,brain-memory-search}.tsx`: migrate all bare HeroUI & raw controls → `@/components/ui/*` (unifying Brain style C and deleting `actionClass`/`searchButtonClass`/`knowledgeFieldClass` once unused).
      - `librarian/librarian-panel.tsx`: migrate all 18 raw `<button>`s (incl. `ConfirmDialog` actions) → `Button` and composer `<textarea>` → `TextareaField` (or `fieldRecipe({ multiline: true })` if autosize ref requires native textarea); keep documented responsive docked/fullscreen drawer shell (`useModalA11y`).
      - `librarian/librarian-memory-dialog.tsx`: migrate `useModalA11y` hand-rolled modal → `ModalSurface size="lg"`, 7 buttons, 2 selects, 1 checkbox, 1 input, 1 textarea → `@/components/ui/*`.
      - `librarian/{librarian-work,librarian-question}.tsx`: migrate 7 raw `<button>`s and 1 bare `<Button>` → `Button`.
    - **Assertion migrations:** Update `brain/__tests__/*`, `librarian/__tests__/panel.dom.test.ts`, `e2e/company-brain.spec.ts:295,564,593`, and `e2e/inbox.spec.ts:288` (via `chooseSelectOption`).
    - **Docs (incl. System Analytics fix):** Update `docs/system-analytics/librarian-surface.md:142` (`LUI-05`: replace stale `useModalFocusTrap` with `useModalA11y` for the responsive panel drawer + `ModalSurface` for `LibrarianMemoryDialog`), `docs/screens/chrome/librarian-panel.md:88`, `docs/screens/company-brain.md`, and `docs/screens/projects/project-brain.md`.
  - **Required selection:** Preserve the existing client guards for the grant principal, proposal owner, and memory promotion target. Test that an empty required choice yields localized feedback and issues no mutation, while a valid selection preserves the existing payload.
  - **Files:** 18 files above, tests & E2E specs above, `b-scope-compliance.test.ts`, 4 docs above.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `ConfirmDialog` busy-lock and accessible error/status regions in proposal review, grant revocation, and librarian turns.
  - **Verification:** `vitest` (`components/brain`, `components/librarian`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; `CI=true pnpm validate:docs:all`; targeted E2E `e2e/{company-brain,inbox,librarian-panel}.spec.ts`.
  - **Evidence:** The source guard and new dialog/form cases were red before migration. All 59 focused cases passed, including portaled Escape and focus restoration, native FormData, localized missing owner/principal/target feedback with zero mutations, and exact valid payloads. TypeScript, touched ESLint, and the complete docs gate passed. Isolated production Chromium passed all Company Brain, Inbox, and Librarian cases across the initial run and localized correction and administrator grant reruns.
<!-- Commit checkpoint: PR #14 (B10 Knowledge, Brain & Librarian) -->

- [x] **Task 14a (`B11a` / `UIB-19`): Migrate Studio Packages, Composition, Catalog & Package Sources** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B11a files to `MIGRATED_B_SCOPE_FILES`; extend `upstream-sync-controls.dom.test.ts`, `package-composition.dom.test.ts`, and `package-sources-panel.test.ts` to assert `ModalSurface` focus-inside-before-Escape restore and unified `Button`/`CheckboxField`/`SelectField`.
    - **GREEN:**
      - `studio/{local-packages-list,package-composition,packages-list,catalog-import-panel,package-detail,element-fork-button,fork-to-edit-button}.tsx`: delete `ICON_BTN`, remove bare `@heroui/react` `Button`/`Checkbox`/`Select`/`Input`/`SearchField`, migrate all raw & bare controls → `@/components/ui/*`.
      - `studio/{upstream-sync-controls,import-dialog,cut-version-dialog,attach-to-project-button,publish-dialog,upstream-divergence-drawer}.tsx`: migrate all 6 hand-rolled modals → `ModalSurface` (`size="md"` / `"lg"`, keeping native `<input type="file" webkitdirectory>` in `import-dialog.tsx` via narrow allowlist) and migrate inner controls → `@/components/ui/*`.
      - `settings/{package-sources-panel,package-source-modal}.tsx`: migrate hand-rolled modal → `ModalSurface size="md"`, source-kind radio toggle → `Tabs mode="radio"`, inputs/buttons/checkbox → `@/components/ui/*`, `fieldLabel` → `FIELD_LABEL_CLASS`.
      - `app/(app)/studio/{page,local/page,packages/page,packages/[ref]/page,sources/page}.tsx`: adopt `PageHeader`.
    - **Assertion migrations:** Update matching Studio & `package-sources-panel` tests and `e2e/forked-package-loop.spec.ts:570` (via `chooseSelectOption`).
    - **Docs:** Update `docs/screens/studio/{README,local-workspace,package-viewer,sources}.md`.
  - **Files:** 20 files above, tests, `e2e/forked-package-loop.spec.ts`, `b-scope-compliance.test.ts`, 4 `docs/screens/studio/*.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `attach-to-project-button-focus.dom.test.ts` focus-restore and `ConfirmDialog` busy-lock.
  - **Verification:** `vitest` (`components/studio`, `components/settings/__tests__/package-sources-panel.test.ts`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{studio,studio-import,studio-package-viewer,package-management,forked-package-loop}.spec.ts`.
  - **Evidence:** The source guard and sync focus case failed before migration. All 104 focused cases passed, covering portal focus and Escape, source kinds and enabled state, and unchanged cut and sync payloads. TypeScript and touched lint passed. All five targeted production Chromium specs passed across the initial run and the forked loop rerun, including real Git discovery, repair, fork, evaluation pins, install-and-sync, conflict resolution, and publish.
<!-- Commit checkpoint: PR #15 (B11a Studio Packages & Sources) -->

- [x] **Task 14b (`B11b` / `UIB-19`): Migrate Studio Editor, File Navigator & Authoring Dialogs** (depends on 0c, 0d)
  - **RED → GREEN:**
    - **RED:** Add B11b files to `MIGRATED_B_SCOPE_FILES`; extend `package-file-navigator.dom.test.ts`, `create-flow-dialog.test.ts`, and `change-review-dialog.test.ts` for `ModalSurface` focus-restore and `TextField` `inputRef` auto-select in `FocusInput`.
    - **GREEN:**
      - `studio/package-file-navigator.tsx`: migrate toolbar/action raw `<button>`s → `Button size="sm"` (`isIconOnly` where appropriate) and `FocusInput` → `TextField size="sm"` with `inputRef` (keep semantic file-tree/breadcrumb `<button>`s with narrow line allowlist).
      - `studio/{local-package-editor,local-package-diff-drawer,package-manifest-form,studio-ai-tab}.tsx`: migrate all raw buttons, selects, inputs, textareas → `@/components/ui/*`.
      - `studio/{change-review-dialog,create-flow-dialog}.tsx` & `flows/package-files-editor.tsx`: migrate all 3 hand-rolled modals → `ModalSurface size="lg"` and inner controls → `@/components/ui/*` (keep hidden `<input>` and file-tree nav buttons).
    - **Docs:** Update `docs/screens/studio/editor.md`.
  - **Files:** 8 components above, tests (`studio/__tests__/*`, `flows/__tests__/package-files-editor.test.ts`), `b-scope-compliance.test.ts`, `docs/screens/studio/editor.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve local-editor blocking-error alerts and dirty-state warnings.
  - **Verification:** `vitest` (`components/studio`, `components/flows/__tests__/package-files-editor.test.ts`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{studio-local-edit,studio-diff}.spec.ts`.
  - **Evidence:** The source guard failed before migration. All 113 focused cases passed, including Escape and opener focus, inline rename auto-selection, path validation, and Studio assistant runner selection. Touched ESLint and TypeScript passed. Production Chromium passed Studio Diff and all Studio Local Edit cases, including editor creation, reference and schema editing, keyboard controls, and the Catalog stale-reply and two-project delivery rerun.
<!-- Commit checkpoint: PR #16 (B11b Studio Editor & Authoring Dialogs) -->

- [x] **Task 15 (`B12` / `UIB-20`): Migrate Flow Graph Editor, Node Forms & Artifact Editors (`#43–#44`)** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B12 files to `MIGRATED_B_SCOPE_FILES`; extend `edge-connect-modal.test.ts` (or `edge-connect-modal.dom.test.ts`) for `ModalSurface` Escape/focus-restore and `gate-form`/`wait-fields` tests for `SelectField` transitions.
    - **GREEN:**
      - `flows/flow-graph-editor.tsx`: 8 raw toolbar/drawer `<button>`s → `Button size="sm"`.
      - `flows/edge-connect-modal.tsx`: hand-rolled modal → `ModalSurface size="md"`, buttons → `Button`, text input → `TextField`, `LABEL_CLS` → `FIELD_LABEL_CLASS`.
      - `flows/node-form/{node-side-form,gate-form,wait-fields,flow-metadata-form,reference-combobox,schema-ref-field,string-list-field}.tsx`: migrate all buttons, selects, text/number inputs, checkboxes, textareas → `@/components/ui/*`; remove `LABEL_CLS`/`BTN_CLS`. **Preserve** `<input type="color">` at `node-side-form.tsx:1679` (narrow allowlist).
      - `flows/artifact-editors/{form-schema-builder,frontmatter-artifact-editor,mcp-template-editor}.tsx`: migrate all raw controls → `@/components/ui/*`; remove `LABEL_CLS`/`BTN_CLS`/`labelClass`.
      - Siblings `flows/{flow-editor-tabs,package-fork-button,editor-validation-summary,authored-cap-lock-shell}.tsx` → `Button` (delete `BTN_PRIMARY`; keep 5 hidden `<input>`s in `flow-editor-tabs.tsx`).
      - **Untouched exceptions:** `code-editor-inner.tsx`, `multi-select-field.tsx`, `editor-top-bar.tsx`.
    - **Assertion migrations:** Update 22 `components/flows/**/__tests__/*` suites and `e2e/flow-studio-artifacts.spec.ts:71,72,73` (via `chooseSelectOption`).
    - **Docs:** Update `docs/screens/studio/editor.md`.
  - **Files:** 16 components above, tests & E2E spec above, `b-scope-compliance.test.ts`, `docs/screens/studio/editor.md`.
  - **Logging & Diagnostics:** Zero `console.*`; flow validation issues surface through `editor-validation-summary` and `FieldError`.
  - **Verification:** `vitest` (`components/flows`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{flow-editor,m27-flow-editor,flows-authoring,flow-studio-artifacts,flow-waits}.spec.ts`.
  - **Evidence:** The source guard, edge-modal focus, and gate mode selection cases failed before migration. All 195 focused cases passed, covering typed-edge Escape and focus restoration, gate mode and artifact payloads, aligned field errors, and preserved structured editing. TypeScript and touched ESLint passed. All five planned production Chromium specs passed across runs, including wait transition serialization, typed-edge placement, and YAML re-seeding. The Studio reference-picker regression also passed.
<!-- Commit checkpoint: PR #17 (B12 Flows) -->

- [x] **Task 16 (`B13` / `UIB-21`): Migrate Platform Agents, MCPs, Settings, Project Settings Controls & Webhooks (`#46–#47, #51–#55`)** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B13 files to `MIGRATED_B_SCOPE_FILES`; extend `mcp-server-modal.dom.test.ts`, `acp-runner-modal.test.ts`, and `subscription-modal.test.ts` for `ModalSurface` scrollable body + Escape/focus-restore from inner control.
    - **GREEN:**
      - `settings/{agents-panel,mcp-servers-panel,acp-runners-panel}.tsx`: raw buttons/selects → `Button` / `SelectField`.
      - `settings/{mcp-server-modal,acp-runner-modal}.tsx`: hand-rolled modals → `ModalSurface size="lg"`, all raw buttons/selects/inputs/checkboxes → `@/components/ui/*`, `fieldLabel` → `FIELD_LABEL_CLASS`.
      - `settings/model-autocomplete.tsx`: bare HeroUI `<Chip>` → `StatusChip`, 2 raw `<button>`s → `Button`, raw `<input>` → `TextField` (keeping free-text + chip suggestion UX).
      - `settings/{librarian-settings-card,platform-completion-settings,brain-settings-panel,workspace-integrity-settings-card}.tsx`: migrate all bare HeroUI & raw controls → `@/components/ui/*` (`SwitchField` for on/off setting toggles, `CheckboxField` otherwise).
      - `board/panels/{auto-promotion-settings-control,autonomous-completion-settings,delivery-policy-settings-control,project-brain-settings-control,project-runner-settings-control,queue-settings-control,task-qualification-settings-control,flow-runner-reconfiguration-control}.tsx`: eliminate all bare HeroUI `<Button>`/`<Select>`/`<Input>` and raw controls; delete local `labelClass`/`field`.
      - `webhooks/{subscription-modal,subscriptions-table,deliveries-drawer,webhooks-panel-inner}.tsx`: `subscription-modal` → `ModalSurface size="lg"` + `@/components/ui/*`; table/drawer/panel buttons → `Button`.
      - `app/(app)/{agents,mcps,settings}/page.tsx`: adopt `PageHeader`.
    - **Assertion migrations:** Update 27 tests across `settings/__tests__/*`, `board/panels/__tests__/*`, `webhooks/__tests__/*`, and `e2e/platform-acp-runners.spec.ts:101` (via `chooseSelectOption`).
    - **Docs:** Update `docs/screens/{mcps,settings-acp-runners,settings-brain,projects/project-settings-brain}.md`.
  - **Files:** 25 files above, tests & E2E spec above, `b-scope-compliance.test.ts`, 4 `docs/screens/*.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `role="alert"` on test-connection/save failures; never log `env:` references or webhook secrets.
  - **Verification:** `vitest` (`components/settings`, `components/board/panels`, `components/webhooks`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/{platform-agents-page,platform-acp-runners,model-suggestions,mcps,m27-platform-mcp,outbound-webhooks,auto-promotion}.spec.ts`.
  - **Evidence:** The source guard and ACP, MCP, and webhook modal focus cases failed before migration. All 257 focused cases passed, including scrollable modal bodies, Escape focus restoration, exact configuration fields, and unavailable default-runner handling. Touched ESLint and TypeScript passed. All seven planned production Chromium specs passed, covering role-based access, runner/MCP management, model suggestions, signed webhook delivery and replay, and auto-promotion.
<!-- Commit checkpoint: PR #18 (B13 Agents, MCPs, Settings & Webhooks) -->

- [x] **Task 17 (`B15` / `UIB-21`): Migrate Specialist Assignments & Specialist Settings (`#56–#57`)** (depends on 0c, 0d, 0e)
  - **RED → GREEN:**
    - **RED:** Add B15 files to `MIGRATED_B_SCOPE_FILES`; create `web/components/specialist-assignments/__tests__/{assignment-form,binding-review-form}.dom.test.ts` verifying `SelectField` + `CheckboxField` submission payloads and GET-form `SelectField`/`CheckboxField` serialization.
    - **GREEN:**
      - `app/(app)/specialist-assignments/page.tsx`: preserve A-scope `PageHeader` & hidden `<input>`; upgrade GET-form 2 raw selects → `SelectField`, raw checkbox → `CheckboxField` (`name` + `value`), raw `Apply` → `Button variant="secondary" size="md" type="submit"`.
      - `app/(app)/settings/specialists/page.tsx`: adopt `PageHeader` and upgrade revision inspect form → `TextField size="sm"` (`type="number"`) + `Button size="sm" type="submit"`.
      - `specialist-assignments/{assignment-form,binding-review-form,operation-controls,stand-inspection-schedule-form,assignment-acceptance-form,assignment-delivery,assignment-knowledge,assignment-lifecycle,assignment-live-refresh,assignment-work}.tsx`: replace all bare HeroUI `<Button>`s (incl. inside `ConfirmDialog`) and raw selects/inputs/textareas/checkboxes → `@/components/ui/*`; delete local `field` constants; align `assignment-status-pill.tsx` with `StatusChip` / `statusChipClass`.
    - **Assertion migrations:** Update `specialist-assignments/__tests__/*.dom.test.ts`, `e2e/specialist-assignments.spec.ts:160`, and `e2e/live-stand-specialists.spec.ts:880,883,1771,1774` (via `chooseSelectOption`).
    - **Docs:** Update `docs/screens/{specialist-assignments,settings-specialists}.md`.
  - **Required selection:** Preserve the native first-choice defaults in the stand inspection schedule and validate both inspector and component membership before submission. An empty or removed choice produces a localized field error and no action call. Keep the existing assignment and component names and validate an empty list and a non-default choice in the interaction tests.
  - **Files:** 13 files above, tests & E2E specs above, `b-scope-compliance.test.ts`, 2 `docs/screens/*.md`.
  - **Logging & Diagnostics:** Zero `console.*`; preserve `ConfirmDialog` busy-lock and accessible `role="alert"` / `role="status"` feedback.
  - **Verification:** `vitest` (`components/specialist-assignments`, `b-scope-compliance.test.ts`); `eslint` 0 warnings; `typecheck` 0 errors; targeted E2E `e2e/specialist-assignments.spec.ts`.
  - **Evidence:** The pre-migration source guard and assignment/schedule interaction checks failed as expected. All 34 focused cases passed, including exact assignment and installation-scope payloads, default and non-default inspector/component choices, missing-choice feedback without an action, and exact recovery revisions. TypeScript and touched ESLint passed. All five Specialist Chromium cases passed with native GET serialization of status, owner, and mine, and localized access, cancellation and retained Memory.
<!-- Commit checkpoint: PR #19 (B15 Specialist Assignments) -->

---

### Phase 5: Legacy Cleanup, As-Built Docs Flip & Full Verification

- [x] **Task 18 (`UIB-22`): Retire `use-modal-focus-trap.ts`, flip all B-scope docs as-built & execute full CI-parity + live verification** (depends on 1–17)
  - **Deliverable:**
    - Verify via `rg "useModalFocusTrap" web/` that zero callers remain and delete `web/components/feedback/use-modal-focus-trap.ts` (and any dedicated unit test solely for that deleted hook).
    - Verify via `rg "useModalA11y" web/` that ONLY the 4 documented responsive dual-mode split-pane drawers remain (`librarian-panel.tsx`, `run-peek-panel.tsx`, `run-shell.tsx`, `flow-run-center.tsx`).
    - Grep-verify zero residual B-scope `Designed` tags across `docs/screens/`, `docs/system-analytics/librarian-surface.md`, and `.ai-factory/specs/ui-compliance-styling-b-scope.md`; update `web/CLAUDE.md` and `.ai-factory/rules/frontend.md` with `PopoverSurface` and finalized B-scope compliance notes; record exact as-built verification numbers in `.ai-factory/specs/ui-compliance-styling-b-scope.md`.
    - Execute every gate in the Final Verification Matrix below.
  - **Files:** Delete `web/components/feedback/use-modal-focus-trap.ts`; update `docs/screens/components.md`, `web/CLAUDE.md`, `.ai-factory/rules/frontend.md`, `.ai-factory/specs/ui-compliance-styling-b-scope.md`.
  - **Logging & Diagnostics:** Zero `console.*` across all touched files; live Chrome DevTools pass reports zero console errors, zero hydration mismatches, zero 500s, and zero `MISSING_MESSAGE`.
  - **Verification:** All 8 gates in the Final Verification Matrix below exit `0`.
  - **Evidence:** All eight final verification gates passed. Vitest discovered every new test file and ran 9,782 passing cases across 972 files. Docs, contracts, TypeScript, production build and source checks passed. ESLint reported 0 errors, 0 changed-file warnings and 4,591 total warnings against 4,661 at baseline. Chrome DevTools verified all eight viewport, locale and theme combinations with exact shared geometry, focus and stacking, fixed caret placement, dialog scrolling, and zero console, hydration, 5xx or missing-message issues.
<!-- Commit checkpoint: Phase 5 (Task 18) -->

---

## Final Verification Matrix (CI Parity + Live UI Check)

1. **Test-runnability check:**
   ```bash
   pnpm --filter maister-web exec vitest list --project unit
   ```
   Every newly created `*.test.ts` file (including `b-scope-compliance.test.ts` and `popover-surface.dom.test.ts`) MUST appear.
2. **Docs & contracts gate (CI parity):**
   ```bash
   CI=true pnpm validate:docs:all
   CI=true pnpm validate:contracts
   ```
3. **Type check (CI parity):**
   ```bash
   NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter maister-web typecheck
   ```
4. **Lint (zero errors, zero warnings in touched files, total warnings ≤ Task 0a baseline):**
   ```bash
   pnpm --filter maister-web exec eslint .
   ```
5. **Full unit, DOM, i18n, and compliance guard suite:**
   ```bash
   pnpm --filter maister-web test:unit
   ```
   Zero failures, zero skipped new tests, zero React/React-Aria warnings in `.dom.test.ts` output.
6. **Completion source-sentinel sweep (must return 0 unintended matches):**
   ```bash
   rg -n "AutoCloseDetails|useModalFocusTrap" web/ docs/
   rg -n 'from "@heroui/react"' web/components web/app
   rg -n "text-white" web/components web/app
   ```
   - `AutoCloseDetails|useModalFocusTrap`: **0 matches** in `web/` and `docs/` (excluding historical ADR/plan archives and synthetic test fixtures).
   - `from "@heroui/react"`: outside `web/components/ui/*`, ONLY unwrapped layout/status primitives (`Spinner`, `Popover`/`Tooltip` if any remain outside `PopoverSurface`).
   - `text-white`: **0 occurrences** paired with `bg-amber` or `bg-danger`.
7. **Production build:**
   ```bash
   pnpm --filter maister-web build
   ```
8. **Live browser audit (`chrome-devtools-mcp` against `pnpm --filter maister-web start`, `1440×900` desktop + `390×844` mobile, EN & RU, light & dark):**
   - **TopNav (`B1`):** All TopNav controls (`Librarian`, `EN · RU`, `Theme`, `UserMenu`, `HomeSwitch`, `WorkspaceSwitch`, mobile drawer toggle) compute exact `36px` height on one row; `UserMenu` and collapsed rail flyouts open/close via `PopoverSurface` with Escape + focus restore and sit below `z-[200]` modals.
   - **Auth (`B2`):** `/login` and `/change-password` inputs share uniform height; invalid submissions announce via `role="alert"`; password toggle and `CheckboxField` operate via keyboard.
   - **Board (`B5a`/`B5b`):** `/projects/[slug]` eliminates `4px`/`18px` HeroUI button radius drift (`6px` for `sm`, `10px` for `md`/`lg`); tall modals (`agents-attach-edit-modal`, `mcp-modal`) scroll smoothly inside `Modal.Body` with header/footer pinned.
   - **Task Editing (`B6`):** `TaskCardEditing` (`ModalSurface disableTransform`) anchors `TaskMarkdownEditor` caret popovers without transform offset.
   - **Admin (`B14`), Inbox (`B3`), Knowledge (`B10`), Specialist Assignments (`B15`):** All controls match canonical `32px/6px` (`sm`) or `36px/10px` (`md`) geometry; dark mode renders `text-on-amber` / `text-on-danger` legibly on every filled primary and danger button.
   - **Zero console errors, zero hydration mismatches, zero 500s, zero `MISSING_MESSAGE`.**

---

## Re-plan Triggers

Halt implementation and run `/aif-plan` or `/aif-improve` before proceeding if ANY of the following occur:

1. **HeroUI v3 `Popover` CSS bleed or z-index collision (`B1`):** If `@heroui/styles` `popover.css` injects un-overridable focus rings, transform clipping inside the collapsed left rail, or portals below `LeftRail` (`z-[130]`), pause `Task 0d`/`Task 2` and adjust `PopoverSurface` strategy before migrating all 3 shell overlays.
2. **`ModalSurface` scrollable-body or nested-modal regression (`B5b`, `B8`, `B11`, `B13`):** If adding `max-h-[85vh]` + `overflow-y-auto` clips an in-modal `SelectField` popover or breaks a nested `ConfirmDialog` Escape stack, pause and verify `Select.Popover` portal strategy before migrating remaining form modals.
3. **Uncontrolled GET-form `SelectField` or `CheckboxField` fails native form submission or `required` validation (`B7`, `B10`, `B15`, `B17`):** Remember hidden `<input>` bypasses HTML5 `required` popups; if any migrated `<select required>` lacked JS validation, add explicit validation + `errorMessage` (and re-plan if a form relies purely on native browser validation).
   **Refinement:** The current-source audit confirmed the trigger on Task 9 and identified required selections in Tasks 12, 13 and 17. The affected tasks now specify validation at their existing submit boundaries and RED witnesses for an absent or stale choice. Preserve blank `All` values in GET filters, first options where they are the native default, and the wire contracts.
4. **More than 3 untouched Playwright E2E specs fail from a single feature PR:** Pause and audit selector coupling (`getByRole`, `getByLabel`, `selectOption`) before continuing to the next PR.
5. **Scope creep into C-scope (`FilterBar` auto-apply or server pagination):** If migrating a GET-form control surfaces a broken filter/pagination backend contract, record it for C-scope rather than expanding B-scope PRs.

---

## Risks You Might Not See

1. **ADR-225 exact `CLIENT_NAMESPACES` trap (`B1`):** Moving `UserMenu`, `LeftRail`, or `RunnersReadinessRail` to Client Components that call `useTranslations("accountMenu")` or `useTranslations("nav")` will immediately fail `i18n-client-namespaces.test.ts`. Always keep `getTranslations(...)` in the RSC parent and pass plain string props into thin client leaves.
2. **`RunnersReadinessRail` SSR test breakage (`B1`):** `runners-readiness-rail.test.ts` runs 9 `renderToStaticMarkup` assertions on inline hover-tooltip HTML (`role="tooltip"`, `aria-describedby`, `invisible`, runner rows). Switching to portaled `PopoverSurface` requires migrating all 9 invariants into jsdom `runners-readiness-rail.dom.test.ts` — never delete assertions to turn tests green.
3. **HeroUI `Dropdown.Trigger` vs. `Popover` nesting trap (`B1`):** `Dropdown.Trigger` renders its own React Aria `<button>`; nesting `<Button>` inside it yields invalid `<button><button>`. Use `PopoverSurface` for `UserMenu` (which also contains a rich header + `<Link>`s + `<form action={signOutUser}>`).
4. **`WorkspaceSwitch` pending double-click guard (`B1`):** Migrating `workspace-switch.tsx` to `Tabs` without first adding `disabled?: boolean` to `Tabs` (Task 0d) silently removes `isDisabled={pending}` during Server Action transitions.
5. **20 Playwright E2E specs calling `.selectOption()`:** Every raw `<select>` → `SelectField` migration replaces a native `<select>` with a React Aria button trigger + portaled `ListBox` + hidden `<input>`. Failing to update the enumerated specs in the same PR leaves silent E2E breakage.
6. **Tall modals overflowing viewport without `ModalSurface` scroll (`B5b`, `B8`, `B11`, `B13`, `B14`):** `modalRecipe` currently lacks `max-h-[85vh]` and `overflow-y-auto` on `Modal.Body`; Task 0d fixes this once for all 20+ modals.
7. **Caret-anchored popovers inside `ModalSurface` (`B6`):** `board/task-card-editing.tsx` hosts `TaskMarkdownEditor`; omitting `disableTransform={true}` displaces `position: fixed` caret popovers.
8. **Native `<input type="radio">` & `<input type="file">` preservation:** Do not force `run-recover-actions.tsx:320,330`, `mcp-bind-dialogs.tsx:242`, `study-lab.tsx:601`, or file pickers (`import-dialog.tsx`, `scratch-launcher.tsx`, `scratch-composer.tsx`) into `CheckboxField`/`TextField`.
9. **Stale `useModalFocusTrap` doc contracts (`B5b`, `B10`, `Task 18`):** Deleting `use-modal-focus-trap.ts` without updating `docs/system-analytics/librarian-surface.md:142` (`LUI-05`), `docs/screens/chrome/librarian-panel.md:88`, and `docs/screens/projects/project-settings-agents.md:86` leaves factual contract drift.
10. **Vitest `*.test.ts` glob contract:** `web/vitest.workspace.ts` ignores `*.test.tsx`. Always name new unit/DOM tests `*.test.ts` and verify discovery via `vitest list --project unit`.
