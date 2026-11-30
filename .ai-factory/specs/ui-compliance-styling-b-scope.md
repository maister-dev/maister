# Per-screen UI compliance specification

Status: Implemented

B-scope adopts the shared UI primitives across the screens in the [implementation plan](../plans/ui_compliance_styling_plan.md). The [shared UI reference](../../docs/screens/components.md) describes the primitive API, semantics, and permitted exceptions.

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
| System analytics (`docs/system-analytics/*.md`) | **Librarian focus contract** | LUI-05 records the responsive drawer and shared memory dialog. The reusable primitive contracts are documented in `docs/screens/components.md`. |
| Architectural decisions (`docs/decisions.md`, `docs/decisions/adr-*.md`) | **Unchanged** | Follows ADR-001 (HeroUI v3), ADR-178, and ADR-225; no new ADR or supersession required. |
| Screens & Chrome docs (`docs/screens/*`, `web/CLAUDE.md`, `.ai-factory/rules/frontend.md`) | **Implemented** | The screen references describe the shared primitives, each adopted surface, and the responsive drawer exceptions. The documentation gate validates links, diagrams, and requirement coverage. |

---

## SDD Traceability Contract (`UIB-01`..`UIB-22`)

This matrix defines the implementation requirements for the B-scope UI migration. Requirement IDs use the `UIB-01`..`UIB-22` prefix — verified disjoint from every coverage group in `scripts/validate-requirement-coverage.mjs` (`CAT`, `CAP`, `HST`, `ASK`, `CBK`..`CBX`, `PKN`, `PKD`, `UX`, `CPC`, `OPA`, `OPR`, `OPL`, `APR`, `STG`, `ATN`, `NAV`, `NTF`) so CI coverage gates remain strictly green.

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
| `UIB-22` | Cleanup / CI | `use-modal-focus-trap.ts` and `auto-close-details.tsx` have zero callers and are deleted; `useModalA11y` remains ONLY on the 4 documented dual-mode responsive drawers; B-scope screen and specification status reflects the implemented controls; all 8 CI-parity & live Chrome DevTools gates pass with zero console errors. | Task 18 | Full verification matrix (`validate:docs:all`, `validate:contracts`, `typecheck`, `eslint`, `test:unit`, source sentinels, `build`, live Chrome) | All updated docs + `.ai-factory/specs/ui-compliance-styling-b-scope.md` |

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

## Required form selections

Validate the selection against the owning form's current choices before
submitting a mutation. Task clarification requires an explicit yes or no.
Wait operations that consume an outcome require an available outcome. Stand
inspection schedules require the selected inspector and component.
Grant, proposal, promotion, and assignment forms keep their existing client
validation. Blank GET filters continue to serialize as before.

## Completion source checks

The compliance test scans every migrated file and reports the file, line, rule, and source snippet for each violation. Native and specialized controls documented by the plan use call-site exemptions.

- Search `web/` and `docs/` for `AutoCloseDetails` and `useModalFocusTrap`. Historical records and mutation fixtures are exempt.
- Search `web/components/` and `web/app/` for direct HeroUI imports. Shared wrappers own wrapped controls. Layout and presentation primitives such as `Spinner` remain available.
- Search UI source for `text-white` paired with filled `bg-amber` or `bg-danger`.
- Check `useModalA11y` call sites against the four documented responsive split-pane drawers.
- The final verification matrix is recorded below and in the implementation plan.

## Verified implementation

| Gate | Result |
| --- | --- |
| Test discovery | 8,271 list entries across 972 files. All 28 newly added web test files were discovered. |
| Documentation and contracts | 619 Mermaid blocks and 5,449 relative links across 482 documents passed. The 244-table ERD is current. All registered contracts passed validation, including the 106 Company Brain surface examples. |
| Type check | TypeScript completed with zero errors. |
| Lint | Zero errors and 4,591 warnings against the 4,661-warning baseline. The 374 changed TypeScript files passed with zero warnings. |
| Unit, DOM, i18n and source guard | 9,782 cases passed across 972 files. The scoped DOM output contained no React or React Aria warnings. |
| Source checks | The guard covers 227 migrated source files. The scan found zero legacy overlay callers, zero direct imports of wrapped controls, and zero filled-color contrast violations. Four responsive drawers use `useModalA11y`. |
| Production build | The standard web production build completed successfully. |
| Production Chrome DevTools | Eight viewport, locale and theme combinations passed at 1440×900 and 390×844. The audit recorded zero console warnings or errors, hydration issues, HTTP 5xx responses and missing messages. |

Chrome measured the visible top-navigation control group at 36px on one row.
Compact fields and actions measured 32px with 6px corners. Default controls
measured 36px with 10px corners. Chrome measured amber and danger text
contrast at 4.60:1 and 5.08:1 in light mode and 8.58:1 and 7.24:1 in dark
mode.

Account and collapsed-rail popovers used layers 60 and 130 and returned focus
to their triggers on Escape. The MCP and agent attachment dialogs kept their
headers and footers stationary while their bodies scrolled within the 85vh
cap. A fixed-position marker placed at a nonzero caret coordinate in the task
editor had zero positional offset. Both password screens showed uniform
36px fields and alert feedback on invalid submission. The sign-in password
toggle and remember checkbox also passed keyboard interaction checks.

The production acceptance runs included the authentication lifecycle and
task-editing browser specs. The earlier phase checkpoints record the
surface-specific Chromium cases, including Specialist GET filters and the
Studio catalog and forked package workflows.
